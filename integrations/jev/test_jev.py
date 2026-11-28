import copy
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.error

from jev import Client, JevError, NoRedirect, canonical, default_config, transport, validate_request, write_private


def request():
    return {"model": "jev-1.14.0", "state": {"text": "Public test text"}, "questions": {
        "kind": {"type": "choice", "instructions": "Pick", "criteria": {"a": "First", "b": "Second"}},
        "quality": {"type": "score", "instructions": "Rate", "criteria": ["Low", "High"]},
        "yes": {"type": "noul", "instructions": "Is this public?"}}}


def response():
    return {"model": "jev-1.14.0", "answers": {
        "kind": {"type": "choice", "choice": "a", "confidence": .8, "probabilities": {"a": .9, "b": .1}},
        "quality": {"type": "score", "score": .8, "legend": {"0": "Low", "1": "High"}, "confidence": .6, "probabilities": {"0": .2, "1": .8}},
        "yes": {"type": "noul", "noul": .95}}, "usage": {"input_tokens": 120, "output_tokens": 10}}


class JevTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.calls = []
        self.client = Client(self.root / "config", self.root / "state", self.send)
        self.config = default_config()
        self.config["enabled"] = True
        self.config["projects"] = {name: {"minute": 3, "hour": 30, "day": 100} for name in ("one", "two")}
        self.save()
        write_private(self.client.config_dir / "credentials.json", {"api_key": "fake-test-only"})

    def save(self):
        write_private(self.client.config_dir / "config.json", self.config)

    def send(self, raw, key):
        self.calls.append((json.loads(raw), key))
        return response()

    def test_typed_results_and_reuse_survive_new_client(self):
        first = self.client.request("one", "stable", request())
        second = Client(self.client.config_dir, self.client.state_dir, self.send).request("one", "stable", request())
        self.assertFalse(first["reused"])
        self.assertTrue(second["reused"])
        self.assertEqual(first["response"], response())
        self.assertEqual(len(self.calls), 1)
        db = self.client.db()
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT count(*) FROM attempts").fetchone()[0], 1)
        self.assertNotIn("Public test text", " ".join(str(tuple(r)) for r in db.execute("SELECT * FROM requests")))

    def test_id_is_scoped_by_project_and_input_changes_rejected(self):
        self.client.request("one", "stable", request())
        self.client.request("two", "stable", request())
        changed = request()
        changed["state"] = "Different input"
        with self.assertRaisesRegex(JevError, "different input"):
            self.client.request("one", "stable", changed)
        self.assertEqual(len(self.calls), 2)

    def test_disabled_unregistered_and_unconfigured_never_send(self):
        self.config["enabled"] = False
        self.save()
        with self.assertRaisesRegex(JevError, "disabled"):
            self.client.request("one", "new", request())
        self.config["enabled"] = True
        self.save()
        with self.assertRaisesRegex(JevError, "Register"):
            self.client.request("other", "new", request())
        (self.client.config_dir / "credentials.json").unlink()
        with self.assertRaisesRegex(JevError, "configure"):
            self.client.request("one", "new", request())
        self.assertEqual(self.calls, [])

    def test_model_and_context_must_be_bounded_before_call(self):
        for change in ({"model": "jev-latest"}, {"state": "x" * 24000}, {"questions": {}}, {"model": "jev-1.13.0"}):
            body = request()
            body.update(change)
            with self.assertRaises(JevError):
                self.client.request("one", "new", body)
        self.assertEqual(self.calls, [])

    def test_global_budget_covers_both_projects(self):
        self.config["limits"]["minute"] = 1
        self.save()
        self.client.request("one", "first", request())
        with self.assertRaisesRegex(JevError, "global minute"):
            self.client.request("two", "second", request())
        self.assertEqual(len(self.calls), 1)

    def test_project_budget_does_not_block_another_project(self):
        self.config["projects"]["one"]["day"] = 1
        self.save()
        self.client.request("one", "first", request())
        with self.assertRaisesRegex(JevError, "one day"):
            self.client.request("one", "second", request())
        self.client.request("two", "second", request())
        self.assertEqual(len(self.calls), 2)

    def test_missing_and_zero_limits_fail_closed(self):
        for value in (0, None, -1, True):
            self.config["limits"]["day"] = value
            self.save()
            with self.assertRaisesRegex(JevError, "stopped"):
                self.client.request("one", "first", request())
        self.assertEqual(self.calls, [])

    def test_unknown_outcome_is_not_automatically_resent(self):
        def timeout(*_):
            self.calls.append("sent")
            raise TimeoutError("potentially secret transport details")
        self.client.send = timeout
        for _ in range(2):
            with self.assertRaises(JevError) as caught:
                self.client.request("one", "timeout", request())
            self.assertEqual(caught.exception.code, "outcome_unknown")
            self.assertNotIn("secret", str(caught.exception))
        self.assertEqual(len(self.calls), 1)

    def test_pending_after_crash_does_not_send(self):
        import hashlib
        body = request()
        db = self.client.db()
        db.execute("INSERT INTO requests VALUES(?,?,?,'pending',NULL,NULL,0)", ("one", "crash", hashlib.sha256(validate_request(body)).hexdigest()))
        db.close()
        with self.assertRaisesRegex(JevError, "Previous attempt"):
            self.client.request("one", "crash", body)
        self.assertEqual(self.calls, [])

    def test_invalid_output_is_saved_and_not_repurchased(self):
        invalid = response()
        invalid["answers"]["kind"]["choice"] = "absent"
        self.client.send = lambda *_: invalid
        with self.assertRaises(JevError) as caught:
            self.client.request("one", "invalid", request())
        self.assertEqual(caught.exception.code, "invalid_response")
        db = self.client.db()
        row = db.execute("SELECT status,response FROM requests").fetchone()
        db.close()
        self.assertEqual(row["status"], "invalid")
        self.assertEqual(json.loads(row["response"]), invalid)
        self.client.send = self.send
        with self.assertRaises(JevError):
            self.client.request("one", "invalid", request())
        self.assertEqual(self.calls, [])

    def test_nonfinite_provider_value_is_preserved_as_invalid(self):
        bad = response()
        bad["answers"]["yes"]["noul"] = float("nan")
        self.client.send = lambda *_: bad
        with self.assertRaises(JevError) as caught:
            self.client.request("one", "nan", request())
        self.assertEqual(caught.exception.code, "invalid_response")
        db = self.client.db()
        row = db.execute("SELECT status,response FROM requests").fetchone()
        db.close()
        self.assertEqual(row["status"], "invalid")
        self.assertIn("NaN", row["response"])

    def test_http_rejection_mapping_and_fixed_authenticated_endpoint(self):
        for status in (400, 401, 403, 404, 413, 415, 422, 429, 529, 302, 500, 503):
            with patch("jev.urllib.request.build_opener") as opener:
                def fail(req, timeout):
                    self.assertEqual(req.full_url, "https://api.typesafe.ai/v1/systemone")
                    self.assertEqual(req.get_header("Authorization"), "Bearer fake-test-only")
                    self.assertEqual(timeout, 30)
                    raise urllib.error.HTTPError(req.full_url, status, "secret response details", {}, None)
                opener.return_value.open.side_effect = fail
                with self.assertRaises(JevError) as caught:
                    transport(b"{}", "fake-test-only")
                self.assertEqual(caught.exception.status, status)
                self.assertEqual(caught.exception.code, "outcome_unknown" if status in (302, 500, 503) else "provider_rejected")
                self.assertNotIn("secret", str(caught.exception))

    def test_explicit_rejection_can_retry_and_counts_every_attempt(self):
        def reject(*_):
            raise JevError("provider_rejected", "TypeSafe HTTP 429", 429)
        self.client.send = reject
        with self.assertRaises(JevError):
            self.client.request("one", "limited", request())
        self.client.send = self.send
        self.client.request("one", "limited", request())
        self.assertEqual(self.client.status()["last_24h"][0]["attempts"], 2)

    def test_concurrent_projects_cannot_overspend_global_budget(self):
        self.config["limits"]["minute"] = 1
        self.save()
        # Initialise tables before running competing claims from independent connections.
        self.client.db().close()
        start = threading.Barrier(2)
        results = []
        def run(project):
            start.wait()
            try:
                self.client.request(project, "concurrent", request())
                results.append("ok")
            except JevError as error:
                results.append(error.code)
        threads = [threading.Thread(target=run, args=(p,)) for p in ("one", "two")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
            self.assertFalse(thread.is_alive())
        self.assertCountEqual(results, ["ok", "budget_exceeded"])
        self.assertEqual(len(self.calls), 1)

    def test_private_paths_and_status_never_show_key(self):
        self.client.request("one", "test", request())
        for path, mode in ((self.client.config_dir, 0o700), (self.client.state_dir, 0o700),
                           (self.client.config_dir / "credentials.json", 0o600), (self.client.state_dir / "receipts.sqlite3", 0o600)):
            self.assertEqual(path.stat().st_mode & 0o777, mode)
        self.assertNotIn("fake-test-only", canonical(self.client.status()))

    def test_no_redirect_can_forward_credentials(self):
        self.assertIsNone(NoRedirect().redirect_request(None, None, 302, "Redirect", {}, "https://untrusted.example"))

    def test_installer_rejects_unrelated_files_and_preserves_credentials_on_upgrade(self):
        install = Path(__file__).with_name("install.py")
        env = {**os.environ, "HOME": str(self.root / "home")}
        target = Path(env["HOME"]) / ".local/share/jev"
        target.mkdir(parents=True)
        (target / "jev.py").write_text("unrelated program")
        failed = subprocess.run([os.sys.executable, str(install)], env=env, capture_output=True)
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual((target / "jev.py").read_text(), "unrelated program")
        (target / "jev.py").unlink()
        first = subprocess.run([os.sys.executable, str(install)], env=env, capture_output=True)
        self.assertEqual(first.returncode, 0, first.stderr)
        credentials = Path(env["HOME"]) / ".config/jev/credentials.json"
        write_private(credentials, {"api_key": "existing-fake-key"})
        second = subprocess.run([os.sys.executable, str(install)], env=env, capture_output=True)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(json.loads(credentials.read_text()), {"api_key": "existing-fake-key"})

    def test_response_validation_rejects_mismatched_types_and_invalid_values(self):
        for mutate in (
            lambda r: r.update(model="jev-1.13.0"),
            lambda r: r["answers"].pop("yes"),
            lambda r: r["answers"]["yes"].update(noul=float("nan")),
            lambda r: r["answers"]["kind"].update(probabilities={"a": .1, "b": .1}),
            lambda r: r["usage"].update(input_tokens=-1),
        ):
            bad = response()
            mutate(bad)
            self.client.send = lambda *_, bad=bad: bad
            with self.assertRaises(JevError):
                self.client.request("one", str(len(self.client.status()["requests"])), request())


if __name__ == "__main__":
    unittest.main()
