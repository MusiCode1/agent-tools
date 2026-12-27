#!/usr/bin/env python3
"""Check the sessions CLI against SQLite and a loopback Hrana service."""
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import sqlite3
import subprocess
import sys
import threading
import unittest

from test_comms_parity import native, reference


def canonical(output):
    """Use placeholders for the wall clock in otherwise byte-for-byte comparisons."""
    import re
    output = re.sub(r'(search_checked_at": "|search_checked_at":"|נבדק ב־)\d{4}-\d\d-\d\dT[^"\s]+',
                    r"\1FIXTURE_CLOCK", output)
    return re.sub(r'("(?:attempt|check|success)_age_seconds":)\d+', r"\1FIXTURE_AGE", output)


class SessionParity(reference.SessionLookupTest):
    def ask(self, *args, **overrides):
        env = {**reference.fixture_env(self.home), "COLUMNS": "80", **overrides}
        baseline = subprocess.run([sys.executable, str(reference.ASK), *args], env=env, text=True,
                                  capture_output=True, timeout=30)
        result = native(args, env)
        self.assertEqual((baseline.returncode, baseline.stderr, canonical(baseline.stdout)),
                         (result.returncode, result.stderr, canonical(result.stdout)), args)
        return result

    # Recoll participation is exercised by the native knowledge integration suite.
    test_partial_search_survives_recoll_failures_in_both_orders = None
    test_recoll_permission_denied = None
    test_corrupt_database_preserves_healthy_knowledge = None
    test_mixed_filter_applies_to_sessions_only = None
    test_troubleshoot_preserves_sessions_when_required_metadata_fails = None
    test_field_expressions_never_reach_fts = None

    def test_opt_in_tool_trail(self):
        args = ("session", "--tools", "--json", "--", self.target)
        self.assertEqual(json.loads(self.ask(*args).stdout)["tool_trail"], [])
        with contextlib.closing(sqlite3.connect(self.home / "sessions.db")) as db, db:
            db.execute("create table tool_trail(id, session_id, seq, ts, tool, summary)")
            db.executemany("insert into tool_trail values(?,?,?,?,?,?)", [
                ("two", self.target, 3, 10, "Read", "sample.txt"),
                ("one", self.target, 1, 30, "Bash", "sample command"),
                ("other", "another-session", 1, 30, "Ignored", "different session"),
            ])
        normal = json.loads(self.ask("session", "--json", "--", self.target).stdout)
        with_tools = json.loads(self.ask(*args).stdout)
        self.assertEqual([row["tool"] for row in with_tools.pop("tool_trail")], ["Bash", "Read"])
        self.assertEqual(with_tools, normal)
        self.assertIn("[1] Bash sample command", self.ask("session", "--tools", "--", self.target).stdout)

    def test_hrana_batched_search_paged_read_and_status(self):
        path = self.home / "sessions.db"
        with contextlib.closing(sqlite3.connect(path)) as database, database:
            database.executemany("insert into messages values (?, 'user', 'fixture', ?, 'fixture message', ?)",
                                 [(self.target, seq, seq) for seq in range(2, 205)])
            database.execute("insert into messages_fts(messages_fts) values('rebuild')")
            database.execute("create table tool_trail(id, session_id, seq, ts, tool, summary)")
            database.execute("insert into tool_trail values(?,?,4,5,'exec','sample input')", ("one", self.target))
        requests = []
        reject = threading.Event()

        def cell(value):
            if value is None:
                return {"type": "null"}
            if isinstance(value, int):
                return {"type": "integer", "value": str(value)}
            return {"type": "text", "value": value}

        class Hrana(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                assert self.path == "/v3/pipeline"
                assert self.headers["Authorization"] == "Bearer fixture-bearer"
                if reject.is_set():
                    self.send_response(403)
                    self.end_headers()
                    return
                batch = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["requests"]
                assert batch[-1]["type"] == "close"
                requests.append([item["stmt"]["sql"] for item in batch[:-1]])
                response = []
                with contextlib.closing(sqlite3.connect(path)) as con:
                    for item in batch[:-1]:
                        stmt = item["stmt"]
                        params = [int(arg["value"]) if arg["type"] == "integer" else arg["value"] for arg in stmt["args"]]
                        cursor = con.execute(stmt["sql"], params)
                        result = {"cols": [{"name": col[0]} for col in cursor.description],
                                  "rows": [[cell(value) for value in row] for row in cursor]}
                        response.append({"type": "ok", "response": {"result": result}})
                body = json.dumps({"results": [*response, {"type": "ok"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        with ThreadingHTTPServer(("127.0.0.1", 0), Hrana) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                env = {"SESSIONS_DB_URL": f"http://127.0.0.1:{server.server_port}",
                       "SESSIONS_DB_AUTH_TOKEN": "fixture-bearer"}
                result = self.ask("--sessions", "fixture", "--json", **env)
                self.assertEqual(json.loads(result.stdout)["results"][0]["total"], 203)
                self.assertEqual([len(batch) for batch in requests], [2, 1, 1, 2, 1, 1])
                requests.clear()
                result = self.ask("session", "--json", "--", self.target, **env)
                self.assertEqual(len(json.loads(result.stdout)["messages"]), 204)
                self.assertEqual(sum("limit ? offset ?" in sql for batch in requests for sql in batch), 4)
                result = self.ask("session", "--json", "--tools", "--", self.target, **env)
                self.assertEqual(json.loads(result.stdout)["tool_trail"], [
                    {"seq": 4, "ts": 5, "tool": "exec", "summary": "sample input"},
                ])
                self.assertEqual(self.ask("--sessions", "--status", "--json", **env).returncode, 0)
                reject.set()
                self.assertEqual(self.ask("--sessions", "fixture", "--json", **env).returncode, 2)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
