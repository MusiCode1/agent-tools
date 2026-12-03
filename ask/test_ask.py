#!/usr/bin/env python3
"""Regression checks for session IDs, JSON metadata, word filtering and the comms source."""
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch


ASK = Path(__file__).with_name('ask')
from sessions_search_http import SessionsError, post
from sessions_search_service import PROJECT_ROWID_BUDGET, SearchHandler, SearchServer, WINNER_SQL


def rebuild_search_indexes(con):
    con.execute("insert into messages_fts(messages_fts) values('rebuild')")
    con.execute("insert into messages_words_fts(messages_words_fts) values('rebuild')")


def start_server(test, server):
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
    thread.start()
    test.addCleanup(thread.join)
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return f"http://127.0.0.1:{server.server_port}"


def hrana_cell(value):
    if value is None:
        return {"type": "null"}
    if isinstance(value, int):
        return {"type": "integer", "value": str(value)}
    return {"type": "text", "value": value}


class TestHranaHandler(BaseHTTPRequestHandler):
    """Run the actual service's SQL against small SQLite FTS fixtures."""
    def log_message(self, format, *args):
        pass

    def do_POST(self):
        server = self.server
        server.auth_calls += 1
        if self.headers.get("Host") != "sessions.localhost":
            self.send_error(404)
            return
        if self.headers.get("Authorization") != "Bearer synthetic":
            self.send_error(401)
            return
        if server.status:
            self.send_response(server.status)
            self.send_header("Location", "/redirect-target")
            self.end_headers()
            return
        requests = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["requests"]
        results = []
        with closing(sqlite3.connect(server.db.as_uri() + "?mode=ro", uri=True)) as con:
            for request in requests:
                if request["type"] == "close":
                    results.append({"type": "ok"})
                    continue
                sql = request["stmt"]["sql"]
                params = [int(a["value"]) if a["type"] == "integer" else a["value"]
                          for a in request["stmt"]["args"]]
                server.queries.append((sql, params))
                try:
                    cur = con.execute(sql, params)
                    result = {"cols": [{"name": c[0]} for c in cur.description],
                              "rows": [[hrana_cell(v) for v in row] for row in cur]}
                    results.append({"type": "ok", "response": {"result": result}})
                except sqlite3.Error:
                    results.append({"type": "error", "error": {"code": "SQLITE_ERROR"}})
        wire = json.dumps({"results": results}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(wire)))
        self.end_headers()
        self.wfile.write(wire)


class CountSearchHandler(SearchHandler):
    def do_POST(self):
        self.server.calls += 1
        super().do_POST()



class SessionsTransportTest(unittest.TestCase):
    def test_connect_timeout_means_server_unavailable(self):
        # Let urllib itself wrap the socket exception in URLError.
        with patch("http.client.HTTPConnection.connect", side_effect=TimeoutError):
            with self.assertRaises(SessionsError) as raised:
                post("http://127.0.0.1:1/search", {}, {}, timeout=1)
        self.assertEqual(raised.exception.status, 503)
        self.assertEqual(str(raised.exception), "sessions search server unavailable")

    def test_read_timeout_means_query_timed_out(self):
        with patch("http.client.HTTPConnection.request"), patch(
                "http.client.HTTPConnection.getresponse", side_effect=TimeoutError):
            with self.assertRaises(SessionsError) as raised:
                post("http://127.0.0.1:1/search", {}, {}, timeout=1)
        self.assertEqual(raised.exception.status, 504)
        self.assertEqual(str(raised.exception), "sessions search query timed out")


class SessionLookupTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='ask-session-test-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        db = self.home / 'sessions.db'
        self.target = '--home-user--/common-d3bf0b65/2026-11-05_d3bf0b65_target'
        sibling = '--home-user--/common-d3bf0b65/2026-11-05_a88383c9_sibling'
        with closing(sqlite3.connect(db)) as con, con:
            con.execute('create table sessions (session_id text primary key, machine text, cli text, project text, cwd text, title text, started_at integer, ended_at integer, model text, model_provider text, parent_session_id text, usage text, meta text)')
            con.execute('create table messages (session_id text, role text, model text, ts integer, text text, seq integer, id text primary key)')
            con.execute('create index idx_msg_session on messages(session_id)')
            for sid, project in ((self.target, 'fixture-project'), (sibling, 'foreign-project')):
                con.execute('insert into sessions values (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                            (sid,'test-machine','codex',project,'/tmp','Example',1,2,'test-model','test-provider',None,'{"tokens":3}','{"key":"value"}'))
                con.execute('insert into messages values (?,?,?,?,?,?,?)', (sid,'user','test-model',1,'hello',1,project + '-1'))
            con.execute("create virtual table messages_fts using fts5(text, content='messages', content_rowid='rowid', tokenize='trigram')")
            con.execute("create virtual table messages_words_fts using fts5("
                        "text, content='messages', content_rowid='rowid', "
                        "tokenize='unicode61 remove_diacritics 0 tokenchars _ categories ''L* N*''')")
            rebuild_search_indexes(con)

        upstream = ThreadingHTTPServer(("127.0.0.1", 0), TestHranaHandler)
        upstream.db, upstream.queries = db, []
        upstream.status = upstream.auth_calls = 0
        self.upstream = upstream
        db_url = start_server(self, upstream) + "/v3/pipeline"
        self.server = SearchServer(("127.0.0.1", 0), db_url, "sessions.localhost")
        self.server.RequestHandlerClass = CountSearchHandler
        self.server.calls = 0
        self.url = start_server(self, self.server)

    def ask(self, *args, **overrides):
        env = {**os.environ, 'HOME': str(self.home), 'SESSIONS_SEARCH_URL': self.url,
               'SESSIONS_DB_AUTH_TOKEN_FILE': '', 'SESSIONS_DB_AUTH_TOKEN': 'synthetic', **overrides}
        return subprocess.run([sys.executable, str(ASK), *args], env=env, text=True, capture_output=True)

    def test_short_id_ignores_parent_directory_matches(self):
        result = self.ask('session','d3bf0b65','--json')
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(json.loads(result.stdout)['session']['id'],self.target)

    def test_full_id_starting_dash_and_complete_metadata(self):
        result = self.ask('session','--json','--',self.target)
        self.assertEqual(result.returncode,0,result.stderr)
        session = json.loads(result.stdout)['session']
        self.assertEqual(session['session_id'],self.target)
        self.assertEqual(session['id'],self.target)
        self.assertEqual(session['machine'],'test-machine')
        self.assertEqual(session['ended_at'],2)
        self.assertEqual(session['model_provider'],'test-provider')
        self.assertEqual(session['usage'],'{"tokens":3}')
        self.assertEqual(session['meta'],'{"key":"value"}')
        human = self.ask('session','--',self.target)
        self.assertEqual(human.returncode,0,human.stderr)
        self.assertIn('Example',human.stdout)

    def test_search_project_fragment_counts_only_matching_sessions(self):
        result = self.ask('hello','--sessions','--project','xture','--json')
        self.assertEqual(result.returncode,0,result.stderr)
        sessions = json.loads(result.stdout)['results'][0]
        self.assertEqual(sessions['total'],1)
        self.assertEqual([hit['session'] for hit in sessions['hits']],[self.target])
        self.assertEqual(sessions['hits'][0]['title'],'Example')
        self.assertEqual(sessions['hits'][0]['cwd'],'/tmp')
        with closing(sqlite3.connect(self.upstream.db)) as con:
            for sql, params in self.upstream.queries[:3]:
                plan = [row[3] for row in con.execute("explain query plan " + sql, params)]
                self.assertTrue(any("idx_msg_session (session_id=?)" in line for line in plan), plan)
        with closing(sqlite3.connect(self.upstream.db)) as con, con:
            con.execute("update sessions set cwd='/tmp/fixture'")
        result = self.ask('hello', '--sessions', '--project', 'fixture', '--json', '-n', '2')
        self.assertEqual(result.returncode, 0, result.stderr)
        out = json.loads(result.stdout)['results'][0]
        self.assertEqual((out['total'], out['scanned']), (2, 2))
        self.assertEqual([hit['project'] for hit in out['hits']],
                         ['foreign-project', 'fixture-project'])

    def test_search_prefers_recently_ingested_messages(self):
        result = self.ask('hello','--sessions','--json','-n','2')
        self.assertEqual(result.returncode,0,result.stderr)
        sessions = json.loads(result.stdout)['results'][0]
        self.assertEqual(sessions['total'],2)
        self.assertEqual([hit['project'] for hit in sessions['hits']],
                         ['foreign-project','fixture-project'])

    def test_message_ids_are_opt_in(self):
        default = self.ask("hello", "--sessions", "--json")
        self.assertEqual(default.returncode, 0, default.stderr)
        hit = json.loads(default.stdout)["results"][0]["hits"][0]
        self.assertEqual(set(hit), {"session", "short", "role", "project", "cli",
                                    "ts", "title", "cwd", "text"})
        explicit = self.ask("hello", "--sessions", "--json", "--message-ids")
        self.assertEqual(explicit.returncode, 0, explicit.stderr)
        with_id = json.loads(explicit.stdout)["results"][0]["hits"][0]
        self.assertEqual(with_id, {**hit, "id": "foreign-project-1"})

        human = self.ask("hello", "--sessions", "--message-ids")
        self.assertEqual(human.returncode, 0, human.stderr)
        self.assertIn("ask msg foreign-project-1 --sessions", human.stdout)

    def test_search_term_with_hyphen_and_path(self):
        with closing(sqlite3.connect(self.home / 'sessions.db')) as con, con:
            con.execute('insert into messages values (?,?,?,?,?,?,?)',
                        (self.target,'user','test-model',3,'run agents-kb-tools from portal/scripts',2,'path-case'))
            rebuild_search_indexes(con)
        for term in ('agents-kb-tools', 'portal/scripts'):
            result = self.ask(term,'--sessions','--json')
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(json.loads(result.stdout)['results'][0]['total'],1)

    def test_phrase_and_hebrew_prefix_survive_word_filter(self):
        with closing(sqlite3.connect(self.home / 'sessions.db')) as con, con:
            for seq, text in ((3, 'run git worktree prune now'), (4, 'אני מאחר לפגישה של הצוות')):
                con.execute('insert into messages values (?,?,?,?,?,?,?)', (self.target,'user','test-model',seq,text,seq,f"msg-{seq}"))
            rebuild_search_indexes(con)
        for term in ('"worktree prune"', 'פגישה'):
            result = self.ask(term,'--sessions','--json')
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(len(json.loads(result.stdout)['results'][0]['hits']),1,term)

    def test_search_resumes_by_rowid_caps_candidates_and_snippets_only_winners(self):
        with closing(sqlite3.connect(self.upstream.db)) as con, con:
            records = [(self.target, "user", None, 2, "rust", 2, "winner")]
            records += [(self.target, "user", None, 3, "trust " * 2, seq, f"loser-{seq}")
                        for seq in range(3, 10_005)]
            con.executemany("insert into messages values (?,?,?,?,?,?,?)", records)
            rebuild_search_indexes(con)
        result = self.ask("rust", "--sessions", "--project", "xture", "--json", "-n", str(2**80))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.server.calls, 1)
        out = json.loads(result.stdout)["results"][0]
        self.assertEqual((out["total"], out["capped"], out["scanned"], out["hits"]),
                         (500, True, 800, []))
        scans = [(sql, params) for sql, params in self.upstream.queries if "with page(rowid)" in sql]
        probe, probe_params = self.upstream.queries[0]
        self.assertIn("idx_msg_session", probe)
        self.assertEqual(probe_params[-1], PROJECT_ROWID_BUDGET + 1)
        self.assertTrue(all("m.session_id in (select s.session_id" in sql for sql, _ in scans))
        self.assertEqual([scans[0][1][3:4], *[params[3:5] for _, params in scans[1:]]],
                         [[40], [9966, 160], [9806, 600]])
        self.assertTrue(all("f.rowid < ?" in sql for sql, _ in scans[1:]))
        self.assertFalse(any(sql.endswith(WINNER_SQL) for sql, _ in self.upstream.queries))
        with closing(sqlite3.connect(self.upstream.db)) as con:
            sent_text = [value for sql, params in scans
                         for _, value in con.execute(sql, params) if value is not None]
        self.assertEqual(sent_text, [])

        self.upstream.queries.clear()
        result = self.ask("rust", "--sessions", "--no-word", "--json", "-n", "3")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.server.calls, 2)
        out = json.loads(result.stdout)["results"][0]
        self.assertEqual(out["scanned"], 40)
        self.assertEqual(len(out["hits"]), 3)
        snippets = [(sql, params) for sql, params in self.upstream.queries if sql.endswith(WINNER_SQL)]
        self.assertEqual(len(snippets), 1)
        self.assertEqual(len(snippets[0][1]), 7)
        self.assertFalse(any("messages_words_fts" in sql for sql, _ in self.upstream.queries))

    def test_full_messages_and_suffix_star(self):
        with closing(sqlite3.connect(self.upstream.db)) as con, con:
            for seq, text in enumerate(("trust", "trust " * 100 + " rust ",
                                        "rustic", "בפגישות", "prefix phrasebook"), 2):
                con.execute("insert into messages values (?,?,?,?,?,?,?)",
                            (self.target, "user", None, None, text, seq, f"word-{seq}"))
            rebuild_search_indexes(con)
        for query, options, total, expected in (
                ("rust", (), 3, ["word-3"]),
                ("rust*", (), 0, []),
                ("פגיש*", (), 0, []),
                ("rust*", ("--no-word",), 0, []),
                ('"rust"*', (), 3, ["word-3"]),
                ('"rust"*', ("--no-word",), 3, ["word-4", "word-3", "word-2"]),
                ('"פגיש"*', ("--no-word",), 1, ["word-5"]),
                ('"prefix phrase"*', (), 1, []),
                ('"prefix phrase"*', ("--no-word",), 1, ["word-6"]),
                ("rust", ("--stem",), 3, ["word-3"])):
            result = self.ask(query, "--sessions", "--json", "--message-ids", "--context", "2", *options)
            self.assertEqual(result.returncode, 0, result.stderr)
            sessions = json.loads(result.stdout)["results"][0]
            hits = sessions["hits"]
            self.assertEqual(sessions["total"], total, query)
            self.assertEqual([hit["id"] for hit in hits], expected, query)
            if query == "rust":
                self.assertIn("rust", hits[0]["text"].split())

    def test_word_index_preserves_trigram_search_fields_and_unicode_boundaries(self):
        examples = {
            "ascii": "trust " * 120 + " rust ",
            "accent": "rust\u0301",
            "historical-letter": "\u1885rust",
            "unassigned": "\u0378rust",
            "nul": "trust\0rust\u0301",
            "long-s": "ruſt",
            "ascii-suffix": "rustic",
            "underscore": "An AGENT_SIDECAR",
            "underscore-suffix": "AGENT_SIDECAR_STATE",
            "dotless-i": "aspire_suffix aspıre",
            "dotted-i": "aspire_suffix aspİre",
            "hebrew": "היום פגישה",
            "prefix": "כשהפגישה",
            "quoted-prefix": "בפגישה",
            "hebrew-boundary": "\u1885לפגישה",
            "hebrew-suffix": "בפגישות",
            "four-prefixes": "וכשהפגישה",
            "hebrew-mark": "פגישה\u05b0",
            "hebrew-punctuation": "\u05f3פגישה",
        }
        examples.update({f"recent-{n}": "trust " * 120 for n in range(55)})
        with closing(sqlite3.connect(self.upstream.db)) as con, con:
            con.executemany("insert into messages values (?,?,?,?,?,?,?)", [
                (self.target, "user", None, seq, message, seq, message_id)
                for seq, (message_id, message) in enumerate(examples.items(), 2)
            ])
            rebuild_search_indexes(con)
        base = ("--sessions", "--json", "--message-ids", "--context", "2")
        for term, options, uses_words, expected in (
                ("rust", (), True, ["long-s", "nul", "unassigned", "historical-letter", "accent", "ascii"]),
                ('"rust"', ("--project", "xture"), True,
                 ["long-s", "nul", "unassigned", "historical-letter", "accent", "ascii"]),
                ("rust", ("--no-word", "-n", "2"), False, ["recent-54", "recent-53"]),
                ("rust*", (), False, []),
                ('"rust"*', (), False, ["long-s", "nul", "unassigned", "historical-letter", "accent", "ascii"]),
                ("aspire", (), True, ["dotted-i", "dotless-i"]),
                ("AGENT_SIDECAR", (), True, ["underscore"]),
                ("פגישה", (), True, ["hebrew-boundary", "quoted-prefix", "prefix", "hebrew"]),
                ('"פגישה"', ("--project", "xture"), True,
                 ["hebrew-boundary", "quoted-prefix", "prefix", "hebrew"]),
                ('"פגיש"*', ("--no-word", "-n", "2"), False, ["hebrew-punctuation", "hebrew-mark"]),
                ('"היום פגישה"', (), False, ["hebrew"])):
            with self.subTest(term=term, options=options):
                self.upstream.queries.clear()
                actual = self.ask(term, *base, *options)
                self.assertEqual(actual.returncode, 0, actual.stderr)
                self.assertEqual(
                    any("messages_words_fts" in sql for sql, _ in self.upstream.queries), uses_words)
                with patch("sessions_search_service.word_index_query", return_value=None):
                    legacy = self.ask(term, *base, *options)
                self.assertEqual(legacy.returncode, 0, legacy.stderr)
                self.assertEqual(json.loads(actual.stdout), json.loads(legacy.stdout))
                result = json.loads(actual.stdout)["results"][0]
                self.assertEqual([hit["id"] for hit in result["hits"]], expected)
                if term in ("rust", '"rust"') and uses_words:
                    self.assertEqual((result["total"], result["scanned"]), (62, 62))
                    self.assertTrue(result["hits"][-1]["text"].endswith("rust"))

    def test_since_uses_reader_midnight_and_other_filters(self):
        with closing(sqlite3.connect(self.upstream.db)) as con, con:
            cutoff = 1767218400000  # 2026-01-01 00:00 in Asia/Jerusalem.
            records = [(self.target, "assistant", None, cutoff, "hello", 2, "expected"),
                       (self.target, "assistant", None, cutoff - 1, "hello", 3, "too-early"),
                       (self.target, "user", None, cutoff, "hello", 4, "wrong-role")]
            con.executemany("insert into messages values (?,?,?,?,?,?,?)", records)
            rebuild_search_indexes(con)
        result = self.ask("hello", "--sessions", "--json", "--message-ids", "--since", "2026-01-01",
                          "--role", "assistant", "--cli", "codex", "--project", "xture",
                          TZ="Asia/Jerusalem")
        self.assertEqual(result.returncode, 0, result.stderr)
        out = json.loads(result.stdout)["results"][0]
        self.assertEqual(out["total"], 1)
        self.assertEqual([hit["id"] for hit in out["hits"]], ["expected"])

    def test_session_message_lookup_and_literal_prefix(self):
        with closing(sqlite3.connect(self.upstream.db)) as con, con:
            for seq, id_ in [(2, "fixture[2]-exact"), (3, "fixture[2]-other"), (4, "fixture2")]:
                con.execute("insert into messages values (?,?,?,?,?,?,?)",
                            (self.target, "assistant", None, 1, id_, seq, id_))
        cases = [("fixture[2]-exact", "fixture[2]-exact"), ("fixture[2]-e", "fixture[2]-exact"),
                 ("fixture-project-1", "fixture-project-1"), ("fixture2", "fixture2")]
        for ref, target in cases:
            result = self.ask("msg", ref, "--sessions", "--json", "--around", "1")
            self.assertEqual(result.returncode, 0, result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(data["session"]["id"], self.target)
            matched = [msg["id"] for msg in data["messages"] if msg["match"]]
            self.assertEqual(matched, [target])
        self.assertEqual(self.server.calls, len(cases))
        result = self.ask("msg", "fixture[2]", "--sessions")
        self.assertEqual(result.returncode, 2)
        self.assertIn("להאריך את המזהה", result.stderr)

    def test_authentication_and_errors(self):
        for args in (("nothing", "--sessions"), ("session", "missing"),
                     ("msg", "fixture", "--sessions")):
            before = self.upstream.auth_calls
            result = self.ask(*args, SESSIONS_DB_AUTH_TOKEN="bogus")
            self.assertEqual(result.returncode, 2)
            self.assertIn("authentication failed", result.stdout + result.stderr)
            self.assertEqual(self.upstream.auth_calls, before + 1)
        self.assertEqual(self.ask("nothing", "--sessions").returncode, 0)
        self.assertEqual(self.ask("session", "missing").returncode, 2)
        result = self.ask("hello", "--sessions", "--json", SESSIONS_DB_AUTH_TOKEN="")
        self.assertEqual(result.returncode, 2)
        self.assertIn("token missing", json.loads(result.stdout)["results"][0]["error"])
        result = self.ask("hello", "--sessions", SESSIONS_SEARCH_URL="http://127.0.0.1:1")
        self.assertEqual(result.returncode, 2)
        self.assertIn("server unavailable", result.stdout)
        self.upstream.status = 504
        result = self.ask("hello", "--sessions")
        self.assertEqual(result.returncode, 2)
        self.assertIn("query timed out", result.stdout)
        self.upstream.status = 307
        before = self.upstream.auth_calls
        result = self.ask("hello", "--sessions")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(self.upstream.auth_calls, before + 1)


def load_script(path, name):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


ask_mod = load_script(ASK, 'ask_mod')
comms_index = load_script(ASK.parent.parent / 'comms-index' / 'comms-index', 'comms_index_mod')


class WordFilterTest(unittest.TestCase):
    def test_hebrew_prefixes(self):
        ok = ask_mod.word_filter('פגישה', need_all=True)
        for text in ('נקבעה פגישה מחר', 'אני מאחר לפגישה', 'והפגישה בוטלה', 'כשהפגישה נגמרה', 'פגישה.'):
            self.assertTrue(ok(text), text)
        for text in ('פגישות השבוע', 'הפגישהזו', 'סיפגישה'):
            self.assertFalse(ok(text), text)

    def test_latin_boundaries_and_phrases(self):
        self.assertFalse(ask_mod.word_filter('rust', True)('trust me'))
        self.assertTrue(ask_mod.word_filter('rust', True)('Rust is fine'))
        phrase = ask_mod.word_filter('"worktree prune"', need_all=False)
        self.assertTrue(phrase('run git worktree  prune now'))
        self.assertFalse(phrase('worktree list then prune'))

    def test_all_any_and_prefix_star(self):
        both = ask_mod.word_filter('פגישה מחר', need_all=True)
        self.assertTrue(both('הפגישה מחר'))
        self.assertFalse(both('הפגישה היום'))
        self.assertTrue(ask_mod.word_filter('פגישה OR ישיבה', need_all=True)('הישיבה נדחתה'))
        self.assertTrue(ask_mod.word_filter('פגיש*', need_all=True)('בפגישות'))


class CommsSearchTest(unittest.TestCase):
    T0 = 1767254400

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='ask-comms-test-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.db = self.home / 'state' / 'comms.db'
        config = self.home / '.config/comms-index/config.json'
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({'db_path': str(self.db)}))
        con = comms_index.open_db(str(self.db))
        t = self.T0
        comms_index.sync_rows(con, 'wa', 'personal', [
            ('c1/m1', 'c1', 'דנה', 'דנה', 0, t, 'נקבעה פגישה ביום שני'),
            ('c1/m2', 'c1', 'דנה', '', 1, t + 60, 'אני מאחר לפגישה'),
            ('c1/m3', 'c1', 'דנה', 'דנה', 0, t + 120, 'פגישות השבוע מבוטלות'),
            ('c1/m4', 'c1', 'דנה', 'דנה', 0, t + 180, 'כן'),
        ])
        comms_index.sync_rows(con, 'sms', 'phone', [
            ('1:x', '7', 'Example Clinic', 'Example Clinic', 0, t + 240, 'תזכורת: הפגישה מחר ב-10'),
        ])
        now = int(time.time())
        comms_index.state_set(con, 'wa', 'personal', last_update=now)
        comms_index.state_set(con, 'sms', 'phone', last_pull_ok=now, phone_last_run=now)
        con.commit()
        self.refs = dict(con.execute('select ext_id, ref from messages'))
        con.close()

    def ask(self, *args):
        env = {**os.environ, 'HOME': str(self.home)}
        return subprocess.run([sys.executable, str(ASK), *args], env=env, text=True, capture_output=True)

    def search(self, *args):
        result = self.ask(*args, '--json')
        self.assertEqual(result.returncode, 0, result.stderr)
        out = json.loads(result.stdout)
        return out, next((r for r in out['results'] if r['source'] == 'comms'), None)

    def test_comms_is_never_a_default_source(self):
        out, comms = self.search('פגישה')
        self.assertEqual(out['sources'], ['knowledge', 'sessions'])
        self.assertIsNone(comms)

    def test_prefixed_forms_found_plural_not(self):
        _, comms = self.search('פגישה', '--comms')
        self.assertEqual({h['ref'] for h in comms['hits']},
                         {self.refs['c1/m1'], self.refs['c1/m2'], self.refs['1:x']})
        self.assertEqual(comms['hits'][0]['channel'], 'sms', 'החדשה ביותר ראשונה')
        _, loose = self.search('פגישה', '--comms', '--no-word')
        self.assertEqual(len(loose['hits']), 3, 'trigram אינו מוצא פגישות — שורש אחר')
        _, stem = self.search('פגיש', '--comms', '--no-word')
        self.assertEqual(len(stem['hits']), 4)

    def test_filters_and_short_terms(self):
        _, sms = self.search('פגישה', '--comms', '--channel', 'sms')
        self.assertEqual([h['ref'] for h in sms['hits']], [self.refs['1:x']])
        _, chat = self.search('פגישה', '--comms', '--chat', 'דנה')
        self.assertEqual(len(chat['hits']), 2)
        _, short = self.search('כן', '--comms')
        self.assertEqual([h['ref'] for h in short['hits']], [self.refs['c1/m4']])

    def test_msg_shows_context(self):
        result = self.ask('msg', self.refs['c1/m2'])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('# דנה · wa/personal', result.stdout)
        marked = [line for line in result.stdout.splitlines() if line.startswith('▶')]
        self.assertEqual(len(marked), 1)
        self.assertIn('אני: אני מאחר לפגישה', marked[0])
        self.assertIn('נקבעה פגישה ביום שני', result.stdout)
        data = json.loads(self.ask('msg', self.refs['c1/m2'][:8], '--around', '1', '--json').stdout)
        self.assertEqual([m['match'] for m in data['messages']], [False, True, False])

    def test_stale_and_missing_index(self):
        con = sqlite3.connect(self.db)
        comms_index.state_set(con, 'wa', 'personal', last_update=int(time.time()) - 5 * 3600)
        con.commit()
        con.close()
        out, _ = self.search('פגישה', '--comms')
        self.assertTrue(any('wa/personal' in w for w in out['warnings']), out['warnings'])
        self.db.unlink()
        result = self.ask('פגישה', '--comms', '--json')
        self.assertEqual(result.returncode, 2)
        self.assertIn('comms-index update', json.loads(result.stdout)['results'][0]['error'])


if __name__ == '__main__':
    unittest.main()
