import json
from pathlib import Path
import tempfile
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


if __name__ == "__main__":
    unittest.main()
