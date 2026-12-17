"""Add Portal-only staff requests to the dedicated, mutually authenticated CRM/EMS transport.

The original CRM socket keeps its original source and signature restrictions. Only the
Portal's systemd Unix socket can originate staff requests on the application host.
"""
import hashlib
import http.client
import http.server
import importlib.util
import json
import os
import re
import socket
import socketserver
import sys
import threading
from pathlib import Path

BASE_SHA = "a203d1b7cfbb180aa5da31499c9fdb59b88efdfff3c8677eaf8e4924fdd82834"
PATH = re.compile(r"/api/tagtog/(office/staff|admin/links)/([1-9][0-9]{0,18})/(role|provision)")
OFFICE_ROLE_OPTIONS = "/api/tagtog/office/staff/role-options"
ROLE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
LIMIT = 128 * 1024


def valid_body(scope, method, raw):
    if method == "GET":
        return not raw
    try:
        body = json.loads(raw.decode("utf8"))
    except (ValueError, UnicodeError, RecursionError):
        return False
    if not isinstance(body, dict):
        return False
    if method == "PUT":
        return (body.keys() == {"role", "version"} and isinstance(body["role"], str)
                and ROLE.fullmatch(body["role"]) and isinstance(body["version"], str)
                and re.fullmatch("[a-f0-9]{64}", body["version"]))
    if body.keys() == {"initialRole"}:
        return isinstance(body["initialRole"], str) and ROLE.fullmatch(body["initialRole"])
    return scope == "admin/links" and (not body or (
        body.keys() == {"existingUserId"} and type(body["existingUserId"]) is int
        and 0 < body["existingUserId"] < 2**63))


class StaffRequests:
    protocol_version = "HTTP/1.1"
    timeout = 10

    def log_message(self, *args):
        pass

    def finish_json(self, status, data=b"{}"):
        self.close_connection = True
        self.send_response_only(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def handle_expect_100(self):
        self.finish_json(417)
        return False

    def staff(self):
        route = PATH.fullmatch(self.path)
        if self.requestline.split()[1] != self.path:
            return self.finish_json(404)
        if self.command == "GET" and self.path == OFFICE_ROLE_OPTIONS:
            scope = "office/staff"
        elif route and int(route[2]) < 2**63 and (self.command == "POST") == (route[3] == "provision"):
            scope = route[1]
        else:
            return self.finish_json(404)
        if ("Transfer-Encoding" in self.headers or "Content-Encoding" in self.headers
                or len(self.headers.get_all("Content-Length", [])) > 1):
            return self.finish_json(400)
        token = self.headers.get_all("Authorization", [])
        if len(token) != 1 or not re.fullmatch(r"Bearer [a-zA-Z0-9._~-]{1,8185}", token[0]):
            return self.finish_json(401)
        length = self.headers.get("Content-Length", "0")
        if not re.fullmatch(r"[0-9]{1,4}", length) or int(length) > 1024:
            return self.finish_json(413)
        headers = {"Authorization": token[0], "Accept": "application/json"}
        if self.command != "GET":
            if self.headers.get_all("Content-Type", []) != ["application/json"]:
                return self.finish_json(415)
            headers["Content-Type"] = "application/json"
        body = self.rfile.read(int(length))
        if len(body) != int(length) or not valid_body(scope, self.command, body):
            return self.finish_json(400)
        conn = self.server.open_upstream()
        try:
            conn.request(self.command, self.path, body=body or None, headers=headers)
            response = conn.getresponse()
            status = response.status
            if status != 200:
                return self.finish_json(status if status in (400,401,403,404,409,413,422,429,500,502,503,504) else 502)
            result = response.read(LIMIT + 1)
            if (len(result) > LIMIT or response.getheader("Content-Type", "").split(";")[0] != "application/json"
                    or not isinstance(json.loads(result), dict)):
                return self.finish_json(502)
        except (ValueError, OSError, http.client.HTTPException, RecursionError):
            return self.finish_json(502)
        finally:
            conn.close()
        self.finish_json(200, result)

    do_GET = do_PUT = do_POST = staff


class PortalRequest(StaffRequests, http.server.BaseHTTPRequestHandler):
    pass


class PortalSocket(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    address_family = getattr(socket, "AF_UNIX", None)

    def __init__(self, transport):
        if (os.environ.get("LISTEN_FDS") != "1" or os.environ.get("LISTEN_PID") != str(os.getpid())):
            raise RuntimeError("A systemd staff socket is required")
        super().__init__(None, PortalRequest, bind_and_activate=False)
        self.socket.close()
        self.socket = socket.socket(fileno=3)
        if (self.socket.family != socket.AF_UNIX or self.socket.getsockname() != "/var/lib/tagtog-portal-staff/ems.sock"
                or self.socket.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) != 1):
            raise RuntimeError("Unexpected staff listener")
        self.slots = threading.BoundedSemaphore(4)
        self.open_upstream = transport.open_upstream

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def handle_error(self, request, address):
        print("Private staff request interrupted", file=sys.stderr, flush=True)


def install(base):
    class Receiver(StaffRequests, base.RelayRequest):
        def do_POST(self):
            if self.path == base.ROUTE:
                return base.RelayRequest.do_POST(self)
            return self.staff()

    class Bridge(base.BridgeServer):
        def serve_forever(self, poll_interval=0.5):
            if self.tls is not None:
                # The original server authenticates the specific private peer before dispatch.
                self.RequestHandlerClass = Receiver
                return super().serve_forever(poll_interval)
            # Leave the CRM-facing handler untouched. The socket is mounted only in Portal.
            with PortalSocket(self) as staff:
                worker = threading.Thread(target=staff.serve_forever, daemon=True)
                worker.start()
                try:
                    super().serve_forever(poll_interval)
                finally:
                    staff.shutdown()
                    worker.join(3)

    base.BridgeServer = Bridge


if __name__ == "__main__":
    source = Path(sys.argv[1])
    if not source.is_absolute() or hashlib.sha256(source.read_bytes()).hexdigest() != BASE_SHA:
        raise RuntimeError("Unrecognized transport version")
    spec = importlib.util.spec_from_file_location("tagtog_private_bridge", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    install(module)
    module.main(sys.argv[2])
