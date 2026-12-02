"""Small file: and real sqld tests. Set SQLD_TEST_BIN to enable the loopback tests."""
import base64
import gzip
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
import zlib

ROOT = Path(__file__).resolve().parent
BUN = os.environ.get("BUN", "bun")
SESSIONS_SQL = """
CREATE TABLE sessions (session_id TEXT PRIMARY KEY, machine TEXT, cli TEXT, project TEXT,
 cwd TEXT, title TEXT, started_at INTEGER, ended_at INTEGER, model TEXT, model_provider TEXT,
 parent_session_id TEXT, usage TEXT, meta TEXT);
CREATE TABLE messages (id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, session_id TEXT, seq INTEGER,
 role TEXT, model TEXT, ts INTEGER, parent_id TEXT, text TEXT NOT NULL, extra TEXT, updated_at INTEGER);
CREATE TABLE export_state (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX idx_msg_upd ON messages(updated_at);
CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='trigram');
"""
HEAVY_SQL = "CREATE TABLE message_heavy (message_id TEXT PRIMARY KEY, heavy BLOB NOT NULL);"
SESSION = {"external_id": "fixture", "machine": "local", "agent": "codex", "project": "fixture",
           "title": "Original", "started_at": "2026-03-01T10:00:00Z"}
MESSAGES = [
    {"role": "user", "content": "hello סשנים cli-tool", "created_at": "2026-03-01T10:00:00Z"},
    {"role": "assistant", "content": "hello again", "heavy": [{"answer": "fixture"}]},
    {"role": "tool", "content": "hiddenneedle"},
]


class FileMode(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="sessions-libsql-test-")
        self.addCleanup(directory.cleanup)
        self.temp = Path(directory.name)
        self.home = self.temp / "home"
        self.cfg = self.home / ".config/agent-sessions"
        self.repo = self.temp / "archive"
        self.meta = self.repo / "data/local/meta"
        self.meta.mkdir(parents=True)
        self.cfg.mkdir(parents=True)
        self.file_db = self.temp / "legacy #.db"
        self.config = {"machine": "local", "db_path": str(self.file_db),
                       "project_roots": [str(self.temp)], "repos": {"local": str(self.repo)}, "default": "local"}
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith("SESSIONS_DB_") and not k.startswith("AGENT_SESSIONS_")}
        self.env["HOME"] = str(self.home)

    def cli(self, *args, env=None, ok=True):
        result = subprocess.run(args, cwd=ROOT, env=self.env if env is None else env,
                                text=True, capture_output=True, timeout=30)
        if ok:
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout)
        return result

    def rebuild(self, session, messages, env=None, ok=True):
        (self.meta / "fixture.json").write_text(json.dumps({"session": session, "messages": messages}))
        return self.cli(BUN, "export.ts", "--rebuild-db", "--no-probe", env=env, ok=ok)

    def restored(self, dump_dir):
        con = sqlite3.connect(":memory:")
        self.addCleanup(con.close)
        for path in sorted(dump_dir.glob("*.sql.gz")):
            con.executescript(gzip.decompress(path.read_bytes()).decode())
        return con

    def test_file_legacy_heavy_and_restore(self):
        # Preexisting schema with inline heavy, including a historical NULL timestamp.
        with sqlite3.connect(self.file_db) as con:
            con.executescript(SESSIONS_SQL)
            con.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
            con.execute("INSERT INTO messages(id,content_hash,role,text,heavy) VALUES(?,?,?,?,?)",
                        ("old", "old", "tool", "old", b"\x00\xff"))
        env = self.env | {"SESSIONS_DB_URL": self.file_db.as_uri()}
        self.rebuild(SESSION, MESSAGES, env)
        self.rebuild({**SESSION, "title": "Outdated"}, [{**m, "heavy": None} for m in MESSAGES], env)
        self.cli(BUN, "dump.ts", "--dir", str(self.temp / "dump"), env=env)
        con = self.restored(self.temp / "dump")
        self.assertEqual(con.execute("SELECT title FROM sessions").fetchone()[0], "Original")
        self.assertEqual(con.execute("SELECT heavy FROM messages WHERE id='old'").fetchone()[0], b"\x00\xff")
        self.assertEqual(json.loads(zlib.decompress(con.execute(
            "SELECT heavy FROM messages WHERE role='assistant'").fetchone()[0])), [{"answer": "fixture"}])
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "hello", "--json", env=env).stdout)["total"], 2)
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "hiddenneedle", "--json", env=env).stdout)["total"], 0)


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")


@unittest.skipUnless(os.environ.get("SQLD_TEST_BIN"), "set SQLD_TEST_BIN to a pinned sqld executable")
class HttpMode(FileMode):
    # The base test runs once under FileMode.
    test_file_legacy_heavy_and_restore = None

    def setUp(self):
        super().setUp()
        self.api = free_port()
        self.admin = free_port()
        self.key = self.temp / "test.key"
        pub = self.temp / "test.pub"
        subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", self.key], check=True)
        subprocess.run(["openssl", "pkey", "-in", self.key, "-pubout", "-out", pub], check=True)
        for permission, namespaces, name in (
            ("rw", ["sessions", "sessions_heavy"], "writer"),
            ("ro", ["sessions"], "reader"),
            ("ro", ["sessions", "sessions_heavy"], "backup"),
        ):
            unsigned = b".".join([
                b64(b'{"alg":"EdDSA","typ":"JWT"}'),
                b64(json.dumps({"sub": name, "exp": int(time.time()) + 3600,
                                "p": {permission: {"ns": namespaces}}}).encode()),
            ])
            claims = self.temp / "claims"
            claims.write_bytes(unsigned)
            signed = subprocess.check_output(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", self.key, "-in", claims])
            token_file = self.temp / f"{name}.token"
            token_file.write_bytes(unsigned + b"." + b64(signed) + b"\n")
        log = (self.temp / "sqld.log").open("w+")
        self.addCleanup(log.close)
        self.server = subprocess.Popen([
            os.environ["SQLD_TEST_BIN"], "--db-path", str(self.temp / "sqld"),
            "--http-listen-addr", f"127.0.0.1:{self.api}", "--admin-listen-addr", f"127.0.0.1:{self.admin}",
            "--auth-jwt-key-file", str(pub), "--enable-namespaces", "--disable-default-namespace",
        ], stdout=log, stderr=log)
        self.addCleanup(self.stop_server)
        for namespace in ("sessions", "sessions_heavy"):
            req = Request(f"http://127.0.0.1:{self.admin}/v1/namespaces/{namespace}/create", data=b"{}",
                          headers={"Content-Type": "application/json"})
            for _ in range(50):
                try:
                    with urlopen(req, timeout=1):
                        break
                except (URLError, TimeoutError) as exc:
                    if isinstance(exc, HTTPError) or self.server.poll() is not None:
                        log.seek(0)
                        self.fail(f"{exc}: {log.read()}")
                    time.sleep(0.1)
            else:
                log.seek(0)
                self.fail(log.read())
        self.writer = self.env | {
            "SESSIONS_DB_URL": f"http://sessions.localhost:{self.api}",
            "SESSIONS_DB_HEAVY_URL": f"http://sessions_heavy.localhost:{self.api}",
            "SESSIONS_DB_AUTH_TOKEN_FILE": str(self.temp / "writer.token"),
            "SESSIONS_DB_HEAVY_AUTH_TOKEN_FILE": str(self.temp / "writer.token"),
        }
        self.reader = self.writer | {"SESSIONS_DB_AUTH_TOKEN_FILE": str(self.temp / "reader.token")}
        del self.reader["SESSIONS_DB_HEAVY_URL"]
        del self.reader["SESSIONS_DB_HEAVY_AUTH_TOKEN_FILE"]
        self.backup = self.writer | {
            "SESSIONS_DB_AUTH_TOKEN_FILE": str(self.temp / "backup.token"),
            "SESSIONS_DB_HEAVY_AUTH_TOKEN_FILE": str(self.temp / "backup.token"),
        }
        self.sql("sessions", SESSIONS_SQL)
        self.sql("sessions_heavy", HEAVY_SQL)

    def stop_server(self):
        self.server.terminate()
        try:
            self.server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.server.kill()
            self.server.wait()

    def sql(self, namespace, sql, token="writer"):
        auth = (self.temp / f"{token}.token").read_text().strip()
        req = Request(f"http://127.0.0.1:{self.api}/v3/pipeline", headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + auth,
            "Host": f"{namespace}.localhost",
        }, data=json.dumps({"requests": [{"type": "sequence", "sql": sql}, {"type": "close"}]}).encode())
        with urlopen(req, timeout=3) as response:
            result = json.load(response)["results"][0]
        self.assertEqual(result["type"], "ok", result)

    def check_ask(self, env, *args):
        return json.loads(self.cli("python3", str(ROOT.parent / "ask/ask"), *args, "--json", env=env).stdout)

    def route_by_host(self, env):
        url = f"http://127.0.0.1:{self.api}"
        routed = env | {"SESSIONS_DB_URL": url, "SESSIONS_DB_HOST": "sessions.sessions-db.internal"}
        if "SESSIONS_DB_HEAVY_URL" in env:
            routed.update(SESSIONS_DB_HEAVY_URL=url, SESSIONS_DB_HEAVY_HOST="sessions_heavy.sessions-db.internal")
        return routed

    def test_http_reads_dump_and_partial_write(self):
        self.rebuild(SESSION, [{**m, "heavy": None} for m in MESSAGES], self.writer)
        self.rebuild(SESSION, [{**m, "heavy": None} for m in MESSAGES])
        # Failure after heavy commits, before an index update can publish the receipt.
        self.sql("sessions", """CREATE TRIGGER fail_update BEFORE UPDATE ON messages
                               BEGIN SELECT RAISE(ABORT, 'synthetic index failure'); END;""")
        failed = self.rebuild(SESSION, MESSAGES, self.writer, ok=False)
        self.assertIn("synthetic index failure", failed.stderr)
        self.sql("sessions", "DROP TRIGGER fail_update;")

        out = self.temp / "backup"
        state = self.temp / "backup.state"
        dump = (BUN, "dump.ts", "--dir", str(out), "--state", str(state))
        self.cli(*dump, env=self.backup)
        previous = int(state.read_text())
        self.rebuild(SESSION, MESSAGES, self.writer)
        self.rebuild(SESSION, [{**m, "heavy": None} for m in MESSAGES], self.writer)
        self.cli(*dump, env=self.backup)
        self.assertGreater(int(state.read_text()), previous)
        self.assertIn("0 הודעות", self.cli(*dump, env=self.backup).stdout)
        self.assertEqual(len(list(out.glob("*.sql.gz"))), 2)
        con = self.restored(out)
        self.assertEqual(con.execute("SELECT count(*) FROM messages").fetchone()[0], 3)
        self.assertEqual(json.loads(zlib.decompress(con.execute(
            "SELECT heavy FROM messages WHERE role='assistant'").fetchone()[0])), [{"answer": "fixture"}])
        for term, args, expected in (
            ("hello", ("--project", "fix", "--cli", "codex", "--role", "user", "--since", "2026-02-28"), 1),
            ("cli-tool", (), 1), ("סשנים", ("--no-word",), 1), ("hiddenneedle", (), 0),
        ):
            actual = self.check_ask(self.reader, term, "--sessions", *args)
            local = self.check_ask(self.env, term, "--sessions", *args)
            self.assertEqual(actual, local)
            self.assertEqual(actual["results"][0]["total"], expected)
        self.assertEqual(self.check_ask(self.reader, "session", "fixture"),
                         self.check_ask(self.env, "session", "fixture"))
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "--session", "fixture", "--json",
                                             env=self.reader).stdout)["session"]["title"], "Original")
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "hello", "--json", env=self.reader).stdout)["total"], 2)
        self.assertIn("error", self.check_ask(self.writer | {
            "SESSIONS_DB_AUTH_TOKEN_FILE": str(self.temp / "reader.token"),
            "SESSIONS_DB_URL": self.writer["SESSIONS_DB_HEAVY_URL"],
        }, "hello", "--sessions")["results"][0])

    def test_normal_export_retry_viewer_and_paged_session(self):
        writer = self.route_by_host(self.writer)
        reader = self.route_by_host(self.reader)
        cass = self.temp / "cass.sqlite"
        broken_source = self.home / ".local/share/opencode/opencode.db"
        broken_source.parent.mkdir(parents=True)
        broken_source.write_bytes(b"synthetic unreadable sqlite")
        self.config["cass_db"] = str(cass)
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        with sqlite3.connect(cass) as con:
            con.executescript("""
                CREATE TABLE agents(id, name);
                INSERT INTO agents VALUES(1, 'synthetic');
                CREATE TABLE workspaces(id, path);
                INSERT INTO workspaces VALUES(1, '/tmp/synthetic');
                CREATE TABLE conversations(id, agent_id, workspace_id, title, external_id, started_at);
                INSERT INTO conversations VALUES(1, 1, 1, 'Cass sample', 'cass-session', 1772359200000);
                CREATE TABLE messages(conversation_id, idx, role, author, created_at, content);
            """)
            con.executemany("INSERT INTO messages VALUES(1, ?, 'user', 'user', 1772359200000, ?)",
                            ((i, f"sample row {i}") for i in range(205)))
        export = (BUN, "export.ts", "--apply", "--no-probe")
        self.sql("sessions", """CREATE TRIGGER fail_insert BEFORE INSERT ON messages
                               BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END;""")
        invalid_route = writer | {"SESSIONS_DB_HEAVY_HOST": "sessions.another.internal"}
        result = self.cli(*export, env=invalid_route, ok=False)
        self.assertIn("must address a separate namespace", result.stderr)
        self.cli(*export, env=writer, ok=False)
        self.assertEqual(list(self.cfg.glob("export-state*.json")), [])
        self.sql("sessions", "DROP TRIGGER fail_insert;")
        self.cli(*export, env=writer)
        archives = list(self.meta.rglob("cass-session.json"))
        self.assertEqual(len(archives), 1)
        states = list(self.cfg.glob("export-state.libsql-*.json"))
        self.assertEqual(len(states), 1)
        self.assertNotIn(str(broken_source), json.loads(states[0].read_text()))
        self.assertIn("0 חדשות", self.cli(*export, env=writer).stdout)
        actual = self.check_ask(reader, "session", "cass-session")
        self.assertEqual(len(actual["messages"]), 205)
        self.assertEqual(actual["messages"][-1]["text"], "sample row 204")
        self.assertEqual(self.check_ask(reader, "sample", "--sessions")["results"][0]["total"], 205)
        for bad_route in ("", "sessions_heavy.sessions-db.internal"):
            result = self.check_ask(reader | {"SESSIONS_DB_HOST": bad_route}, "sample", "--sessions")
            self.assertIn("error", result["results"][0])
        sq = json.loads(self.cli(BUN, "sq.ts", "--session", "cass-session", "--json", env=reader).stdout)
        self.assertEqual(sq["messages"], actual["messages"])
        stats = json.loads(self.cli(BUN, "sq.ts", "--stats", "--json", env=reader).stdout)
        self.assertEqual(stats["messages"], 205)
        port = free_port()
        with (self.temp / "viewer.log").open("w+") as log:
            viewer = subprocess.Popen([BUN, "viewer.ts", "--port", str(port)], cwd=ROOT, env=reader,
                                      stdout=log, stderr=log)
            try:
                for _ in range(60):
                    try:
                        with urlopen(f"http://127.0.0.1:{port}/?from=2026-03-01&to=2026-03-01", timeout=1) as response:
                            html = response.read().decode()
                        break
                    except (URLError, TimeoutError) as exc:
                        if isinstance(exc, HTTPError) or viewer.poll() is not None:
                            log.seek(0)
                            self.fail(f"{exc}: {log.read()}")
                        time.sleep(0.1)
                else:
                    log.seek(0)
                    self.fail(log.read())
                self.assertIn("sample row 204", html)
                self.assertIn("205", html)
            finally:
                viewer.terminate()
                viewer.wait(timeout=5)

    def test_mission13_pull_legacy_stream_and_retry(self):
        writer = self.route_by_host(self.writer)
        backup = self.route_by_host(self.backup)
        source_cfg = self.temp / "source.json"
        source_db = self.temp / "source.sqlite"
        source_cfg.write_text(json.dumps({"machine": "netcup-tzlev", "db_path": str(source_db)}))
        stamp = 1_800_000_000_000
        large_blob = bytes(range(256)) * 9000
        with sqlite3.connect(source_db) as con:
            con.executescript(SESSIONS_SQL)
            con.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
            con.execute("INSERT INTO sessions(session_id,machine,cli) VALUES('remote','netcup-tzlev','codex')")
            con.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                        "VALUES('remote-message','hash','remote',0,'user','legacyneedle',?,?)",
                        (stamp, b"\x00\xff"))
            con.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at) "
                        "VALUES('old-text','hash2','remote',1,'tool',CAST(X'61FF00' AS TEXT),?)", (stamp,))
            con.execute("UPDATE messages SET heavy=? WHERE id='old-text'", (large_blob,))
        ssh = self.temp / "source.py"
        ssh.write_text(
            "import os, shlex, subprocess, sys\n"
            f"os.environ['AGENT_SESSIONS_CONFIG'] = {str(source_cfg)!r}\n"
            "args = shlex.split(sys.argv[1])\n"
            "assert len(args) == 3 and args[:2] == ['export','--since']\n"
            f"rc = subprocess.run([sys.executable,{str(ROOT / 'sessions_sync.py')!r},*args]).returncode\n"
            "sys.exit(rc or int(os.environ.get('FIXTURE_SOURCE_FAIL','0')))\n"
        )
        sync_cfg = self.cfg / "sync.json"
        peer = {"name": "mission13", "direction": "pull", "machine": "netcup-tzlev", "ssh": ["python3", str(ssh)]}
        sync_cfg.write_text(json.dumps({"peers": [peer]}))
        cli = ("python3", "sessions_sync.py", "run", "--peer", "mission13")
        self.cli(*cli, env=writer | {"FIXTURE_SOURCE_FAIL": "17"}, ok=False)
        peer["direction"] = "both"
        sync_cfg.write_text(json.dumps({"peers": [peer]}))
        self.cli(*cli, env=writer, ok=False)
        peer["direction"] = "pull"
        sync_cfg.write_text(json.dumps({"peers": [peer]}))
        result = json.loads(self.cli(*cli, env=writer).stdout)
        self.assertEqual((result["since"], result["next"], result["message"]), (-1, stamp - 120_000, 2))
        self.assertEqual(json.loads(self.cli(*cli, env=writer).stdout)["since"], stamp - 120_000)
        out = self.temp / "backup"
        self.cli(BUN, "dump.ts", "--dir", str(out), env=backup)
        con = self.restored(out)
        self.assertEqual(con.execute("SELECT heavy FROM messages WHERE id='remote-message'").fetchone()[0], b"\x00\xff")
        self.assertEqual(con.execute("SELECT hex(text) FROM messages WHERE id='old-text'").fetchone()[0], "61FF00")
        restored_blob = con.execute("SELECT heavy FROM messages WHERE id='old-text'").fetchone()[0]
        self.assertTrue(restored_blob == large_blob, "multi-request BLOB must round-trip byte for byte")
        self.assertEqual(self.check_ask(self.reader, "legacyneedle", "--sessions")["results"][0]["total"], 1)


if __name__ == "__main__":
    unittest.main()
