#!/usr/bin/env python3
"""Checks for ask-web: who may connect, which files can be read, and what a search shows."""
import importlib.machinery
import importlib.util
import json
import os
import re
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import subprocess
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from unittest.mock import patch

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from documents import Documents
from sessions import Sessions, load_ask, readable, title_of

FAKE_ASK = '''
import json, os, sys
if sys.argv[1] == "env":
    print(os.environ.get("ASK_SOURCES", "-"), os.environ.get("ASK_REMOTE", "-"), sys.argv[2:])
    sys.exit(5)
elif sys.argv[1] == "refresh-env":
    print(os.environ.get("ASK_REFRESH_STATE", "-"))
elif sys.argv[1] == "sessions-status-env":
    print(os.environ.get("ASK_SESSIONS_STATUS_FILE", "-"))
elif sys.argv[1] == "msg":
    print(json.dumps({"conversation": {"name": "Example"}, "messages": [{"ref": sys.argv[2], "text": "hi"}]}))
elif "--status" in sys.argv and "--sessions" in sys.argv:
    print(json.dumps({"results": [{"source": "sessions", "search_status": "error",
        "error": "private diagnostic", "last_sync": {"private-origin": None},
        "machines": [{"id": "public-fixture", "update_status": "ok", "private": "ignored"}]}]}))
    sys.exit(1)
elif "--status" in sys.argv:
    print(json.dumps({"results": [{"source": "knowledge", "text_status": "ok", "metadata": "ok",
        "last_index_success": "2026-01-31T12:00:00Z", "backend": "internal",
        "repositories": [{"id": "fixture", "status": "pending", "sync_status": "ok",
                          "synced_revision": "a" * 40, "indexed_revision": "b" * 40, "secret": "ignored"}],
        "index_refresh": {"status": "running", "at": "2026-01-31T12:05:00Z", "secret": "ignored"}}]}))
elif "broken" in sys.argv[-1]:
    sys.exit(2)
else:
    print(json.dumps({"warnings": [], "args": sys.argv[1:], "results": [{"hits": [
        {"path": %r, "title": "Doc", "snippets": [{"text": sys.argv[-1]}]},
        {"path": "/etc/passwd", "title": "", "snippets": []}] if "--comms" not in sys.argv else []}]}))
class SessionsConnectionError(Exception): pass
def recoll_fields_in(term): return ":" in term
'''


def load_server():
    loader = importlib.machinery.SourceFileLoader("ask_web", str(HERE / "ask-web"))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("ask_web", loader))
    loader.exec_module(module)
    return module


class ServerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ask-web-test-")
        self.addCleanup(temp.cleanup)
        home = Path(temp.name)
        self.doc = home / "docs" / "note.md"
        self.doc.parent.mkdir()
        self.doc.write_text("# Note\n", encoding="utf-8")
        fake = home / "ask"
        # The guard keeps the fake importable, as the real script is.
        head, tail = (FAKE_ASK % str(self.doc)).split("class ", 1)
        body = "\n".join("    " + line for line in head.strip().splitlines())
        fake.write_text(f"class {tail}\nif __name__ == '__main__':\n{body}\n")
        self.web = load_server()
        self.web.STATE = home / "state"
        app = self.web.App({**self.web.DEFAULTS, "listen": [], "ask": str(fake), "roots": [str(self.doc.parent)]})
        self.server = self.web.Server(("127.0.0.1", 0), self.web.Handler)
        self.server.app = app
        self.host = f"127.0.0.1:{self.server.server_port}"
        app.hosts = {self.host}
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.cookie = ""

    def call(self, path, data=None, **headers):
        if self.cookie:
            headers.setdefault("Cookie", self.cookie)
        try:
            with urlopen(Request(f"http://{self.host}{path}", data=data, headers=headers), timeout=10) as reply:
                return reply.status, reply.read(), reply.headers
        except HTTPError as error:
            with error:
                return error.code, error.read(), error.headers

    def pair(self):
        status, _, headers = self.call("/pair", json.dumps({"code": self.web.new_pair_code()}).encode())
        self.assertEqual(status, 200)
        self.cookie = headers["Set-Cookie"].split(";")[0]

    def api(self, name, **params):
        status, body, _ = self.call(f"/api/{name}?{urlencode(params)}")
        return status, json.loads(body)

    def test_query_suggestion_passes_through_only_on_a_complete_miss(self):
        self.pair()
        ask = self.server.app.search
        suggestion = {"query": "Widget cache", "kind": "remove_framing"}
        item = {"source": "knowledge", "hits": [], "query_suggestion": suggestion}
        payload = {"status": "ok", "results": [item]}
        ask.ask = lambda *args: payload
        query = {"src": "docs", "q": "מידע על Widget cache", "intent": "docs"}
        self.assertEqual(self.api("search", **query), (200, {
            "hits": [], "stale": False, "query_suggestion": suggestion,
        }))
        for filters in [{"since": "2026-01-01"}, {"mode": "original"}]:
            self.assertNotIn("query_suggestion", self.api("search", **query, **filters)[1])
        for fields in [{"warnings": ["old"]}, {"output_truncated": True}, {"status": "partial"}]:
            with self.subTest(fields=fields):
                ask.ask = lambda *args: {**payload, **fields}
                self.assertNotIn("query_suggestion", self.api("search", **query)[1])
        technical = {**query, "src": "technical", "intent": "troubleshoot"}
        ask.ask = lambda *args: {**payload, "results": [item, {"source": "sessions", "hits": []}]}
        self.assertEqual(self.api("search", **technical)[1]["parts"]["docs"]["query_suggestion"], suggestion)
        ask.ask = lambda *args: {**payload, "results": [item, {"source": "sessions", "error": "failed"}]}
        self.assertNotIn("query_suggestion", self.api("search", **technical)[1]["parts"]["docs"])

    def test_aliases_are_evidenced_by_visible_expanded_hits(self):
        self.pair()
        ask = self.server.app.search
        ask.sessions.ask.part_re = lambda words: re.compile(r"\b" + re.escape(words[0]) + r"\b")
        hit = {"path": str(self.doc), "title": "Widget cache"}
        additions = [{"term": "מטמון", "alternatives": ["cache", "unseen"]}]
        item = {"hits": [hit, {**hit, "path": "/not-allowed/docs/note.md", "language_expanded": True}],
                "language": {"status": "expanded", "additions": additions}}
        ask.ask = lambda *args: {"results": [item]}
        query = {"src": "docs", "q": "Widget מטמון"}
        self.assertEqual(self.api("search", **query)[1]["language"]["additions"], [])
        item["hits"] = [{**hit, "language_expanded": True}]
        self.assertEqual(self.api("search", **query)[1]["language"]["additions"],
                         [{"term": "מטמון", "alternatives": ["cache"]}])

    def test_only_paired_devices_can_search(self):
        for name in ("search", "doc", "session", "message", "knowledge-status", "sessions-status", "anything"):
            self.assertEqual(self.api(name, q="x")[0], 401, name)
        self.pair()
        self.assertEqual(self.api("search", src="docs", q="x")[0], 200)
        good = self.cookie
        for bad in (good[:-1] + ("0" if good[-1] != "0" else "1"), "ask_web=", "ask_web=9999999999.x.", "ask_web=.",
                    good.replace("=", "=9", 1)):
            self.cookie = bad
            self.assertEqual(self.api("search", src="docs", q="x")[0], 401, bad)

    def test_compact_explanations_follow_cli_contract_even_with_an_old_backend(self):
        self.pair()
        search = self.server.app.search
        engine = load_ask(self.web.DEFAULTS["ask"])
        twin = self.doc.parent / "other" / self.doc.name
        twin.parent.mkdir()
        twin.write_text("# Note", encoding="utf-8")
        common = {"title": "שחזור Widget", "kind": "entity", "effective_lifecycle": "current",
                  "snippets": [{"text": "Widget מופיע בגוף."}]}
        records = [
            {**common, "path": str(self.doc), "kbdescription": "תיאור לסוכן"},
            {**common, "path": str(twin), "kbdescription": "שחזור widget."},
            {**common, "path": "/outside/note.md", "kbdescription": "must not appear"},
        ]
        search.ask = lambda *args: {"results": [{"hits": records}]}
        for intent in ("", "facts"):
            status, reply = self.api("search", src="docs", q="widget", intent=intent)
            self.assertEqual(status, 200)
            hits = reply["hits"]
            self.assertEqual(len(hits), 2)
            self.assertNotEqual(hits[0]["path"], hits[1]["path"])
            self.assertEqual([hit["explanation"] for hit in hits],
                             [engine.knowledge_explanation(record, intent) for record in records[:2]])
            for hit in hits:
                self.assertEqual(self.api("doc", path=hit["path"])[0], 200)
        records[1]["snippets"] = [{"text": "שחזור Widget"}]
        self.assertNotIn("explanation", self.api("search", src="docs", q="widget")[1]["hits"][1])

    def test_pair_code_expires_and_is_required(self):
        code = self.web.new_pair_code()
        for body in (b"", b"[]", b'{"code": ""}', b'{"code": "wrong"}'):
            self.assertEqual(self.call("/pair", body)[0], 403, body)
        path = self.web.STATE / "pair.json"
        path.write_text(json.dumps({**json.loads(path.read_text()), "expires": 1}))
        self.assertEqual(self.call("/pair", json.dumps({"code": code}).encode())[0], 403)

    def test_private_files_are_private(self):
        self.pair()
        for name in ("key", "pair.json"):
            self.assertEqual((self.web.STATE / name).stat().st_mode & 0o077, 0, name)

    def test_other_host_names_are_refused(self):
        self.pair()
        self.assertEqual(self.call("/api/search?src=docs&q=x", Host="evil.example")[0], 421)
        self.assertEqual(self.call("/pair", b"{}", Host="evil.example")[0], 421)

    def test_cli_needs_a_known_token(self):
        import hashlib
        tokens = {"open": "t-open", "narrow": "t-narrow"}
        self.server.app.clients = self.web.Clients([
            {"name": "open", "sha256": hashlib.sha256(b"t-open").hexdigest()},
            {"name": "narrow", "sha256": hashlib.sha256(b"t-narrow").hexdigest(), "sources": ["knowledge", "bogus"]}])

        def cli(argv, token=None, **headers):
            if token:
                headers["Authorization"] = f"Bearer {token}"
            body = argv if isinstance(argv, bytes) else json.dumps({"argv": argv}).encode()
            status, reply, _ = self.call("/api/cli", body, **headers)
            return status, json.loads(reply)

        os.environ["ASK_REMOTE"] = "http://loop.example"
        self.addCleanup(os.environ.pop, "ASK_REMOTE", None)
        self.assertEqual(cli(["env"], tokens["open"]),
                         (200, {"stdout": "- - []\n", "stderr": "", "code": 5}))
        self.assertEqual(cli(["env", "--", "a b"], tokens["narrow"])[1]["stdout"], "knowledge - ['--', 'a b']\n")
        self.assertEqual(cli(["refresh-env"], tokens["narrow"])[1]["stdout"], "-\n")
        os.environ["ASK_REFRESH_STATE"] = "/fixture/refresh"
        self.addCleanup(os.environ.pop, "ASK_REFRESH_STATE", None)
        self.assertEqual(cli(["refresh-env"], tokens["narrow"])[1]["stdout"], "/fixture/refresh\n")
        with patch.dict(os.environ, {"ASK_SESSIONS_STATUS_FILE": "/fixture/status.json"}):
            self.assertEqual(cli(["sessions-status-env"], tokens["narrow"])[1]["stdout"], "-\n")
            self.assertEqual(cli(["sessions-status-env"], tokens["open"])[1]["stdout"], "/fixture/status.json\n")
        for token in (None, "t-wrong", "t-open "[:-2]):
            self.assertEqual(cli(["env"], token)[0], 401, token)
        self.assertEqual(cli(["env"], Authorization="Basic t-open")[0], 401)
        for argv in (b"", b"[]", b'{"argv": "env"}', json.dumps({"argv": ["a\0"]}).encode(),
                     json.dumps({"argv": ["x"] * 65}).encode()):
            self.assertEqual(cli(argv, tokens["open"])[0], 400, argv)
        self.pair()
        self.assertEqual(cli(["env"])[0], 401)
        self.assertEqual(cli(["env"], tokens["open"], Host="evil.example")[0], 421)

    def test_cloudflare_sign_in(self):
        try:
            import jwt
            from cryptography.hazmat.primitives.asymmetric import rsa
        except ImportError:
            self.skipTest("PyJWT and cryptography are not installed")
        key, stranger = (rsa.generate_private_key(public_exponent=65537, key_size=2048) for _ in range(2))
        access = self.web.Access({"host": "ask.example.com", "team": "team", "aud": "page", "emails": ["Me@example.com"]})
        public = {**json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key())), "kid": "k1", "use": "sig"}
        access.keys.fetch_data = lambda: {"keys": [public]}
        self.server.app.access = access
        good = {"email": "me@example.com", "aud": ["page"], "iss": "https://team.cloudflareaccess.com",
                "exp": time.time() + 60}

        def status(claims, key=key, kid="k1", **kind):
            token = claims if isinstance(claims, str) else jwt.encode(claims, key, headers={"kid": kid}, **kind)
            return self.call("/api/search?src=docs&q=x", **{"Cf-Access-Jwt-Assertion": token})[0]

        self.assertEqual(status(good, algorithm="RS256"), 200)
        for name, change in (("another person", {"email": "you@example.com"}), ("no email", {"email": ""}),
                             ("another page", {"aud": ["other"]}), ("another team", {"iss": "https://x.cloudflareaccess.com"}),
                             ("expired", {"exp": time.time() - 60})):
            self.assertEqual(status({**good, **change}, algorithm="RS256"), 401, name)
        self.assertEqual(status({k: v for k, v in good.items() if k != "exp"}, algorithm="RS256"), 401, "never expires")
        self.assertEqual(status(good, stranger, algorithm="RS256"), 401, "signed by someone else")
        self.assertEqual(status(good, kid="k2", algorithm="RS256"), 401, "unknown key")
        self.assertEqual(status(good, None, algorithm="none"), 401, "not signed")
        self.assertEqual(status(good, "x" * 32, algorithm="HS256"), 401, "another algorithm")
        for junk in ("junk", "a.b.c", "..", "\xe9.\xe9.\xe9"):
            self.assertEqual(status(junk), 401, junk)

    def test_static_files_stay_inside_their_folder(self):
        self.assertEqual(self.call("/")[0], 200)
        self.assertEqual(self.call("/app.js")[0], 200)
        for path in ("/../ask-web", "/vendor/../../ask-web", "//etc/passwd"):
            self.assertEqual(self.call(path)[0], 404, path)

    def test_search_and_read(self):
        self.pair()
        status, found = self.api("search", src="docs", q='"two words"', since="2026-01-31")
        self.assertEqual([h["path"] for h in found["hits"]], [str(self.doc)], "files outside the roots are dropped")
        self.assertTrue(found["hits"][0]["text"].startswith('"two words" date:2026-01-31/ mime:'))
        self.assertEqual(self.api("search", src="comms", q="--help")[1]["hits"], [])
        self.assertEqual(self.api("search", src="docs", q="x", n="junk", since="junk")[1]["hits"], [])
        self.assertEqual(self.api("search", src="diary", q="broken"), (502, {"error": "failed"}))
        self.assertEqual(self.api("doc", path=str(self.doc))[1]["kind"], "markdown")
        self.assertEqual(self.api("doc", path="/etc/passwd")[0], 404)
        self.assertEqual(self.api("message", ref="abcd1234")[1]["messages"][0]["ref"], "abcd1234")
        self.assertEqual(self.api("message", ref="--help")[0], 404)

    def test_intents_are_fixed_and_preserve_scope(self):
        self.pair()
        search = self.server.app.search
        original = search.ask
        calls = []

        def capture(*args):
            calls.append(args)
            return original(*args)

        search.ask = capture
        for intent, flags in self.web.KNOWLEDGE_INTENTS.items():
            with self.subTest(intent=intent):
                status, _ = self.api("search", src="docs", q="--diary fixture", intent=intent, since="2026-01-31")
                self.assertEqual(status, 200)
                self.assertEqual(calls[-1][:2 + len(flags)], ("--json", "--knowledge", *flags))
                self.assertEqual(calls[-1][-2:], ("--", "(--diary fixture) date:2026-01-31/"))
        count = len(calls)
        for src, intent in (("diary", "history"), ("comms", "troubleshoot"), ("sessions", "code"),
                            ("docs", "--comms"), ("technical", ""), ("technical", "code")):
            self.assertEqual(self.api("search", src=src, q="fixture", intent=intent), (400, {"error": "unsupported"}))
        self.assertEqual(len(calls), count)
        search.sessions.search = lambda term, since, limit: [{"id": "fixture-session"}]
        self.assertEqual(self.api("search", src="sessions", q="fixture", intent="sessions")[1],
                         {"hits": [{"id": "fixture-session"}]})

    def test_troubleshooting_can_return_knowledge_when_sessions_fail(self):
        self.pair()
        search = self.server.app.search
        calls = []

        def partial(*args):
            calls.append(args)
            return {"results": [
                {"source": "knowledge", "hits": [{"path": str(self.doc), "title": "", "kbtitle": "Fixture",
                    "group": "history", "effective_lifecycle": "history", "kind": "decision",
                    "decision_status": "superseded", "decided_on": "2026-01-31", "snippets": []}]},
                *([{"source": "sessions", "error": "offline"}] if "knowledge,sessions" in args else []),
            ]}

        search.ask = partial
        status, response = self.api("search", src="technical", q="fixture", intent="troubleshoot")
        self.assertEqual(status, 200)
        self.assertEqual(len(calls), 1)
        self.assertIn("knowledge,sessions", calls[0])
        parts = response["parts"]
        self.assertEqual(parts["sessions"], {"error": "unreachable"})
        hit = parts["docs"]["hits"][0]
        self.assertEqual((hit["title"], hit["effective_lifecycle"], hit["decided_on"]),
                         ("Fixture", "history", "2026-01-31"))
        _, response = self.api("search", src="technical", q="kind:runbook fixture", intent="troubleshoot")
        self.assertIn("knowledge", calls[-1])
        self.assertEqual(response["parts"]["sessions"], {"error": "knowledge_query"})

    def test_freshness_is_knowledge_only_and_drops_internal_fields(self):
        self.pair()
        status, result = self.api("knowledge-status", src="diary", q="fixture", argv="--comms")
        self.assertEqual(status, 200)
        self.assertEqual(result["last_index_success"], "2026-01-31T12:00:00Z")
        self.assertEqual(result["repositories"][0]["status"], "pending")
        self.assertNotIn("backend", result)
        self.assertNotIn("secret", result["repositories"][0])
        self.assertNotIn("secret", result["index_refresh"])
        self.server.app.search.ask = lambda *args: {"results": [{"source": "knowledge", "text_status": "ok"}]}
        self.assertEqual(self.api("knowledge-status")[1]["repositories"], [])

    def test_sessions_search_error_preserves_update_observation_for_paired_device(self):
        self.pair()
        status, result = self.api("sessions-status", src="diary", argv="--comms")
        self.assertEqual(status, 200)
        self.assertEqual(result["search_status"], "error")
        self.assertEqual(result["machines"][0]["update_status"], "ok")
        self.assertNotIn("private", json.dumps(result))
        self.assertNotIn("last_sync", result)

    def test_remote_status_uses_token_source_scope(self):
        import hashlib
        token = "fixture-client"
        key = hashlib.sha256(token.encode()).hexdigest()
        ask_path = HERE.parent / "ask" / "ask"
        self.server.app.search.ask_path = str(ask_path)
        home = self.doc.parent.parent
        token_file = home / "token"
        token_file.write_text(token)
        receipt = home / "receipt.json"
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        receipt.write_text(json.dumps({"schema": 1, "sources": {
            "public-fixture": {"outcome": "ok", "last_checked_at": stamp, "last_success_at": stamp},
        }}))
        server_env = {"HOME": str(home), "PATH": os.defpath, "SESSIONS_DB_URL": (home / "absent.db").as_uri(),
                      "ASK_SESSIONS_STATUS_FILE": str(receipt), "ASK_SESSIONS_STATUS_SOURCES": "public-fixture"}
        remote_env = {**server_env, "ASK_REMOTE": f"http://{self.host}", "ASK_REMOTE_TOKEN_FILE": str(token_file)}
        with patch.dict(os.environ, server_env, clear=True):
            for scope, code in ((["sessions"], 1), (["knowledge"], 2)):
                self.server.app.clients = self.web.Clients([{"name": "fixture", "sha256": key, "sources": scope}])
                done = subprocess.run([sys.executable, "-B", ask_path, "--status", "--sessions", "--json"],
                                      env=remote_env, capture_output=True, text=True, timeout=10)
                self.assertEqual(done.returncode, code, done.stderr)
                if code == 1:
                    row = json.loads(done.stdout)["results"][0]
                    self.assertEqual(row["search_status"], "error")
                    self.assertEqual(row["machines"][0]["update_status"], "ok")
                else:
                    self.assertEqual(done.stdout, "")
                    self.assertNotIn("public-fixture", done.stderr)

    def test_combined_search_distinguishes_permission_from_no_matches(self):
        self.pair()
        search = self.server.app.search
        search.ask = lambda *args: {"results": [
            {"source": "knowledge", "hits": []},
            {"source": "sessions", "error": "private diagnostic", "error_code": "PERMISSION_DENIED"},
        ]}
        status, result = self.api("search", src="technical", q="fixture", intent="troubleshoot")
        self.assertEqual(status, 200)
        self.assertEqual(result["parts"], {"docs": {"hits": [], "stale": False}, "sessions": {"error": "denied"}})

    def test_knowledge_metadata_warning_does_not_claim_update_lag(self):
        self.pair()
        search = self.server.app.search
        search.ask = lambda *args: {
            "results": [{"source": "knowledge", "hits": []}],
            "warning_details": [{"source": "knowledge", "code": "METADATA_UNAVAILABLE"}],
        }
        for src, intent in (("docs", ""), ("technical", "troubleshoot")):
            status, result = self.api("search", src=src, q="fixture", intent=intent)
            self.assertEqual(status, 200)
            reply = result["parts"]["docs"] if src == "technical" else result
            self.assertTrue(reply["metadata_unavailable"])
            self.assertFalse(reply["stale"])

    def test_typed_terms(self):
        for typed, meant in (('  a   b ', 'a b'), ('"a b"', '"a b"'), ('"a b', 'a b'), ('מע"מ', 'מע"מ'),
                             ('"מע"מ', 'מע"מ'), ('"מע"מ"', '"מע"מ"'), ('"', ''), ('?!', '')):
            self.assertEqual(self.web.clean_term(typed), meant, typed)


class DocumentsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ask-web-docs-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "Projects"
        for name in ("repo/wiki/page.md", "repo/.env", "repo/.git/config", "repo/deploy.pem", "copy/wiki/page.md",
                     "copy/wiki/new.md"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("text")
        (self.root / "copy/.git").write_text(f"gitdir: {self.root}/repo/.git/worktrees/copy\n")
        (self.root.parent / "outside.md").write_text("text")
        (self.root / "link.md").symlink_to(self.root.parent / "outside.md")
        self.documents = Documents([str(self.root)], {str(self.root / "repo"): "my vault"})

    def test_only_ordinary_files_inside_the_roots(self):
        page = self.root / "repo/wiki/page.md"
        self.assertEqual(self.documents.locate(str(page)), page)
        for name in ("repo/.env", "repo/.git/config", "repo/deploy.pem", "repo", "missing.md", "../outside.md", "link.md"):
            self.assertIsNone(self.documents.locate(str(self.root / name)), name)
        self.assertIsNone(self.documents.locate("bad\0path"))

    def test_worktree_hit_opens_the_indexed_copy(self):
        copy = self.root / "copy/wiki/page.md"
        copy.write_text("branch version")
        self.assertEqual(self.documents.locate(str(copy)), copy)
        self.assertEqual(self.documents.read(str(copy))["text"], "branch version")
        self.assertEqual(self.documents.locate(str(self.root / "copy/wiki/new.md")), self.root / "copy/wiki/new.md")

    def test_obsidian_link(self):
        read = self.documents.read(str(self.root / "repo/wiki/page.md"))
        self.assertEqual(read["obsidian"], "obsidian://open?vault=my%20vault&file=wiki%2Fpage")


class SessionsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ask-web-sessions-")
        self.addCleanup(temp.cleanup)
        db = Path(temp.name) / "sessions.db"
        previous = os.environ.get("SESSIONS_DB_URL")
        os.environ["SESSIONS_DB_URL"] = db.as_uri()
        self.addCleanup(lambda: os.environ.pop("SESSIONS_DB_URL") if previous is None
                        else os.environ.__setitem__("SESSIONS_DB_URL", previous))
        self.con = sqlite3.connect(db)
        self.addCleanup(self.con.close)
        self.con.executescript("""
            create table sessions (session_id text, project text, cli text, title text, started_at integer);
            create table messages (session_id text, seq integer, role text, ts integer, text text);
            create virtual table messages_fts using fts5(text, content='messages', content_rowid='rowid', tokenize='trigram');
        """)
        self.sessions = Sessions(load_ask(str(HERE.parent / "ask" / "ask")))

    def add(self, session, *messages, title="Title"):
        self.con.execute("insert into sessions values (?, 'project', 'codex', ?, 1)", (session, title))
        for seq, (role, ts, text) in enumerate(messages):
            self.con.execute("insert into messages values (?, ?, ?, ?, ?)", (session, seq, role, ts, text))
        self.con.execute("insert into messages_fts(messages_fts) values ('rebuild')")
        self.con.commit()

    def found(self, term, **kwargs):
        return [hit["id"] for hit in self.sessions.search(term, **kwargs)]

    def test_injected_instructions_are_not_results(self):
        self.add("real", ("user", 1000, "מה עם הארנונה?"), ("tool", 1001, "ארנונה"))
        self.add("injected", ("user", 2000, "# AGENTS.md instructions for /x\nארנונה"), ("user", 2001, "[tool_result: ארנונה]"))
        self.add("review", ("user", 3000, "ארנונה"), title="Guardian review")
        self.assertEqual(self.found("ארנונה"), ["real"])

    def test_one_result_per_session_words_together_first(self):
        self.add("apart", ("user", 9000, "ביטוח " + "x " * 20 + "רכב"))
        self.add("together", ("user", 1000, "יש לי ביטוח רכב"), ("assistant", 1001, "ועוד ביטוח רכב"))
        hits = self.sessions.search("ביטוח רכב")
        self.assertEqual([h["id"] for h in hits], ["together", "apart"])
        self.assertEqual(hits[0]["text"], "יש לי ביטוח רכב", "the person's own words")
        self.add("fork", ("user", 2000, "יש לי ביטוח רכב"))
        self.add("fork of fork", ("user", 3000, "יש לי ביטוח רכב"))
        texts = [h["text"] for h in self.sessions.search("ביטוח רכב")]
        self.assertEqual(texts.count("יש לי ביטוח רכב"), 1, "repeated history shows once")

    def test_whole_words_dates_and_gershayim(self):
        self.add("trust", ("user", 1000, "trust me"))
        self.add("vat", ("user", 86_400_000 * 20_000, 'כולל מע"מ'))
        self.assertEqual(self.found("rust"), [])
        self.assertEqual(self.found('מע"מ'), ["vat"])
        self.assertEqual(self.found('מע"מ', since="2024-01-01"), ["vat"])
        self.assertEqual(self.found('מע"מ', since="2025-01-01"), [])
        self.assertEqual(self.found("is trust"), ["trust"], "a word too short for the index is skipped")
        for odd in ('"', '""', "(", "*", "a AND", "---", "NOT", 'x"y', "a:b", "^", "trust)"):
            self.sessions.search(odd)

    def test_reading_keeps_what_people_said(self):
        self.add("s", ("user", 1, "<user_info>\nlong\n</user_info>\n<user_query>\nהשאלה\n</user_query>"),
                 ("user", 2, "# AGENTS.md instructions for /x"), ("assistant", 3, "[Tool: Bash]"),
                 ("assistant", 4, "התשובה"), ("user", 5, "<system-reminder>x</system-reminder>תודה"))
        read = self.sessions.read("s")
        self.assertEqual([m["text"] for m in read["messages"]], ["השאלה", "התשובה", "תודה"])
        self.assertIsNone(self.sessions.read("missing"))

    def test_titles(self):
        self.assertEqual(title_of("<user_query>\nשאלה\n</user_query>"), "שאלה")
        for empty in (None, "", "New Agent", "<model_switch>\nx", "Context handoff (x)"):
            self.assertEqual(title_of(empty), "", empty)
        self.assertEqual(readable('{"path": "x"}'), "")


if __name__ == "__main__":
    unittest.main()
