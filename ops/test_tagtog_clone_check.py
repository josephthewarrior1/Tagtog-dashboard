import json
import os
from pathlib import Path
import secrets
import shutil
import tempfile
import time
import unittest
from unittest.mock import patch

import tagtog_clone_check as ops


class CloneChecks(unittest.TestCase):
    def test_only_recognized_hosts(self):
        with patch.object(ops, "run", return_value="unrecognized-container"):
            with self.assertRaises(RuntimeError):
                ops.host()

    def test_only_owned_snapshots(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(ops, "ROOT", Path(tmp)):
            expected = []
            for site, day, owned in [("app", 1, False), ("ems", 2, True), ("app", 3, True)]:
                path = Path(tmp) / f"{site}-2026120{day}T040000Z"
                path.mkdir()
                owner = "tagtog-v1/" + path.name if owned else "unrelated"
                (path / "manifest.json").write_text(json.dumps({"owner": owner}))
                if owned and site == "app":
                    expected.append(path)
            self.assertEqual(ops.snapshots("app"), expected)

    def test_equal_sizes_do_not_hide_corruption(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "test.png"
            path.write_bytes(b"abcd")
            first = ops.tree(Path(tmp))
            path.write_bytes(b"abce")
            self.assertNotEqual(ops.tree(Path(tmp)), first)

    def test_log_window_and_format(self):
        lines = ['- - - [01/Jan/1970:00:01:00 +0000] GET 503 -',
                 '- - - [01/Jan/1970:07:01:01 +0700] GET 200 42',
                 '- - - [01/Jan/1970:00:01:03 +0000] "POST / HTTP/2.0" 502 12']
        self.assertEqual(ops.http5xx(lines, 61), (2, 1))

    def test_disk_reserve_before_copy(self):
        with patch.object(ops.shutil, "disk_usage") as du:
            du.return_value.free = 9 * ops.GIB
            with self.assertRaises(RuntimeError):
                ops.space("app", 2 * ops.GIB)

    def test_backup_preflights_db_size_and_checks_disk_again(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "input"
            src.mkdir()
            def fake_exec(container, db, command, **kwargs):
                if command.startswith("psql"):
                    self.assertIn("pg_database_size(current_database())", command)
                    return "2500"
                kwargs["stdout"].write(b"x" * 2048)

            with patch.object(ops, "ROOT", root), patch.dict(ops.FILES, {"ems": {"test": str(src)}}), \
                    patch.object(ops, "source_exec", side_effect=fake_exec), \
                    patch.object(ops, "run", return_value="1000"), \
                    patch.object(ops, "space", side_effect=[None, RuntimeError("disk")]) as space:
                with self.assertRaisesRegex(RuntimeError, "disk"):
                    ops.backup("ems")
                self.assertEqual([c.args for c in space.call_args_list], [("ems", 3500), ("ems", 1000)])
                self.assertEqual(ops.snapshots("ems"), [])

    def test_source_connection_is_read_only(self):
        with patch.object(ops, "run") as run:
            ops.source_exec("container", "db", "pg_dump -w -Fc")
            self.assertIn("PGOPTIONS=-c default_transaction_read_only=on -c lock_timeout=4s",
                          run.call_args.args)


class ArchiveChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.latest = self.base / "ems-20261214T010000Z"
        self.latest.mkdir()
        files = self.latest / "files"
        (files / "branding").mkdir(parents=True)
        (files / "branding" / "image.png").write_bytes(b"QA image")
        (files / "uploads").mkdir()
        (files / "grants").write_text("QA only")
        dump = self.latest / "ems.dump"
        dump.write_bytes(os.urandom(2048))
        self.meta = {"owner": "tagtog-v1/" + self.latest.name, "files": ops.tree(files),
                     "db": {"ems": ops.digest(dump)}, "source_bytes": 3000}
        (self.latest / "manifest.json").write_text(json.dumps(self.meta))
        self.cfg = dict(site="ems", repository_id="a" * 64, repository=str(self.base / "repo"),
                        access_key="qa", secret_key="qa", password_file=str(self.base / "password"))

    def checks(self, now, free, cfg=None):
        result = {}
        with patch.object(ops, "archive_config", return_value=cfg):
            ops.backup_checks("ems", [self.latest], now, free,
                              lambda label, call: result.update({label: bool(call())}))
        return result

    def test_local_only_when_unconfigured_and_early_disk_warning(self):
        with patch.object(ops, "ARCHIVE_CONFIG", self.base / "missing"):
            self.assertIsNone(ops.archive_config("ems"))
        reserve = ops.required_bytes("ems", self.meta["source_bytes"])
        statuses = self.checks(time.time() + 300, reserve)
        self.assertTrue(statuses["backup_26h"])
        self.assertFalse(statuses["next_backup_space"])
        self.assertNotIn("offsite_26h", statuses)
        self.assertTrue(self.checks(time.time(), reserve + 1)["next_backup_space"])

    def test_archive_requires_dedicated_destination_and_site(self):
        for url in ["https://example.invalid", "s3:https://sgp1.digitaloceanspaces.com/uploads/ems",
                    "s3:https://sgp1.digitaloceanspaces.com/tagtog-backup-qa/app"]:
            with self.subTest(url=url), self.assertRaisesRegex(RuntimeError, "dedicated"):
                ops.validate_archive_config("ems", dict(self.cfg, repository=url))
        with self.assertRaisesRegex(RuntimeError, "site"):
            ops.validate_archive_config("app", self.cfg)
        with self.assertRaisesRegex(RuntimeError, "password"):
            ops.validate_archive_config("ems", dict(self.cfg, repository=
                "s3:https://sgp1.digitaloceanspaces.com/tagtog-backup-qa/ems"))

    def test_fails_before_archiving_damaged_files_or_dump(self):
        with patch.object(ops, "restic") as call:
            (self.latest / "files/branding/image.png").write_bytes(b"QA wrong")
            with self.assertRaisesRegex(RuntimeError, "file mismatch"):
                ops.archive("ems", self.latest, self.cfg)
            (self.latest / "ems.dump").write_bytes(os.urandom(2048))
            with self.assertRaisesRegex(RuntimeError, "dump mismatch"):
                ops.archive("ems", self.latest, self.cfg)
            call.assert_not_called()

    def test_unexpected_repository_stops_before_sending_and_preserves_backup(self):
        with patch.object(ops, "restic", return_value=json.dumps({"id": "b" * 64})) as call:
            with self.assertRaisesRegex(RuntimeError, "repository mismatch"):
                ops.archive("ems", self.latest, self.cfg)
            call.assert_called_once_with(self.cfg, "cat", "config")
        self.assertFalse((self.latest / "archive.json").exists())
        ops.validate_snapshot("ems", self.latest, self.meta)

    def test_failed_archive_keeps_local_restore_and_raises_alert(self):
        with patch.object(ops, "ROOT", self.base), patch.object(ops, "space"), \
                patch.object(ops, "archive_config", return_value=self.cfg), \
                patch.object(ops, "copy", side_effect=lambda src, dest: shutil.copytree(src, dest, dirs_exist_ok=True)), \
                patch.object(ops, "verify_databases") as verify:
            with self.assertRaisesRegex(RuntimeError, "missing archive receipt"):
                ops.verify("ems")
            verify.assert_called_once_with("ems", self.latest)
        statuses = self.checks(time.time() + 300, 10 * ops.GIB, self.cfg)
        self.assertTrue(statuses["restore_8d"])
        self.assertFalse(statuses["offsite_restore_8d"])

    def test_configured_backup_cannot_publish_incomplete_file_set(self):
        root = self.latest / "files"
        (root / "grants").rename(root / "other")
        with self.assertRaisesRegex(RuntimeError, "incomplete files"):
            ops.check_file_set("ems", root)

    def test_subprocess_keeps_storage_settings_separate(self):
        with patch.dict(os.environ, {"AWS_PROFILE": "app", "RESTIC_PASSWORD": "unused",
                                     "AWS_ENDPOINT_URL": "http://example.invalid"}), \
                patch.object(ops, "run") as launcher:
            ops.restic(self.cfg, "cat", "config")
        env = launcher.call_args.kwargs["env"]
        self.assertFalse({"AWS_PROFILE", "RESTIC_PASSWORD", "AWS_ENDPOINT_URL"}.intersection(env))
        self.assertEqual(env["RESTIC_REPOSITORY"], self.cfg["repository"])
        self.assertEqual(env["AWS_SECRET_ACCESS_KEY"], self.cfg["secret_key"])
        self.assertNotIn(self.cfg["secret_key"], launcher.call_args.args)

    def test_stale_data_cannot_be_made_fresh_with_retry(self):
        now = time.time() + 300
        self.assertFalse(self.checks(now, 10 * ops.GIB, self.cfg)["offsite_26h"])
        manifest = self.latest / "manifest.json"
        (self.latest / "archive.json").write_text(json.dumps(dict(repository=self.cfg["repository_id"],
            snapshot="c" * 64, manifest=ops.digest(manifest))))
        self.assertTrue(self.checks(now, 10 * ops.GIB, self.cfg)["offsite_26h"])
        for stamp in [now - 27 * 3600, now + 60]:
            os.utime(manifest, (stamp, stamp))
            statuses = self.checks(now, 10 * ops.GIB, self.cfg)
            self.assertFalse(statuses["offsite_26h"])
            self.assertFalse(statuses["backup_26h"])
            self.assertFalse(statuses["offsite_restore_8d"])

    @unittest.skipUnless(shutil.which("restic"), "requires restic on PATH")
    def test_encrypted_roundtrip_in_disposable_local_repository(self):
        # No system config, network repository, application DB or real data.
        Path(self.cfg["password_file"]).write_text(secrets.token_hex(32))
        ops.restic(self.cfg, "init")
        self.cfg["repository_id"] = json.loads(ops.restic(self.cfg, "cat", "config"))["id"]
        (self.latest / "unrelated").write_text("exclude")
        ops.archive("ems", self.latest, self.cfg)
        def verify_payload(site, latest, cfg, target):
            retrieve(site, latest, cfg, target)
            self.assertEqual(site, "ems")
            self.assertNotEqual(target, self.latest)
            self.assertEqual({p.name for p in target.iterdir()}, {"files", "ems.dump", "manifest.json"})
            self.assertEqual(ops.digest(target / "ems.dump"), self.meta["db"]["ems"])
            self.assertEqual(ops.tree(target / "files"), self.meta["files"])
        retrieve = ops.retrieve
        with patch.object(ops, "ROOT", self.base), patch.object(ops, "space"), \
                patch.object(ops, "archive_config", return_value=self.cfg), \
                patch.object(ops, "copy", side_effect=lambda src, dest: shutil.copytree(src, dest, dirs_exist_ok=True)), \
                patch.object(ops, "verify_databases") as verify, \
                patch.object(ops, "retrieve", side_effect=verify_payload) as restore:
            ops.verify("ems")
            verify.assert_called_once_with("ems", self.latest)
            restore.assert_called_once()
        # Check the next health interval, avoiding sub-millisecond filesystem rounding.
        statuses = self.checks(time.time() + 300, 10 * ops.GIB, self.cfg)
        self.assertTrue(all(statuses.values()), statuses)


if __name__ == "__main__":
    unittest.main()
