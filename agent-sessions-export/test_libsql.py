"""Small file: and real sqld tests. Set SQLD_TEST_BIN to enable the loopback tests."""
import base64
from contextlib import closing
import gzip
from hashlib import sha256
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
WORDS_SQL = """CREATE VIRTUAL TABLE messages_words_fts USING fts5(
 text, content='messages', content_rowid='rowid', tokenize='unicode61'
);"""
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
        self.assertIsNone(con.execute("SELECT heavy FROM messages WHERE role='assistant'").fetchone()[0])
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "hello", "--json", env=env).stdout)["total"], 2)
        self.assertEqual(json.loads(self.cli(BUN, "sq.ts", "hiddenneedle", "--json", env=env).stdout)["total"], 0)


    def test_filtered_update_preserves_ids_and_sequences_from_the_old_writer(self):
        old = [
            ("control", "old header", False), ("user", "question", False),
            ("assistant", "[thinking: hidden]", True), ("assistant", "aside answer", True),
            ("assistant", "[Tool: read]", False), ("tool", "tool output", False),
            ("agent", "existing answer", False), ("user", "[image omitted]", False),
        ]
        rows = []
        seq, asides = -1, 0
        # Freeze the old writer's identity calculation and include its noisy rows.
        for role, body, aside in old:
            if aside:
                asides += 1
                position = f"{seq}+{asides}"
            else:
                seq, asides = seq + 1, 0
                position = seq
            digest = sha256(body.encode()).hexdigest()
            key = sha256(f"local\0codex\0fixture\0{position}\0{digest}".encode()).hexdigest()[:32]
            rows.append((key, digest, "fixture", max(seq, 0), role, body))
        with closing(sqlite3.connect(self.file_db)) as db, db:
            db.executescript(SESSIONS_SQL + WORDS_SQL)
            db.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
            db.executemany("INSERT INTO messages(id,content_hash,session_id,seq,role,text,heavy) "
                           "VALUES(?,?,?,?,?,?,X'0102')", rows)
            # Apply the same migration boundary as the production cutover.
            keep = {rows[i][0] for i in [1, 3, 6]}
            db.executemany("DELETE FROM messages WHERE id = ?", ((r[0],) for r in rows if r[0] not in keep))
            for table in ("messages_fts", "messages_words_fts"):
                db.execute(f"INSERT INTO {table}(rowid,text) SELECT rowid,text FROM messages "
                           "WHERE role IN ('user','assistant')")
        current = [dict(role=role, content=body, aside=aside, heavy=[{"legacy": True}])
                   for role, body, aside in old]
        current.append(dict(role="assistant", content="one new answer", heavy=[{"discarded": True}]))
        self.rebuild(SESSION, current)
        self.rebuild(SESSION, current)
        with closing(sqlite3.connect(self.file_db)) as db:
            found = db.execute("SELECT id,seq,role,text,heavy FROM messages ORDER BY seq,rowid").fetchall()
            self.assertEqual(found[:3], [(r[0], r[3], r[4], r[5], b"\x01\x02") for r in rows if r[0] in keep])
            self.assertEqual([r[1:] for r in found[3:]], [(6, "assistant", "one new answer", None)])
            for table in ("messages_fts", "messages_words_fts"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}_docsize").fetchone(), (3,))

    def test_legacy_image_markers_preserve_dialogue_after_the_marker(self):
        messages = [{"role": "user", "content": body} for body in (
            "[Image: sample]",
            "[Image: sample A]\n[Image: sample B]",
            "[Image] with dialogue",
            "[Image: sample]\nwith dialogue",
        )]
        self.rebuild(SESSION, messages, self.env | {"SESSIONS_DB_URL": self.file_db.as_uri()})
        with closing(sqlite3.connect(self.file_db)) as db:
            self.assertEqual(db.execute("SELECT seq,text FROM messages ORDER BY seq").fetchall(),
                             [(2, messages[2]["content"]), (3, messages[3]["content"])])

    def test_capture_tool_inputs_from_rollout_and_expire_only_trail(self):
        from datetime import datetime, timezone

        now = int(time.time() * 1000)
        sid = "01a00000-0000-7000-8000-00000000001a"
        rollout = self.home / f".codex/archived_sessions/rollout-2026-03-01T10-00-00-{sid}.jsonl"
        rollout.parent.mkdir(parents=True)

        def item(ms, **payload):
            timestamp = datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()
            return json.dumps({"timestamp": timestamp, "type": "response_item", "payload": payload}) + "\n"

        rollout.write_text("".join((
            item(now - 2000, type="message", role="user", content=[{"type": "input_text", "text": "Question"}]),
            item(now - 2000, type="function_call", name="exec", arguments='{"cmd":"historical"}'),
            item(now, type="function_call", name="exec", arguments=json.dumps({
                "cmd": "check --password fixture-only " + "✓" * 250})),
            item(now, type="custom_tool_call", name="inspect", input=json.dumps({
                "image": "fixture-pixel", "sample": "ok"})),
            item(now, type="function_call_output", output="tool output must be excluded"),
            item(now, type="reasoning", summary="reasoning must be excluded"),
            item(now, type="message", role="assistant", content=[{"type": "output_text", "text": "Answer"}]),
        )))
        env = self.env | {"SESSIONS_TOOL_TRAIL": "1", "SESSIONS_TOOL_TRAIL_SINCE": str(now - 1000)}
        args = (BUN, "export.ts", "--apply", "--out=db")
        self.cli(*args, env=env)
        self.cli(*args, env=env)
        with closing(sqlite3.connect(self.file_db)) as db, db:
            messages = db.execute("SELECT id,seq,text FROM messages ORDER BY seq").fetchall()
            self.assertEqual([row[1:] for row in messages], [(0, "Question"), (6, "Answer")])
            rows = db.execute("SELECT seq,tool,summary FROM tool_trail ORDER BY seq").fetchall()
            self.assertEqual([row[:2] for row in rows], [(2, "exec"), (3, "inspect")])
            self.assertEqual(len(rows[0][2]), 200)
            self.assertIn("[REDACTED", rows[0][2])
            self.assertNotIn("fixture-only", rows[0][2])
            self.assertEqual(rows[1][2], '{"sample":"ok"}')
            for key, ts, owner in (("expired", now - 31 * 86400000, sid), ("orphan", None, "missing")):
                db.execute("INSERT INTO tool_trail VALUES(?,?,0,?,'fixture','old')", (key, owner, ts))
        self.cli(BUN, "prune-tool-trail.ts", "--local", env=env | {"SESSIONS_DB_URL": self.file_db.as_uri()})
        with closing(sqlite3.connect(self.file_db)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM tool_trail").fetchone(), (2,))
            self.assertEqual(db.execute("SELECT id,seq,text FROM messages ORDER BY seq").fetchall(), messages)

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
                ("user", "build it [REDACTED:openai]"), ("assistant", "on it\n[Tool: view_file]")])
            self.assertTrue(all(r[2] is None for r in rows))
            self.assertEqual(con.execute(
                "SELECT cli, title, cwd, parent_session_id, model FROM sessions WHERE session_id='from-cli'").fetchone(),
                ("antigravity", "Titled", "/srv/א", "parent", "m1"))
            self.assertEqual(con.execute("SELECT cli, title FROM sessions WHERE session_id='from-t3'").fetchone(),
                             ("antigravity", "plain request"))
            self.assertEqual(con.execute(
                "SELECT role, text FROM messages WHERE session_id=? ORDER BY seq", (codex_id,)).fetchall(),
                [("user", "only spoken"),
                 ("user", "<realtime_delegation>assistant: already saved? Already saved</realtime_delegation>")])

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


    def test_opencode_legacy_role_projection_preserves_json_types(self):
        with closing(sqlite3.connect(":memory:")) as con:
            for raw, expected in [('{"role":"user"}', "user"), ('{"role":true}', True),
                                  ('{"role":["tool"]}', ["tool"]), ('{"role":null}', None),
                                  ('{"role":', None), ('42', None)]:
                (projected,) = con.execute(
                    "SELECT CASE WHEN json_valid(?1) THEN json_object('role', ?1 -> '$.role') END",
                    (raw,),
                ).fetchone()
                self.assertEqual(json.loads(projected or "{}").get("role"), expected)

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
        self.assertIn("2 חדשות", self.cli(*export).stdout)
        self.assertEqual(sorted(rows(agent)), sorted([
            ("user", "first"), ("assistant", "between agents"), ("user", "[input_image]"), ("assistant", "last")]))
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

    def test_verified_history_preserves_positions_without_resending_old_messages(self):
        import hashlib

        def digest(data):
            if isinstance(data, str):
                data = data.encode()
            return hashlib.sha256(data).hexdigest()

        sid = "01a00000-0000-7000-8000-000000000004"
        rollout = self.home / f".codex/archived_sessions/rollout-2026-03-01T10-00-00-{sid}.jsonl"
        rollout.parent.mkdir(parents=True)

        def message(text):
            return json.dumps({"timestamp": "2026-03-01T10:00:00Z", "type": "response_item",
                               "payload": {"type": "message", "role": "user",
                                           "content": [{"type": "input_text", "text": text}]}}) + "\n"

        prefix = message("A") + "{broken\n" + message("B")
        machine = self.config["machine"]
        ids = [digest("\0".join([machine, "codex", sid, str(i), digest(text)]))[:32]
               for i, text in enumerate(("A", "B"))]
        key = "staging:history:v1:" + digest(json.dumps([machine, "codex", sid], separators=(",", ":")))
        seed = self.temp / "history-seed"
        seed.write_text(json.dumps({key: json.dumps({
            "bytes": len(prefix.encode()), "sha256": digest(prefix), "messages": 2,
            "idsSha256": digest("".join(item + "\n" for item in ids)), "invalidLines": 1,
            "voiceSegments": 0,
        })}))
        stage = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        cli = ("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1",
               "--stage-seed", str(seed))
        env = self.env | {"BUN": BUN, "SSH_ORIGINAL_COMMAND": "export --since -1"}
        rollout.write_text(prefix + "".join(message(f"new {i}") for i in range(20)))
        self.cli(*cli, env=env)
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute("SELECT seq,text FROM messages ORDER BY seq").fetchall(),
                             [(i + 2, f"new {i}") for i in range(20)])
        signatures = Path(str(stage) + ".signatures.json")
        self.assertIn(key, json.loads(signatures.read_text()))

    def test_stage_accepts_metadata_only_codex_rollout(self):
        sid = "01a00000-0000-7000-8000-000000000003"
        rollout = self.home / f".codex/archived_sessions/rollout-2026-03-01T10-00-00-{sid}.jsonl"
        rollout.parent.mkdir(parents=True)
        rollout.write_text(json.dumps({"type": "session_meta", "payload": {"id": sid}}) + "\n")
        seed = self.temp / "seed"
        seed.write_text("{}")
        stage = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        self.cli("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1",
                 "--stage-seed", str(seed),
                 env=self.env | {"BUN": BUN, "SSH_ORIGINAL_COMMAND": "export --since -1"})
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute("SELECT count(*) FROM messages").fetchone(), (0,))
        self.assertIn(f"codex:{rollout}", json.loads(Path(str(stage) + ".signatures.json").read_text()))

    def test_stage_does_not_capture_positions_from_malformed_jsonl(self):
        sid = "01a00000-0000-7000-8000-000000000002"
        rollout = self.home / f".codex/archived_sessions/rollout-2026-03-01T10-00-00-{sid}.jsonl"
        rollout.parent.mkdir(parents=True)

        def message(text):
            return json.dumps({"timestamp": "2026-03-01T10:00:00Z", "type": "response_item",
                               "payload": {"type": "message", "role": "user",
                                           "content": [{"type": "input_text", "text": text}]}}) + "\n"

        seed = self.temp / "seed"
        seed.write_text("{}")
        stage = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        cli = ("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1",
               "--stage-seed", str(seed))
        env = self.env | {"BUN": BUN, "SSH_ORIGINAL_COMMAND": "export --since -1"}
        for invalid in [message("A") + "{broken\n" + message("C"),
                        message("A").rstrip("\n"), message("A") + "42\n",
                        message("A").replace('[{"type": "input_text", "text": "A"}]', '42'),
                        message("A").replace('"text": "A"', '"text": 42'),
                        message("A").replace('{"timestamp"', '{"ordinal": 10, "timestamp"') +
                        message("B").replace('{"timestamp"', '{"ordinal": 5, "timestamp"')]:
            rollout.write_text(invalid)
            failed = self.cli(*cli, env=env, ok=False)
            self.assertEqual(failed.stdout, "")
            self.assertIn("staging input incomplete or changed", failed.stderr)
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute("SELECT count(*) FROM messages").fetchone(), (0,))
        rollout.write_text(message("A") + message("B") + message("C"))
        self.cli(*cli, env=env)
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute("SELECT seq,text FROM messages ORDER BY seq").fetchall(),
                             [(0, "A"), (1, "B"), (2, "C")])
        self.assertEqual(len(json.loads(Path(str(stage) + ".signatures.json").read_text())
                             [f"codex:{rollout}"].split(":")), 5)

    def test_stage_discards_tool_output_with_legacy_payload(self):
        import io
        import sessions_sync as sync

        sid = "01a00000-0000-7000-8000-000000000001"
        rollout = self.home / f".codex/archived_sessions/rollout-2026-03-01T10-00-00-{sid}.jsonl"
        rollout.parent.mkdir(parents=True)
        record = {"timestamp": "2026-03-01T10:00:00Z", "type": "response_item", "payload": {
            "type": "function_call_output", "call_id": "fixture",
            "output": 'DEMO_TOKEN=fixture-12345" tail', "password": "example-password-value",
        }}
        rollout.write_text(json.dumps(record) + "\n")
        seed = self.temp / "seed"
        seed.write_text("{}")
        receiver = self.temp / "receiver.sqlite"
        with closing(sqlite3.connect(receiver)) as con, con:
            con.executescript(SESSIONS_SQL)
            con.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
        response = self.cli("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1",
                            "--stage-seed", str(seed),
                            env=self.env | {"BUN": BUN, "SSH_ORIGINAL_COMMAND": "export --since -1"})
        sync.import_stream(receiver, io.BytesIO(response.stdout.encode()), "receiver")
        with closing(sqlite3.connect(receiver)) as con:
            self.assertEqual(con.execute("SELECT count(*) FROM messages WHERE session_id=?", (sid,)).fetchone(), (0,))

    def test_full_stage_delivers_committed_prefix_then_reports_protected_capacity(self):
        cass = self.temp / "cass.sqlite"
        self.config["cass_db"] = str(cass)
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        with closing(sqlite3.connect(cass)) as con, con:
            con.executescript("""
                CREATE TABLE agents(id, name);
                CREATE TABLE workspaces(id, path);
                CREATE TABLE conversations(id, agent_id, workspace_id, title, external_id, started_at);
                CREATE TABLE messages(conversation_id, idx, role, author, created_at, content);
                INSERT INTO conversations VALUES(7, NULL, NULL, 'Batch', 'batch', 1772359200000);
            """)
            con.executemany("INSERT INTO messages VALUES(7, ?, 'user', 'user', 1772359200000, ?)",
                            [(0, "a" * 600_000), (1, "b" * 600_000)])
        seed = self.temp / "seed.json"
        seed.write_text("{}")
        cli = ("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1",
               "--stage-seed", str(seed))

        def pull(since, ok=True):
            return self.cli(*cli, env=self.env | {"BUN": BUN,
                            "SSH_ORIGINAL_COMMAND": f"export --since {since}"}, ok=ok)

        failed = self.cli(BUN, "export.ts", "--apply", "--out=db", "--stage-max-mib=1", f"--stage-seed={seed}", ok=False)
        self.assertIn("database or disk is full", failed.stderr)
        self.assertEqual(failed.stdout, "")
        first = pull(-1)
        footer = json.loads(first.stdout.splitlines()[-1])[1]
        self.assertEqual(footer["messages"], 1)
        self.assertEqual(pull(-1).stdout, first.stdout, "unacknowledged pull must be replayable")
        result = pull(footer["max_updated_at"] - 120_000, ok=False)
        self.assertIn("source staging deferred; retry at", result.stderr)
        # Translate the synthetic timeline without adding any source record.
        # The acknowledged cursor remains two minutes behind the same record.
        stage_path = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        shift = 60 * 60_000
        with closing(sqlite3.connect(stage_path)) as con, con:
            con.execute("UPDATE messages SET updated_at=updated_at-?", (shift,))
            con.execute("UPDATE export_state SET value=CAST(value AS INTEGER)-? WHERE key='sessions:write_clock'", (shift,))
        with closing(sqlite3.connect(stage_path)) as con:
            con.execute("VACUUM")
        blocked = pull(footer["max_updated_at"] - 120_000 - shift, ok=False)
        self.assertEqual(blocked.stdout, "")
        self.assertIn("staging capacity blocked: cutoff=", blocked.stderr)
        self.assertRegex(blocked.stderr, r"available_bytes=\d+")
        self.assertIn("reclaimable_rows=0", blocked.stderr)
        self.assertIn("pending_estimated_bytes=", blocked.stderr)

        stage = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        self.assertLessEqual(stage.stat().st_size, 1024**2)
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute("SELECT text FROM messages").fetchall(), [("a" * 600_000,)])
        self.assertFalse(Path(str(stage) + ".signatures.json").exists())

    def test_stage_paces_fast_pulls_and_delivers_entire_backlog(self):
        self.check_stage_pacing([260_000] * 6, 1)

    def test_stage_counts_previous_capture_with_mixed_batches(self):
        self.check_stage_pacing([300_000, 32_000, 300_000, 64_000, 260_000, 240_000], 1)

    def test_stage_admits_three_wide_records_across_replay_intervals(self):
        self.check_stage_pacing([400_000] * 3, 1, (0, 0, 0, 33, 33, 33))

    def test_stage_reserves_space_for_a_larger_following_record(self):
        self.check_stage_pacing([330_000, 330_000, 400_000], 1, (0, 0, 20, 20, 20, 20))

    def test_stage_reserves_space_after_a_small_intermediate_record(self):
        self.check_stage_pacing([330_000, 80_000, 680_000], 1, (0, 0, 20, 20, 20, 20))

    def test_stage_accepts_small_updates_at_the_maintenance_interval(self):
        self.check_stage_pacing([3, 3, 3, 3], 1, (0, 20, 20, 20), append_each_poll=True)

    def check_stage_pacing(self, sizes, initial_successes, intervals=(0, 0, 0) + (20,) * 12, *, append_each_poll=False):
        cass = self.temp / "cass.sqlite"
        self.config["cass_db"] = str(cass)
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        with closing(sqlite3.connect(cass)) as con, con:
            con.executescript("""
                CREATE TABLE agents(id, name);
                CREATE TABLE workspaces(id, path);
                CREATE TABLE conversations(id, agent_id, workspace_id, title, external_id, started_at);
                CREATE TABLE messages(conversation_id, idx, role, author, created_at, content);
                INSERT INTO conversations VALUES(7, NULL, NULL, 'Batch', 'batch', 1772359200000);
            """)
            con.executemany("INSERT INTO messages VALUES(7, ?, 'user', 'user', 1772359200000, ?)",
                            [(i, chr(97+i)*sizes[i]) for i in range(1 if append_each_poll else len(sizes))])
        seed = self.temp / "seed.json"
        seed.write_text("{}")
        cli = ("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1",
               "--stage-seed", str(seed))

        def pull(since, ok=True):
            return self.cli(*cli, env=self.env | {"BUN": BUN,
                            "SSH_ORIGINAL_COMMAND": f"export --since {since}"}, ok=ok)

        import io
        import sessions_sync as sync
        receiver = self.temp / "receiver.sqlite"
        with closing(sqlite3.connect(receiver)) as con, con:
            con.executescript(SESSIONS_SQL)
            con.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
        stage = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        since = -1
        for attempt, minutes in enumerate(intervals):
            if minutes:
                if append_each_poll:
                    with closing(sqlite3.connect(cass)) as con, con:
                        con.execute("INSERT INTO messages VALUES(7, ?, 'user', 'user', 1772359200000, ?)",
                                    (attempt, chr(97 + attempt) * sizes[attempt]))
                shift = minutes * 60_000
                with closing(sqlite3.connect(stage)) as con, con:
                    con.execute("UPDATE messages SET updated_at=updated_at-?", (shift,))
                    con.execute("UPDATE export_state SET value=CAST(value AS INTEGER)-? WHERE key IN "
                                "('sessions:write_clock','staging:replay_floor')", (shift,))
                since -= shift
            response = subprocess.run(
                cli, cwd=ROOT, env=self.env | {"BUN": BUN, "SSH_ORIGINAL_COMMAND": f"export --since {since}"},
                text=True, capture_output=True, timeout=30,
            )
            if append_each_poll:
                self.assertEqual(response.returncode, 0, response.stderr)
            elif not minutes:
                self.assertEqual(response.returncode == 0, attempt < initial_successes, response.stderr)
            if response.returncode:
                self.assertEqual(response.stdout, "")
                self.assertIn("source staging deferred; retry at", response.stderr)
            else:
                result = sync.import_stream(receiver, io.BytesIO(response.stdout.encode()), "receiver")
                since = sync.next_cursor(result["source"]["max_updated_at"], since)
            self.assertLessEqual(stage.stat().st_size, 1024**2)
        with closing(sqlite3.connect(receiver)) as con:
            self.assertEqual(con.execute("SELECT seq,text FROM messages ORDER BY seq").fetchall(),
                             [(i, chr(97+i)*sizes[i]) for i in range(len(sizes))])
            self.assertEqual(con.execute("SELECT count(DISTINCT id) FROM messages").fetchone(), (len(sizes),))

    def test_full_legacy_stage_reclaims_acknowledged_rows_before_schema_upgrade(self):
        stage = self.temp / "legacy-full.sqlite"
        cursor = int(time.time() * 1000) - 120_000
        with closing(sqlite3.connect(stage)) as con:
            con.executescript(SESSIONS_SQL)
            con.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
            con.execute("PRAGMA max_page_count=256")
            con.execute("INSERT INTO sessions(session_id,machine,cli) VALUES('owned','local','codex')")
            con.execute("INSERT INTO messages(id,content_hash,session_id,role,text,updated_at) VALUES('keep','hash','owned','user','keep',?)",
                        (cursor + 120_000,))
            con.commit()
            for index in range(10_000):
                try:
                    con.execute("INSERT INTO messages(id,content_hash,session_id,role,text,updated_at) VALUES(?,'hash','owned','user',?,?)",
                                (f"old-{index}", "x" * 2800, cursor - 31 * 60_000))
                    con.commit()
                except sqlite3.OperationalError as error:
                    self.assertIn("full", str(error))
                    break
            else:
                self.fail("fixture did not reach its page limit")
        code = f"""
import {{ SessionsDb }} from "./db.ts";
const db = await SessionsDb.open({json.dumps(str(stage))}, 1, {{ since: {cursor}, machine: "local" }});
await db.close();
"""
        self.cli(BUN, "-e", code)
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute("SELECT id FROM messages").fetchall(), [("keep",)])
            self.assertEqual(con.execute("SELECT value FROM export_state WHERE key='staging:replay_floor'").fetchone(),
                             (str(cursor - 30 * 60_000),))
            self.assertIn("source_fingerprint", {row[1] for row in con.execute("PRAGMA table_info(messages)")})
        self.assertLessEqual(stage.stat().st_size, 1024**2)

    def test_stage_reclaims_acknowledged_space_across_more_than_its_budget(self):
        import io
        import sessions_sync as sync

        cass = self.temp / "cass.sqlite"
        self.config["cass_db"] = str(cass)
        (self.cfg / "config.json").write_text(json.dumps(self.config))
        stage = self.home / ".local/state/agent-sessions/source-stage.sqlite3"
        stage.parent.mkdir(parents=True)
        seed = self.temp / "seed.json"
        seed.write_text("{}")
        receiver = self.temp / "receiver.sqlite"
        now = int(time.time() * 1000)
        aged = [("one", "a" * 450_000, now - 70 * 60_000),
                ("two", "b" * 450_000, now - 35 * 60_000)]
        for db in (stage, receiver):
            with closing(sqlite3.connect(db)) as con, con:
                con.executescript(SESSIONS_SQL)
                con.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
        with closing(sqlite3.connect(stage)) as con, con:
            con.execute("INSERT INTO sessions(session_id,machine,cli,title) VALUES('aged','local','codex','Aged')")
            con.executemany("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at) "
                            "VALUES(?,'h','aged',0,'user',?,?)", aged)
        with closing(sqlite3.connect(cass)) as con, con:
            con.executescript("""
                CREATE TABLE agents(id, name);
                CREATE TABLE workspaces(id, path);
                CREATE TABLE conversations(id, agent_id, workspace_id, title, external_id, started_at);
                CREATE TABLE messages(conversation_id, idx, role, author, created_at, content);
                INSERT INTO conversations VALUES(7, NULL, NULL, 'Batch', 'fresh', 1772359200000);
            """)
            con.execute("INSERT INTO messages VALUES(7, 0, 'user', NULL, 1772359200000, ?)", ("c" * 320_000,))

        def transfer(since):
            response = self.cli("python3", "sessions_sync.py", "serve-source", "--stage-max-mib", "1",
                                "--stage-seed", str(seed),
                                env=self.env | {"BUN": BUN, "SSH_ORIGINAL_COMMAND": f"export --since {since}"})
            result = sync.import_stream(receiver, io.BytesIO(response.stdout.encode()), "receiver")
            self.assertLessEqual(stage.stat().st_size, 1024**2)
            return sync.next_cursor(result["source"]["max_updated_at"], since)

        cursor = transfer(-1)
        self.assertEqual(cursor, aged[-1][2] - sync.MARGIN_MS)
        cursor = transfer(cursor)
        with closing(sqlite3.connect(cass)) as con, con:
            con.execute("INSERT INTO messages VALUES(7, 1, 'user', NULL, 1772359200000, ?)", ("d" * 320_000,))
        shift = 40 * 60_000
        with closing(sqlite3.connect(stage)) as con, con:
            con.execute("UPDATE messages SET updated_at=updated_at-?", (shift,))
            con.execute("UPDATE export_state SET value=CAST(value AS INTEGER)-? WHERE key IN "
                        "('sessions:write_clock','staging:replay_floor')", (shift,))
        with closing(sqlite3.connect(stage)) as con:
            con.execute("VACUUM")  # discard overflow pages used only by the synthetic clock shift
        cursor = transfer(cursor - shift)
        self.assertEqual(transfer(cursor), cursor)
        with closing(sqlite3.connect(receiver)) as con:
            expected = [("aged", 0, "a", 450_000), ("aged", 0, "b", 450_000),
                        ("fresh", 0, "c", 320_000), ("fresh", 1, "d", 320_000)]
            self.assertEqual(con.execute(
                "SELECT session_id, seq, substr(text,1,1), length(text) "
                "FROM messages ORDER BY session_id, seq, text"
            ).fetchall(), expected)
            self.assertEqual(con.execute("SELECT title FROM sessions ORDER BY session_id").fetchall(),
                             [("Aged",), ("Batch",)])

    def test_staged_tool_trail_reclaims_acknowledged_rows_outside_overlap(self):
        from datetime import datetime, timezone

        stage = self.temp / "tool-stage.sqlite"
        cursor = int(time.time() * 1000)
        stamp = datetime.fromtimestamp(cursor / 1000, timezone.utc).isoformat()
        env = self.env | {"SESSIONS_TOOL_TRAIL": "1", "SESSIONS_TOOL_TRAIL_SINCE": str(cursor - 1000)}
        opener = f'import {{ SessionsDb }} from "./db.ts"; const db = await SessionsDb.open({json.dumps(str(stage))}, 4);'
        self.cli(BUN, "-e", opener + f"""
            await db.upsertSession({json.dumps(SESSION)}, [
              {{ role: "user", content: "Question", created_at: {json.dumps(stamp)} }},
              {{ role: "assistant", content: "[Tool: exec]", created_at: {json.dumps(stamp)},
                 toolTrail: [{{ tool: "older", summary: "delivered" }}, {{ tool: "newer", summary: "replay" }}] }},
            ]);
            await db.close();
        """, env=env)
        with closing(sqlite3.connect(stage)) as db, db:
            db.execute("UPDATE tool_trail SET stage_updated_at=? WHERE tool='older'", (cursor - 31 * 60_000,))
            db.execute("UPDATE tool_trail SET stage_updated_at=? WHERE tool='newer'", (cursor - 10 * 60_000,))
        self.cli(BUN, "-e", opener + f'await db.drainStage({cursor}, "local"); await db.close();', env=env)
        with closing(sqlite3.connect(stage)) as db:
            self.assertEqual(db.execute("SELECT tool,summary FROM tool_trail").fetchall(), [("newer", "replay")])
            self.assertEqual(db.execute("SELECT text FROM messages").fetchall(), [("Question",)])
            self.assertEqual(db.execute("SELECT value FROM export_state WHERE key='staging:replay_floor'").fetchone(),
                             (str(cursor - 30 * 60_000),))
        rejected = self.cli(BUN, "-e", opener + f'await db.drainStage({cursor - 31 * 60_000}, "local");',
                            env=env, ok=False)
        self.assertIn("below replay floor", rejected.stderr)

    def test_stage_mutable_prefix_keeps_room_after_merging_old_payload_metadata(self):
        stage = self.temp / "mutable.sqlite"
        cursor = int(time.time() * 1000)
        code = f"""
import {{ SessionsDb, StageBatchReady }} from "./db.ts";
const db = await SessionsDb.open({json.dumps(str(stage))}, 1);
const session = {json.dumps(SESSION)};
const first = {{ role: "user", content: "small", model: "original",
  extra: {{ nested: {{ old: true }} }}, heavy: [{{ payload: "original" }}] }};
const large = {{ role: "user", content: "a".repeat(520_000), extra: {{ kept: true }} }};
const observed = {{ ...large, extra: {{ added: true }} }};
const phase = Bun.argv.at(-1);
if (phase === "seed") {{
  await db.upsertSession(session, [first, large]);
}} else if (phase === "observe") {{
  await db.upsertSession(session, [first, observed]);
}} else if (phase === "observe-old-form") {{
  await db.upsertSession(session, [first, large]);
}} else if (phase === "observe-latest") {{
  await db.upsertSession(session, [first, {{ ...large, extra: {{ latest: true }} }}]);
}} else {{
  await db.drainStage(Number(Bun.env.FIXTURE_SINCE ?? {cursor - 10 * 60_000}), "local");
  try {{ await db.upsertSession(session, [
    {{ ...first, model: "second", heavy: [{{ payload: "second" }}],
      extra: {{ nested: {{ added: true }} }} }}, large,
    {{ role: "user", content: "b".repeat(520_000) }},
  ]); }} catch (error) {{
    if (!(error instanceof StageBatchReady)) throw error;
  }}
}}
await db.close();
"""
        self.cli(BUN, "-e", code, "--", "seed")
        self.cli(BUN, "-e", code, "--", "observe")
        self.cli(BUN, "-e", code, "--", "observe-old-form")
        self.cli(BUN, "-e", code, "--", "observe-latest")
        with closing(sqlite3.connect(stage)) as con, con:
            con.execute("UPDATE messages SET updated_at = ? WHERE seq = 1", (cursor - 51 * 60_000,))
            con.execute("UPDATE messages SET updated_at = ? WHERE seq = 0", (cursor - 35 * 60_000,))
            merged, = con.execute("SELECT extra FROM messages WHERE seq = 1").fetchone()
            self.assertEqual(json.loads(merged), {"kept": True, "added": True, "latest": True})
        self.cli(BUN, "-e", code, "--", "resume")
        with closing(sqlite3.connect(stage)) as con, con:
            stamp, = con.execute("SELECT max(updated_at) FROM messages").fetchone()
            self.assertEqual(con.execute("SELECT count(*) FROM messages WHERE seq = 2").fetchone(), (0,))
            elapsed = 40 * 60_000
            con.execute("UPDATE messages SET updated_at=updated_at-?", (elapsed,))
            con.execute("UPDATE export_state SET value=CAST(value AS INTEGER)-? WHERE key IN "
                        "('sessions:write_clock','staging:replay_floor')", (elapsed,))
        self.cli(BUN, "-e", code, "--", "resume",
                 env=self.env | {"FIXTURE_SINCE": str(stamp - elapsed - 120_000)})
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute(
                "SELECT seq, length(text) FROM messages ORDER BY seq"
            ).fetchall(), [(0, 5), (2, 520_000)])
            model, extra, heavy = con.execute(
                "SELECT model,extra,heavy FROM messages WHERE seq = 0"
            ).fetchone()
            self.assertEqual(model, "original")
            self.assertEqual(json.loads(extra)["nested"], {"old": True, "added": True})
            self.assertIsNone(heavy)

    def test_stage_retries_new_payload_after_eviction_of_replay_evidence(self):
        stage = self.temp / "evict.sqlite"
        cursor = int(time.time() * 1000)
        code = f"""
import {{ SessionsDb }} from "./db.ts";
const db = await SessionsDb.open({json.dumps(str(stage))}, 1);
const phase = Bun.argv.at(-1);
if (phase === "drain") await db.drainStage({cursor}, "local");
if (phase === "write") await db.upsertSession({json.dumps(SESSION)}, [
  {{ role: "user", content: "q".repeat(960_000) }},
]);
await db.close();
"""
        self.cli(BUN, "-e", code, "--", "seed")
        with closing(sqlite3.connect(stage)) as con, con:
            con.execute("INSERT INTO sessions(session_id,machine,cli) VALUES('legacy','local','codex')")
            con.executemany("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at) "
                            "VALUES(?,'h','legacy',0,'tool','synthetic',?)",
                            [(f"old-{i}", cursor - 31 * 60_000) for i in range(500)] + [("protected", cursor)])
        self.cli(BUN, "-e", code, "--", "drain")
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute("SELECT count(*) FROM stage_delivered").fetchone(), (500,))
        self.cli(BUN, "-e", code, "--", "write")
        with closing(sqlite3.connect(stage)) as con:
            self.assertEqual(con.execute(
                "SELECT length(text) FROM messages ORDER BY length(text)"
            ).fetchall(), [(9,), (960_000,)])
            self.assertLess(con.execute("SELECT count(*) FROM stage_delivered").fetchone()[0], 500)
        self.assertLessEqual(stage.stat().st_size, 1024**2)

    def test_stage_replayed_prefix_and_late_metadata_enrichment(self):
        stage = self.temp / "stage.sqlite"
        cursor = int(time.time() * 1000)
        code = f"""
import {{ SessionsDb }} from "./db.ts";
const path = {json.dumps(str(stage))};
const session = {json.dumps(SESSION)};
const prefix = {json.dumps(MESSAGES[:2])};
const db = await SessionsDb.open(path, 1);
const phase = Bun.argv.at(-1);
if (phase === "seed") {{
  await db.upsertSession(session, [prefix[0]]);
}} else {{
  await db.drainStage({cursor}, "local");
  if (phase === "resume") await db.upsertSession(session, prefix);
  if (phase === "enrich") await db.upsertSession(session, [
    {{ ...prefix[0], extra: {{ added: "late metadata" }}, heavy: [{{ payload: "late" }}] }}, prefix[1],
  ]);
}}
await db.close();
"""
        # Seed the old, confirmed prefix and a newer watermark on the same
        # session so reclaim can pass the oldest timestamp.
        self.cli(BUN, "-e", code, "--", "seed")
        with closing(sqlite3.connect(stage)) as con, con:
            original, = con.execute("SELECT id FROM messages").fetchone()
            con.execute("UPDATE messages SET updated_at = ?", (cursor - 31 * 60_000,))
            con.execute(
                "INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at) "
                "VALUES('watermark','w','fixture',99,'tool','watermark',?)", (cursor,),
            )
        self.cli(BUN, "-e", code, "--", "resume")
        with closing(sqlite3.connect(stage)) as con:
            self.assertIsNone(con.execute("SELECT id FROM messages WHERE id = ?", (original,)).fetchone())
            self.assertEqual(con.execute("SELECT count(*) FROM messages").fetchone(), (2,))
        self.cli(BUN, "-e", code, "--", "enrich")
        with closing(sqlite3.connect(stage)) as con:
            heavy, timestamp, extra = con.execute(
                "SELECT heavy,updated_at,extra FROM messages WHERE id = ?", (original,)).fetchone()
            self.assertEqual(json.loads(extra)["added"], "late metadata")
            self.assertGreater(timestamp, cursor)
            self.assertIsNone(heavy)
            self.assertEqual(con.execute("SELECT count(*) FROM messages").fetchone(), (3,))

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
                "VALUES(?, 'hash', ?, 0, 'user', 'staged dialogue', ?, zeroblob(65536))",
                ((key, "historic" if key in {"old", "edge"} else "recent", value) for key, value in rows))
        # A stale request first gets the previously committed rows, even
        # when this request would allow a reclaim. Exercise reclaim separately
        # here to check each of its precise boundary conditions.
        first = [json.loads(line) for line in pull(first_ack).stdout.splitlines()]
        self.assertEqual(state(), (-1, dict(rows)))
        self.cli(BUN, "export.ts", "--apply", "--out=db", "--stage-max-mib=1",
                 f"--stage-since={first_ack}")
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
    test_capture_tool_inputs_from_rollout_and_expire_only_trail = None
    # The base test runs once under FileMode.
    test_file_legacy_heavy_and_restore = None
    test_filtered_update_preserves_ids_and_sequences_from_the_old_writer = None
    test_stage_paces_fast_pulls_and_delivers_entire_backlog = None
    test_stage_counts_previous_capture_with_mixed_batches = None
    test_stage_admits_three_wide_records_across_replay_intervals = None
    test_full_stage_delivers_committed_prefix_then_reports_protected_capacity = None
    test_stage_reclaims_acknowledged_space_across_more_than_its_budget = None
    test_stage_mutable_prefix_keeps_room_after_merging_old_payload_metadata = None
    test_stage_retries_new_payload_after_eviction_of_replay_evidence = None
    test_stage_replayed_prefix_and_late_metadata_enrichment = None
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
            ("rw", ["sessions"], "writer"),
            ("ro", ["sessions"], "reader"),
            ("ro", ["sessions"], "backup"),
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
        for namespace in ("sessions",):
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
            "SESSIONS_DB_AUTH_TOKEN_FILE": str(self.temp / "writer.token"),
        }
        self.reader = self.writer | {"SESSIONS_DB_AUTH_TOKEN_FILE": str(self.temp / "reader.token")}
        self.backup = self.writer | {
            "SESSIONS_DB_AUTH_TOKEN_FILE": str(self.temp / "backup.token"),
        }
        self.sql("sessions", SESSIONS_SQL + WORDS_SQL)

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

    def check_ask(self, env, *args, ok=True):
        return json.loads(self.cli("python3", str(ROOT.parent / "ask/ask"), *args, "--json", env=env, ok=ok).stdout)

    def route_by_host(self, env):
        url = f"http://127.0.0.1:{self.api}"
        routed = env | {"SESSIONS_DB_URL": url, "SESSIONS_DB_HOST": "sessions.sessions-db.internal"}
        return routed

    def test_http_reads_dump_and_partial_write(self):
        self.rebuild(SESSION, [{**m, "heavy": None} for m in MESSAGES], self.writer)
        self.rebuild(SESSION, [{**m, "heavy": None} for m in MESSAGES])
        enriched = [MESSAGES[0], {**MESSAGES[1], "model": "fixture-model"}, MESSAGES[2]]
        # A failed metadata update must leave the backup watermark unchanged.
        self.sql("sessions", """CREATE TRIGGER fail_update BEFORE UPDATE ON messages
                               BEGIN SELECT RAISE(ABORT, 'synthetic index failure'); END;""")
        failed = self.rebuild(SESSION, enriched, self.writer, ok=False)
        self.assertIn("synthetic index failure", failed.stderr)
        self.sql("sessions", "DROP TRIGGER fail_update;")

        out = self.temp / "backup"
        state = self.temp / "backup.state"
        dump = (BUN, "dump.ts", "--dir", str(out), "--state", str(state))
        self.cli(*dump, env=self.backup)
        previous = int(state.read_text())
        self.rebuild(SESSION, enriched, self.writer)
        self.rebuild(SESSION, enriched)
        self.cli(*dump, env=self.backup)
        self.assertGreater(int(state.read_text()), previous)
        self.assertIn("0 הודעות", self.cli(*dump, env=self.backup).stdout)
        self.assertEqual(len(list(out.glob("*.sql.gz"))), 2)
        con = self.restored(out)
        self.assertEqual(con.execute("SELECT count(*) FROM messages").fetchone()[0], 2)
        self.assertEqual(con.execute("SELECT model, heavy FROM messages WHERE role='assistant'").fetchone(),
                         ("fixture-model", None))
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
            "SESSIONS_DB_URL": f"http://unknown.localhost:{self.api}",
        }, "hello", "--sessions", ok=False)["results"][0])

    def test_normal_export_retry_viewer_and_paged_session(self):
        writer = self.route_by_host(self.writer)
        reader = self.route_by_host(self.reader)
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
            result = self.check_ask(reader | {"SESSIONS_DB_HOST": bad_route}, "sample", "--sessions", ok=False)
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

    def test_central_pull_retries_a_committed_stage_without_forwarding_heavy(self):
        source_home = self.temp / "source-home"
        cfg = source_home / ".config/agent-sessions"
        stage = source_home / ".local/state/agent-sessions/source-stage.sqlite3"
        cfg.mkdir(parents=True)
        stage.parent.mkdir(parents=True)
        (cfg / "config.json").write_text(json.dumps({
            "machine": "source-secondary", "db_path": str(source_home / "unused.sqlite"),
            "project_roots": [str(self.temp)], "repos": {"local": str(self.repo)}, "default": "local",
        }))
        stage.with_suffix(".sqlite3.signatures.json").write_text("{}")
        stamp = int(time.time() * 1000)
        large_blob = bytes(range(256)) * 9000
        with closing(sqlite3.connect(stage)) as con, con:
            con.executescript(SESSIONS_SQL)
            con.executescript("""ALTER TABLE messages ADD COLUMN heavy BLOB;
                CREATE TABLE tool_trail(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
                    ts INTEGER, tool TEXT NOT NULL, summary TEXT NOT NULL, stage_updated_at INTEGER NOT NULL);
                CREATE INDEX idx_tool_trail_stage ON tool_trail(stage_updated_at);
            """)
            con.execute("INSERT INTO tool_trail VALUES('tool-fixture','partial',2,?,'exec','fixture',?)",
                        (stamp, stamp + 1))
            con.execute("INSERT INTO sessions(session_id,machine,cli,title) "
                        "VALUES('partial','source-secondary','codex','Committed metadata')")
            con.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                        "VALUES('partial-legacy','hash','partial',1,'assistant','staged answer',?,?)", (stamp, large_blob))
        ssh = self.temp / "stage-source.py"
        ssh.write_text(
            "import os, subprocess, sys\n"
            f"os.environ['HOME'] = {str(source_home)!r}\n"
            "os.environ.pop('AGENT_SESSIONS_CONFIG', None)\n"
            "os.environ['SSH_ORIGINAL_COMMAND'] = sys.argv[1]\n"
            f"rc = subprocess.run([sys.executable,{str(ROOT / 'sessions_sync.py')!r},"
            "'serve-source','--stage-max-mib','4']).returncode\n"
            "sys.exit(rc or int(os.environ.get('FIXTURE_SOURCE_FAIL','0')))\n"
        )
        sync_cfg = self.cfg / "sync.json"
        sync_cfg.write_text(json.dumps({"peers": [{
            "name": "source", "machine": "source-secondary", "direction": "pull",
            "ssh": ["python3", str(ssh)],
        }]}))
        writer = self.route_by_host(self.writer) | {
            "AGENT_SESSIONS_WRITER_MACHINE": "central-host",
            "AGENT_SESSIONS_SYNC_CONFIG": str(sync_cfg),
            "SESSIONS_TOOL_TRAIL": "1", "SESSIONS_TOOL_TRAIL_SINCE": str(stamp - 1000),
        }
        cli = (BUN, "pull.ts", "--peer", "source")
        self.cli(*cli, env=writer | {"FIXTURE_SOURCE_FAIL": "17"}, ok=False)
        success = json.loads(self.cli(*cli, env=writer).stdout)
        self.assertEqual((success["since"], success["next"], success["message"]), (-1, stamp + 1 - 120_000, 1))
        self.assertEqual(success["tool"], 1)
        self.cli(*cli, env=writer)
        result = self.cli(BUN, "-e", """
            import { dbTarget, openIndex } from './connection';
            const db = openIndex(dbTarget());
            const { rows } = await db.execute("SELECT id,seq,tool,summary FROM tool_trail ORDER BY id");
            console.log(JSON.stringify(rows));
            db.close();
        """, env=self.route_by_host(self.writer))
        self.assertEqual(json.loads(result.stdout), [{"id": "tool-fixture", "seq": 2, "tool": "exec", "summary": "fixture"}])
        out = self.temp / "stage-receiver"
        self.cli(BUN, "dump.ts", "--dir", str(out), env=self.route_by_host(self.backup))
        con = self.restored(out)
        self.assertEqual(con.execute("SELECT id, seq, heavy FROM messages").fetchall(),
                         [("partial-legacy", 1, None)])
        self.assertEqual(con.execute("SELECT title FROM sessions").fetchall(), [("Committed metadata",)])

    def test_primary_pull_legacy_stream_and_retry(self):
        writer = self.route_by_host(self.writer)
        backup = self.route_by_host(self.backup)
        source_cfg = self.temp / "source.json"
        source_db = self.temp / "source.sqlite"
        source_cfg.write_text(json.dumps({"machine": "source-primary", "db_path": str(source_db)}))
        stamp = 1_800_000_000_000
        large_blob = bytes(range(256)) * 9000
        with closing(sqlite3.connect(source_db)) as con, con:
            con.executescript(SESSIONS_SQL)
            con.execute("ALTER TABLE messages ADD COLUMN heavy BLOB")
            con.execute("INSERT INTO sessions(session_id,machine,cli) VALUES('remote','source-primary','codex')")
            con.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                        "VALUES('remote-message','hash','remote',0,'user','legacyneedle',?,?)",
                        (stamp, b"\x00\xff"))
            con.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at) "
                        "VALUES('old-text','hash2','remote',1,'user',CAST(X'61FF00' AS TEXT),?)", (stamp,))
            con.execute("UPDATE messages SET heavy=? WHERE id='old-text'", (large_blob,))
            con.execute("INSERT INTO sessions(session_id,machine,cli,title) "
                        "VALUES('review','source-primary','codex','Guardian review')")
            con.executemany("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                            "VALUES(?,'hash',?,2,?,?,?,X'42')", [
                ("control-entry", "remote", "control", "control entry", stamp),
                ("tool-entry", "remote", "tool", "tool entry", stamp),
                ("marker-entry", "remote", "assistant", "[Tool: grep]", stamp),
                ("review-entry", "review", "user", "review entry", stamp),
            ])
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
        result = json.loads(self.cli(*cli, env=writer).stdout)
        self.assertEqual((result["since"], result["next"], result["message"]), (-1, stamp - 120_000, 6))
        self.assertEqual(json.loads(self.cli(*cli, env=writer).stdout)["since"], stamp - 120_000)
        out = self.temp / "backup"
        self.cli(BUN, "dump.ts", "--dir", str(out), env=backup)
        con = self.restored(out)
        self.assertEqual(con.execute("SELECT id,heavy FROM messages ORDER BY id").fetchall(),
                         [("old-text", None), ("remote-message", None)])
        self.assertEqual(con.execute("SELECT hex(text) FROM messages WHERE id='old-text'").fetchone()[0], "61FF00")
        self.assertIsNone(con.execute("SELECT 1 FROM sessions WHERE session_id='review'").fetchone())
        self.assertEqual(self.check_ask(self.reader, "legacyneedle", "--sessions")["results"][0]["total"], 1)

        # Shared receiver, independent peer cursor, and an export-only endpoint.
        secondary_stamp = stamp + 1_000_000
        with closing(sqlite3.connect(source_db)) as source, source:
            source.execute("INSERT INTO sessions(session_id,machine,cli,title) "
                           "VALUES('vi-session','source-secondary','codex','First title')")
            source.execute("INSERT INTO messages(id,content_hash,session_id,seq,role,text,updated_at,heavy) "
                           "VALUES('vi-message','hash3','vi-session',0,'user','secondary needle',?,?)",
                           (secondary_stamp, b"private-blob"))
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
                         (-1, secondary_stamp - 120_000, 1))
        with closing(sqlite3.connect(source_db)) as source, source:
            source.execute("UPDATE sessions SET title='Metadata only' WHERE session_id='vi-session'")
        self.sql("sessions", "UPDATE export_state SET value = '" + str(secondary_stamp) +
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
        self.assertEqual(json.loads(self.cli(*cli, env=writer).stdout)["since"], secondary_stamp)



if __name__ == "__main__":
    unittest.main()
