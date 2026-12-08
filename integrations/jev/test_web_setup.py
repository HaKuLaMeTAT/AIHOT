import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from jev import Client, JevError, default_config, write_private


class WebSetupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.client = Client(Path(self.temp.name) / "config", Path(self.temp.name) / "state")
        self.origin = "https://news.example.com"
        config = default_config()
        config["projects"] = {"one": {"minute": 1, "hour": 2, "day": 3}}
        write_private(self.client.config_dir / "config.json", config)

    def open(self):
        session = self.client.setup_open(self.origin, 30)
        return session, urlsplit(session["url"]).fragment

    def test_link_token_is_fragment_only_and_not_persisted_in_cleartext(self):
        session, token = self.open()
        self.assertEqual(len(token), 43)
        self.assertEqual(urlsplit(session["url"]).query, "")
        self.assertEqual(urlsplit(session["url"]).path, "/_setup/jev")
        self.assertNotIn(token, (self.client.config_dir / "web-setup.json").read_text())
        self.assertNotIn(token, json.dumps(self.client.setup_status()))
        self.assertTrue(self.client.setup_status()["active"])
        self.assertFalse((self.client.config_dir / "credentials.json").exists())

    def test_save_is_single_use_and_preserves_registered_budgets(self):
        _, token = self.open()
        self.assertEqual(self.client.setup_save(token, "fake-only-test-key", self.origin), {"configured": True})
        with self.assertRaises(JevError):
            self.client.setup_save(token, "different-fake-key", self.origin)
        self.assertEqual(json.loads((self.client.config_dir / "credentials.json").read_text()), {"api_key": "fake-only-test-key"})
        self.assertEqual(self.client.config()["projects"]["one"]["day"], 3)
        self.assertTrue(self.client.config()["enabled"])
        self.assertFalse(self.client.setup_status()["active"])
        self.assertNotIn("token_hash", (self.client.config_dir / "web-setup.json").read_text())

    def test_wrong_token_and_wrong_origin_do_not_write_credentials(self):
        _, token = self.open()
        for bearer, origin in (("x" * 43, self.origin), (token, "https://other.example"), ("bad", self.origin)):
            with self.assertRaises(JevError):
                self.client.setup_save(bearer, "fake-only-test-key", origin)
        self.assertFalse((self.client.config_dir / "credentials.json").exists())
        self.assertTrue(self.client.setup_status()["active"])

    def test_expiry_and_revocation_block_save(self):
        session, token = self.open()
        with patch("jev.time.time", return_value=session["expires_at"] + 1):
            with self.assertRaises(JevError):
                self.client.setup_save(token, "fake-only-test-key", self.origin)
            self.assertFalse(self.client.setup_status()["active"])
        self.client.setup_close()
        with self.assertRaises(JevError):
            self.client.setup_save(token, "fake-only-test-key", self.origin)

    def test_existing_credentials_and_active_sessions_are_not_overwritten(self):
        _, token = self.open()
        with self.assertRaises(JevError):
            self.client.setup_open(self.origin)
        write_private(self.client.config_dir / "credentials.json", {"api_key": "existing-fake-test-key"})
        with self.assertRaises(JevError):
            self.client.setup_save(token, "different-fake-key", self.origin)
        self.client.setup_close()
        with self.assertRaises(JevError):
            self.client.setup_open(self.origin)
        self.assertEqual(json.loads((self.client.config_dir / "credentials.json").read_text())["api_key"], "existing-fake-test-key")

    def test_racing_submissions_have_exactly_one_winner(self):
        _, token = self.open()
        gate = threading.Barrier(2)
        results = []
        def save(key):
            gate.wait()
            try:
                self.client.setup_save(token, key, self.origin)
                results.append("saved")
            except JevError:
                results.append("refused")
        threads = [threading.Thread(target=save, args=(key,)) for key in ("fake-test-key-one", "fake-test-key-two")]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
            self.assertFalse(t.is_alive())
        self.assertCountEqual(results, ["saved", "refused"])

    def test_partial_failure_does_not_reopen_submission(self):
        _, token = self.open()
        def fail(path, value):
            if path.name == "credentials.json":
                raise OSError("simulated disk failure")
            write_private(path, value)
        with patch("jev.write_private", side_effect=fail):
            with self.assertRaises(OSError):
                self.client.setup_save(token, "fake-only-test-key", self.origin)
        with self.assertRaises(JevError):
            self.client.setup_save(token, "fake-only-test-key", self.origin)
        self.assertFalse(self.client.setup_status()["active"])

    def test_setup_files_are_private_and_origins_are_constrained(self):
        for origin in ("http://news.example.com", "https://u:p@news.example.com", "https://news.example.com/path", "https://news.example.com?key=x"):
            with self.assertRaises(JevError):
                self.client.setup_open(origin)
        _, token = self.open()
        self.client.setup_save(token, "fake-only-test-key", self.origin)
        for p in self.client.config_dir.iterdir():
            self.assertEqual(p.stat().st_mode & 0o777, 0o600)

    def test_invalid_key_leaves_the_window_open_and_cannot_echo_secret(self):
        _, token = self.open()
        for key in ("short", "fake secret key", "x" * 4097, "fake\nkey", "密钥secret"):
            with self.assertRaises(JevError) as error:
                self.client.setup_save(token, key, self.origin)
            self.assertNotIn(key, str(error.exception))
        self.assertTrue(self.client.setup_status()["active"])


if __name__ == "__main__":
    unittest.main()
