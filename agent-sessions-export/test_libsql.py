"""Small file: and real sqld tests. Set SQLD_TEST_BIN to enable the loopback tests."""
import base64
from contextlib import closing
import gzip
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread
import time
import unittest
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
import zlib

ROOT = Path(__file__).resolve().parent
ASK_DIR = ROOT.parent / "ask"
sys.path.insert(0, str(ASK_DIR))
from sessions_search_service import SearchServer
BUN = os.environ.get("BUN", "bun")
SESSIONS_SQL = """
CREATE TABLE sessions (session_id TEXT PRIMARY KEY, machine TEXT, cli TEXT, project TEXT,
 cwd TEXT, title TEXT, started_at INTEGER, ended_at INTEGER, model TEXT, model_provider TEXT,
 parent_session_id TEXT, usage TEXT, meta TEXT);
CREATE TABLE messages (id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, session_id TEXT, seq INTEGER,
 role TEXT, model TEXT, ts INTEGER, parent_id TEXT, text TEXT NOT NULL, extra TEXT, updated_at INTEGER);
CREATE TABLE export_state (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX idx_msg_upd ON messages(updated_at);
CREATE INDEX idx_msg_session ON messages(session_id);
CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='trigram');
"""
WORDS_FTS_SQL = """
CREATE VIRTUAL TABLE messages_words_fts USING fts5(
    text, content='messages', content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 0 tokenchars _ categories ''L* N*'''
);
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
            self.assertNotEqual(result.returncode, 0, result.stdout[:500])
        return result

    def rebuild(self, session, messages, env=None, ok=True):
        (self.meta / "fixture.json").write_text(json.dumps({"session": session, "messages": messages}))
        return self.cli(BUN, "export.ts", "--rebuild-db", "--no-probe", env=env, ok=ok)

    def restored(self, dump_dir):
        con = sqlite3.connect(":memory:")
        self.addCleanup(con.close)
        for path in sorted(dump_dir.glob("*.sql.gz")):
            con.executescript(gzip.decompress(path.read_bytes()).decode())
        fts_sql = (dump_dir / "RESTORE.md").read_text().split("<<'FTS_SQL'\n", 1)[1].split("\nFTS_SQL", 1)[0]
        # Run the documented index rebuild twice, including after a prior restore.
        con.executescript(fts_sql)
        con.executescript(fts_sql)
        return con

    def assert_file_fts(self, con, expected):
        for table in ("messages_fts", "messages_words_fts"):
            self.assertEqual(con.execute(f"""
                SELECT m.text FROM {table}_docsize AS d JOIN messages AS m ON m.rowid=d.id
                ORDER BY m.text
            """).fetchall(), [(text,) for text in sorted(expected)])
            self.assertEqual(con.execute(f"SELECT count(*) FROM {table} WHERE {table} MATCH 'hello'").fetchone(),
                             (sum("hello" in text for text in expected),))
            con.execute(f"INSERT INTO {table}({table}) VALUES('integrity-check')")

    def test_file_fresh_dual_fts_and_replay(self):
        env = self.env | {"SESSIONS_DB_URL": self.file_db.as_uri()}
        self.rebuild(SESSION, MESSAGES, env)
        self.rebuild(SESSION, [{**m, "model": "enriched"} for m in MESSAGES], env)
        with closing(sqlite3.connect(self.file_db)) as con:
            self.assert_file_fts(con, [m["content"] for m in MESSAGES[:2]])
            for term, expected in (("סשנים", 1), ("hello", 2), ("hell", 0), ("hiddenneedle", 0)):
                self.assertEqual(con.execute(
                    "SELECT count(*) FROM messages_words_fts WHERE messages_words_fts MATCH ?", (term,)
                ).fetchone(), (expected,))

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
        with closing(sqlite3.connect(self.file_db)) as legacy:
            self.assertIsNone(legacy.execute(
                "SELECT 1 FROM sqlite_schema WHERE name='messages_words_fts'"
            ).fetchone())
            legacy.executescript(WORDS_FTS_SQL)
        self.rebuild(SESSION, [*MESSAGES, {"role": "user", "content": "new word_needle"}], env)
        with closing(sqlite3.connect(self.file_db)) as legacy:
            self.assertEqual(legacy.execute("""
                SELECT m.text FROM messages_words_fts_docsize d JOIN messages m ON m.rowid=d.id
            """).fetchall(), [("new word_needle",)])
        self.cli(BUN, "dump.ts", "--dir", str(self.temp / "dump"), env=env)
        con = self.restored(self.temp / "dump")
        self.assert_file_fts(con, ["hello סשנים cli-tool", "hello again", "new word_needle"])
        self.assertEqual(con.execute("SELECT title FROM sessions").fetchone()[0], "Original")
        self.assertEqual(con.execute("SELECT heavy FROM messages WHERE id='old'").fetchone()[0], b"\x00\xff")
        self.assertEqual(json.loads(zlib.decompress(con.execute(
            "SELECT heavy FROM messages WHERE role='assistant'").fetchone()[0])), [{"answer": "fixture"}])
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "hello", "--json", env=env).stdout)["total"], 2)
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "hiddenneedle", "--json", env=env).stdout)["total"], 0)


    def test_secondary_stage_seed_and_continue_without_legacy_db(self):
        cass = self.temp / "cass.sqlite"
        self.config.update(machine="source-secondary", cass_db=str(cass))
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        with closing(sqlite3.connect(cass)) as con, con:
            con.executescript("""
                CREATE TABLE agents(id, name);
                CREATE TABLE workspaces(id, path);
                CREATE TABLE conversations(id, agent_id, workspace_id, title, external_id, started_at);
                CREATE TABLE messages(conversation_id, idx, role, author, created_at, content);
                INSERT INTO conversations VALUES(1, NULL, NULL, 'Old', 'old', 1772359200000),
                                                (2, NULL, NULL, 'New', 'new', 1772359200000);
                INSERT INTO messages VALUES(1, 0, 'user', 'user', 1772359200000, 'old message'),
                                           (2, 0, 'user', 'user', 1772359200000, 'new message');
            """)
        seed = self.temp / "acknowledged-signatures.json"
        seed.write_text(json.dumps({"cass:local/1": json.dumps(["old", None, 1, "Old", None],
                                                               separators=(",", ":"))}))
        cli = ("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1")
        checked_bun = self.temp / "checked-bun"
        checked_bun.write_text(
            "#!/usr/bin/env python3\n"
            "import os, sys\n"
            "assert not any(key.startswith('SESSIONS_DB_') for key in os.environ)\n"
            f"os.execvp({BUN!r}, [{BUN!r}, *sys.argv[1:]])\n"
        )
        checked_bun.chmod(0o700)
        env = self.env | {"SSH_ORIGINAL_COMMAND": "export --since -1", "BUN": str(checked_bun),
                          "SESSIONS_DB_URL": "http://unused.invalid",
                          "SESSIONS_DB_HEAVY_AUTH_TOKEN": "synthetic-token"}
        self.assertIn("one of the arguments", self.cli(
            "python3", "sessions_sync.py", "serve-source", env=env, ok=False).stderr)
        self.assertIn("only 'export --since", self.cli(
            *cli, env=env | {"SSH_ORIGINAL_COMMAND": "import"}, ok=False).stderr)
        self.assertIn("requires --stage-seed", self.cli(*cli, env=env, ok=False).stderr)
        first = self.cli(*cli, "--stage-seed", str(seed), env=env)
        rows = [json.loads(line) for line in first.stdout.splitlines()]
        self.assertEqual([kind for kind, _ in rows], ["session", "message", "end"])
        self.assertEqual(base64.b64decode(rows[0][1][0]["bytes"]), b"new")
        stamp = rows[-1][1]["max_updated_at"]
        self.assertGreater(stamp, 0)
        self.assertFalse(self.file_db.exists())
        with closing(sqlite3.connect(cass)) as con, con:
            con.execute("UPDATE conversations SET title='New title' WHERE id=2")
        incremental = env | {"SSH_ORIGINAL_COMMAND": f"export --since {stamp}"}
        seed.unlink()  # the bootstrap input is no longer needed
        result = self.cli(*cli, env=incremental)
        rows = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([kind for kind, _ in rows], ["session", "end"])
        self.assertEqual(base64.b64decode(rows[0][1][5]["bytes"]), b"New title")
        self.assertEqual(rows[-1][1]["max_updated_at"], stamp)

        stage = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        with closing(sqlite3.connect(stage)) as staged:
            self.assertIsNone(staged.execute(
                "SELECT 1 FROM sqlite_schema WHERE name='messages_words_fts'"
            ).fetchone())
            self.assertEqual(staged.execute("SELECT count(*) FROM messages_fts_docsize").fetchone(), (0,))
        signatures = Path(str(stage) + ".signatures.json")
        previous = signatures.read_bytes()
        with closing(sqlite3.connect(cass)) as con, con:
            con.execute("INSERT INTO messages VALUES(2, 1, 'user', 'user', 1772359200000, ?)",
                        ("z" * 2_000_000,))
        with closing(sqlite3.connect(self.file_db)) as old_db, old_db:
            old_db.executescript(SESSIONS_SQL)
            old_db.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
        fallback = self.cli("python3", "sessions_sync.py", "serve-source", "--legacy-db", env=incremental)
        self.assertEqual(json.loads(fallback.stdout)[0], "end")
        failed = self.cli(*cli, env=incremental, ok=False)
        self.assertIn("database or disk is full", failed.stderr)
        self.assertEqual(failed.stdout, "")
        self.assertEqual(signatures.read_bytes(), previous)
        self.assertLessEqual(stage.stat().st_size, 1024**2)


    def test_antigravity_and_codex_voice(self):
        def jsonl(path, *records):
            path.parent.mkdir(parents=True)
            path.write_text("".join(json.dumps(r) + "\n" for r in records) + '{"partial')

        def step(index, source, kind, **fields):
            return {"step_index": index, "source": source, "type": kind, "status": "DONE",
                    "created_at": f"2026-03-01T10:00:0{index}Z", **fields}

        secret = "sk-" + "a" * 24
        agy = self.home / ".gemini/antigravity-cli"
        t3 = self.home / ".t3/userdata/providers/antigravity/instance/antigravity-acp"
        logs = "brain/{}/.system_generated/logs/{}"
        jsonl(agy / logs.format("from-cli", "transcript_full.jsonl"),
              step(1, "USER_EXPLICIT", "USER_INPUT", content=(
                  f"<USER_REQUEST>\nbuild it {secret}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nclock\n</ADDITIONAL_METADATA>")),
              step(3, "MODEL", "PLANNER_RESPONSE", content="on it", thinking="hidden", model="m1",
                   tool_calls=[{"name": "view_file", "args": {"Path": "full argument"}}], input_tokens=5),
              step(2, "SYSTEM", "EPHEMERAL_MESSAGE", content="ephemeral"),
              step(4, "MODEL", "VIEW_FILE", content="file body"))
        (agy / logs.format("from-cli", "transcript.jsonl")).write_text("not the source\n")
        jsonl(t3 / logs.format("from-t3", "transcript_full.jsonl"),
              step(1, "USER_EXPLICIT", "USER_INPUT", content="plain request"))
        with closing(sqlite3.connect(agy / "conversation_summaries.db")) as con, con:
            con.executescript("""CREATE TABLE conversation_summaries(conversation_id, title, workspace_uris,
                                 parent_conversation_id, agent_name);
                                 INSERT INTO conversation_summaries VALUES
                                 ('from-cli', 'Titled', '["file:///srv/%D7%90"]', 'parent', 'helper');""")
        codex_id = "01a00000-0000-7000-8000-000000000000"
        def said(role, text):
            return {"timestamp": "2026-03-01T10:00:00Z", "type": "realtime_item", "payload": {
                "type": "transcript_segment", "id": text, "realtime_session_id": "rt", "role": role, "text": text}}
        jsonl(self.home / f".codex/archived_sessions/rollout-2026-03-01T10-00-00-{codex_id}.jsonl",
              said("user", "only spoken"), said("assistant", "Already, saved."),
              {"timestamp": "2026-03-01T10:00:01Z", "type": "response_item", "payload": {
                  "type": "message", "role": "user",
                  "content": [{"text": "<realtime_delegation>assistant: already saved? Already saved</realtime_delegation>"}]}})

        export = (BUN, "export.ts", "--apply", "--out=db")
        self.assertIn("ללא חריגות", self.cli(*export).stdout)
        with closing(sqlite3.connect(self.file_db)) as con:
            rows = con.execute("SELECT role, text, heavy FROM messages WHERE session_id='from-cli' ORDER BY seq").fetchall()
            self.assertEqual([r[:2] for r in rows], [
                ("user", "build it [REDACTED:openai]"), ("assistant", "on it\n[Tool: view_file]"),
                ("control", "[EPHEMERAL_MESSAGE]"), ("tool", "[tool_result: VIEW_FILE 9]")])
            heavy = [zlib.decompress(r[2]).decode() for r in rows]
            for expected, blob in zip(("clock", "full argument", "ephemeral", "file body"), heavy):
                self.assertIn(expected, blob)
            self.assertNotIn(secret, "".join(heavy))
            self.assertEqual(con.execute(
                "SELECT cli, title, cwd, parent_session_id, model FROM sessions WHERE session_id='from-cli'").fetchone(),
                ("antigravity", "Titled", "/srv/א", "parent", "m1"))
            self.assertEqual(con.execute("SELECT cli, title FROM sessions WHERE session_id='from-t3'").fetchone(),
                             ("antigravity", "plain request"))
            self.assertEqual([r[:2] for r in con.execute(
                "SELECT role, text FROM messages WHERE session_id=? ORDER BY seq", (codex_id,))][:2],
                [("user", "only spoken"), ("control", "[realtime_item: transcript_segment]")])

        # A step appended to a live conversation must add one row and leave the others alone.
        live = agy / logs.format("from-cli", "transcript_full.jsonl")
        text = live.read_text().removesuffix('{"partial')
        live.write_text(text + json.dumps(step(5, "MODEL", "PLANNER_RESPONSE", content="done")) + "\n")
        self.assertIn("1 חדשות", self.cli(*export).stdout)
        # A home copied from another machine: conversations older than the cutoff stay out.
        self.file_db.unlink()
        (self.cfg / "export-state.json").unlink()
        (self.cfg / "config.json").write_text(json.dumps(self.config | {"antigravity_since": "2999-01-01"}))
        self.cli(*export)
        with closing(sqlite3.connect(self.file_db)) as con:
            self.assertEqual(con.execute("SELECT count(*) FROM sessions WHERE cli='antigravity'").fetchone()[0], 0)


    def test_opencode_layouts_and_kept_codex_items(self):
        store = self.home / ".local/share/opencode/opencode.db"
        store.parent.mkdir(parents=True)

        def rows(session):
            with closing(sqlite3.connect(self.file_db)) as con:
                return con.execute("SELECT role, text FROM messages WHERE session_id=? ORDER BY seq, rowid", (session,)).fetchall()

        def data(**fields):
            return json.dumps(fields)

        with closing(sqlite3.connect(store)) as con, con:
            # No fork_session_id in the old table: a vanished column must not empty the reader.
            con.executescript("""
                CREATE TABLE session(id, title, directory, time_created, time_updated);
                CREATE TABLE message(id, session_id, time_created, data);
                CREATE TABLE part(id, message_id, session_id, time_created, data);
                CREATE TABLE session_v2(id, title, directory, time_created, time_updated, fork_session_id);
                CREATE TABLE session_message(id, session_id, type, seq, time_created, data);
                INSERT INTO session VALUES ('kept', 'Kept', '/srv/a', 1000, 2000), ('old', 'Old', '/srv/a', 1000, 2000);
                INSERT INTO session_v2 VALUES ('old', 'Old', '/srv/a', 1000, 2000, NULL), ('new', 'New', '/srv/b', 5000, 6000, 'old');
            """)
            con.executemany("INSERT INTO message VALUES (?,?,?,?)", [
                ("k1", "kept", 1000, data(role="user")), ("m1", "old", 1000, data(role="user"))])
            con.executemany("INSERT INTO part VALUES (?,?,?,?,?)", [
                ("p0", "k1", "kept", 1000, data(type="text", text="kept question")),
                ("p1", "m1", "old", 1000, data(type="text", text="old question"))])
            con.executemany("INSERT INTO session_message VALUES (?,?,?,?,?,?)", [
                ("m1", "old", "user", 1, 1000, data(text="old question")),
                ("x1", "old", "system", 0, 900, data(text="copied with the old session")),
                ("m2", "old", "user", 2, 3000, data(text="continued")),
                ("n1", "new", "user", 1, 5000, data(text="new question")),
                ("n2", "new", "assistant", 2, 5001, data(model={"id": "m"}, content=[
                    {"type": "reasoning", "text": "hidden"}, {"type": "text", "text": "answer"},
                    {"type": "tool", "name": "bash", "state": {"status": "completed", "content": [{"type": "text", "text": "output"}]}}])),
                ("n3", "new", "idle", 3, 5002, data(outcome="done"))])

        agent = "01a00000-0000-7000-8000-00000000000a"
        rollout = self.home / f".codex/sessions/2026/03/01/rollout-2026-03-01T10-00-00-{agent}.jsonl"
        rollout.parent.mkdir(parents=True)

        def item(**payload):
            return json.dumps({"timestamp": "2026-03-01T10:00:00Z", "type": "response_item", "payload": payload}) + "\n"
        first = item(type="message", role="user", content=[{"type": "input_text", "text": "first"}])
        last = item(type="message", role="assistant", content=[{"type": "output_text", "text": "last"}])
        rollout.write_text(first + last)
        (self.cfg / "export-state.json").write_text(json.dumps({"opencode:kept": "1:13"}))
        export = (BUN, "export.ts", "--apply", "--out=db")
        self.assertIn("ללא חריגות", self.cli(*export).stdout)
        self.assertEqual(rows("kept"), [])
        self.assertEqual(rows("old"), [("user", "old question"), ("user", "continued")])
        self.assertEqual(rows("new"), [("user", "new question"), ("assistant", "answer\nbash · output")])

        # Records the reader starts to keep must not move, and so duplicate, what is already stored.
        rollout.write_text(
            first + item(type="agent_message", author="a", recipient="b", content=[{"type": "input_text", "text": "between agents"}])
            + item(type="agent_message", content=[{"type": "input_text", "text": "header"}, {"type": "encrypted_content"}])
            + item(type="never_seen", value=1) + item(type="additional_tools", tools=[])
            + item(type="message", role="user", content=[{"type": "input_image", "image_url": "x"}])
            + item(type="message", role="user", content=[]) + last)
        self.assertIn("4 חדשות", self.cli(*export).stdout)
        self.assertEqual(sorted(rows(agent)), sorted([
            ("user", "first"), ("assistant", "between agents"), ("control", "header"),
            ("control", "[response_item: never_seen]"), ("user", "[input_image]"), ("assistant", "last")]))
        with closing(sqlite3.connect(self.file_db)) as con:
            self.assertEqual(con.execute("SELECT seq FROM messages WHERE text='last'").fetchall(), [(1,)])

        claude = self.home / ".claude/projects/p/linked.jsonl"
        claude.parent.mkdir(parents=True)
        link = {"type": "pr-link", "prUrl": "https://example.test/1", "prRepository": "o/r", "prNumber": 1}
        origin = {"type": "derived-from", "sessions": [{"id": "parent", "type": "t", "via": "v"}]}
        claude.write_text("".join(json.dumps(r) + "\n" for r in (
            link, link, origin, origin, {"type": "user", "message": {"content": "hi"}})))
        # A store that cannot be read is reported, and the other sources still go in.
        with closing(sqlite3.connect(store)) as con, con:
            con.execute("ALTER TABLE session_message RENAME COLUMN seq TO gone")
        result = self.cli(*export)
        self.assertIn("opencode.db לא נקרא", result.stderr)
        self.assertIn("הקריאה נכשלה", result.stdout)
        state = json.loads((self.cfg / "export-state.json").read_text())
        self.assertNotIn(str(store), state)
        self.assertEqual(state["opencode:kept"], "1:13")
        with closing(sqlite3.connect(self.file_db)) as con:
            meta = json.loads(con.execute("SELECT meta FROM sessions WHERE session_id='linked'").fetchone()[0])["jsonl_meta"]
        self.assertEqual(meta["pr_links"], [{"url": "https://example.test/1", "repository": "o/r", "number": 1}])
        self.assertEqual(meta["derived_from"], origin["sessions"])

    def test_secondary_stage_drains_only_acknowledged_pre_capture_rows(self):
        cass = self.temp / "cass.sqlite"
        self.config.update(machine="source-secondary", cass_db=str(cass))
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        stage = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        seed = self.temp / "empty-seed.json"
        seed.write_text("{}")
        cli = ("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1",
               "--stage-seed", str(seed))

        def pull(since, ok=True):
            return self.cli(*cli, env=self.env | {"BUN": BUN,
                            "SSH_ORIGINAL_COMMAND": f"export --since {since}"}, ok=ok)

        def state():
            with closing(sqlite3.connect(stage)) as con:
                floor = con.execute("SELECT value FROM export_state WHERE key='staging:replay_floor'").fetchone()
                rows = dict(con.execute("SELECT id, updated_at FROM messages"))
                return (int(floor[0]) if floor else -1), rows

        pull(-1)
        minute = 60_000
        newest = int(time.time() * 1000) - 60 * minute
        first_ack = newest - 60 * minute
        first_floor = first_ack - 30 * minute
        cap = newest - 30 * minute
        rows = [("old", first_floor - 1), ("edge", first_floor), ("kept", first_floor + 1),
                ("capped-edge", cap), ("overlap", cap + 1), ("newest", newest)]
        with closing(sqlite3.connect(stage)) as con, con:
            con.executemany("INSERT INTO sessions(session_id,machine,cli) VALUES(?,'source-secondary','codex')",
                            [("historic",), ("recent",)])
            con.executemany(
                "INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                "VALUES(?, 'hash', ?, 0, 'tool', '', ?, zeroblob(65536))",
                ((key, "historic" if key in {"old", "edge"} else "recent", value) for key, value in rows))
        first = [json.loads(line) for line in pull(first_ack).stdout.splitlines()]
        self.assertEqual(first[-1][1]["sessions"], 2, "metadata survives the last message being reclaimed")
        self.assertEqual(state(), (first_floor, dict(rows[2:])))
        with closing(sqlite3.connect(stage)) as con, con:
            self.assertGreater(con.execute("PRAGMA freelist_count").fetchone()[0], 0)
            initial_pages = con.execute("PRAGMA page_count").fetchone()[0]
            con.execute("""CREATE TRIGGER fail_floor BEFORE INSERT ON export_state
                          WHEN NEW.key = 'staging:replay_floor'
                          BEGIN SELECT RAISE(ABORT, 'synthetic drain rollback'); END;""")

        for cursor, error in ((newest, "synthetic drain rollback"),
                              (first_floor - 1, "below replay floor"),
                              (newest + 1_000 * minute, "cursor is in the future")):
            failed = pull(cursor, ok=False)
            self.assertIn(error, failed.stderr)
            self.assertEqual(failed.stdout, "")
            self.assertEqual(state(), (first_floor, dict(rows[2:])))

        with closing(sqlite3.connect(stage)) as con, con:
            con.execute("DROP TRIGGER fail_floor")
        with closing(sqlite3.connect(cass)) as con, con:
            con.executescript("""
                CREATE TABLE agents(id, name);
                CREATE TABLE workspaces(id, path);
                CREATE TABLE conversations(id, agent_id, workspace_id, title, external_id, started_at);
                CREATE TABLE messages(conversation_id, idx, role, author, created_at, content);
                INSERT INTO conversations VALUES(7, NULL, NULL, 'New capture', 'fresh', 1772359200000);
            """)
            con.execute("INSERT INTO messages VALUES(7, 0, 'user', 'user', 1772359200000, ?)",
                        ("fresh staged message" * 5500,))
        ahead = newest + 20 * minute
        result = [json.loads(line) for line in pull(ahead).stdout.splitlines()]
        self.assertEqual(result[-1][1]["messages"], 1)
        self.assertGreater(result[-1][1]["max_updated_at"], ahead)
        floor, persisted = state()
        self.assertEqual(floor, cap)
        self.assertEqual({key: stamp for key, stamp in persisted.items() if stamp <= newest}, dict(rows[-2:]))
        self.assertEqual(len(persisted), 3)
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute("PRAGMA page_count").fetchone()[0], initial_pages)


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
    test_file_fresh_dual_fts_and_replay = None
    test_secondary_stage_seed_and_continue_without_legacy_db = None
    test_secondary_stage_drains_only_acknowledged_pre_capture_rows = None

    def setUp(self):
        super().setUp()
        self.config["machine"] = "central-host"
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        self.meta = self.repo / "data/central-host/meta"
        self.meta.mkdir(parents=True)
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
        self.search_server = SearchServer(
            ("127.0.0.1", 0), f"http://127.0.0.1:{self.api}/v3/pipeline",
            "sessions.sessions-db.internal",
        )
        self.addCleanup(self.search_server.server_close)
        search_thread = Thread(target=self.search_server.serve_forever,
                               kwargs={"poll_interval": 0.02})
        search_thread.start()
        self.addCleanup(search_thread.join)
        self.addCleanup(self.search_server.shutdown)
        self.search_url = f"http://127.0.0.1:{self.search_server.server_port}"

    def stop_server(self):
        self.server.terminate()
        try:
            self.server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.server.kill()
            self.server.wait()

    def sql(self, namespace, sql, token="writer", *, query=False):
        request = {"type": "execute", "stmt": {"sql": sql}} if query else {"type": "sequence", "sql": sql}
        auth = (self.temp / f"{token}.token").read_text().strip()
        req = Request(f"http://127.0.0.1:{self.api}/v3/pipeline", headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + auth,
            "Host": f"{namespace}.localhost",
        }, data=json.dumps({"requests": [request, {"type": "close"}]}).encode())
        with urlopen(req, timeout=3) as response:
            result = json.load(response)["results"][0]
        self.assertEqual(result["type"], "ok", result)
        if query:
            return [[cell.get("value") for cell in row] for row in result["response"]["result"]["rows"]]

    def check_ask(self, env, *args, ok=True):
        env = env | {"SESSIONS_SEARCH_URL": self.search_url}
        result = self.cli(sys.executable, str(ASK_DIR / "ask"), *args, "--json", env=env, ok=ok)
        if not ok:
            self.assertEqual(result.returncode, 2, result.stderr + result.stdout)
        return json.loads(result.stdout)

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
            ("hello", ("--project", "fix", "--cli", "codex", "--role", "user", "--since", "2026-02-28"),
             ["hello סשנים cli-tool"]),
            ("cli-tool", (), ["hello סשנים cli-tool"]),
            ("סשנים", ("--no-word",), ["hello סשנים cli-tool"]),
            ("hiddenneedle", (), []),
        ):
            with self.subTest(term=term, args=args):
                actual = self.check_ask(self.reader, term, "--sessions", *args)["results"][0]
                self.assertEqual(actual["total"], len(expected))
                self.assertEqual([hit["text"] for hit in actual["hits"]], expected)
        with closing(sqlite3.connect(self.file_db)) as local:
            local.row_factory = sqlite3.Row
            session = dict(local.execute("SELECT * FROM sessions").fetchone())
            messages = [dict(row) for row in local.execute(
                "SELECT role, model, ts, text FROM messages ORDER BY seq, rowid")]
        self.assertEqual(self.check_ask(self.reader, "session", "fixture"),
                         {"session": {"id": session["session_id"], **session}, "messages": messages})
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "--session", "fixture", "--json",
                                             env=self.reader).stdout)["session"]["title"], "Original")
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "hello", "--json", env=self.reader).stdout)["total"], 2)

        invalid_token = self.temp / "invalid.token"
        invalid_token.write_text("invalid.jwt.signature")
        failed = self.check_ask(
            self.reader | {"SESSIONS_DB_AUTH_TOKEN_FILE": str(invalid_token)},
            "missingneedle", "--sessions", ok=False,
        )["results"][0]
        self.assertEqual(failed["error"], "sessions search authentication failed")

    def test_normal_export_retry_viewer_and_paged_session(self):
        writer = self.route_by_host(self.writer)
        reader = self.route_by_host(self.reader)
        self.sql("sessions", WORDS_FTS_SQL)
        cass = self.temp / "cass.sqlite"
        broken_source = self.home / ".local/share/opencode/opencode.db"
        broken_source.parent.mkdir(parents=True)
        broken_source.write_bytes(b"synthetic unreadable sqlite")
        self.config["cass_db"] = str(cass)
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        with closing(sqlite3.connect(cass)) as con, con:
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
        self.assertIn("configured writer machine", self.cli(
            *export, env=writer | {"AGENT_SESSIONS_WRITER_MACHINE": "elsewhere"}, ok=False).stderr)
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
        self.assertEqual(self.sql("sessions", """
            SELECT (SELECT count(*) FROM messages_fts_docsize),
                   (SELECT count(*) FROM messages_words_fts_docsize),
                   (SELECT count(*) FROM messages_fts_docsize t JOIN messages_words_fts_docsize w USING(id))
        """, query=True), [["205", "205", "205"]])
        actual = self.check_ask(reader, "session", "cass-session")
        self.assertEqual(len(actual["messages"]), 205)
        self.assertEqual(actual["messages"][-1]["text"], "sample row 204")
        search = self.check_ask(reader, "sample", "--sessions")
        self.assertEqual(search["results"][0]["total"], 205)
        # Both DB routing settings belong to SearchServer, independent of the client environment.
        for client_host in ("", "sessions_heavy.sessions-db.internal"):
            overridden = reader | {"SESSIONS_DB_HOST": client_host, "SESSIONS_DB_URL": "http://127.0.0.1:1"}
            self.assertEqual(self.check_ask(overridden, "sample", "--sessions"), search)
        lookup = self.check_ask(reader, '"sample row 200"', "--sessions", "--message-ids")
        hit, = lookup["results"][0]["hits"]
        for ref in (hit["id"], hit["id"][:16]):
            message = self.check_ask(reader, "msg", ref, "--sessions", "--around", "1")
            self.assertEqual(message["session"]["id"], actual["session"]["id"])
            self.assertEqual([row["text"] for row in message["messages"]],
                             ["sample row 199", "sample row 200", "sample row 201"])
            self.assertEqual([row["match"] for row in message["messages"]], [False, True, False])
            self.assertEqual(message["messages"][1]["id"], hit["id"])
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

    def test_primary_pull_legacy_stream_and_retry(self):
        writer = self.route_by_host(self.writer)
        backup = self.route_by_host(self.backup)
        self.sql("sessions", WORDS_FTS_SQL)
        source_cfg = self.temp / "source.json"
        source_db = self.temp / "source.sqlite"
        source_cfg.write_text(json.dumps({"machine": "source-primary", "db_path": str(source_db)}))
        stamp = 1_800_000_000_000
        large_blob = bytes(range(256)) * 31_250
        self.sql("sessions_heavy", """
            CREATE TABLE message_heavy_parts (
                message_id TEXT NOT NULL, part INTEGER NOT NULL,
                total_bytes INTEGER NOT NULL, data BLOB NOT NULL,
                PRIMARY KEY(message_id, part)
            ) WITHOUT ROWID;
        """)
        with closing(sqlite3.connect(source_db)) as con, con:
            con.executescript(SESSIONS_SQL)
            con.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
            con.execute("INSERT INTO sessions(session_id,machine,cli) VALUES('remote','source-primary','codex')")
            con.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                        "VALUES('remote-message','hash','remote',0,'user','legacyneedle',?,?)",
                        (stamp, b"\x00\xff"))
            con.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                        "VALUES('empty-heavy','hash-empty','remote',1,'tool',CAST(X'61FF00' AS TEXT),?,X'')", (stamp,))
            con.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                        "VALUES('old-text','hash2','remote',2,'assistant','partitionneedle',?,?)",
                        (stamp, large_blob))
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
        peer = {"name": "peer-primary", "direction": "pull", "machine": "source-primary", "ssh": ["python3", str(ssh)]}
        sync_cfg.write_text(json.dumps({"peers": [peer]}))
        cli = ("python3", "sessions_sync.py", "run", "--peer", "peer-primary")
        self.cli(*cli, env=writer | {"FIXTURE_SOURCE_FAIL": "17"}, ok=False)
        peer["direction"] = "both"
        sync_cfg.write_text(json.dumps({"peers": [peer]}))
        self.cli(*cli, env=writer, ok=False)
        peer["direction"] = "pull"
        sync_cfg.write_text(json.dumps({"peers": [peer]}))
        # A failed part must roll back both the empty parent and previous parts.
        self.sql("sessions_heavy", """CREATE TRIGGER fail_part BEFORE INSERT ON message_heavy_parts
            WHEN NEW.part = 1 BEGIN SELECT RAISE(ABORT, 'synthetic part failure'); END;""")
        self.assertIn("synthetic part failure", self.cli(*cli, env=writer, ok=False).stderr)
        self.assertEqual(self.sql("sessions_heavy", """
            SELECT (SELECT count(*) FROM message_heavy WHERE message_id='old-text'),
                   (SELECT count(*) FROM message_heavy_parts WHERE message_id='old-text')
        """, query=True), [["0", "0"]])
        self.sql("sessions_heavy", "DROP TRIGGER fail_part")

        # After the heavyweight transaction commits, a failed index transaction
        # must leave the receipt, the prior cursor and a retryable complete BLOB.
        self.sql("sessions", """CREATE TRIGGER fail_receipt BEFORE DELETE ON export_state
            WHEN OLD.key = 'sessions:pending_heavy:old-text'
            BEGIN SELECT RAISE(ABORT, 'synthetic index failure'); END;""")
        self.assertIn("synthetic index failure", self.cli(*cli, env=writer, ok=False).stderr)
        self.assertEqual(self.sql("sessions", """
            SELECT key FROM export_state WHERE key IN
                   ('sync:pulled:source-primary', 'sessions:pending_heavy:old-text')
        """, query=True), [["sessions:pending_heavy:old-text"]])
        self.assertEqual(self.sql("sessions", """
            SELECT (SELECT count(*) FROM messages), (SELECT count(*) FROM messages_fts_docsize),
                   (SELECT count(*) FROM messages_words_fts_docsize)
        """, query=True), [["2", "1", "1"]])
        self.assertEqual(self.sql("sessions", "SELECT id FROM messages WHERE id='old-text'", query=True), [])
        for table in ("messages_fts", "messages_words_fts"):
            self.assertEqual(self.sql("sessions", f"""
                SELECT rowid FROM {table} WHERE {table} MATCH 'partitionneedle'
            """, query=True), [])
        self.assertEqual(self.sql("sessions_heavy", """
            SELECT length(heavy), count(part), sum(length(data)), min(total_bytes), max(total_bytes)
            FROM message_heavy JOIN message_heavy_parts USING (message_id) WHERE message_id='old-text'
        """, query=True), [["0", "4", str(len(large_blob)), str(len(large_blob)), str(len(large_blob))]])
        self.sql("sessions", "DROP TRIGGER fail_receipt")
        result = json.loads(self.cli(*cli, env=writer).stdout)
        self.assertEqual((result["since"], result["next"], result["message"]), (-1, stamp - 120_000, 3))
        self.assertEqual(self.sql("sessions", """
            SELECT key FROM export_state WHERE key='sessions:pending_heavy:old-text'
        """, query=True), [])
        self.assertEqual(json.loads(self.cli(*cli, env=writer).stdout)["since"], stamp - 120_000)
        for table in ("messages_fts", "messages_words_fts"):
            self.assertEqual(self.sql("sessions", f"""
                SELECT m.id FROM {table}_docsize d JOIN messages m ON m.rowid=d.id ORDER BY m.id
            """, query=True), [["old-text"], ["remote-message"]])
            self.assertEqual(self.sql("sessions", f"""
                SELECT id FROM {table} JOIN messages m ON m.rowid={table}.rowid
                WHERE {table} MATCH 'legacyneedle'
            """, query=True), [["remote-message"]])
        out = self.temp / "backup"
        self.cli(BUN, "dump.ts", "--dir", str(out), env=backup)
        con = self.restored(out)
        self.assert_file_fts(con, ["legacyneedle", "partitionneedle"])
        self.assertEqual(con.execute("SELECT heavy FROM messages WHERE id='remote-message'").fetchone()[0], b"\x00\xff")
        self.assertEqual(con.execute("SELECT heavy FROM messages WHERE id='empty-heavy'").fetchone()[0], b"")
        self.assertEqual(con.execute("SELECT hex(text) FROM messages WHERE id='empty-heavy'").fetchone()[0], "61FF00")
        restored_blob = con.execute("SELECT heavy FROM messages WHERE id='old-text'").fetchone()[0]
        self.assertTrue(restored_blob == large_blob, "partitioned BLOB must round-trip byte for byte")

        # A missing final part must fail the dump before advancing its watermark.
        self.sql("sessions_heavy", "DELETE FROM message_heavy_parts WHERE message_id='old-text' AND part=3")
        state = self.temp / "invalid-dump.state"
        broken = self.cli(BUN, "dump.ts", "--dir", str(self.temp / "invalid-dump"), "--state", str(state),
                          env=backup, ok=False)
        self.assertIn("incomplete heavy parts", broken.stderr)
        self.assertFalse(state.exists())
        self.assertEqual(self.check_ask(self.reader, "legacyneedle", "--sessions")["results"][0]["total"], 1)

        # Shared receiver, independent peer cursor, and an export-only endpoint.
        violate_stamp = stamp + 1_000_000
        with closing(sqlite3.connect(source_db)) as source, source:
            source.execute("INSERT INTO sessions(session_id,machine,cli,title) "
                           "VALUES('vi-session','source-secondary','codex','First title')")
            source.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                           "VALUES('vi-message','hash3','vi-session',0,'user','violate needle',?,?)",
                           (violate_stamp, b"private-blob"))
        source_cfg.write_text(json.dumps({"machine": "source-secondary", "db_path": str(source_db)}))
        ssh.write_text(
            "import os, subprocess, sys\n"
            f"os.environ['AGENT_SESSIONS_CONFIG'] = {str(source_cfg)!r}\n"
            "os.environ['SSH_ORIGINAL_COMMAND'] = sys.argv[1]\n"
            f"sys.exit(subprocess.run([sys.executable,{str(ROOT / 'sessions_sync.py')!r},"
            "'serve-source','--legacy-db']).returncode)\n"
        )
        secondary = dict(peer, name="peer-secondary", machine="source-secondary")
        sync_cfg.write_text(json.dumps({"peers": [peer, secondary]}))
        cli = ("python3", "sessions_sync.py", "run", "--peer", "peer-secondary")
        wrong_receiver = self.temp / "wrong-receiver.json"
        wrong_receiver.write_text(json.dumps({"machine": "source-secondary"}))
        writer["AGENT_SESSIONS_WRITER_MACHINE"] = "central-host"
        self.assertIn("configured writer machine", self.cli(
            *cli, env=writer | {"AGENT_SESSIONS_CONFIG": str(wrong_receiver)}, ok=False).stderr)
        self.assertIn("source stream contains another machine", self.cli(
            "python3", "sessions_sync.py", "run", "--peer", "peer-primary", env=writer, ok=False).stderr)
        result = json.loads(self.cli(*cli, env=writer).stdout)
        self.assertEqual((result["since"], result["next"], result["message"]),
                         (-1, violate_stamp - 120_000, 1))
        with closing(sqlite3.connect(source_db)) as source, source:
            source.execute("UPDATE sessions SET title='Metadata only' WHERE session_id='vi-session'")
        self.sql("sessions", "UPDATE export_state SET value = '" + str(violate_stamp) +
                 "' WHERE key = 'sync:pulled:source-secondary'")
        result = json.loads(self.cli(*cli, env=writer).stdout)
        self.assertEqual((result["session"], result["message"]), (1, 0))
        result = self.check_ask(self.reader, "session", "vi-session")
        self.assertIn("Metadata only", json.dumps(result))
        with closing(sqlite3.connect(source_db)) as source, source:
            source.execute("UPDATE sessions SET machine='source-secondary' WHERE session_id='remote'")
        self.assertIn("session identity collision: remote", self.cli(*cli, env=writer, ok=False).stderr)
        with closing(sqlite3.connect(source_db)) as source, source:
            source.execute("UPDATE sessions SET machine='source-primary' WHERE session_id='remote'")
        self.assertEqual(json.loads(self.cli(*cli, env=writer).stdout)["since"], violate_stamp)



if __name__ == "__main__":
    unittest.main()
