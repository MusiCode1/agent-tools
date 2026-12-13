#!/usr/bin/env python3
"""Regression checks for session IDs, JSON metadata, word filtering and the comms source."""
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest


ASK = Path(__file__).with_name('ask')


def fixture_env(home):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("ASK_", "SESSIONS_DB_", "AGENT_SESSIONS_"))}
    return {**env, "HOME": str(home), "PYTHONPATH": str(home)}


def fake_recoll(home):
    (home / ".recoll").mkdir(exist_ok=True)
    (home / "recoll.py").write_text(textwrap.dedent("""
        import os, sys, time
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
            def query(self):
                return self
            def execute(self, term, stemming):
                if mode == "query":
                    raise RuntimeError("private diagnostic")
                return 0
            def __iter__(self):
                if mode == "iterate":
                    raise RuntimeError("private diagnostic")
                return iter([])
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
        with sqlite3.connect(db) as con:
            con.execute('create table sessions (session_id text, machine text, cli text, project text, cwd text, title text, started_at integer, ended_at integer, model text, model_provider text, parent_session_id text, usage text, meta text)')
            con.execute('create table messages (session_id text, role text, model text, ts integer, text text, seq integer)')
            for sid, project in ((self.target, 'fixture-project'), (sibling, 'foreign-project')):
                con.execute('insert into sessions values (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                            (sid,'test-machine','codex',project,'/tmp','Example',1,2,'test-model','test-provider',None,'{"tokens":3}','{"key":"value"}'))
                con.execute('insert into messages values (?,?,?,?,?,?)', (sid,'user','test-model',1,'hello',1))
            con.execute("create virtual table messages_fts using fts5(text, content='messages', content_rowid='rowid', tokenize='trigram')")
            con.execute("insert into messages_fts(messages_fts) values('rebuild')")

    def ask(self, *args):
        env = fixture_env(self.home)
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

    def test_sync_receipts_and_old_database(self):
        def status():
            result = self.ask("--status", "--sessions", "--json")
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)["results"][0]
        self.assertEqual(status()["last_sync"], {"test-machine": None})
        with sqlite3.connect(self.home / "sessions.db") as con:
            con.execute("create table export_state(key text primary key, value text)")
            con.executemany("insert into export_state values (?,?)", [
                ("sync:pulled:peer", "1780000000000"),
                ("sync:completed:test-machine", "2020-05-03T02:01:00Z"),
                ("sync:completed:bad", "yesterday")])
        self.assertEqual(status()["last_sync"], {"test-machine": "2020-05-03T02:01:00Z",
                                                "bad": None, "peer": None})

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
        with sqlite3.connect(self.home / 'sessions.db') as con:
            con.execute('insert into messages values (?,?,?,?,?,?)',
                        (self.target,'user','test-model',3,'run agents-kb-tools from portal/scripts',2))
            con.execute("insert into messages_fts(messages_fts) values('rebuild')")
        for term in ('agents-kb-tools', 'portal/scripts'):
            result = self.ask(term,'--sessions','--json')
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(json.loads(result.stdout)['results'][0]['total'],1)

    def test_phrase_and_hebrew_prefix_survive_word_filter(self):
        with sqlite3.connect(self.home / 'sessions.db') as con:
            for seq, text in ((3, 'run git worktree prune now'), (4, 'אני מאחר לפגישה של הצוות')):
                con.execute('insert into messages values (?,?,?,?,?,?)', (self.target,'user','test-model',seq,text,seq))
            con.execute("insert into messages_fts(messages_fts) values('rebuild')")
        for term in ('"worktree prune"', 'פגישה'):
            result = self.ask(term,'--sessions','--json')
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(len(json.loads(result.stdout)['results'][0]['hits']),1,term)

    def test_gershayim_in_session_search(self):
        with sqlite3.connect(self.home / 'sessions.db') as con:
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
        with sqlite3.connect(wa) as con:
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

    def test_closed_sources_are_refused(self):
        for args in (('x', '--comms'), ('x', '--diary'), ('x', '--src', 'comms'), ('msg', 'abcd'),
                     ('chats', '--comms'), ('contacts', '--comms', 'x'), ('--comms', '--chat', 'x')):
            result = self.ask(*args, ASK_SOURCES='knowledge,sessions')
            self.assertEqual(result.returncode, 2, args)
            self.assertIn('סגור ללקוח הזה', result.stderr, args)
        result = self.ask('session', 'abcd', ASK_SOURCES='knowledge')
        self.assertIn('המקור sessions סגור', result.stderr)

    def test_default_search_uses_only_open_sources(self):
        fake_recoll(self.home)
        result = self.ask('x', '--json', ASK_SOURCES='knowledge')
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)['sources'], ['knowledge'])
        self.assertEqual(self.ask('x', ASK_SOURCES='comms').returncode, 2)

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
                body = json.dumps({'stdout': 'תוצאה\n', 'stderr': 'אזהרה\n', 'code': 3}).encode()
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
        result = self.ask('x', ASK_REMOTE=base, ASK_REMOTE_TOKEN_FILE=str(self.home / 'missing'))
        self.assertEqual(result.returncode, 2)
        self.assertIn('ASK_REMOTE_TOKEN_FILE', result.stderr)
        result = self.ask('x', ASK_REMOTE='http://127.0.0.1:9', ASK_REMOTE_TOKEN_FILE=str(token))
        self.assertEqual(result.returncode, 2)
        self.assertIn('אין חיבור לשרת ask', result.stderr)


if __name__ == '__main__':
    unittest.main()
