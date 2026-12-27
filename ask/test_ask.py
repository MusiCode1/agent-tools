#!/usr/bin/env python3
"""Regression checks for session IDs, JSON metadata, word filtering and the comms source."""
from contextlib import closing
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch


ASK = Path(__file__).with_name('ask')


def fixture_env(home):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("ASK_", "SESSIONS_DB_", "AGENT_SESSIONS_"))}
    return {**env, "HOME": str(home), "PYTHONPATH": str(home)}


def fake_recoll(home):
    (home / ".recoll").mkdir(exist_ok=True)
    (home / "recoll.py").write_text(textwrap.dedent("""
        import json, os, sys, time
        mode = os.getenv("FIXTURE_RECOLL")
        if mode == "missing":
            raise ImportError("fixture")
        recoll = sys.modules[__name__]
        def connect(confdir):
            if mode == "denied":
                raise PermissionError("private diagnostic")
            if mode == "open":
                raise OSError("private diagnostic")
            if mode == "crash":
                os._exit(73)
            if mode == "hang":
                time.sleep(60)
            return Query()
        class Query:
            docs = json.loads(os.getenv("FIXTURE_DOCS", "[]"))
            def query(self):
                return self
            def execute(self, term, stemming):
                if mode == "query":
                    raise RuntimeError("private diagnostic")
                self.matches = self.docs if term == "widget" else []
                return len(self.matches)
            def __iter__(self):
                if mode == "iterate":
                    raise RuntimeError("private diagnostic")
                return iter(self.matches)
            def getsnippets(self, doc, **kwargs):
                return [(0, "", "widget match")]
    """))


class SessionLookupTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='ask-session-test-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        db = self.home / 'sessions.db'
        config = self.home / '.config/agent-sessions/config.json'
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({'db_path':str(db)}))
        self.target = '--home-user--/common-d3bf0b65/2026-11-05_d3bf0b65_target'
        sibling = '--home-user--/common-d3bf0b65/2026-11-05_a88383c9_sibling'
        with closing(sqlite3.connect(db)) as con, con:
            con.execute('create table sessions (session_id text, machine text, cli text, project text, cwd text, title text, started_at integer, ended_at integer, model text, model_provider text, parent_session_id text, usage text, meta text)')
            con.execute('create table messages (session_id text, role text, model text, ts integer, text text, seq integer)')
            for sid, project in ((self.target, 'fixture-project'), (sibling, 'foreign-project')):
                con.execute('insert into sessions values (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                            (sid,'test-machine','codex',project,'/tmp','Example',1,2,'test-model','test-provider',None,'{"tokens":3}','{"key":"value"}'))
                con.execute('insert into messages values (?,?,?,?,?,?)', (sid,'user','test-model',1,'hello',1))
            con.execute("create virtual table messages_fts using fts5(text, content='messages', content_rowid='rowid', tokenize='trigram')")
            con.execute("insert into messages_fts(messages_fts) values('rebuild')")

    def ask(self, *args, **env_overrides):
        env = {**fixture_env(self.home), **env_overrides}
        return subprocess.run([sys.executable,str(ASK),*args],env=env,text=True,capture_output=True)

    def test_partial_search_survives_recoll_failures_in_both_orders(self):
        fake_recoll(self.home)
        for mode, code in (("open", "INDEX_UNAVAILABLE"), ("query", "INDEX_UNAVAILABLE"),
                           ("iterate", "INDEX_UNAVAILABLE"), ("missing", "MISSING_DEPENDENCY"),
                           ("crash", "WORKER_FAILED")):
            for sources in ("sessions,knowledge", "knowledge,sessions"):
                with self.subTest(mode=mode, sources=sources):
                    result = subprocess.run([sys.executable, ASK, "hello", "--json", "--src", sources],
                                            env={**fixture_env(self.home), "FIXTURE_RECOLL": mode},
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    payload = json.loads(result.stdout)
                    self.assertEqual(payload["status"], "partial")
                    self.assertEqual(payload["sources"], sources.split(","))
                    self.assertNotIn("private diagnostic", result.stdout + result.stderr)
                    data = {r["source"]: r for r in payload["results"]}
                    self.assertEqual(data["knowledge"]["error_code"], code)
                    self.assertEqual(data["sessions"]["total"], 2)

    def test_recoll_permission_denied(self):
        fake_recoll(self.home)
        for sources in ("knowledge", "sessions,knowledge"):
            with self.subTest(sources=sources):
                result = subprocess.run([sys.executable, ASK, "hello", "--json", "--src", sources],
                                        env={**fixture_env(self.home), "FIXTURE_RECOLL": "denied"},
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 2, result.stderr)
                knowledge = next(r for r in json.loads(result.stdout)["results"] if r["source"] == "knowledge")
                self.assertEqual(knowledge["error_code"], "PERMISSION_DENIED")
                self.assertNotIn("private diagnostic", result.stdout + result.stderr)

    def test_session_update_observations_and_unavailable_database(self):
        receipt = self.home / "status.json"
        env = {"ASK_SESSIONS_STATUS_FILE": str(receipt),
               "ASK_SESSIONS_STATUS_SOURCES": "quiet,failed,delayed,missing"}

        def status(code=0):
            result = self.ask("--status", "--sessions", "--json", **env)
            self.assertEqual(result.returncode, code, result.stderr)
            report = json.loads(result.stdout)["results"][0]
            return report, {row["id"]: row for row in report.get("machines", [])}

        now = datetime.now(timezone.utc)
        recent = (now - timedelta(minutes=2)).isoformat()
        old = (now - timedelta(minutes=90)).isoformat()
        future = (now + timedelta(minutes=60)).isoformat()
        report, rows = status()
        self.assertEqual(report["search_status"], "ok")
        self.assertTrue(all(row["update_status"] == "unknown" for row in rows.values()))
        with closing(sqlite3.connect(self.home / "sessions.db")) as con, con:
            con.execute("create table export_state(key text primary key, value text)")
            con.executemany("insert into export_state values (?,?)", [
                ("sync:pulled:missing", "1780000000000"), ("sync:completed:missing", recent)])
        sources = {
            "quiet": {"last_checked_at": recent, "last_success_at": recent, "outcome": "ok"},
            "failed": {"last_checked_at": recent, "last_success_at": old, "outcome": "error",
                       "error": "private host diagnostic"},
            "delayed": {"last_checked_at": old, "last_success_at": old, "outcome": "ok"},
            "missing": {"last_checked_at": future, "last_success_at": future, "outcome": "ok"},
            "private-origin": {"last_checked_at": recent, "last_success_at": recent, "outcome": "ok"},
        }
        receipt.write_text(json.dumps({"schema": 1, "sources": sources}))
        report, rows = status()
        self.assertEqual({key: row["update_status"] for key, row in rows.items()},
                         {"quiet": "ok", "failed": "error", "delayed": "delayed", "missing": "unknown"})
        self.assertIsNone(report["last_sync"]["missing"])
        self.assertGreater(rows["delayed"]["check_age_seconds"], 3600)
        self.assertNotIn("private", json.dumps(report))
        found = self.ask("hello", "--sessions", "--json", **env)
        self.assertEqual(found.returncode, 0)
        found = json.loads(found.stdout)
        self.assertEqual(found["results"][0]["total"], 2)
        self.assertEqual(found["warning_details"][0]["machines"], ["failed", "delayed"])
        bounded = self.ask("--status", "--sessions", "--json", "--max-output", "1000", **env)
        self.assertEqual(bounded.returncode, 0, bounded.stderr)
        self.assertLessEqual(len(bounded.stdout.encode()), 1000)
        summary = json.loads(bounded.stdout)
        self.assertTrue(summary["output_truncated"])
        self.assertEqual(summary["results"][0]["search_status"], "ok")
        self.assertEqual(set(summary["results"][0]["last_sync"]),
                         {row["id"] for row in summary["results"][0]["machines"]})
        status_text = self.ask("--status", "--sessions", **env).stdout
        self.assertIn("חיפוש זמין", status_text)
        self.assertIn("כשל בעדכון", status_text)
        self.assertIn("לא ידוע", status_text)
        sources["failed"] = sources["quiet"]
        receipt.write_text(json.dumps({"schema": 1, "sources": sources}))
        self.assertEqual(status()[1]["failed"]["update_status"], "ok")
        (self.home / "sessions.db").unlink()
        report, rows = status(code=1)
        self.assertEqual(report["search_status"], "error")
        self.assertEqual(rows["quiet"]["update_status"], "ok")

    def test_status_checks_the_search_schema(self):
        connection = sqlite3.connect(self.home / "sessions.db")
        try:
            connection.execute("alter table sessions drop column title")
        finally:
            connection.close()
        done = self.ask("--status", "--sessions", "--json")
        self.assertEqual(done.returncode, 1, done.stderr)
        row = json.loads(done.stdout)["results"][0]
        self.assertEqual(row["search_status"], "error")
        self.assertEqual(row["error_code"], "DATABASE_UNAVAILABLE")

    def test_corrupt_database_preserves_healthy_knowledge(self):
        fake_recoll(self.home)
        (self.home / "sessions.db").write_bytes(b"synthetic unreadable database")
        result = self.ask("example", "--json")
        self.assertEqual(result.returncode, 0)
        data = json.loads(result.stdout)
        self.assertEqual(data["status"], "partial")
        knowledge, sessions = data["results"]
        self.assertEqual((knowledge["status"], knowledge["total"]), ("ok", 0))
        self.assertEqual(sessions["status"], "error")
        self.assertIn("sessions", data["warnings"][0])

    def test_mixed_filter_applies_to_sessions_only(self):
        fake_recoll(self.home)
        done = self.ask("hello", "--project", "missing", "--json")
        self.assertEqual(done.returncode, 0, done.stderr)
        found = json.loads(done.stdout)
        self.assertEqual(found["results"][0]["unfiltered"], ["--project"])
        self.assertEqual(found["results"][1]["hits"], [])

    def test_troubleshoot_preserves_sessions_when_required_metadata_fails(self):
        fake_recoll(self.home)
        done = self.ask("hello", "--troubleshoot", "--kind", "runbook", "--json")
        self.assertEqual(done.returncode, 0, done.stderr)
        found = json.loads(done.stdout)
        self.assertEqual(found["status"], "partial")
        knowledge, sessions = found["results"]
        self.assertEqual(knowledge["error_code"], "METADATA_UNAVAILABLE")
        self.assertEqual(sessions["status"], "ok")
        self.assertEqual(sessions["unfiltered"], ["--kind"])
        self.assertEqual(len(sessions["hits"]), 2)

    def test_field_expressions_never_reach_fts(self):
        fake_recoll(self.home)
        done = self.ask("filename:README.md widget", "--src", "sessions,knowledge", "--json")
        self.assertEqual(done.returncode, 0, done.stderr)
        found = json.loads(done.stdout)
        self.assertEqual(found["sources"], ["knowledge"])
        self.assertTrue(any(row["code"] == "QUERY_NOT_APPLIED" for row in found["warning_details"]))
        self.assertEqual(self.ask("filename:README.md widget", "--sessions").returncode, 2)
        self.assertEqual(self.ask("customfield:widget", "--sessions").returncode, 2)
        self.assertEqual(self.ask('"filename:README.md"', "--sessions").returncode, 0)

    def test_sessions_keep_message_hits_and_group_requested_text(self):
        with closing(sqlite3.connect(self.home / "sessions.db")) as con, con:
            con.executemany("insert into messages values (?, ?, 'test', ?, ?, ?)", [
                (self.target, "user", 2, "<t3_code_instructions>widget hidden</t3_code_instructions>", 2),
                (self.target, "user", 3, "<t3_code_instructions>hidden</t3_code_instructions>"
                 "<user_request>widget fix</user_request>", 3),
                (self.target, "assistant", 4, "widget diagnosis", 4),
                (self.target, "tool", 5, "widget trace", 5),
            ])
            con.execute("insert into messages_fts(messages_fts) values('rebuild')")
        result = self.ask("widget", "--sessions", "--json")
        self.assertEqual(result.returncode, 0, result.stderr)
        found = json.loads(result.stdout)["results"][0]
        self.assertEqual({row["text"] for row in found["hits"]}, {"widget fix", "widget diagnosis"})
        self.assertEqual([row["session"] for row in found["groups"]], [self.target])
        self.assertEqual(found["groups"][0]["matched_messages"], 2)
        self.assertEqual(found["hits"][found["groups"][0]["hit_index"]]["session"], self.target)
        shown = self.ask("widget", "--sessions", "--troubleshoot", "--all-matches")
        self.assertNotIn("widget trace", shown.stdout)
        self.assertEqual(shown.stdout.count("ask session "), 2)
        self.assertEqual(self.ask("widget", "--sessions", "--include-tools").returncode, 2)
        self.assertEqual(self.ask("widget", "--sessions").stdout.count("ask session "), 1)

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

    def test_search_prefers_recently_ingested_messages(self):
        result = self.ask('hello','--sessions','--json','-n','2')
        self.assertEqual(result.returncode,0,result.stderr)
        sessions = json.loads(result.stdout)['results'][0]
        self.assertEqual(sessions['total'],2)
        self.assertEqual([hit['project'] for hit in sessions['hits']],
                         ['foreign-project','fixture-project'])

    def test_search_term_with_hyphen_and_path(self):
        with closing(sqlite3.connect(self.home / 'sessions.db')) as con, con:
            con.execute('insert into messages values (?,?,?,?,?,?)',
                        (self.target,'user','test-model',3,'run agents-kb-tools from portal/scripts',2))
            con.execute("insert into messages_fts(messages_fts) values('rebuild')")
        for term in ('agents-kb-tools', 'portal/scripts'):
            result = self.ask(term,'--sessions','--json')
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(json.loads(result.stdout)['results'][0]['total'],1)

    def test_phrase_and_hebrew_prefix_survive_word_filter(self):
        with closing(sqlite3.connect(self.home / 'sessions.db')) as con, con:
            for seq, text in ((3, 'run git worktree prune now'), (4, 'אני מאחר לפגישה של הצוות')):
                con.execute('insert into messages values (?,?,?,?,?,?)', (self.target,'user','test-model',seq,text,seq))
            con.execute("insert into messages_fts(messages_fts) values('rebuild')")
        for term in ('"worktree prune"', 'פגישה'):
            result = self.ask(term,'--sessions','--json')
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(len(json.loads(result.stdout)['results'][0]['hits']),1,term)

    def test_gershayim_in_session_search(self):
        with closing(sqlite3.connect(self.home / 'sessions.db')) as con, con:
            for seq, text in ((5, 'הסכום כולל מע"מ'), (6, 'בלי מע״מ'), (7, 'הסכום הסופי')):
                con.execute('insert into messages values (?,?,?,?,?,?)', (self.target,'user','test-model',seq,text,seq))
            con.execute("insert into messages_fts(messages_fts) values('rebuild')")
        for term, expected in (('מע"מ', 2), ('סכום מע"מ', 1)):
            result = self.ask(term,'--sessions','--json')
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(len(json.loads(result.stdout)['results'][0]['hits']),expected,term)


def load_script(path, name):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


ask_mod = load_script(ASK, 'ask_mod')
comms_index = load_script(ASK.parent.parent / 'comms-index' / 'comms-index', 'comms_index_mod')


class QuerySuggestionTest(unittest.TestCase):
    def test_only_plain_complete_fresh_misses_get_a_retry(self):
        from datetime import datetime, timedelta, timezone
        from unittest.mock import patch

        ask = load_script(Path(__file__).with_name("ask"), "ask_suggestion")
        now = datetime.now(timezone.utc)
        result = {"hits": [], "text_status": "ok", "metadata": "ok",
                  "last_index_success": now.isoformat()}
        term = "מידע על Widget cache"
        ready = {"status": "ready", "last_checked_at": now.isoformat()}
        with patch.object(ask, "refresh_status", return_value=([ready], None)) as freshness:
            suggest = ask.query_suggestion
            self.assertEqual(suggest(term, False, {"intent": "docs"}, result, "/state", "/index"),
                             {"query": "Widget cache", "kind": "remove_framing"})
            self.assertEqual(suggest("information about Widget cache", False, {}, result, "/state", "/index"),
                             {"query": "Widget cache", "kind": "remove_framing"})
            for query, options in [
                ('מידע על "Widget cache"', {}), ("מידע על Widget OR cache", {}),
                ("מידע על kind:guide Widget", {}), (term, {"document_since": "2026-01-01"}),
                (term, {"filters": {"space": "wiki"}}), (term, {"original": True}),
                (term, {"intent": "code"}), ("Widget cache", {}),
            ]:
                with self.subTest(query=query, options=options):
                    self.assertIsNone(suggest(query, False, options, result, "/state", "/index"))
            for change in [
                {"hits": [{}]}, {"scan_capped": True}, {"truncated": True}, {"error": "failed"},
                {"last_index_success": None},
                {"last_index_success": (now - timedelta(days=2)).isoformat()},
                {"language": {"status": "partial"}},
                {"language": {"status": "expanded", "scan_capped": True}},
            ]:
                with self.subTest(change=change):
                    self.assertIsNone(suggest(term, False, {}, {**result, **change}, "/state", "/index"))
            for state in [([], None), ([{"status": "pending"}], None),
                          ([ready], {"status": "running"}),
                          ([{"status": "ready"}], None),
                          ([{**ready, "last_checked_at": (now - timedelta(days=7)).isoformat()}], None),
                          ([{**ready, "last_checked_at": (now + timedelta(hours=1)).isoformat()}], None)]:
                freshness.return_value = state
                self.assertIsNone(suggest(term, False, {}, result, "/state", "/index"))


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
        env = fixture_env(self.home)
        return subprocess.run([sys.executable, str(ASK), *args], env=env, text=True, capture_output=True)

    def search(self, *args, code=0):
        result = self.ask(*args, '--json')
        self.assertEqual(result.returncode, code, result.stderr)
        out = json.loads(result.stdout)
        return out, next((r for r in out['results'] if r['source'] == 'comms'), None)

    def test_comms_is_never_a_default_source(self):
        fake_recoll(self.home)
        out, comms = self.search('פגישה')
        self.assertEqual(out['sources'], ['knowledge', 'sessions'])
        self.assertIsNone(comms)

    def test_gershayim_is_part_of_the_word(self):
        con = comms_index.open_db(str(self.db))
        comms_index.sync_rows(con, 'wa', 'personal', [
            ('c2/m1', 'c2', 'דנה', 'דנה', 0, self.T0, 'המחיר כולל מע"מ'),
            ('c2/m2', 'c2', 'דנה', 'דנה', 0, self.T0 + 60, 'בלי מע״מ זה פחות'),
            ('c2/m3', 'c2', 'דנה', 'דנה', 0, self.T0 + 120, 'מעט מאוד'),
        ])
        con.commit()
        refs = dict(con.execute("select ext_id, ref from messages where conv_id = 'c2'"))
        con.close()
        for term in ('מע"מ', 'מע״מ', '"מע"מ"'):
            _, comms = self.search(term, '--comms')
            self.assertEqual({h['ref'] for h in comms['hits']}, {refs['c2/m1'], refs['c2/m2']}, term)
        _, both = self.search('מחיר מע"מ', '--comms')
        self.assertEqual([h['ref'] for h in both['hits']], [refs['c2/m1']])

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
        _, comms = self.search('פגישה', '--comms', code=1)
        self.assertIn('comms-index update', comms['error'])


class CommsReadTest(unittest.TestCase):
    GROUP = '101@g.us'
    PEER = '972500000001@s.whatsapp.net'
    T0 = 1767254400  # 2026-01-01 08:00:00 UTC

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='ask-comms-read-test-')
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.db = self.home / 'comms.db'
        config = self.home / '.config/comms-index/config.json'
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({'db_path': str(self.db)}))
        con = comms_index.open_db(str(self.db))
        self.addCleanup(con.close)
        t = self.T0
        wa_group = ('group', '', self.PEER, '972500000001')
        comms_index.sync_rows(con, 'wa', 'fixture-wa', [
            (f'{self.GROUP}/a', self.GROUP, 'Example Team', 'Example Person', 0, t, 'first chats', False, wa_group),
            (f'{self.GROUP}/b', self.GROUP, 'Example Team', 'Example Person', 0, t + 60,
             '📷 תמונה', True, wa_group),
            (f'{self.GROUP}/c', self.GROUP, 'Example Team', '', 1, t + 120, 'outgoing contacts',
             False, ('group', '', '', '')),
            (f'{self.PEER}/d', self.PEER, 'Example Person', '', 1, t + 86400, 'next day',
             False, ('direct', '972500000001', '', '')),
        ])
        comms_index.sync_rows(con, 'sms', 'fixture-sms', [
            ('1:x', '9', 'Example Team SMS', 'Example Team SMS', 0, t + 600, 'example sms',
             False, ('direct', '050-000-0001', '050-000-0001', '050-000-0001')),
        ])
        comms_index.sync_rows(con, 'rcs', 'fixture-rcs', [
            ('p', '10', 'Example RCS Group', 'Example Person', 0, t + 900, 'example rcs',
             False, ('group', '', 'p1', '+972500000001')),
        ])
        for channel in ('wa', 'sms', 'rcs'):
            comms_index.state_set(con, channel, f'fixture-{channel}', last_update=t + 901)
        con.commit()
        self.config = config
        self.con = con
        self.env = {**os.environ, 'HOME': str(self.home), 'TZ': 'UTC'}

    def ask(self, *args):
        return subprocess.run([sys.executable, str(ASK), *args], env=self.env, text=True, capture_output=True)

    def data(self, *args):
        result = self.ask(*args, '--json')
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_explicit_access_and_command_names_as_search_terms(self):
        for args in (('chats', 'Example'), ('contacts', 'Example'), ('--chat', self.GROUP),
                     ('--src', 'comms', '--from', 'Example Person')):
            result = self.ask(*args)
            self.assertEqual(result.returncode, 2, args)
            self.assertNotIn(self.GROUP, result.stdout)
            self.assertIn('--comms', result.stderr)
        self.assertEqual(self.ask('contacts', '--comms').returncode, 2)
        for term in ('chats', 'contacts'):
            result = self.ask(term, '--sessions', '--json')
            self.assertEqual(result.returncode, 1)
            self.assertEqual(json.loads(result.stdout)['sources'], ['sessions'])
            search = self.data('--', term, '--comms')['results'][0]
            self.assertEqual(search['total'], 1)

    def test_recent_messages_conversation_ambiguity_and_dates(self):
        result = self.ask('--comms', '--chat', 'Example Team')
        self.assertEqual(result.returncode, 2)
        self.assertIn(self.GROUP, result.stderr)
        self.assertIn('Example Team SMS', result.stderr)
        data = self.data('--comms', '--chat', 'Example Team', '--channel', 'wa', '-n', '2')
        self.assertEqual([msg['text'] for msg in data['messages']], ['📷 תמונה', 'outgoing contacts'])
        self.assertEqual(data['index_updates'],
                         [{'channel': 'wa', 'account': 'fixture-wa', 'last_update': self.T0 + 901}])
        picture = data['messages'][0]
        self.assertEqual(picture['download']['message_id'], 'b')
        text = self.ask('--comms', '--chat', self.GROUP, '-n', '2').stdout
        self.assertTrue(text.startswith('🔒 עדכון אינדקס אחרון'))
        self.assertIn('wacli --read-only', text)
        data = self.data('--comms', '--chat', self.PEER, '--since', '2026-01-01', '--until', '2026-01-01')
        self.assertEqual(data['messages'], [])
        data = self.data('--comms', '--chat', self.PEER, '--since', '2026-01-02', '--until', '2026-01-02')
        self.assertEqual(len(data['messages']), 1)
        self.assertEqual(self.ask('--comms', '--chat', self.PEER, '--until', 'never').returncode, 2)

    def test_filter_by_sender_across_channels(self):
        data = self.data('--comms', '--from', '050 000 0001')
        self.assertEqual([m['channel'] for m in data['messages']], ['wa', 'wa', 'sms', 'rcs'])
        data = self.data('--comms', '--chat', '050-000-0001', '--from', self.PEER, '--channel', 'wa')
        self.assertEqual(data['conversation']['id'], self.PEER)
        self.assertEqual(data['messages'], [], 'outgoing direct messages are authored by the account owner')
        search = self.data('--', 'chats', '--comms', '--from', self.PEER)['results'][0]
        self.assertEqual(search['total'], 1)

    def test_chats_and_contacts(self):
        chats = self.data('chats', 'Example', '--comms')['chats']
        self.assertEqual([(c['id'], c['kind'], c['message_count']) for c in chats],
                         [(self.PEER, 'direct', 1), ('10', 'group', 1), ('9', 'direct', 1), (self.GROUP, 'group', 3)])
        self.assertEqual(self.data('chats', '--comms', '--kind', 'direct', '--channel', 'sms,wa', '-n', '1')
                         ['chats'][0]['id'], self.PEER)
        contacts = self.data('contacts', '--comms', '+972-50-000-0001')['contacts']
        self.assertEqual({c['channel'] for c in contacts}, {'wa', 'sms', 'rcs'})
        self.assertEqual([c['jid'] for c in contacts if c['channel'] == 'wa'], [self.PEER])

    def test_default_recent_limit_and_order_at_equal_timestamps(self):
        for i in range(25):
            self.con.execute(
                "insert into messages(ref,source,account,ext_id,conv_id,ts,text,sig) values (?, 'wa', 'many', ?, ?, ?, ?, '')",
                (f'ref{i}', f'msg{i}', 'bulk', self.T0, f'Synthetic {i}'))
        self.con.commit()
        messages = self.data('--comms', '--chat', 'bulk')['messages']
        self.assertEqual([m['ref'] for m in messages], [f'ref{i}' for i in range(5, 25)])

    def test_live_reads_wacli_and_refills_after_empty_placeholders(self):
        store = self.home / 'wa-store'
        store.mkdir()
        wa = store / 'wacli.db'
        with closing(sqlite3.connect(wa)) as con, con:
            con.execute('create table messages(chat_jid, msg_id, media_key)')
            con.execute('insert into messages values (?, ?, zeroblob(32))', (self.GROUP, 'live-only'))
        self.config.write_text(json.dumps({'db_path': str(self.db),
                                           'whatsapp': [{'account': 'fixture-wa', 'db': str(wa)}]}))
        wacli = self.home / 'wacli'
        wacli.write_text('#!' + sys.executable + '\n' + textwrap.dedent(f'''
            import json, sys
            args = sys.argv[1:]
            assert args[:4] == ['--read-only', '--store', {str(store)!r}, '--json'], args
            if args[4:6] == ['chats', 'list']:
                data = None
                if args[7] == 'Example Team':
                    data = [{{'jid': {self.GROUP!r}, 'name': 'Example Team', 'last_message_ts': '2026-01-01T10:00:00Z'}}]
            elif args[4:6] == ['contacts', 'search']:
                query = args[-1]
                data = [{{'jid': {self.PEER!r}, 'name': 'New Alias', 'phone': '972500000001'}}] if query == 'New Alias' else []
            else:
                assert args[4:6] == ['messages', 'list'], args
                assert args[args.index('--chat') + 1] == {self.GROUP!r}, args
                assert args[args.index('--sender') + 1] == {self.PEER!r}, args
                assert args[args.index('--after') + 1] == '2025-12-31T23:59:59+00:00', args
                assert args[args.index('--before') + 1] == '2026-01-02T00:00:00+00:00', args
                blank = {{'Revoked': False, 'DeletedForMe': False, 'DisplayText': '(message)'}}
                photo = {{**blank, 'MsgID': 'live-only', 'ChatJID': {self.GROUP!r}, 'ChatName': 'Example Team',
                          'SenderJID': {self.PEER!r}, 'SenderName': 'Example Person', 'FromMe': False,
                          'Timestamp': '2026-01-01T10:00:00Z', 'MediaType': 'image', 'DirectPath': '/synthetic'}}
                data = {{'messages': [blank, photo][:int(args[-1])]}}
            print(json.dumps({{'success': True, 'data': data}}))
        '''))
        wacli.chmod(0o700)
        self.env['PATH'] = str(self.home) + os.pathsep + self.env['PATH']
        args = ('--comms', '--chat', 'Example Team', '--channel', 'wa', '--from', 'New Alias', '--live',
                '--since', '2026-01-01', '--until', '2026-01-01', '-n', '1')
        [contact] = self.data('contacts', 'New Alias', '--comms')['contacts']
        self.assertEqual(contact['jid'], self.PEER)
        data = self.data(*args)
        self.assertEqual(data['mode'], 'live')
        [msg] = data['messages']
        self.assertEqual(msg['text'], '📷 תמונה')
        self.assertEqual(msg['download']['message_id'], 'live-only')
        self.assertEqual(msg['download']['store'], str(store))
        self.assertIn('wacli --read-only --store', self.ask(*args).stdout)
        self.assertIn('ווטסאפ', self.ask('--comms', '--chat', '9', '--live', '--channel', 'sms').stderr)
        self.assertIn('לא נמצאה שיחה', self.ask('--comms', '--chat', 'Unknown Chat', '--live').stderr)


class RemoteAndSourcesTest(unittest.TestCase):
    """The thin client forwards argv to ask-web, and ASK_SOURCES closes sources for one client."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='ask-remote-test-')
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)

    def ask(self, *args, **env):
        env = {**fixture_env(self.home), **env}
        return subprocess.run([sys.executable, str(ASK), *args], env=env, text=True, capture_output=True)

    def test_same_basename_keeps_distinct_documents(self):
        fake_recoll(self.home)
        paths = ["/fixtures/repo-a/README.md", "/fixtures/repo-b/README.md"]
        docs = [{"url": "file://" + path, "mtype": "text/markdown"} for path in paths]
        result = self.ask("widget", "--knowledge", "--json", FIXTURE_DOCS=json.dumps(docs))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([hit["path"] for hit in json.loads(result.stdout)["results"][0]["hits"]], paths)

    def test_linked_worktree_duplicates_require_equal_content_and_lifecycle(self):
        fake_recoll(self.home)
        repo, fork, changed, other = (self.home / name for name in ("repo", "fork", "changed", "other"))
        for root in (repo, fork, changed, other):
            root.mkdir()
            (root / "README.md").write_text("changed" if root == changed else "same")
        (repo / ".git/worktrees").mkdir(parents=True)
        (other / ".git").mkdir()
        for branch in (fork, changed):
            gitdir = repo / ".git/worktrees" / branch.name
            gitdir.mkdir()
            (gitdir / "gitdir").write_text(str(branch / ".git"))
            (gitdir / "commondir").write_text("../..")
            (branch / ".git").write_text("gitdir: " + str(gitdir))
        docs = [{"url": (root / "README.md").as_uri(), "mtype": "text/markdown"}
                for root in (repo, fork, changed, other)]

        def hits():
            result = self.ask("widget", "--knowledge", "--json", FIXTURE_DOCS=json.dumps(docs))
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)["results"][0]["hits"]

        matched = hits()
        self.assertEqual([row["path"] for row in matched], ["repo/README.md", "changed/README.md", "other/README.md"])
        self.assertEqual((matched[0]["dupes"], matched[0]["copies"]), (1, ["fork/README.md"]))
        docs[1]["lifecycle"] = "current"
        self.assertEqual(len(hits()), 4)

    def test_filters_never_silently_ignored_by_knowledge_only(self):
        fake_recoll(self.home)
        for flag, value in (("--project", "unmatched"), ("--cli", "codex"), ("--role", "user"),
                            ("--since", "2099-01-01")):
            with self.subTest(flag=flag):
                result = self.ask("widget", "--knowledge", flag, value, "--json")
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(flag, result.stderr)

    def test_missing_metadata_is_a_failed_field_search_but_text_is_available(self):
        fake_recoll(self.home)
        docs = [{"url": "file:///fixtures/guide.md", "mtype": "text/markdown"}]
        env = {"FIXTURE_DOCS": json.dumps(docs)}
        plain = self.ask("widget", "--knowledge", "--json", **env)
        self.assertEqual(plain.returncode, 0, plain.stderr)
        self.assertEqual(len(json.loads(plain.stdout)["results"][0]["hits"]), 1)
        fields = self.ask("kind:runbook widget", "--knowledge", "--json", **env)
        self.assertEqual(fields.returncode, 1, fields.stderr)
        self.assertEqual(json.loads(fields.stdout)["results"][0]["error_code"], "METADATA_UNAVAILABLE")

    def test_closed_sources_are_refused(self):
        for args in (('x', '--comms'), ('x', '--diary'), ('x', '--src', 'comms'), ('msg', 'abcd'),
                     ('chats', '--comms'), ('contacts', '--comms', 'x'), ('--comms', '--chat', 'x')):
            result = self.ask(*args, ASK_SOURCES='knowledge,sessions')
            self.assertEqual(result.returncode, 2, args)
            self.assertIn('סגור ללקוח הזה', result.stderr, args)
        result = self.ask('session', 'abcd', ASK_SOURCES='knowledge')
        self.assertIn('המקור sessions סגור', result.stderr)

    def test_intent_and_src_never_expand_source_scope(self):
        fake_recoll(self.home)
        for args in (("--howto", "--src", "sessions"), ("--knowledge", "--src", "sessions"),
                     ("--history", "--lifecycle", "current"), ("--howto", "--history")):
            self.assertEqual(self.ask("widget", *args, FIXTURE_RECOLL="crash").returncode, 2, args)
        result = self.ask("widget", "--howto", "--json", ASK_SOURCES="sessions")
        self.assertEqual(result.returncode, 2)
        self.assertNotIn("metadata", result.stdout)
        result = self.ask("widget", "--troubleshoot", "--src", "knowledge", "--json")
        self.assertEqual(json.loads(result.stdout)["sources"], ["knowledge"])

    def test_metadata_failure_and_text_availability_are_reported_separately(self):
        fake_recoll(self.home)
        (self.home / ".recoll/ask-index-status.json").write_text(json.dumps({
            "schema": 1, "metadata": "error", "last_index_success": "2021-01-01T00:00:00Z",
        }))
        result = self.ask("--status", "--knowledge", "--json")
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        report = payload["results"][0]
        self.assertEqual((report["text_status"], report["metadata"]), ("ok", "error"))
        self.assertEqual(report["last_index_success"], "2021-01-01T00:00:00Z")
        self.assertEqual(payload["warning_details"][0]["code"], "METADATA_UNAVAILABLE")

    def test_output_budget_counts_utf8_bytes_and_preserves_a_path(self):
        fake_recoll(self.home)
        paths = [f"/fixtures/example-{i}/README.md" for i in range(20)]
        docs = [{"url": "file://" + path, "mtype": "text/markdown", "title": "עברית" * 25} for path in paths]
        for flag in ((), ("--json",)):
            result = self.ask("widget", "--knowledge", "-n", "20", "--max-output", "2000", *flag,
                              FIXTURE_DOCS=json.dumps(docs))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertLessEqual(len(result.stdout.encode("utf-8")), 2000)
            self.assertIn(paths[0], result.stdout)
            if flag:
                report = json.loads(result.stdout)
                self.assertTrue(report["output_truncated"])
                self.assertTrue(report["results"][0]["hits"][0]["snippets"])

    def test_compact_reserves_bytes_for_distinct_paths_before_explanations(self):
        fake_recoll(self.home)
        paths = [f"/fixtures/example-{i}/README.md" for i in range(3)]
        docs = [{"url": "file://" + path, "mtype": "text/markdown", "title": "Widget",
                 "kbdescription": "גרסה מעורבת English " * 20} for path in paths]
        env = {"FIXTURE_DOCS": json.dumps(docs)}
        args = ("widget", "--knowledge", "-n", "3", "--compact")
        full = self.ask(*args, **env)
        self.assertEqual(full.returncode, 0, full.stderr)
        self.assertEqual(full.stdout.count("תיאור:"), 3)
        compact = self.ask(*args, "--max-output", "480", **env)
        self.assertEqual(compact.returncode, 0, compact.stderr)
        self.assertLessEqual(len(compact.stdout.encode()), 480)
        self.assertTrue(all(path in compact.stdout for path in paths))
        omitted = self.ask(*args, "--max-output", "440", **env)
        self.assertEqual(omitted.returncode, 0, omitted.stderr)
        self.assertIn("פרטי הפתיחה", omitted.stdout)
        self.assertNotIn(paths[-1], omitted.stdout)

    def test_compact_combined_search_reserves_both_opening_formats(self):
        import argparse
        import contextlib
        import io
        args = argparse.Namespace(term="widget", intent=None, compact=True, json=False,
                                  status=False, all_matches=False, max_output=500)
        paths = [f"/fixtures/example-{i}/README.md" for i in range(3)]
        docs = [{"path": path, "title": "Widget", "kind": "guide", "group": "documents",
                 "space": "", "lifecycle": "current"} for path in paths]
        session = {"session": "session-demo", "project": "demo", "cli": "codex",
                   "role": "user", "ts": 0, "text": "widget " * 100}
        results = [{"source": "knowledge", "total": 3, "hits": docs},
                   {"source": "sessions", "total": 1, "hits": [session], "groups": [{"hit_index": 0}]}]
        with contextlib.redirect_stdout(io.StringIO()) as output:
            ask_mod.render_with_budget(argparse.ArgumentParser(), args, results,
                                       ["knowledge", "sessions"], 12, [], [], "ok")
        rendered = output.getvalue()
        self.assertLessEqual(len(rendered.encode()), 500)
        self.assertIn("ask session session-demo", rendered)
        self.assertTrue(all(path in rendered for path in paths))

    def test_default_search_uses_only_open_sources(self):
        fake_recoll(self.home)
        result = self.ask('x', '--json', ASK_SOURCES='knowledge')
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)['sources'], ['knowledge'])
        self.assertEqual(self.ask('x', ASK_SOURCES='comms').returncode, 2)

    def test_refresh_status_is_sanitized_and_additive(self):
        fake_recoll(self.home)
        conf = self.home / ".recoll"
        (conf / "ask-read.lock").touch()
        (conf / "ask-index-status.json").write_text(json.dumps({
            "schema": 1, "metadata": "ok", "last_index_success": "2025-01-01T00:00:00Z",
            "repositories": {"public-docs": "a" * 40},
        }))
        state = self.home / "refresh"
        state.mkdir()
        (state / "repos.json").write_text(json.dumps({"schema": 1, "repositories": {
            "public-docs": {"synced_revision": "a" * 40, "last_checked_at": "2025-01-02T00:00:00Z",
                            "last_synced_at": "2025-01-02T00:00:00Z", "sync_status": "ok"},
            "bad id": {"synced_revision": "secret", "sync_status": "error"},
        }}))
        (state / "index-attempt.json").write_text(json.dumps({"schema": 1, "status": "error",
            "at": "2025-01-03T00:00:00Z", "repositories": {"private/path": "raw error"}}))
        result = self.ask("--status", "--knowledge", "--json", ASK_REFRESH_STATE=str(state))
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)["results"][0]
        self.assertEqual(report["last_index_success"], "2025-01-01T00:00:00Z")
        self.assertEqual(len(report["repositories"]), 1)
        expected = {"id": "public-docs", "synced_revision": "a" * 40,
            "indexed_revision": "a" * 40, "pending": False, "sync_status": "ok",
            "last_checked_at": "2025-01-02T00:00:00Z", "last_synced_at": "2025-01-02T00:00:00Z",
            "status": "ready", "update_status": "delayed"}
        self.assertEqual({key: report["repositories"][0][key] for key in expected}, expected)
        self.assertEqual(report["index_update"]["update_status"], "delayed")
        self.assertEqual(report["index_update"]["last_outcome"], "error")
        self.assertEqual(report["index_refresh"], {"status": "error", "at": "2025-01-03T00:00:00Z"})
        self.assertNotIn("raw error", result.stdout)

    def test_refresh_status_ignores_stale_attempt_and_tolerates_missing_json(self):
        fake_recoll(self.home)
        conf = self.home / ".recoll"
        (conf / "ask-read.lock").touch()
        (conf / "ask-index-status.json").write_text(json.dumps({"schema": 1, "metadata": "ok",
            "last_index_success": "2025-01-02T00:00:00Z"}))
        state = self.home / "refresh"
        state.mkdir()
        (state / "repos.json").write_text("{")
        (state / "index-attempt.json").write_text(json.dumps({"schema": 1, "status": "running",
            "at": "2025-01-01T00:00:00Z"}))
        result = self.ask("--status", "--knowledge", "--json", ASK_REFRESH_STATE=str(state))
        report = json.loads(result.stdout)["results"][0]
        self.assertEqual(report["repositories"], [])
        self.assertNotIn("index_refresh", report)

    def test_knowledge_status_separates_search_from_repo_and_index_updates(self):
        fake_recoll(self.home)
        conf = self.home / ".recoll"
        state = self.home / "refresh"
        state.mkdir()
        now = datetime.now(timezone.utc)
        checked = (now - timedelta(seconds=10)).isoformat()
        completed = (now - timedelta(seconds=30)).isoformat()
        (conf / "ask-index-status.json").write_text(json.dumps({
            "schema": 1, "metadata": "ok", "last_index_success": completed,
            "repositories": {"quiet": "a" * 40, "pending": "a" * 40},
        }))
        (state / "repos.json").write_text(json.dumps({"schema": 1, "repositories": {
            "quiet": {"synced_revision": "a" * 40, "last_checked_at": checked, "sync_status": "ok"},
            "pending": {"synced_revision": "b" * 40, "last_checked_at": checked, "sync_status": "ok"},
            "failed": {"last_checked_at": checked, "sync_status": "error"},
        }}))
        (state / "index-attempt.json").write_text(json.dumps({
            "schema": 1, "status": "error", "at": checked, "repositories": {"pending": "b" * 40},
        }))
        for mode, code, search_status in [("", 0, "ok"), ("open", 1, "error")]:
            with self.subTest(mode=mode):
                result = self.ask("--status", "--knowledge", "--json",
                                  ASK_REFRESH_STATE=str(state), FIXTURE_RECOLL=mode)
                self.assertEqual(result.returncode, code)
                report = json.loads(result.stdout)["results"][0]
                self.assertEqual(report["search_status"], search_status)
                self.assertEqual(report["index_update"]["update_status"], "error")
                self.assertEqual({row["id"]: row["update_status"] for row in report["repositories"]},
                                 {"quiet": "ok", "pending": "error", "failed": "error"})
                self.assertNotIn("private diagnostic", result.stdout + result.stderr)

    def test_total_failure_zero_hits_and_status_permissions(self):
        fake_recoll(self.home)
        for args in (("--status",), ("missingterm",)):
            result = self.ask(*args, "--json", ASK_SOURCES="knowledge")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)["status"], "ok")
            result = self.ask(*args, "--json", FIXTURE_RECOLL="open", ASK_SOURCES="knowledge")
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertEqual(json.loads(result.stdout)["status"], "error")
            self.assertNotIn("sessions", result.stdout)
            self.assertEqual(self.ask(*args, "--sessions", ASK_SOURCES="knowledge").returncode, 2)

    def test_knowledge_uses_index_symlink_under_temporary_home(self):
        fake_recoll(self.home)
        index = self.home / ".recoll"
        candidate = index.rename(self.home / "candidate")
        index.symlink_to(candidate, target_is_directory=True)
        result = self.ask("example", "--knowledge", "--json")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["results"][0]["status"], "ok")

    def test_worker_timeout(self):
        from unittest.mock import patch
        fake_recoll(self.home)
        env = {**fixture_env(self.home), "FIXTURE_RECOLL": "hang"}
        with patch.dict(os.environ, env, clear=True):
            result = ask_mod.isolated_recoll("knowledge", "hello", 1, 1, False, timeout=0.25)
        self.assertEqual(result["error_code"], "TIMEOUT")

    def test_status_matches_only_services_for_selected_index(self):
        fake_recoll(self.home)
        ctl = self.home / "systemctl"
        ctl.write_text("#!/bin/sh\ncat <<'EOF'\n" + textwrap.dedent(f"""
            ExecStart={{ path=/usr/bin/recollindex ; argv[]=/usr/bin/recollindex -c {self.home}/.recoll -m ; }}
            ActiveState=active

            ExecStart={{ path=/usr/bin/recollindex ; argv[]=/usr/bin/recollindex -c {self.home}/.recoll ; }}
            Type=oneshot
            Result=success
            ExecMainCode=1
            ExecMainStatus=0
            ExecMainExitTimestamp=@1609459200

            ExecStart={{ path=/usr/bin/recollindex ; argv[]=/usr/bin/recollindex -c /elsewhere -m ; }}
            ActiveState=failed
        """).strip() + "\nEOF\n")
        ctl.chmod(0o700)
        result = self.ask("--status", "--knowledge", "--json", PATH=f"{self.home}:{os.environ['PATH']}")
        status = json.loads(result.stdout)["results"][0]
        self.assertEqual(status["monitor"], "active")
        self.assertEqual(status["last_index_success"], "2021-01-01T00:00:00Z")
        self.assertEqual(status["index_update"]["last_success_at"], "2021-01-01T00:00:00Z")

    def test_remote_client(self):
        import http.server
        import threading
        seen = {}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                seen['path'] = self.path
                seen['auth'] = self.headers['Authorization']
                seen['argv'] = json.loads(self.rfile.read(int(self.headers['Content-Length'])))['argv']
                if "--json" in seen["argv"]:
                    hit = {"path": "/fixtures/note.md", "title": "Widget", "space": "", "lifecycle": "",
                           "kbdescription": "Widget.", "snippets": [{"line": 7, "text": "widget התאמה"}]}
                    data = {"status": "ok", "context": 12, "sources": ["knowledge"], "warnings": [],
                            "results": [{"source": "knowledge", "total": 1, "hits": [hit]}]}
                    reply = {"stdout": json.dumps(data), "stderr": "", "code": 0}
                else:
                    reply = {"stdout": "תוצאה\n", "stderr": "אזהרה\n", "code": 3}
                body = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        token = self.home / 'token'
        token.write_text('secret-token\n')
        base = f'http://127.0.0.1:{server.server_port}'
        result = self.ask('מונח', '--comms', '-n', '3', ASK_REMOTE=base, ASK_REMOTE_TOKEN_FILE=str(token))
        self.assertEqual((result.returncode, result.stdout, result.stderr), (3, 'תוצאה\n', 'אזהרה\n'))
        self.assertEqual(seen, {'path': '/api/cli', 'auth': 'Bearer secret-token', 'argv': ['מונח', '--comms', '-n', '3']})
        result = self.ask("--knowledge", "--compact", "--max-output=280", "--", "widget",
                          ASK_REMOTE=base, ASK_REMOTE_TOKEN_FILE=str(token))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("/fixtures/note.md", result.stdout)
        self.assertIn("קטע התאמה: widget התאמה", result.stdout)
        self.assertEqual(seen["argv"],
                         ["--knowledge", "--max-output=280", "--json", "--max-output=2000000", "--", "widget"])
        result = self.ask('x', ASK_REMOTE=base, ASK_REMOTE_TOKEN_FILE=str(self.home / 'missing'))
        self.assertEqual(result.returncode, 2)
        self.assertIn('ASK_REMOTE_TOKEN_FILE', result.stderr)
        result = self.ask('x', ASK_REMOTE='http://127.0.0.1:9', ASK_REMOTE_TOKEN_FILE=str(token))
        self.assertEqual(result.returncode, 2)
        self.assertIn('אין חיבור לשרת ask', result.stderr)


@unittest.skipUnless(shutil.which("recollindex") and importlib.util.find_spec("recoll"),
                     "native Recoll and its Python bindings are required")
class FlexibleSearchUnitTest(unittest.TestCase):
    def test_only_plain_queries_get_a_relaxed_expression(self):
        for query in ('"widget reset"', 'widget AND reset', 'widget OR reset',
                      'widget -reset', 'dir:widget reset', 'widget error reset',
                      'HTTP500 reset', 'reset widget.py', '', 'widget'):
            with self.subTest(query=query):
                self.assertEqual(ask_mod.flexible_words(query, False, {}), [])
        self.assertEqual(ask_mod.flexible_words("reset widget", False, {"original": True}), [])
        self.assertEqual(ask_mod.flexible_words("reset widget", True, {}), [])
        words = ask_mod.flexible_words("how can I reset מערכת", False, {})
        self.assertEqual(ask_mod.flexible_query(words, [{"term": "מערכת", "alternatives": ["system"]}]),
                         '(reset (מערכת OR "system"))')
        self.assertEqual(ask_mod.flexible_query(["RAM", "reset", "widget"], []),
                         "(RAM widget) OR (RAM reset)")

    def test_bounded_recovery_preserves_identifiers(self):
        words = ask_mod.flexible_words("heavy-run queue memory limits parallel", False, {})
        clauses = ask_mod.flexible_query(words, []).split(" OR ")
        self.assertEqual(len(clauses), 4)
        self.assertTrue(all('"heavy-run"' in clause for clause in clauses))
        words = ask_mod.flexible_words("איך אפשר לדעת אם המידע במאגר מעודכן אחרי דחיפה", False, {})
        self.assertEqual(ask_mod.flexible_query(words, []), "(המידע במאגר מעודכן דחיפה)")
        self.assertFalse(ask_mod.flexible_words(" ".join(["please"] * 23 + ["widget", "reset"]), False, {}))

    def test_provenance_fields_and_unique_source_line(self):
        hit = {"path": "repo/readme.md", "tags": "label", "title": "Widget"}
        evidence = ask_mod.match_evidence(hit, ["widget", "label", "איפוס"],
                                          [{"term": "איפוס", "alternatives": ["reset"]}],
                                          "A reset in the body.", ("reset",))
        self.assertEqual([row["locations"] for row in evidence], [["metadata"], ["tags"], ["source_text"]])
        self.assertEqual(ask_mod.source_anchor("ראשית\r\nA reset.\n", (8, 13)),
                         {"start_line": 2, "end_line": 2, "text": "A reset."})
        self.assertEqual(ask_mod.source_anchor("reset\n  reset", (6, 11)),
                         {"start_line": 2, "end_line": 2, "text": "  reset"})
        self.assertEqual(ask_mod.source_anchor("  reset\r\n  widget\n", (0, 12)),
                         {"start_line": 1, "end_line": 2, "text": "  reset\n  widget"})


    def test_enrichment_credits_only_new_terms_and_keeps_partial_context(self):
        body = "Cedar calibration is recorded."
        words = ["cedar", "calibration", "procedure"]
        hit = {"path": "/fixture/cedar.md", "title": "Procedure", "group": "other",
               "snippets": [{"text": body, "provenance": "indexed"}]}
        title_hint = {"words": words, "matches": [
            {"field": "questions", "value": "calibration procedure", "terms": ["calibration", "procedure"]}]}
        candidate = hit.copy()
        ask_mod.display_enrichment_match(candidate, body, title_hint)
        self.assertNotIn("enrichment", candidate)

        evidence = ask_mod.match_evidence(hit, words, (), body)
        hit["match_provenance"] = {"mode": "partial", "matches": evidence}
        enrichment = {"description": "Cedar calibration", "keywords": ["procedure", "sequence"],
                      "matches": [{"field": "keywords_en", "value": "procedure", "terms": ["procedure"]}],
                      "matched_keywords": ["procedure"]}
        result = {"hits": [hit], "shown": 1, "total": 1, "truncated": False}
        candidate.update(enrichment=enrichment, document_proof={"revision": "a" * 40},
                         match_provenance={"mode": "enrichment", "matches": []}, snippets=[])
        candidates = {(hit["path"], ""): candidate}
        self.assertEqual(ask_mod.merge_enrichment(result, candidates, 5)["hits"], [hit])
        enrichment["matches"].append({"field": "keywords_en", "value": "sequence", "terms": ["sequence"]})
        promoted, = ask_mod.merge_enrichment(result, candidates, 5)["hits"]
        self.assertEqual(promoted["enrichment"]["matched_keywords"], ["sequence"])
        self.assertEqual(promoted["match_provenance"]["matches"], evidence)
        self.assertEqual(promoted["snippets"], hit["snippets"])

    def test_flexible_timeout_checkpoint_identifies_the_partial_stage(self):
        baseline = {"hits": [], "shown": 0, "total": 0, "scan_capped": False}
        telemetry = {}
        ask_mod.search_stage(telemetry, "flexible", "timeout", attempted=True)
        checkpoints = []

        class FixtureDB:
            def query(self):
                return None

        with patch.object(ask_mod, "search_knowledge", side_effect=TimeoutError), self.assertRaises(TimeoutError):
            ask_mod.flexible_search(
                FixtureDB(), "/fixture", "cedar calibration reset", 5, 12, False, {}, baseline,
                ["cedar", "calibration", "reset"], "", [], telemetry,
                lambda result: checkpoints.append(json.loads(json.dumps(result))))
        checkpoint, = checkpoints
        self.assertEqual(checkpoint["hits"], [])
        self.assertEqual(checkpoint["search_telemetry"]["partial_retry"],
                         {"reason": "timeout", "attempted": True, "new_candidates": 0,
                          "ranking_changed": False})


class NativeKnowledgeTest(unittest.TestCase):
    def test_gated_bilingual_fallback_keeps_full_matches_and_filter_scope(self):
        def note(name, text, lifecycle="current"):
            self.note(name, text, kind="guide", space="wiki", lifecycle=lifecycle)

        note("original.md", "widget reset verified ברשת", lifecycle="current")
        note("english.md", "widget reset verified network", lifecycle="current")
        note("hebrew.md", "widget reset ברשת", lifecycle="current")
        note("other.md", "widget reset ברשת", lifecycle="history")
        note("distractor.md", "widget only", lifecycle="current")
        self.index()
        aliases = self.home / "aliases.json"
        aliases.write_text(json.dumps([{"term": "ברשת", "context": ["widget"], "aliases": ["network"]}]))
        self.env["ASK_LANGUAGE_ALIASES"] = str(aliases)
        query = ["--lifecycle", "current", "-n", "5", "--", "widget reset verified ברשת"]
        names = lambda reply: [Path(hit["path"]).name for hit in reply["results"][0]["hits"]]
        self.assertEqual(names(self.ask(*query)), ["original.md", "english.md"])
        self.env["ASK_FLEXIBLE_SEARCH"] = "1"
        result = self.ask(*query)
        self.assertEqual(names(result), ["original.md", "english.md", "hebrew.md"])
        self.assertEqual([hit["match_provenance"]["mode"] for hit in result["results"][0]["hits"]],
                         ["literal", "expanded", "partial"])
        self.assertEqual(result["results"][0]["hits"][2]["match_provenance"]["unconfirmed_terms"], ["verified"])
        self.assertEqual(names(self.ask("--original", *query)), ["original.md"])

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ask-native-test-")
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.conf = self.home / ".recoll"
        self.data = self.home / "fixture"
        for folder in (self.conf, self.data, self.home / "config", self.home / "runtime"):
            folder.mkdir(mode=0o700)
        self.env = {**fixture_env(self.home), "XDG_CONFIG_HOME": str(self.home / "config"),
                    "XDG_RUNTIME_DIR": str(self.home / "runtime"), "XDG_DATA_HOME": str(self.home / "data"),
                    "XDG_CACHE_HOME": str(self.home / "cache")}
        # Native bindings can be supplied by the runner's task-local dependency directory.
        self.env["PYTHONPATH"] = os.environ.get("PYTHONPATH", "")
        self.metadata = {}
        self.extractor = self.home / "extract"
        self.extractor.write_text(
            f"#!{sys.executable}\nimport json, sys\n"
            "from pathlib import Path\n"
            "meta = json.loads(Path(__file__).with_name('metadata.json').read_text())\n"
            "for key, value in meta.get(sys.argv[1], {}).items():\n"
            "    print(f'{key} = {value}')\n")
        self.extractor.chmod(0o700)
        keys = [*ask_mod.CLASSIFIER_FIELDS, *ask_mod.DECISION_FIELDS]
        self.fields = ("[prefixes]\n" + "".join(f"{key} = XY{key.upper()}\n" for key in keys)
                       + "[stored]\n" + "".join(f"{key} =\n" for key in keys))

    def note(self, name, body="widget failure", **meta):
        path = self.data / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body)
        self.metadata[str(path)] = meta

    def index(self, fields=True, extract=True):
        base = f'topdirs = "{self.data}"\nindexallfilenames = 1\n'
        if extract:
            base += f'metadatacmds = ; rclmulti1 = "{self.extractor}" %f\n'
        (self.conf / "recoll.conf").write_text(base)
        (self.conf / "fields").write_text(self.fields if fields else "")
        (self.home / "metadata.json").write_text(json.dumps(self.metadata))
        done = subprocess.run(["recollindex", "-c", str(self.conf), "-z"],
                              env=self.env, text=True, capture_output=True, timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)

    def ask(self, *args, code=0):
        done = subprocess.run([sys.executable, ASK, "--knowledge", "--json", *args],
                              env=self.env, text=True, capture_output=True, timeout=12)
        self.assertEqual(done.returncode, code, done.stderr + done.stdout)
        return json.loads(done.stdout)

    def test_native_intents_filters_and_field_projection(self):
        full = dict(kind="runbook", space="wiki", lifecycle="current", audience="human agents",
                    rbdesc="Recovery overview", kbtitle="Widget recovery", kbdescription="Reset the widget",
                    verified_on="2025-02-01", tags="operations sample", entities="widget-core widget",
                    tool="checker tracer", domain="testing", env="example")
        self.note("wiki/runbook.md", **full)
        self.note("agents/human.md", kind="runbook", space="agents", lifecycle="current", audience="human")
        self.note("library/guide.md", kind="guide", space="library", lifecycle="current", audience="human")
        self.note("wiki/entity.md", kind="entity", space="wiki", lifecycle="current", audience="human agents")
        self.note("agents/decisions/choice.md", kind="decision", space="agents", lifecycle="current",
                  audience="agents", kbstatus="accepted", decided_on="2025-01-03")
        self.note("wiki/obsolete.md", kind="runbook", space="wiki", lifecycle="history", audience="agents")
        self.note("docs/archive/retained.md")
        self.note("src/history/example.py", "widget = 'failure'")
        self.note("one/README.md")
        self.note("two/README.md")
        self.index()

        def hits(*args):
            return self.ask(*args)["results"][0]["hits"]

        def names(*args):
            return [Path(row["path"]).name for row in hits(*args)]

        runbook = hits("--howto", "widget", "-n", "1")[0]
        self.assertEqual(Path(runbook["path"]).name, "runbook.md")
        self.assertEqual({key: runbook[key] for key in full}, full)
        self.assertEqual(set(names("--runbooks", "widget")), {"runbook.md", "human.md"})
        self.assertEqual(names("--runbooks", "--space", "wiki", "--entity", "widget-core"), ["runbook.md"])
        self.assertEqual(names("--kind", "runbook", "--entity", "core", "widget"), [])
        self.assertEqual(names("--facts", "widget"), ["entity.md"])
        self.assertEqual(hits("--decisions", "widget")[0]["decision_status"], "accepted")
        self.assertEqual(names("--code", "widget"), ["example.py"])
        self.assertEqual(names("--docs", "filename:README.md widget"), ["README.md", "README.md"])
        self.assertEqual(names("--docs", "README"), ["README.md", "README.md"])
        self.assertEqual(set(names("--history", "widget")), {"obsolete.md", "retained.md"})
        self.assertEqual(set(names("--history")), {"obsolete.md", "retained.md"})
        self.assertEqual(names("lifecycle:history widget"), ["obsolete.md"])
        self.assertEqual(names("kind:runbook xyzomgmissing"), [])
        self.assertEqual(names("rbdesc:recovery tags:operations tool:tracer domain:testing env:example "
                               "kbtitle:widget kbdescription:reset verified_on:2025"), ["runbook.md"])
        self.assertNotIn("obsolete.md", names("widget"))
        self.assertEqual(names("--docs", "--entity", "widget", "widget"), ["runbook.md"])

    def test_receipt_ok_cannot_hide_a_missing_requested_field(self):
        self.note("wiki/runbook.md", kind="runbook", space="wiki", lifecycle="current", audience="agents")
        self.index()
        (self.conf / "ask-index-status.json").write_text(json.dumps({
            "schema": 1, "metadata": "ok", "last_index_success": "2021-01-01T00:00:00Z",
        }))
        report = self.ask("tool:checker widget", code=1)["results"][0]
        self.assertEqual(report["error_code"], "METADATA_UNAVAILABLE")
        self.assertEqual(report["missing_metadata_fields"], ["tool"])
        self.assertEqual(self.ask("kind:guide widget")["results"][0]["hits"], [])

    def test_runbook_can_be_selected_after_the_first_eight_native_matches(self):
        self.note("wiki/runbook.md", "ninthcontrolterm then many explanatory words " * 3,
                  kind="runbook", space="wiki", lifecycle="current", audience="agents")
        for i in range(12):
            self.note(f"repo/code{i}.py", " ".join(["ninthcontrolterm"] * 30))
        self.index()
        raw = subprocess.run(["recollq", "-c", str(self.conf), "-n", "8", "ninthcontrolterm"],
                             env=self.env, text=True, capture_output=True, timeout=8, check=True)
        self.assertNotIn("runbook.md", raw.stdout)
        for intent in ((), ("--howto",)):
            found = self.ask("ninthcontrolterm", "-n", "1", *intent)["results"][0]
            self.assertEqual(found["shown"], 1)
            self.assertGreater(found["scanned"], 8)
            self.assertTrue(found["hits"][0]["path"].endswith("wiki/runbook.md"))

    def test_overlay_without_extracted_fields_still_searches_text(self):
        self.note("wiki/undecorated.md", "widget runbook wiki current")
        for fields in (False, True):
            with self.subTest(fields=fields):
                self.index(fields=fields, extract=False)
                self.assertEqual(len(self.ask("widget")["results"][0]["hits"]), 1)
                report = self.ask("kind:runbook widget", code=1)["results"][0]
                self.assertEqual((report["error_code"], report["text_status"]),
                                 ("METADATA_UNAVAILABLE", "ok"))


if __name__ == '__main__':
    unittest.main()
