"""Run python -m unittest test_ems_staff_transport from ops/."""
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
from types import SimpleNamespace
import unittest
from ems_staff_transport import PortalRequest, install

PATH = "/api/tagtog/office/staff/25/role"
OPTIONS = "/api/tagtog/office/staff/role-options"
CRM = "/api/integrations/tagtog/crm-admin/ems-read"
HEADERS = {"Authorization": "Bearer synthetic", "Content-Type": "application/json", "Cookie": "ignored=1"}


@contextmanager
def serve(handler, upstream=None, kind=ThreadingHTTPServer):
    with kind(("127.0.0.1", 0), handler) as server:
        server.open_upstream = lambda: HTTPConnection("127.0.0.1", upstream, timeout=2)
        worker = threading.Thread(target=lambda: server.serve_forever(0.01))
        worker.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            worker.join(2)


def call(port, method, path, body=None, headers=HEADERS):
    conn = HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request(method, path, None if body is None else json.dumps(body), headers)
        response = conn.getresponse()
        return response.status, response.read(), response.headers
    finally:
        conn.close()


class TransportTests(unittest.TestCase):
    def test_role_boundary_and_original_crm_route(self):
        calls = []

        class MockEMS(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def perform(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                calls.append((self.path, self.command, self.headers.get("Cookie"),
                              self.headers.get("Authorization"), json.loads(body) if body else None))
                self.send_response(409 if "26/" in self.path else 200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Set-Cookie", "private=1")
                self.end_headers()
                self.wfile.write(b'{"subject":"25"}')

            do_GET = do_PUT = do_POST = perform

        class Original(MockEMS):
            def do_POST(self):
                self.send_response(418)
                self.send_header("Content-Length", "0")
                self.end_headers()

        class Base(ThreadingHTTPServer):
            tls = True

        module = SimpleNamespace(BridgeServer=Base, RelayRequest=Original, ROUTE=CRM)
        install(module)
        with serve(MockEMS) as api, serve(Original, api, module.BridgeServer) as receiver, \
                serve(PortalRequest, receiver) as portal:
            self.assertEqual(call(receiver, "POST", CRM)[0], 418)
            for port in (portal, receiver):
                for verb, url, body, headers, expected in [
                        ("GET", OPTIONS, None, {}, 401),
                        ("GET", OPTIONS, {}, HEADERS, 400),
                        ("PUT", OPTIONS, {"role":"READER","version":"a"*64}, HEADERS, 404),
                        ("POST", OPTIONS, {"initialRole":"READER"}, HEADERS, 404),
                        ("GET", OPTIONS + "?companyId=1", None, HEADERS, 404),
                        ("GET", OPTIONS + "/", None, HEADERS, 404),
                        ("GET", OPTIONS.replace("office/staff","admin/links"), None, HEADERS, 404)]:
                    self.assertEqual(call(port, verb, url, body, headers)[0], expected)
            for verb, url, body, headers in [
                    ("POST", CRM, {}, HEADERS), ("GET", PATH + "?x=1", None, HEADERS),
                    ("GET", PATH.replace("/25/", "/0/"), None, HEADERS), ("GET", PATH, None, {}),
                    ("GET", PATH, {}, HEADERS), ("PUT", PATH, {"role": "X"}, HEADERS),
                    ("POST", PATH, {}, HEADERS), ("GET", "/api/me", None, HEADERS),
                    ("POST", PATH.replace("role","provision"), {"existingUserId":32}, HEADERS)]:
                self.assertIn(call(portal, verb, url, body, headers)[0], [400, 401, 404])
            self.assertEqual(calls, [])
            status, _, headers = call(portal, "GET", OPTIONS)
            self.assertEqual(status, 200)
            self.assertIsNone(headers.get("Set-Cookie"))
            self.assertEqual(headers["Cache-Control"], "no-store")
            self.assertEqual(calls, [(OPTIONS, "GET", None, HEADERS["Authorization"], None)])
            for path in (PATH, PATH.replace("office/staff","admin/links")):
                for verb, url, body in [("GET",path,None), ("PUT",path,{"role":"READER","version":"a"*64}),
                                        ("POST",path.replace("role","provision"),{"initialRole":"READER"})]:
                    status, data, headers = call(portal, verb, url, body)
                    self.assertEqual(status, 200)
                    self.assertIsNone(headers.get("Set-Cookie"))
                    self.assertEqual(headers["Cache-Control"], "no-store")
                    self.assertEqual(json.loads(data), {"subject": "25"})
                    self.assertEqual(calls[-1], (url, verb, None, HEADERS["Authorization"], body))
            self.assertEqual(call(portal, "GET", PATH.replace("/25/","/26/"))[:2], (409,b"{}"))
