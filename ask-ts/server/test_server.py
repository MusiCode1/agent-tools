#!/usr/bin/env python3
"""HTTP contract tests of the compiled production and fixture server binaries."""
import base64
import contextlib
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

SERVER = Path(sys.argv.pop(1)).resolve()
FIXTURE_SERVER = Path(sys.argv.pop(1)).resolve()
HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[1]
OPEN = "fixture-open"
NARROW = "fixture-knowledge"
REMOTE = "https://example.test/fixture/source"


def encode(value):
    return json.dumps(value, ensure_ascii=False).encode()


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Server:
    def __init__(self, root, binary=SERVER, overrides=None, extra_env=None, fixture=False):
        self.binary = FIXTURE_SERVER if fixture else binary
        self.listen = f"127.0.0.1:{free_port()}"
        self.config = root / f"config-{self.listen.split(':')[1]}.json"
        self.state = self.config.with_suffix(".state")
        self.base = "http://" + self.listen
        self.cookie = ""
        self.config.write_bytes(encode({
            "listen": [self.listen], "roots": [str(root / "docs")],
            "obsidian": {str(root / "docs"): "fixture vault"},
            "clients": [
                {"name": "open", "sha256": hashlib.sha256(OPEN.encode()).hexdigest()},
                {"name": "knowledge", "sha256": hashlib.sha256(NARROW.encode()).hexdigest(), "sources": ["knowledge"]},
            ],
            **(overrides or {}),
        }))
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("SESSIONS_DB_", "ASK_"))}
        self.env.update({
            "HOME": str(root), "ASK_WEB_CONFIG": str(self.config), "ASK_WEB_STATE": str(self.state),
            "ASK_RECOLL_WORKER": os.environ.get("ASK_RECOLL_WORKER", str(SERVER.with_name("ask-recoll-worker"))),
            "ASK_WEB_STATIC": str(PROJECT / "ask-web" / "static"),
            "FIXTURE_ROOT": str(root), "PYTHONDONTWRITEBYTECODE": "1",
            **({"FIXTURE_SEARCH": "1"} if fixture else {}),
            **(extra_env or {}),
        })

    def command(self, *args):
        return subprocess.run([self.binary, *args], env=self.env, cwd=PROJECT, text=True, capture_output=True, timeout=15)

    def __enter__(self):
        self.process = subprocess.Popen([self.binary, "serve"], env=self.env, cwd=PROJECT,
                                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            until = time.monotonic() + 10
            while time.monotonic() < until:
                try:
                    if self.call("/")[0] == 200:
                        return self
                except (URLError, OSError):
                    if self.process.poll() is not None:
                        break
                    time.sleep(0.02)
            raise RuntimeError("server failed to start")
        except Exception:
            self.__exit__()
            raise

    def __exit__(self, *_):
        if self.process.poll() is None:
            self.process.terminate()
        try:
            self.process.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.communicate()

    def call(self, path, body=None, method=None, **headers):
        if self.cookie:
            headers.setdefault("Cookie", self.cookie)
        request = Request(self.base + path, data=body, method=method, headers=headers)
        try:
            response = urlopen(request, timeout=15)
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.read(), response.headers

    def pair_code(self):
        result = self.command("pair")
        assert result.returncode == 0, result.stderr
        return result.stdout.strip().split("#")[-1]

    def pair(self):
        code, _, headers = self.call("/pair", encode({"code": self.pair_code()}))
        assert code == 200, code
        self.cookie = headers["Set-Cookie"].split(";", 1)[0]
        return headers

    def api(self, route, **params):
        status, body, _ = self.call(f"/api/{route}?{urlencode(params)}")
        return status, json.loads(body)

    def cli(self, argv, token=OPEN, **headers):
        if token:
            headers.setdefault("Authorization", "Bearer " + token)
        body = argv if isinstance(argv, bytes) else encode({"argv": argv})
        status, result, _ = self.call("/api/cli", body, **headers)
        return status, json.loads(result)


@contextlib.contextmanager
def local_http(serve):
    with ThreadingHTTPServer(("127.0.0.1", 0), serve) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, body, code=200):
        data = encode(body)
        self.send_response(code)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Contract(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=os.getenv("ASK_TEST_TMPDIR"))
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.docs = self.root / "docs"
        self.docs.mkdir()
        (self.docs / "note.md").write_text("# A fixture\n")
        (self.root / "outside.md").write_text("outside")
        (self.docs / ".env").write_text("fixture private file")
        (self.docs / "link.md").symlink_to(self.root / "outside.md")

    def start(self, **args):
        return self.enterContext(Server(self.root, **args))

    def result(self, *items, **fields):
        (self.root / "results.json").write_bytes(encode({"results": items, **fields}))

    def test_pair_host_headers_and_static(self):
        server = self.start()
        status, content, headers = server.call("/")
        self.assertEqual(status, 200)
        self.assertIn(b"<!doctype html", content.lower())
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["Referrer-Policy"], "no-referrer")
        self.assertEqual(server.call("/", method="HEAD")[1], b"")
        self.assertEqual(server.call("/app.js")[0], 200)
        self.assertEqual(server.call("/vendor/markdown-it.min.js")[0], 200)
        for path in ("/../ask-web", "/vendor/../../ask-web", "/%2e%2e/ask-web", "//etc/passwd"):
            self.assertEqual(server.call(path)[0], 404)
        for name in ("search", "doc", "session", "message", "knowledge-status", "sessions-status", "unknown"):
            self.assertEqual(server.api(name, q="x")[0], 401)
        self.assertEqual(server.call("/", Host="unlisted.example.test")[0], 421)
        self.assertEqual(server.call("/pair", b"{}", Host="unlisted.example.test")[0], 421)
        for bad in (b"", b"[]", b'{"code":""}', b'{"code":"invalid"}'):
            self.assertEqual(server.call("/pair", bad)[0], 403)
        code = server.pair_code()
        pair = server.state / "pair.json"
        pair.write_bytes(encode({**json.loads(pair.read_bytes()), "expires": 1}))
        self.assertEqual(server.call("/pair", encode({"code": code}))[0], 403)
        flags = server.pair()["Set-Cookie"]
        self.assertIn("HttpOnly", flags)
        self.assertIn("SameSite=Lax", flags)
        self.assertEqual(server.api("doc", path=self.docs / "note.md")[0], 200)
        self.assertEqual(server.call("/api/search?src=docs&q=x", Cookie=server.cookie + "0")[0], 401)
        for filename in ("pair.json", "key"):
            self.assertEqual((server.state / filename).stat().st_mode & 0o777, 0o600)
        token = self.root / "created-token"
        created = server.command("token", token)
        self.assertEqual(created.returncode, 0)
        self.assertEqual(created.stdout.strip(), hashlib.sha256(token.read_bytes().strip()).hexdigest())
        self.assertEqual(token.stat().st_mode & 0o777, 0o600)
        self.assertNotEqual(server.command("token", token).returncode, 0)

    def test_cli_auth_large_and_isolated_environment(self):
        server = self.start(extra_env={
            "ASK_REMOTE": "https://unused.example.test",
            "ASK_REFRESH_STATE": str(self.root / "refresh"),
            "ASK_SESSIONS_STATUS_FILE": str(self.root / "receipt"),
        })
        status, restricted = server.cli(["--sessions", "--status"], NARROW)
        self.assertEqual((status, restricted["code"], restricted["stdout"]), (200, 2, ""))
        self.assertIn("sessions", restricted["stderr"])
        status, opened = server.cli(["--sessions", "--status", "--json"])
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(opened["stdout"])["sources"], ["sessions"])
        self.assertEqual(server.cli(["--help"])[1]["code"], 0)
        for token in (None, "invalid"):
            self.assertEqual(server.cli(["env"], token)[0], 401)
        self.assertEqual(server.cli(["env"], None, Authorization="Basic fixture")[0], 401)
        for bad in (b"", b"[]", b'{"argv":"env"}', ["a\0"], ["x"] * 65, ["x" * 4097],
                    b" " * (64 * 1024) + b'{"argv":[]}'):
            self.assertEqual(server.cli(bad)[0], 400)
        server.pair()
        self.assertEqual(server.cli(["env"], None)[0], 401)
        self.assertEqual(server.cli(["env"], Host="invalid.example.test")[0], 421)
        self.assertEqual(server.cli(["--sessions", "--status"], NARROW)[1]["code"], 2)

    def test_cli_deadline_releases_request_slot(self):
        server = self.start(fixture=True)
        status, timeout = server.cli(["timeout"])
        self.assertEqual((status, timeout["code"]), (200, 124))
        self.assertEqual(server.cli(["--reader-receipts"])[1]["code"], 2)

    def test_search_intents_status_and_document_policy(self):
        server = self.start(fixture=True)
        server.pair()
        src = {"src": "docs", "q": '"two words"', "since": "2026-01-31"}
        status, result = server.api("search", **src)
        self.assertEqual(status, 200)
        self.assertEqual([row["path"] for row in result["hits"]], [str(self.docs / "note.md")])
        self.assertEqual(result["hits"][0]["text"], '"two words"')
        for intent in ("howto", "runbooks", "troubleshoot", "facts", "decisions", "docs", "code", "history"):
            self.assertEqual(server.api("search", **src, intent=intent)[0], 200)
        for source, intent in (("diary", "history"), ("comms", "troubleshoot"), ("sessions", "code"),
                               ("docs", "--comms"), ("technical", ""), ("technical", "code")):
            self.assertEqual(server.api("search", src=source, q="fixture", intent=intent), (400, {"error": "unsupported"}))
        self.assertEqual(server.api("search", src="comms", q="--help")[1]["hits"], [])
        self.assertEqual(server.api("search", src="docs", q="x", since="junk")[1]["hits"], [])
        self.assertEqual(server.api("search", src="diary", q="broken"), (502, {"error": "failed"}))
        for typed, wanted in (('  a   b ', 'a b'), ('"a b"', '"a b"'), ('מע"מ', 'מע"מ'),
                              ('"מע"מ', 'מע"מ'), ('מע"מ"', 'מע"מ'), ('"מע"מ"', '"מע"מ"'), ('"', ''), ('?!', '')):
            # Diary has the same typed-term cleaner and no added document-media filters.
            hits = server.api("search", src="diary", q=typed)[1]["hits"]
            self.assertEqual(hits[0]["text"] if hits else "", wanted)
        self.assertEqual(server.api("message", ref="abcd1234")[1]["messages"][0]["ref"], "abcd1234")
        self.assertEqual(server.api("message", ref="--help")[0], 404)

        self.assertEqual(server.api("doc", path=self.docs / "note.md")[1]["obsidian"],
                         "obsidian://open?vault=fixture%20vault&file=note")
        for path in (self.docs / ".env", self.docs / "link.md", self.root / "outside.md"):
            self.assertEqual(server.api("doc", path=path)[0], 404)
        (self.docs / "binary").write_bytes(b"head\0tail")
        (self.docs / "long").write_bytes(b"x" * 2_000_001)
        self.assertEqual(server.api("doc", path=self.docs / "binary")[1]["kind"], "binary")
        self.assertTrue(server.api("doc", path=self.docs / "long")[1]["cut"])

        (self.root / "knowledge.json").write_bytes(encode({
            "source": "knowledge", "text_status": "ok", "metadata": "ok", "backend": "private",
            "repositories": [{"id": "fixture", "status": "pending", "secret": "ignored"}],
            "index_refresh": {"status": "running", "secret": "ignored"},
        }))
        (self.root / "sessions.json").write_bytes(encode({
            "source": "sessions", "search_status": "error", "error": "private",
            "machines": [{"id": "fixture", "update_status": "ok", "secret": "ignored"}],
        }))
        status = server.api("knowledge-status", src="diary", argv="--comms")[1]
        self.assertEqual(status["repositories"][0]["status"], "pending")
        self.assertNotIn("backend", status)
        self.assertNotIn("secret", json.dumps(status))
        status = server.api("sessions-status")[1]
        self.assertEqual(status["search_status"], "error")
        self.assertEqual(status["machines"][0]["update_status"], "ok")
        self.assertNotIn("secret", json.dumps(status))

    def test_partial_search_suggestions_and_explanations(self):
        server = self.start(fixture=True)
        server.pair()
        doc = {"path": str(self.docs / "note.md"), "title": "Widget cache", "kbdescription": "Fixture description",
               "language_expanded": True, "snippets": [{"text": "Widget in context", "provenance": "indexed"}]}
        item = {"source": "knowledge", "hits": [doc],
                "language": {"additions": [{"term": "מטמון", "alternatives": ["cache", "unseen"]}]}}
        self.result(item, {"source": "sessions", "error": "fixture failure", "error_code": "PERMISSION_DENIED"},
                    warning_details=[{"source": "knowledge", "code": "METADATA_UNAVAILABLE"}])
        status, response = server.api("search", src="technical", q="fixture", intent="troubleshoot")
        self.assertEqual(status, 200)
        self.assertEqual(response["parts"]["sessions"], {"error": "denied"})
        docs = response["parts"]["docs"]
        self.assertTrue(docs["metadata_unavailable"])
        self.assertFalse(docs["stale"])
        self.assertEqual(docs["hits"][0]["explanation"]["kind"], "match")
        self.assertEqual(docs["language"]["additions"][0]["alternatives"], ["cache"])
        self.assertEqual(server.api("search", src="technical", q="kind:runbook fixture", intent="troubleshoot")
                         [1]["parts"]["sessions"], {"error": "knowledge_query"})
        self.assertEqual(server.api("search", src="sessions", q="kind:runbook fixture", intent="troubleshoot"),
                         (400, {"error": "knowledge_query"}))
        self.assertEqual(server.api("search", src="docs", q="fixture")[1]["hits"][0]["explanation"]["kind"],
                         "description")

        suggestion = {"query": "widget cache", "kind": "remove_framing"}
        miss = {"source": "knowledge", "hits": [], "query_suggestion": suggestion}
        self.result(miss, status="ok")
        self.assertEqual(server.api("search", src="docs", q="something")[1]["query_suggestion"], suggestion)
        for filters in ({"mode": "original"}, {"since": "2026-01-01"}):
            self.assertNotIn("query_suggestion", server.api("search", src="docs", q="something", **filters)[1])
        for flags in ({"status": "partial"}, {"status": "ok", "warnings": ["fixture"]},
                      {"status": "ok", "output_truncated": True}):
            self.result(miss, **flags)
            self.assertNotIn("query_suggestion", server.api("search", src="docs", q="something")[1])

    def session_db(self):
        path = self.root / "sessions.db"
        with contextlib.closing(sqlite3.connect(path)) as con, con:
            con.executescript("""
                create table sessions (session_id text, project text, cli text, title text, started_at integer);
                create table messages (session_id text, seq integer, role text, ts integer, text text);
                create virtual table messages_fts using fts5(
                    text, content='messages', content_rowid='rowid', tokenize='trigram');
            """)
        return path

    def add_session(self, path, session, messages, title="Title"):
        with contextlib.closing(sqlite3.connect(path)) as con, con:
            con.execute("insert into sessions values (?, 'fixture', 'codex', ?, 1)", (session, title))
            con.executemany("insert into messages values (?, ?, ?, ?, ?)",
                            [(session, n, *message) for n, message in enumerate(messages)])
            con.execute("insert into messages_fts(messages_fts) values ('rebuild')")

    def test_sqlite_session_search_and_read(self):
        path = self.session_db()
        self.add_session(path, "real", [("user", 1000, "מה עם הארנונה?"), ("tool", 1001, "ארנונה")])
        self.add_session(path, "injected", [("user", 2000, "# AGENTS.md instructions\nארנונה"),
                                            ("user", 2001, "[tool_result: ארנונה]")])
        self.add_session(path, "review", [("user", 3000, "ארנונה")], "Guardian review")
        self.add_session(path, "apart", [("user", 9000, "ביטוח " + "x " * 20 + "רכב")])
        self.add_session(path, "together", [("user", 1000, "יש לי ביטוח רכב"), ("assistant", 1001, "ועוד ביטוח רכב")])
        self.add_session(path, "vat", [("user", 86_400_000 * 20_000, 'כולל מע"מ')])
        self.add_session(path, "trust", [("user", 1000, "trust me")])
        self.add_session(path, "recent-assistant", [("assistant", 2000, "The same relay.")])
        self.add_session(path, "earlier-user", [("user", 1000, "Where is the same relay?")])
        self.add_session(path, "read", [
            ("user", 1, "<user_info>long</user_info><user_query>השאלה</user_query>"),
            ("user", 2, "# AGENTS.md instructions"), ("assistant", 3, "[Tool: Bash]"),
            ("assistant", 4, "התשובה"), ("user", 5, "<system-reminder>x</system-reminder>תודה"),
            ("user", 6, "a" * 30_001),
        ], "<user_query>כותרת</user_query>")
        receipt = self.root / "sessions-receipt.json"
        receipt.write_bytes(encode({"schema": 1, "sources": {"fixture": {
            "last_checked_at": "2021-01-01T00:00:00Z", "last_success_at": "2021-01-01T00:00:00Z", "outcome": "ok",
        }}}))
        server = self.start(extra_env={"SESSIONS_DB_URL": path.as_uri(),
                                      "ASK_SESSIONS_STATUS_FILE": str(receipt), "ASK_SESSIONS_STATUS_SOURCES": "fixture"})
        server.pair()

        def search(term, **filters):
            status, reply = server.api("search", src="sessions", q=term, **filters)
            self.assertEqual(status, 200, reply)
            self.assertTrue(reply["stale"])
            return [hit["id"] for hit in reply["hits"]]
        self.assertEqual(search("ארנונה"), ["real"])
        self.assertEqual(search("ביטוח רכב"), ["together", "apart"])
        self.add_session(path, "fork", [("user", 2000, "יש לי ביטוח רכב")])
        reply = server.api("search", src="sessions", q="ביטוח רכב")[1]["hits"]
        self.assertEqual(sum(hit["text"] == "יש לי ביטוח רכב" for hit in reply), 1)
        self.assertEqual(search("rust"), [])
        self.assertEqual(search("is trust"), ["trust"])
        self.assertEqual(search("same relay"), ["recent-assistant", "earlier-user"])
        self.assertEqual(search('מע"מ', since="2024-01-01"), ["vat"])
        self.assertEqual(search('מע"מ', since="2025-01-01"), [])
        for odd in ('"', '""', "(", "*", "a AND", "---", "NOT", 'x"y', "a:b", "^", "trust)"):
            self.assertEqual(server.api("search", src="sessions", q=odd)[0], 200)

        reply = server.api("session", id="read")[1]
        self.assertEqual(reply["title"], "כותרת")
        self.assertEqual([msg["text"] for msg in reply["messages"][:3]], ["השאלה", "התשובה", "תודה"])
        self.assertTrue(reply["messages"][-1]["cut"])
        self.assertEqual(len(reply["messages"][-1]["text"]), 30_000)
        self.assertEqual(server.api("session", id="absent")[0], 404)

    def test_search_only_matches_the_visible_part_of_mixed_messages(self):
        path = self.session_db()
        self.add_session(path, "plain", [("user", 1, "ordinary phrase")])
        self.add_session(path, "notice", [("user", 2, "<system-reminder>internalonly</system-reminder>")])
        self.add_session(path, "answer", [("user", 3, "<system-reminder>" + "padding " * 90 +
                                           "internalonly</system-reminder>actualanswer")])
        self.add_session(path, "request", [("user", 4, "<t3_code_instructions>" + "padding " * 1200 +
                                            "internalonly</t3_code_instructions><user_request>genuinequery</user_request>")])
        self.add_session(path, "reminder", [("user", 5, "<rules>internalonly</rules>afterrules")])
        self.add_session(path, "scoped", [("user", 6, "# AGENTS.md instructions\ninternalonly")])
        server = self.start(extra_env={"SESSIONS_DB_URL": path.as_uri()})
        server.pair()

        def matches(term):
            code, reply = server.api("search", src="sessions", q=term)
            self.assertEqual(code, 200, reply)
            return [(hit["id"], hit["text"]) for hit in reply["hits"]]

        self.assertEqual(matches("internalonly"), [])
        self.assertEqual(matches("internalonly actualanswer"), [])
        for key, text in (("plain", "ordinary phrase"), ("answer", "actualanswer"),
                          ("request", "genuinequery"), ("reminder", "afterrules")):
            self.assertEqual(matches(text), [(key, text)])
            self.assertEqual(server.api("session", id=key)[1]["messages"][0]["text"], text)

    def test_hrana_http_and_source_status(self):
        path = self.session_db()
        self.add_session(path, "fixture", [("user", 1, "network word")])
        token = self.root / "hrana-token"
        token.write_text("fixture-bearer\n")
        captured = []
        denied = threading.Event()

        def cell(value):
            if value is None:
                return {"type": "null"}
            if isinstance(value, int):
                return {"type": "integer", "value": str(value)}
            return {"type": "text", "value": value}

        class Hrana(Handler):
            def do_POST(self):
                if denied.is_set():
                    self.reply({"error": "denied"}, 403)
                    return
                requests = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["requests"]
                captured.append((self.path, self.headers["Host"], self.headers["Authorization"], requests[-1]["type"]))
                statement = requests[0]["stmt"]
                parameters = [int(arg["value"]) if arg["type"] == "integer" else arg["value"] for arg in statement["args"]]
                with contextlib.closing(sqlite3.connect(path)) as con, con:
                    cursor = con.execute(statement["sql"], parameters)
                    rows = [[cell(value) for value in row] for row in cursor]
                self.reply({"results": [{"type": "ok", "response": {"result": {"rows": rows}}}, {"type": "ok"}]})

        with local_http(Hrana) as remote:
            with Server(self.root, extra_env={"SESSIONS_DB_URL": remote, "SESSIONS_DB_HOST": "sessions.example.test",
                                               "SESSIONS_DB_AUTH_TOKEN_FILE": str(token)}) as server:
                server.pair()
                self.assertEqual(server.api("search", src="sessions", q="network")[1]["hits"][0]["id"], "fixture")
                self.assertEqual(server.api("session", id="fixture")[1]["messages"][0]["text"], "network word")
                self.assertTrue(captured)
                self.assertTrue(all(x == ("/v3/pipeline", "sessions.example.test", "Bearer fixture-bearer", "close")
                                    for x in captured))
                denied.set()
                self.assertEqual(server.api("search", src="sessions", q="network"), (502, {"error": "denied"}))

    def test_access_rs256_with_local_jwks(self):
        keypair = """
const { generateKeyPairSync } = require('node:crypto');
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({format: 'jwk'}), kid: 'fixture', alg: 'RS256', use: 'sig' };
console.log(JSON.stringify({jwk, pem: privateKey.export({type: 'pkcs8', format: 'pem'})}));
"""
        key = json.loads(subprocess.check_output(["node", "-e", keypair]))
        seen = []

        class JWKS(Handler):
            def do_GET(self):
                seen.append(self.path)
                self.reply({"keys": [key["jwk"]]})

        signer = """
const { readFileSync } = require('node:fs');
const { sign } = require('node:crypto');
const { pem, claims, header } = JSON.parse(readFileSync(0, 'utf8'));
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const message = b64(header) + '.' + b64(claims);
console.log(message + '.' + sign('RSA-SHA256', Buffer.from(message), pem).toString('base64url'));
"""
        good = {"email": "me@example.test", "aud": ["fixture-page"],
                "iss": "https://fixture.cloudflareaccess.com", "exp": int(time.time()) + 600}

        def token(claims, kid="fixture", alg="RS256"):
            return subprocess.check_output(["node", "-e", signer], input=encode({
                "pem": key["pem"], "claims": claims, "header": {"alg": alg, "kid": kid},
            }), text=False).decode().strip()

        access = {"host": "access.example.test", "team": "fixture", "aud": "fixture-page", "emails": ["ME@example.test"]}
        with local_http(JWKS) as jwks:
            with Server(self.root, FIXTURE_SERVER, overrides={"access": access},
                        extra_env={"FIXTURE_JWKS": jwks + "/certs"}) as server:
                def status(assertion):
                    return server.call("/api/search?src=docs&q=", Host=access["host"],
                                       **{"Cf-Access-Jwt-Assertion": assertion})[0]
                self.assertEqual(status(token(good)), 200)
                self.assertEqual(status(token(good)), 200)
                self.assertEqual(seen, ["/certs"])
                for changed in ({"email": ""}, {"email": "other@example.test"}, {"exp": 1},
                                {"iss": "https://other.example.test"}, {"aud": "other"}, {"nbf": time.time() + 10}):
                    self.assertEqual(status(token({**good, **changed})), 401)
                self.assertEqual(status(token({k: v for k, v in good.items() if k != "exp"})), 401)
                self.assertEqual(status(token(good, kid="unknown")), 401)
                self.assertEqual(status(token(good, alg="HS256")), 401)
                valid = token(good)
                raw = base64.urlsafe_b64decode(valid.split(".")[-1] + "==")
                corrupt = base64.urlsafe_b64encode(bytes([raw[0] ^ 1]) + raw[1:]).decode().rstrip("=")
                self.assertEqual(status(valid.rsplit(".", 1)[0] + "." + corrupt), 401)
                for junk in ("junk", "a.b.c", "..", "é.é.é"):
                    self.assertEqual(status(junk), 401)

    def repository(self):
        checkout = self.docs / "checkout"
        checkout.mkdir()
        def git(*args):
            return subprocess.check_output(["git", "-C", checkout, *args], text=True).strip()
        def commit(message):
            git("add", "--", "note.md", "other.md", "alias.md", ".env")
            git("-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "-qm", message)
            return git("rev-parse", "HEAD")
        git("init", "-q")
        git("remote", "add", "origin", REMOTE)
        (checkout / "note.md").write_bytes(b"# First\r\n\r\nproofneedle   & text\n")
        (checkout / "other.md").write_bytes(b"# Other\n")
        (checkout / ".env").write_text("private")
        (checkout / "alias.md").symlink_to("note.md")
        revision = commit("first")
        origin = self.docs / "source"
        origin.mkdir()
        shutil.copyfile(checkout / "note.md", origin / "note.md")
        config = {"indexed_repositories": {"source": {"index_root": str(origin), "git_root": str(checkout), "remote": REMOTE}}}
        return checkout, origin, revision, config, git, commit

    def test_indexed_receipts_exact_blobs_and_policy(self):
        checkout, origin, revision, config, git, commit = self.repository()
        original = (checkout / "note.md").read_bytes()
        valid_path = str(origin / "note.md")
        proof = {"path": valid_path, "repository": "source", "revision": revision,
                 "sha256": hashlib.sha256(original).hexdigest()}
        anchor = {"start_line": 3, "end_line": 3, "text": "proofneedle   & text"}
        hit = {"path": valid_path, "title": "Shared title", "document_proof": proof, "source_anchor": anchor,
               "snippets": [{"text": "indexed excerpt", "provenance": "indexed"}],
               "enrichment": {"description": "Generated metadata"}, "match_provenance": {"mode": "partial"}}

        def results(*hits, source="knowledge"):
            self.result({"source": source, "hits": list(hits)})
            return server.api("search", src="docs" if source == "knowledge" else "diary", q="proofneedle")[1]["hits"]

        server = self.start(overrides=config, fixture=True)
        server.pair()
        row, = results(hit)
        reader = row["reader"]
        self.assertEqual(row["source_anchor"], {"start_line": 3, "end_line": 3})
        self.assertEqual(row["enrichment"], hit["enrichment"])
        self.assertEqual(row["match_provenance"], hit["match_provenance"])
        (checkout / "note.md").write_text("new unindexed content")
        commit("changed")
        self.assertEqual(server.api("doc", path=reader)[1]["text"].encode(), original)
        self.assertEqual(server.api("doc", path=valid_path)[1]["text"].encode(), original)
        self.assertIn("3: proofneedle   & text", server.cli(["doc", reader, "--start", "3"], NARROW)[1]["stdout"])
        self.assertEqual(server.cli(["doc", reader, "--start", "100"])[1]["code"], 2)
        self.assertEqual(server.cli(["doc", "indexed:/outside.md"])[1]["code"], 1)
        cli = server.cli(["--reader-receipts", "--json", "--knowledge", "proofneedle"], NARROW)[1]
        self.assertEqual(json.loads(cli["stdout"])["results"][0]["hits"][0]["reader"], reader)
        self.assertEqual(server.cli(["--reader-receipts"])[1]["code"], 2)
        self.assertEqual(server.cli(["--reader-receipts", "--json", "--max-output=280"])[1]["code"], 2)

        bad_anchor, = results({**hit, "source_anchor": {**anchor, "text": "Generated metadata"}})
        self.assertIsNone(bad_anchor["source_anchor"])
        self.assertNotIn("source_anchor", server.api("doc", path=bad_anchor["reader"])[1])
        for invalid_proof in ({}, {"repository": "wrong"}, {"path": str(origin / "other.md")},
                              {"sha256": "0" * 64}, {"revision": "0" * 40}):
            altered = {**proof, **invalid_proof} if invalid_proof else {}
            row, = results({**hit, "document_proof": altered})
            self.assertEqual(row["text"], "")
            self.assertEqual(server.api("doc", path=row["reader"]), (404, {"error": "indexed_document_unavailable"}))
        tampered = reader[:-1] + ("0" if reader[-1] != "0" else "1")
        self.assertEqual(server.api("doc", path=tampered)[0], 404)
        for filename in (".env", "../source/note.md"):
            self.assertEqual(results({**hit, "path": str(origin / filename)}), [])
        self.assertEqual(results(hit, source="diary"), [])
        self.assertEqual(server.api("doc", path=self.docs / "note.md")[0], 200)
        (checkout / "note.md").unlink()
        (checkout / "note.md").symlink_to(self.root / "outside.md")
        self.assertEqual(server.api("doc", path=reader)[0], 404)
        (checkout / "note.md").unlink()
        (checkout / "note.md").write_bytes(original)
        git("remote", "set-url", "origin", "https://example.test/other")
        self.assertEqual(server.api("doc", path=reader)[0], 404)
        with self.assertRaises(RuntimeError):
            with Server(self.root, overrides={**config, "roots": [str(self.root / "outside")]}):
                pass

    @unittest.skipUnless(shutil.which("recollindex"), "Recoll indexer required")
    def test_real_recoll_two_generations(self):
        checkout, origin, revision, config, _, commit = self.repository()
        original = b"# Cedar-relay\r\n\r\nproofneedle   & text\n"
        alternate = b"# Granite-relay calibration procedure\n"
        for root in (checkout, origin):
            (root / "note.md").write_bytes(original)
            (root / "other.md").write_bytes(alternate)
        (origin / "split-identifier.txt").write_text("granite relay calibration procedure")
        revision = commit("recovery fixture")
        base = self.root / ".recoll"
        generations = base / "ask-generations"
        generations.mkdir(parents=True)
        (base / "ask-read.lock").touch()
        state = self.root / "refresh"
        state.mkdir()
        active = base / "ask-active"

        def publish(label, revision):
            directory = generations / ("generation-" + label)
            directory.mkdir()
            (directory / "mimeconf").write_text("[index]\ntext/markdown = internal text/plain\n")
            (directory / "recoll.conf").write_text(f"topdirs = {origin}\nskippedNames = .git\n")
            subprocess.run(["recollindex", "-c", directory], check=True, capture_output=True, timeout=30)
            (directory / "ask-index-status.json").write_bytes(encode({
                "schema": 1, "metadata": "ok", "last_index_success": "2025-01-01T10:00:00Z",
                "repositories": {"source": revision},
            }))
            active.unlink(missing_ok=True)
            active.symlink_to(directory)

        (state / "repos.json").write_bytes(encode({
            "schema": 1, "repositories": {"source": {"sync_status": "ok", "synced_revision": revision}},
        }))
        policy = self.root / "policy.json"
        policy.write_bytes(encode({"schema": 1, "repositories": {"source": ["note.md"]}}))
        snapshot = self.root / "enrichment.json"
        start = original.index(b"proofneedle")
        snapshot.write_bytes(encode({
            "schema": 1,
            "policy_sha256": hashlib.sha256(policy.read_bytes()).hexdigest(),
            "documents": [{
                "repository": "source", "path": "note.md", "revision": revision,
                "sha256": hashlib.sha256(original).hexdigest(),
                "metadata": {"description": "Generated metadata", "keywords_he": ["תרגול"],
                             "keywords_en": ["cedardiscovery"], "aliases": [], "symptoms": [], "questions": [],
                             "entities": [], "intents": [], "source_offsets": {"cedardiscovery": [start, start + 11]}},
            }],
        }))
        publish("first", revision)
        server = self.start(overrides=config, extra_env={
            "ASK_REFRESH_STATE": str(state), "ASK_FLEXIBLE_SEARCH": "1", "ASK_SEARCH_TELEMETRY": "1",
            "ASK_ENRICHMENT_INDEX": str(snapshot), "ASK_ENRICHMENT_POLICY": str(policy),
            "ASK_ENRICHMENT_PROJECTS": str(self.docs),
        })
        server.pair()
        status, reply = server.api("search", src="docs", q="proofneedle")
        self.assertEqual(status, 200, reply)
        row, = reply["hits"]
        reader = row["reader"]
        self.assertEqual(server.api("doc", path=reader)[1]["text"].encode(), original)
        self.assertEqual(server.api("doc", path=origin / "note.md")[1]["text"].encode(), original)

        def find(query, *flags):
            reply = server.cli(["--knowledge", "--json", *flags, "--", query], NARROW)[1]
            self.assertEqual(reply["code"], 0, reply["stderr"])
            return json.loads(reply["stdout"])["results"][0]

        expanded = "cedar-relay cedardiscovery"
        flexible = "how can i find information about the granite-relay calibration procedure"
        enriched, = find(expanded)["hits"]
        self.assertEqual(enriched["enrichment"]["matched_keywords"], ["cedardiscovery"])
        self.assertEqual(enriched["source_anchor"]["start_line"], 3)
        recovered, = find(flexible)["hits"]
        self.assertEqual(recovered["match_provenance"]["mode"], "partial")
        self.assertTrue(recovered["path"].endswith("source/other.md"))
        for query in (expanded, flexible):
            self.assertEqual(find(query, "--original")["hits"], [])
            self.assertEqual(find(query, "--document-since", "2099-01-01")["hits"], [])
        self.assertEqual(find("unrelated-relay cedardiscovery")["hits"], [])

        changed = b"# Published change\n\nproofneedle in second version\n"
        for root in (checkout, origin):
            (root / "note.md").write_bytes(changed)
        publish("second", commit("second"))
        after = find(expanded)
        self.assertEqual(after["hits"], [])
        self.assertEqual(after["search_telemetry"]["enrichment"]["reason"], "generation_unavailable")
        self.assertEqual(server.api("doc", path=origin / "note.md")[1]["text"].encode(), changed)
        self.assertEqual(server.api("doc", path=reader)[1]["text"].encode(), original)
        reading = server.cli(["doc", reader], NARROW)[1]
        self.assertIn(revision, reading["stdout"])
        self.assertIn("3: proofneedle   & text", reading["stdout"])


if __name__ == "__main__":
    unittest.main()
