#!/usr/bin/env python3
"""TAGTOG clone data only. verify never connects to a production database."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path("/var/backups/tagtog-clone-v1")
ARCHIVE_CONFIG = Path("/etc/tagtog/clone-backup.json")
GIB = 1024 ** 3
DBS = {
    "app": {
        "iam": ("tagtog-move-live-iam-postgres-20261210", "tagtog_move_live_iam_main"),
        "crm": ("tagtog-move-live-crm-postgres-20261210", "tagtog_crm_live_20261210"),
        "pms": ("tagtog-move-live-pms-postgres-20261210", "pms_kim_release_20261210"),
    },
    "ems": {"ems": ("tagtog-stage-20261124-db", "ems_kim_tagtog_live_portal_preview")},
}
FILES = {
    "app": {
        "directory": "/srv/tagtog-move-live-20261210/portal/directory-state",
        "pms": "/srv/tagtog-live-pms-20261210/uploads",
        "crm": "/srv/tagtog-move-live-20261210/crm/uploads",
    },
    "ems": {
        "branding": "/var/lib/tagtog-ems-branding",
        "uploads": "/etc/tagtog-stage-20261124/ems-portal-role-parity-20261125/uploads",
        "grants": "/etc/tagtog/crm-assigned-events-20261209/ems-event-sync.acl",
    },
}
SERVICES = {
    "app": ["tagtog-move-live-" + s + "-20261210" for s in
            ("portal", "iam", "crm-api", "crm-web", "pms-api", "pms-web")],
    "ems": ["tagtog-stage-ems-role-parity-api", "tagtog-ems-canonical-organizer",
            "tagtog-ems-canonical-participants", "tagtog-ems-booth-directory-source-github-a297989"],
}
DOMAINS = {"app": ["portal", "pms", "crm"], "ems": ["ems", "scan", "register", "games"]}
LOGS = {"app": ["login-portal", "crm-canonical"],
        "ems": ["ems-canonical-auth", "ems-canonical-participant", "ems-canonical-games"]}


def run(*args, timeout=60, **kwargs):
    # Never log process arguments, stderr, URLs or paths from customer data.
    kwargs.setdefault("stdout", subprocess.PIPE)
    result = subprocess.run(args, stderr=subprocess.DEVNULL, check=True, timeout=timeout, **kwargs)
    return (result.stdout or b"").decode().strip()


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def host():
    running = set(run("docker", "ps", "--format", "{{.Names}}").splitlines())
    matches = [site for site, dbs in DBS.items()
               if all(c in running for c, _ in dbs.values())
               and all(Path(src).exists() for src in FILES[site].values())]
    require(len(matches) == 1, "unrecognized clone containers or paths")
    return matches[0]


def snapshots(site):
    if not ROOT.exists():
        return []
    return sorted(d for d in ROOT.iterdir()
                  if re.fullmatch(site + r"-\d{8}T\d{6}Z", d.name)
                  and not d.is_symlink() and d.is_dir() and (d / "manifest.json").is_file()
                  and not (d / "manifest.json").is_symlink()
                  and json.loads((d / "manifest.json").read_text()).get("owner") == "tagtog-v1/" + d.name)


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(part)
    return h.hexdigest()


def tree(root):
    h = hashlib.sha256()
    count = size = 0
    for path in sorted(root.rglob("*")):
        require(not path.is_symlink(), "unexpected symlink")
        h.update(os.fsencode(path.relative_to(root)) + b"\0")
        if path.is_file():
            h.update(bytes.fromhex(digest(path)))
            count += 1
            size += path.stat().st_size
        else:
            require(path.is_dir(), "unexpected object")
    return dict(count=count, size=size, sha256=h.hexdigest())


def copy(source, dest, previous=None):
    require(source.exists() and source.resolve() == source, "source moved or missing")
    args = ["rsync", "-rtp", "--checksum", "--chmod=D700,F600", "--bwlimit=32768"]
    if previous and previous.exists():
        args.append("--link-dest=" + str(previous if source.is_dir() else previous.parent))
    run(*args, str(source) + ("/" if source.is_dir() else ""), str(dest), timeout=600)


def memory():
    return int(re.search(r"MemAvailable:\s+(\d+)", Path("/proc/meminfo").read_text())[1]) * 1024


def required_bytes(site, size):
    floor = (8 if site == "app" else 3) * GIB
    return floor + size + GIB // 2


def space(site, size):
    require(shutil.disk_usage(ROOT).free > required_bytes(site, size), "disk reserve")
    require(memory() > GIB, "RAM reserve")


def archive_config(site):
    # Off by default. A broken or incomplete configuration must never silently
    # downgrade an enabled job to local-only or use the application credentials.
    try:
        ARCHIVE_CONFIG.lstat()
    except FileNotFoundError:
        return None
    for path in (ARCHIVE_CONFIG.parent, ARCHIVE_CONFIG):
        require(not path.is_symlink(), "unsafe archive config path")
        stat = path.stat()
        require(path.resolve() == path and stat.st_uid == 0 and not stat.st_mode & 0o022,
                "unsafe archive config path")
    require(ARCHIVE_CONFIG.is_file() and not ARCHIVE_CONFIG.stat().st_mode & 0o077,
            "unsafe archive config")
    cfg = json.loads(ARCHIVE_CONFIG.read_text())
    validate_archive_config(site, cfg)
    return cfg


def validate_archive_config(site, cfg):
    require(cfg["site"] == site and re.fullmatch("[0-9a-f]{64}", cfg["repository_id"]),
            "wrong archive site or repository")
    require(re.fullmatch(r"s3:https://[a-z]{3}[0-9]+\.digitaloceanspaces\.com/"
                         r"tagtog-backup-[a-z0-9-]+/" + site, cfg["repository"]),
            "expected a dedicated TAGTOG backup Space for this host")
    require(all(isinstance(cfg[key], str) and cfg[key].strip()
                for key in ("access_key", "secret_key", "password_file")), "missing archive setting")
    password = Path(cfg["password_file"])
    require(password.is_absolute() and password.parent == ARCHIVE_CONFIG.parent and
            password != ARCHIVE_CONFIG and password.resolve() == password and password.is_file() and
            password.stat().st_uid == 0 and not password.stat().st_mode & 0o077, "unsafe password file")


def restic(cfg, *args, cwd=None):
    # Keep storage credentials out of arguments, pg_dump, rsync and the journal.
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR") if k in os.environ}
    env.update(RESTIC_REPOSITORY=cfg["repository"], RESTIC_PASSWORD_FILE=cfg["password_file"],
               GOMAXPROCS="2", AWS_ACCESS_KEY_ID=cfg["access_key"], AWS_SECRET_ACCESS_KEY=cfg["secret_key"])
    return run("restic", "--no-cache", "--quiet", *args, env=env, cwd=cwd,
               stdin=subprocess.DEVNULL, timeout=900)


def check_repository(cfg):
    info = json.loads(restic(cfg, "cat", "config"))
    require(info.get("id") == cfg["repository_id"], "archive repository mismatch")


def validate_snapshot(site, path, meta):
    require(set(meta["db"]) == set(DBS[site]), "incomplete backup")
    for key in DBS[site]:
        dump = path / (key + ".dump")
        require(not dump.is_symlink() and dump.is_file() and digest(dump) == meta["db"][key],
                "dump mismatch")
    files = path / "files"
    check_file_set(site, files)
    require(tree(files) == meta["files"], "file mismatch")


def check_file_set(site, files):
    require(not files.is_symlink() and files.is_dir() and
            {p.name for p in files.iterdir()} == set(FILES[site]), "incomplete files")


def archive(site, latest, cfg):
    meta = json.loads((latest / "manifest.json").read_text())
    require(meta["owner"] == "tagtog-v1/" + latest.name, "archive owner mismatch")
    validate_snapshot(site, latest, meta)
    check_repository(cfg)
    output = restic(cfg, "backup", "--json", "--host", "tagtog-" + site, "--tag", latest.name,
                    "manifest.json", "files", *(k + ".dump" for k in DBS[site]), cwd=latest)
    summaries = [m for m in map(json.loads, output.splitlines()) if m.get("message_type") == "summary"]
    require(len(summaries) == 1, "missing archive summary")
    snapshot = summaries[0].get("snapshot_id", "")
    require(re.fullmatch("[0-9a-f]{64}", snapshot), "missing archive ID")
    require(json.loads(restic(cfg, "dump", snapshot, "/manifest.json")) == meta,
            "archive manifest mismatch")
    receipt = {"repository": cfg["repository_id"], "snapshot": snapshot,
               "manifest": digest(latest / "manifest.json")}
    temp = latest / (".archive-" + uuid.uuid4().hex)
    temp.write_text(json.dumps(receipt))
    temp.replace(latest / "archive.json")
    print("archived", latest.name, flush=True)


def archive_receipt(latest, cfg):
    marker = latest / "archive.json"
    require(marker.is_file() and not marker.is_symlink(), "missing archive receipt")
    receipt = json.loads(marker.read_text())
    require(receipt["repository"] == cfg["repository_id"] and
            receipt["manifest"] == digest(latest / "manifest.json") and
            re.fullmatch("[0-9a-f]{64}", receipt["snapshot"]), "archive receipt mismatch")
    return receipt["snapshot"]


def retrieve(site, latest, cfg, target):
    snapshot = archive_receipt(latest, cfg)
    check_repository(cfg)
    require(not any(target.iterdir()), "restore target must be empty")
    restic(cfg, "restore", snapshot, "--verify", "--target", str(target))
    manifest = target / "manifest.json"
    require(not manifest.is_symlink() and digest(manifest) == digest(latest / "manifest.json"),
            "restored archive manifest mismatch")
    validate_snapshot(site, target, json.loads(manifest.read_text()))


def source_exec(container, db, command, **kwargs):
    return run("docker", "exec", "-e", "PGCONNECT_TIMEOUT=5", "-e",
               "PGOPTIONS=-c default_transaction_read_only=on -c lock_timeout=4s", container, "sh", "-ec",
               'exec ' + command + ' -U "${POSTGRES_USER:-postgres}" -d "$1"', "sh", db, **kwargs)


def backup(site):
    src = {key: Path(path) for key, path in FILES[site].items()}
    total = sum(int(run("du", "-sb", str(p)).split()[0]) for p in src.values())
    sizes = sum(int(source_exec(c, db, 'psql -XAtw -c "select pg_database_size(current_database())"',
                                timeout=10)) for c, db in DBS[site].values())
    space(site, total + sizes)
    name = site + datetime.now(timezone.utc).strftime("-%Y%m%dT%H%M%SZ")
    previous = snapshots(site)
    meta = {"owner": "tagtog-v1/" + name, "db": {}, "source_bytes": total + sizes}
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".new-") as tmp:
        stage = Path(tmp)
        for key, (container, db) in DBS[site].items():
            print("dump", key, flush=True)
            path = stage / (key + ".dump")
            with path.open("xb") as out:
                source_exec(container, db, "pg_dump -w -Fc --lock-wait-timeout=4s", stdout=out, timeout=180)
            require(path.stat().st_size > 1024, "empty dump")
            meta["db"][key] = digest(path)
        space(site, total)
        files = stage / "files"
        files.mkdir()
        for key, path in src.items():
            print("copy", key, flush=True)
            copy(path, files / key, previous[-1] / "files" / key if previous else None)
        check_file_set(site, files)
        meta["files"] = tree(files)
        (stage / "manifest.json").write_text(json.dumps(meta))
        stage.rename(ROOT / name)
    print("backup", name, "files", meta["files"]["count"], "bytes", meta["files"]["size"])
    cfg = archive_config(site)
    if cfg is not None:
        archive(site, ROOT / name, cfg)


def restore(key, image, dump):
    # No host mounts or exposed ports. Each archive gets a fresh temporary cluster.
    test = "tagtog-verify-" + uuid.uuid4().hex
    run("docker", "run", "-d", "--pull=never", "--rm", "--name", test, "--network=none",
        "--read-only", "--tmpfs", "/var/lib/postgresql/data:size=192m,nosuid,nodev",
        "--tmpfs", "/var/run/postgresql:size=4m", "--tmpfs", "/tmp:size=16m",
        "--memory", "384m", "--cpus", "0.6", "--pids-limit", "80",
        "-e", "POSTGRES_HOST_AUTH_METHOD=trust", image, "-c", "listen_addresses=",
        "-c", "shared_buffers=16MB", "-c", "max_connections=10", "-c", "fsync=off")
    try:
        for _ in range(45):
            try:
                if run("docker", "exec", test, "cat", "/proc/1/comm") == "postgres":
                    run("docker", "exec", test, "pg_isready", "-U", "postgres")
                    break
            except subprocess.CalledProcessError:
                pass
            time.sleep(1)
        else:
            raise RuntimeError("isolated postgres not ready")
        # pg_dump excludes cluster roles. Recreate policy targets only inside the disposable DB.
        with dump.open("rb") as data:
            schema = run("docker", "exec", "-i", test, "pg_restore", "-Osx", "-f", "-", stdin=data)
        for role in set(re.findall(r"^CREATE POLICY .*? TO ([a-z_][a-z_0-9]*)\b", schema, re.M)):
            if role not in ("postgres", "public") and not role.startswith("pg_"):
                run("docker", "exec", test, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres",
                    "-d", "postgres", "-c", f'CREATE ROLE "{role}" NOLOGIN')
        with dump.open("rb") as data:
            run("docker", "exec", "-i", test, "pg_restore", "-U", "postgres", "-d", "postgres",
                "--exit-on-error", "--no-owner", "--no-privileges", stdin=data, timeout=180)
        stats = run("docker", "exec", test, "psql", "-XAt", "-U", "postgres", "-d", "postgres", "-c",
                    "select count(*) from pg_stat_user_tables")
        tables = int(stats)
        require(tables > 0, "no restored tables")
        print("restored", key, "tables", tables, flush=True)
    finally:
        run("docker", "rm", "-f", test)


def verify_databases(site, source):
    for key, (container, _) in DBS[site].items():
        image = run("docker", "inspect", "-f", "{{.Image}}", container)
        require(re.fullmatch(r"sha256:[a-f0-9]{64}", image), "missing local image")
        print("verify", key, flush=True)
        restore(key, image, source / (key + ".dump"))


def verify(site):
    versions = snapshots(site)
    require(versions, "missing backup")
    latest = versions[-1]
    meta = json.loads((latest / "manifest.json").read_text())
    validate_snapshot(site, latest, meta)
    # Keep proving the local restore even if offsite storage is unavailable.
    space(site, meta["files"]["size"])
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".verify-") as tmp:
        verify_databases(site, latest)
        copy(latest / "files", Path(tmp))
        require(tree(Path(tmp)) == meta["files"], "file mismatch")
    (latest / "verified").touch()
    print("verified", latest.name, "files", meta["files"]["count"], "bytes", meta["files"]["size"])
    cfg = archive_config(site)
    if cfg:
        dump_size = sum((latest / (k + ".dump")).stat().st_size for k in DBS[site])
        space(site, meta["files"]["size"] + dump_size)
        with tempfile.TemporaryDirectory(dir=ROOT, prefix=".verify-archive-") as tmp:
            # The restored bytes must match the manifest of the tested PostgreSQL dumps.
            retrieve(site, latest, cfg, Path(tmp))
        (latest / "archive-verified").write_text(archive_receipt(latest, cfg))
        print("verified archive", latest.name)


def http5xx(lines, cutoff):
    total = errors = 0
    for line in lines:
        # Dedicated logs have method and status, combined logs have quoted request.
        m = re.search(r'\[([^]]+)\] (?:"[^"]*"|\S+) (\d{3})(?: |$)', line)
        if not m:
            continue
        if datetime.strptime(m[1], "%d/%b/%Y:%H:%M:%S %z").timestamp() >= cutoff:
            total += 1
            errors += int(m[2].startswith("5"))
    return total, errors


def backup_checks(site, versions, now, free, check):
    def recent(path, seconds):
        return path.is_file() and not path.is_symlink() and 0 <= now - path.stat().st_mtime < seconds

    check("backup_26h", lambda: versions and recent(versions[-1] / "manifest.json", 26 * 3600))
    check("restore_8d", lambda: any(recent(v / "verified", 8 * 86400) for v in reversed(versions)))
    if versions:
        meta = json.loads((versions[-1] / "manifest.json").read_text())
        if "source_bytes" in meta:
            check("next_backup_space", lambda: free > required_bytes(site, meta["source_bytes"]))
    cfg = archive_config(site)
    if not cfg:
        print("offsite disabled")
        return
    # A retry of an old snapshot must not reset its age.
    check("offsite_26h", lambda: any(recent(v / "manifest.json", 26 * 3600) and
          (v / "archive.json").is_file() and archive_receipt(v, cfg) for v in reversed(versions)))
    check("offsite_restore_8d", lambda: any(recent(v / "archive-verified", 8 * 86400) and
          (v / "archive-verified").read_text() == archive_receipt(v, cfg) for v in reversed(versions)))


def health(site):
    alerts = []

    def check(label, call):
        try:
            ok = bool(call())
        except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError):
            ok = False
        if not ok:
            alerts.append(label)
        print(label, "ok" if ok else "alert")

    disk = shutil.disk_usage(ROOT if ROOT.exists() else "/var/backups")
    used = 100 * (disk.total - disk.free) / disk.total
    available = memory()
    print("disk_pct", round(used, 1), "free_MiB", disk.free >> 20, "ram_available_MiB", available >> 20)
    check("capacity", lambda: used < 92 and disk.free > (8 if site == "app" else 3) * GIB)
    check("memory", lambda: available > GIB)
    for unit in SERVICES[site]:
        if site == "app":
            check(unit, lambda: run("docker", "inspect", "-f", "{{.State.Running}}", unit) == "true")
        else:
            check(unit, lambda: run("systemctl", "is-active", unit) == "active")
    for key, (container, db) in DBS[site].items():
        check(key + "_db", lambda: source_exec(container, db, 'psql -XAtw -c "select 1"', timeout=8) == "1")
    for subdomain in DOMAINS[site]:
        domain = subdomain + ".tagtog.id"
        check(subdomain + "_http", lambda: run("curl", "-q", "--noproxy", "*", "-so", "/dev/null",
              "--max-time", "6", "-w", "%{http_code}", "--resolve", domain + ":443:127.0.0.1",
              "https://" + domain + "/") in ("200", "302", "303", "307", "308"))
    now = time.time()
    for label in LOGS[site]:
        path = "/var/log/apache2/tagtog-" + label + "-access.log"
        total, errors = http5xx(run("tail", "-n", "10000", path).splitlines(), now - 300)
        print(label, "requests_5m", total, "5xx", errors)
        if errors:
            alerts.append(label + "_5xx")
    backup_checks(site, snapshots(site), now, disk.free, check)
    if alerts:
        raise RuntimeError("alerts " + " ".join(alerts))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["backup", "verify", "health", "archive"])
    action = parser.parse_args().action
    site = host()
    os.umask(0o077)
    require(os.geteuid() == 0, "run as root")
    if not ROOT.exists() and action == "backup":
        ROOT.mkdir(mode=0o700)
    if ROOT.exists():
        require(ROOT.resolve() == ROOT and ROOT.stat().st_uid == 0 and ROOT.stat().st_mode & 0o077 == 0,
                "unsafe backup path")
    if action == "health":
        return health(site)
    import fcntl
    with (ROOT / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "archive":
            cfg = archive_config(site)
            require(cfg, "offsite disabled")
            versions = snapshots(site)
            require(versions, "missing backup")
            archive(site, versions[-1], cfg)
        else:
            (backup if action == "backup" else verify)(site)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        detail = str(exc) if type(exc) is RuntimeError else type(exc).__name__
        print("FAILED", detail, file=sys.stderr)
        sys.exit(1)
