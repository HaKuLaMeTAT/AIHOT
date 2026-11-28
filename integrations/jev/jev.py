#!/usr/bin/env python3
"""Shared, dependency-free TypeSafe Jev client. JSON on stdin/stdout; secrets stay local."""
import argparse
import getpass
from contextlib import contextmanager
import fcntl
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import sqlite3
import sys
import tempfile
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

ENDPOINT = "https://api.typesafe.ai/v1/systemone"
VERSION = "1"
DEFAULT_MODEL = "jev-1.14.0"


class JevError(Exception):
    def __init__(self, code, message, status=None):
        super().__init__(message)
        self.code, self.status = code, status


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def require(condition, message):
    if not condition:
        raise JevError("invalid_request", message)


def number(value, lo, hi):
    return type(value) in (int, float) and math.isfinite(value) and lo <= value <= hi


def validate_request(body):
    require(isinstance(body, dict) and set(body) == {"state", "model", "questions"}, "Expected state, model and questions")
    require(isinstance(body["state"], (str, dict, list)), "state must be text, object or array")
    require(isinstance(body["model"], str) and re.fullmatch(r"jev-\d+\.\d+\.\d+", body["model"]), "Pin an explicit Jev model version")
    questions = body["questions"]
    require(isinstance(questions, dict) and 1 <= len(questions) <= 64, "Expected 1..64 questions")
    encoded = canonical(body).encode()
    require(len(encoded) <= 48000, "Local context safety limit: 48000 UTF-8 bytes per request")
    for key, question in questions.items():
        require(isinstance(key, str) and 1 <= len(key) <= 100, "Invalid question id")
        require(isinstance(question, dict) and set(question) <= {"type", "instructions", "criteria"}, "Invalid question fields")
        require(isinstance(question.get("instructions"), (str, dict, list)), "Question needs instructions")
        kind, criteria = question.get("type"), question.get("criteria")
        require(kind in ("choice", "score", "noul"), "Supported types: choice, score, noul")
        if kind == "choice":
            require(isinstance(criteria, dict) and 2 <= len(criteria) <= 255, "Choice needs 2..255 options")
        elif kind == "score":
            require(isinstance(criteria, list) and 2 <= len(criteria) <= 10, "Score needs 2..10 ordered levels")
        elif criteria is not None:
            require(isinstance(criteria, dict) and set(criteria) <= {"true", "false"}, "Invalid Noul criteria")
        require(len(canonical([body["state"], question]).encode()) <= 24000, "Local per-question context safety limit: 24000 bytes")
    return encoded


def validate_response(response, body):
    def check(ok):
        if not ok:
            raise JevError("invalid_response", "Provider response does not match the typed request")
    check(isinstance(response, dict) and response.get("model") == body["model"])
    answers = response.get("answers")
    check(isinstance(answers, dict) and set(answers) == set(body["questions"]))
    usage = response.get("usage")
    check(isinstance(usage, dict) and all(type(usage.get(k)) is int and usage[k] >= 0 for k in ("input_tokens", "output_tokens")))
    for key, question in body["questions"].items():
        answer = answers[key]
        kind = question["type"]
        check(isinstance(answer, dict) and answer.get("type") == kind)
        if kind == "noul":
            check(number(answer.get("noul"), 0, 1))
            continue
        options = set(question["criteria"]) if kind == "choice" else {str(i) for i in range(len(question["criteria"]))}
        probs = answer.get("probabilities")
        check(isinstance(probs, dict) and set(probs) == options)
        check(all(number(v, 0, 1) for v in probs.values()) and abs(sum(probs.values()) - 1) < .02)
        check(number(answer.get("confidence"), 0, 1))
        if kind == "choice":
            check(answer.get("choice") in options)
            check(probs[answer["choice"]] >= max(probs.values()) - 1e-6)
        else:
            check(number(answer.get("score"), 0, len(options) - 1))
            check(isinstance(answer.get("legend"), dict) and set(answer["legend"]) == options)
    return response


def private_dir(path):
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)


def write_private(path, value):
    private_dir(path.parent)
    temp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, prefix=".jev-", delete=False) as out:
            temp = Path(out.name)
            out.write(canonical(value) + "\n")
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
    finally:
        if temp and temp.exists():
            temp.unlink()


def default_config():
    return {"enabled": False, "model": DEFAULT_MODEL,
            "limits": {"minute": 6, "hour": 100, "day": 500}, "projects": {}}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # Never forward credentials to a redirect destination.


def transport(encoded, key):
    request = urllib.request.Request(ENDPOINT, data=encoded, headers={
        "Authorization": "Bearer " + key, "Content-Type": "application/json", "User-Agent": "jev-shared/" + VERSION})
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as response:
            raw = response.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                raise JevError("invalid_response", "Provider response exceeded the local size limit")
            return json.loads(raw)
    except urllib.error.HTTPError as error:
        raise JevError("provider_rejected" if error.code in (400, 401, 403, 404, 413, 415, 422, 429, 529) else "outcome_unknown",
                       "TypeSafe HTTP " + str(error.code), error.code) from None


class Client:
    def __init__(self, config_dir=None, state_dir=None, send=None):
        self.config_dir = Path(config_dir or os.environ.get("JEV_CONFIG_DIR") or Path.home() / ".config/jev")
        self.state_dir = Path(state_dir or os.environ.get("JEV_STATE_DIR") or Path.home() / ".local/state/jev")
        self.send = send or transport

    def config(self):
        path = self.config_dir / "config.json"
        return json.loads(path.read_text()) if path.exists() else default_config()

    @contextmanager
    def config_lock(self):
        private_dir(self.config_dir)
        fd = os.open(self.config_dir / ".config.lock", os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(fd, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def setup_status(self):
        path = self.config_dir / "web-setup.json"
        session = json.loads(path.read_text()) if path.exists() else {}
        active = session.get("status") == "open" and session.get("expires_at", 0) > time.time()
        return {"active": active, "expires_at": session.get("expires_at") if active else None,
                "origin": session.get("origin") if active else None}

    def setup_open(self, origin, minutes=30):
        parsed = urlsplit(origin)
        require(parsed.scheme == "https" and bool(parsed.hostname) and not parsed.username and not parsed.password
                and parsed.path in ("", "/") and not parsed.query and not parsed.fragment, "Expected an HTTPS origin without a path")
        require(type(minutes) is int and 1 <= minutes <= 60, "Setup lifetime must be 1..60 minutes")
        origin = parsed.scheme + "://" + parsed.netloc.lower()
        with self.config_lock():
            require(not (self.config_dir / "credentials.json").exists(), "Credentials already exist; web setup cannot overwrite them")
            require(not self.setup_status()["active"], "An unexpired setup session already exists")
            token = secrets.token_urlsafe(32)
            expires = time.time() + minutes * 60
            write_private(self.config_dir / "web-setup.json", {"status": "open", "token_hash": hashlib.sha256(token.encode()).hexdigest(),
                          "expires_at": expires, "origin": origin})
            return {"url": origin + "/_setup/jev#" + token, "expires_at": expires}

    def setup_close(self):
        with self.config_lock():
            path = self.config_dir / "web-setup.json"
            if path.exists():
                write_private(path, {"status": "closed"})
        return {"closed": True}

    def setup_save(self, token, key, origin):
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            raise JevError("setup_unavailable", "Setup link is invalid or expired")
        require(isinstance(key, str) and 8 <= len(key) <= 4096 and all(33 <= ord(c) <= 126 for c in key), "Invalid API key format")
        with self.config_lock():
            path = self.config_dir / "web-setup.json"
            session = json.loads(path.read_text()) if path.exists() else {}
            if (session.get("status") != "open" or session.get("expires_at", 0) <= time.time()
                    or session.get("origin") != origin
                    or not hmac.compare_digest(session.get("token_hash", ""), hashlib.sha256(token.encode()).hexdigest())):
                raise JevError("setup_unavailable", "Setup link is invalid or expired")
            if (self.config_dir / "credentials.json").exists():
                raise JevError("setup_unavailable", "Web setup cannot overwrite existing credentials")
            # Consume before writing any credential. A crash can close the window, never reopen it.
            write_private(path, {"status": "consuming"})
            write_private(self.config_dir / "credentials.json", {"api_key": key})
            config = self.config()
            config["enabled"] = True
            write_private(self.config_dir / "config.json", config)
            write_private(path, {"status": "complete", "completed_at": time.time()})
        return {"configured": True}

    def db(self):
        private_dir(self.state_dir)
        db = sqlite3.connect(self.state_dir / "receipts.sqlite3", timeout=10, isolation_level=None)
        os.chmod(self.state_dir / "receipts.sqlite3", 0o600)
        db.row_factory = sqlite3.Row
        db.executescript("""
          CREATE TABLE IF NOT EXISTS requests (
            project TEXT NOT NULL, request_id TEXT NOT NULL, body_hash TEXT NOT NULL,
            status TEXT NOT NULL, response TEXT, error TEXT, updated REAL NOT NULL,
            PRIMARY KEY(project, request_id));
          CREATE TABLE IF NOT EXISTS attempts (
            project TEXT NOT NULL, request_id TEXT NOT NULL, started REAL NOT NULL);
          CREATE INDEX IF NOT EXISTS attempts_started ON attempts(started);
        """)
        return db

    def request(self, project, request_id, body):
        require(bool(re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", project)), "Invalid project name")
        require(isinstance(request_id, str) and 1 <= len(request_id) <= 512, "A stable request id is required")
        encoded = validate_request(body)
        fingerprint = hashlib.sha256(encoded).hexdigest()
        config = self.config()
        if not config.get("enabled"):
            raise JevError("disabled", "Global Jev calls are disabled")
        limits = config.get("projects", {}).get(project)
        if not limits:
            raise JevError("not_configured", "Register this project with jev register")
        if config.get("model") != body["model"]:
            raise JevError("model_mismatch", "Request model differs from the global pinned model")
        key_file = self.config_dir / "credentials.json"
        if not key_file.exists():
            raise JevError("not_configured", "Run jev configure locally to store the API key")
        key = json.loads(key_file.read_text()).get("api_key")
        if not isinstance(key, str) or not key.strip():
            raise JevError("not_configured", "No TypeSafe API key configured")
        db = self.db()
        try:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM requests WHERE project=? AND request_id=?", (project, request_id)).fetchone()
            if row:
                if row["body_hash"] != fingerprint:
                    raise JevError("id_conflict", "This request id already belongs to different input")
                if row["status"] == "received":
                    db.execute("COMMIT")
                    return {"response": validate_response(json.loads(row["response"]), body), "reused": True}
                if row["status"] in ("pending", "unknown", "invalid"):
                    raise JevError("outcome_unknown", "Previous attempt requires inspection; automatic paid retry blocked")
            now = time.time()
            for owner, budget in ((None, config.get("limits", {})), (project, limits)):
                for window, seconds in (("minute", 60), ("hour", 3600), ("day", 86400)):
                    limit = budget.get(window)
                    if type(limit) is not int or limit <= 0:
                        raise JevError("budget_exceeded", "Missing or stopped " + window + " budget")
                    count = db.execute("SELECT count(*) FROM attempts WHERE started>? AND (? IS NULL OR project=?)", (now - seconds, owner, owner)).fetchone()[0]
                    if count >= limit:
                        raise JevError("budget_exceeded", (owner or "global") + " " + window + " budget exhausted")
            db.execute("INSERT INTO requests VALUES(?,?,?,'pending',NULL,NULL,?) ON CONFLICT(project,request_id) DO UPDATE SET status='pending',error=NULL,updated=excluded.updated", (project, request_id, fingerprint, now))
            db.execute("INSERT INTO attempts VALUES(?,?,?)", (project, request_id, now))
            db.execute("COMMIT")
            try:
                response = self.send(encoded, key)
                # Persist the raw reply before validation, even when its typed contents are unusable.
                raw_response = json.dumps(response, ensure_ascii=False, separators=(",", ":"), allow_nan=True)
                db.execute("UPDATE requests SET response=?,updated=? WHERE project=? AND request_id=?", (raw_response, time.time(), project, request_id))
                validate_response(response, body)
            except Exception as error:
                rejected = isinstance(error, JevError) and error.code == "provider_rejected"
                invalid = isinstance(error, JevError) and error.code == "invalid_response"
                status = "rejected" if rejected else "invalid" if invalid else "unknown"
                db.execute("UPDATE requests SET status=?,error=?,updated=? WHERE project=? AND request_id=?", (status, error.code if isinstance(error, JevError) else "transport_error", time.time(), project, request_id))
                if isinstance(error, JevError):
                    raise
                raise JevError("outcome_unknown", "Request may have reached TypeSafe; automatic retry blocked") from None
            db.execute("UPDATE requests SET status='received',updated=? WHERE project=? AND request_id=?", (time.time(), project, request_id))
            return {"response": response, "reused": False}
        finally:
            db.close()

    def status(self):
        config = self.config()
        db = self.db()
        try:
            rows = [dict(row) for row in db.execute("SELECT project,status,count(*) AS count FROM requests GROUP BY project,status")]
            counts = [dict(row) for row in db.execute("SELECT project,count(*) AS attempts FROM attempts WHERE started>? GROUP BY project", (time.time() - 86400,))]
            return {"version": VERSION, "configured": (self.config_dir / "credentials.json").exists(), "config": config,
                    "requests": rows, "last_24h": counts}
        finally:
            db.close()


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("configure", help="Store the TypeSafe API key using hidden terminal input; enable calls")
    commands.add_parser("status", help="Show configuration and usage, never secrets or article text")
    setup = commands.add_parser("setup-open", help="Issue a short-lived, single-use web setup link; refuses existing credentials")
    setup.add_argument("--origin", required=True)
    setup.add_argument("--minutes", type=int, default=30)
    commands.add_parser("setup-status", help="Read safe web setup state, without its access token")
    commands.add_parser("setup-close", help="Revoke an outstanding web setup link")
    commands.add_parser("setup-save", help="Internal: accept token, api_key and origin through JSON stdin")
    for name in ("enable", "disable"):
        commands.add_parser(name)
    register = commands.add_parser("register", help="Register a project and its rolling call limits")
    register.add_argument("project")
    register.add_argument("--minute", type=int, default=3)
    register.add_argument("--hour", type=int, default=30)
    register.add_argument("--day", type=int, default=100)
    request = commands.add_parser("request", help="Read a native TypeSafe request as JSON from stdin")
    request.add_argument("--project", required=True)
    request.add_argument("--id", required=True, help="Stable business request identity, reused after failures")
    args = parser.parse_args()
    client = Client()
    try:
        config = client.config()
        if args.command == "configure":
            require(sys.stdin.isatty(), "configure requires an interactive terminal")
            key = getpass.getpass("TypeSafe API key (hidden): ").strip()
            require(bool(key) and not any(c.isspace() for c in key), "API key must be nonempty without whitespace")
            with client.config_lock():
                config = client.config()
                write_private(client.config_dir / "credentials.json", {"api_key": key})
                config["enabled"] = True
                write_private(client.config_dir / "config.json", config)
            result = {"configured": True, "enabled": True}
        elif args.command in ("enable", "disable", "register"):
            with client.config_lock():
                config = client.config()
                if args.command == "register":
                    require(bool(re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", args.project)), "Invalid project name")
                    limits = {"minute": args.minute, "hour": args.hour, "day": args.day}
                    require(all(v > 0 for v in limits.values()), "Project limits must be positive")
                    config["projects"][args.project] = limits
                else:
                    config["enabled"] = args.command == "enable"
                write_private(client.config_dir / "config.json", config)
            result = {"config": config}
        elif args.command == "status":
            result = client.status()
        elif args.command == "setup-open":
            result = client.setup_open(args.origin, args.minutes)
        elif args.command == "setup-status":
            result = client.setup_status()
        elif args.command == "setup-close":
            result = client.setup_close()
        elif args.command == "setup-save":
            raw = sys.stdin.buffer.read(8193)
            require(len(raw) <= 8192, "Setup input exceeded size limit")
            data = json.loads(raw)
            result = client.setup_save(data.get("token"), data.get("api_key"), data.get("origin"))
        else:
            raw = sys.stdin.buffer.read(48001)
            require(len(raw) <= 48000, "Request exceeded local size limit")
            result = client.request(args.project, args.id, json.loads(raw))
        print(canonical({"ok": True, **result}))
        return 0
    except Exception as error:
        # Never echo a key, provider error body or input content into a project log.
        print(canonical({"ok": False, "error": {"code": error.code if isinstance(error, JevError) else "local_error",
              "message": str(error) if isinstance(error, JevError) else "Invalid local input, configuration or storage",
              "status": error.status if isinstance(error, JevError) else None}}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
