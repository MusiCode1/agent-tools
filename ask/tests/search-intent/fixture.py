#!/usr/bin/env python3
"""Create a disposable synthetic Recoll + SQLite FTS fixture; never index expectations."""
import html
import json
import os
from pathlib import Path
import sqlite3
import subprocess

# id, relative path, kind, space, lifecycle, audience, text. Tokens are synthetic.
DOCS = [
 ('procedure', 'agents/runbooks/reindex.html', 'runbook', 'agents', 'current', 'agents', 'quartz reindex rebuild after move שחזור אינדקס'),
 ('wiki-procedure', 'wiki/runbooks/network.html', 'runbook', 'wiki', 'current', 'agents', 'orchid network restore reset תקלה רשת'),
 ('old-procedure', 'wiki/history/reindex.html', 'runbook', 'wiki', 'history', 'agents', 'quartz reindex rebuild old שחזור אינדקס'),
 ('guide', 'library/guide.html', 'guide', 'library', 'current', 'human', 'quartz orchid guide שחזור רשת'),
 ('entity', 'wiki/entity.html', 'entity', 'wiki', 'current', 'agents', 'cobalt capacity status מידע מצב'),
 ('decision', 'agents/decisions/accepted.html', 'decision', 'agents', 'current', 'agents', 'velvet retention approved הכרעה שמירה'),
 ('old-decision', 'agents/history/decision.html', 'decision', 'agents', 'history', 'agents', 'velvet retention superseded הכרעה שמירה'),
 ('ref', 'wiki/reference.html', 'reference', 'wiki', 'current', 'agents', 'quartz reference orchid מידע'),
 ('unknown', 'misc/unknown.html', '', '', '', '', 'quartz orchid unknown חומר'),
 ('doc-a', 'repo-a/README.md', 'document', '', 'current', 'agents', 'saffron manual alpha מדריך'),
 ('doc-b', 'repo-b/README.md', 'document', '', 'current', 'agents', 'saffron manual beta מדריך'),
 ('code', 'repo-c/search.py', 'code', '', 'current', 'agents', 'indigo parser source קוד'),
 ('history', 'wiki/archive/old.html', 'document', 'wiki', 'history', 'agents', 'amber retired model מודל קודם'),
 ('code-history', 'repo-c/history/current.py', 'code', '', 'current', 'agents', 'amber current implementation מודל נוכחי'),
]
SESSIONS = [('session-alpha', 'silver timeout exact כשל זמן'), ('session-beta', 'silver repair solved תיקון זמן'), ('session-gamma', 'silver timeout distracting כשל אחר')]


def create(root):
    root = Path(root).resolve()
    corpus, conf = root / 'corpus', root / 'home/.recoll'
    corpus.mkdir(parents=True); conf.mkdir(parents=True)
    runtime = root / 'runtime'; runtime.mkdir(mode=0o700)
    config = root / 'xdg-config'; config.mkdir()
    for ident, rel, kind, space, lifecycle, audience, body in DOCS:
        path = corpus / rel; path.parent.mkdir(parents=True, exist_ok=True)
        # HTML metadata is parsed by native Recoll; source/Python files remain plain.
        if path.suffix == '.html':
            metas = ''.join(f'<meta name="{k}" content="{html.escape(v)}">' for k,v in [('kind',kind),('space',space),('lifecycle',lifecycle),('audience',audience)])
            path.write_text(f'<html><head><title>{ident}</title>{metas}</head><body>{body}</body></html>', encoding='utf-8')
        else:
            path.write_text(f'{ident} {body}\n', encoding='utf-8')
    (conf / 'recoll.conf').write_text(f'topdirs = {corpus}\ndbdir = {root}/index\n', encoding='utf-8')
    (conf / 'fields').write_text('[prefixes]\nkind = XYKIND\nspace = XYSPACE\nlifecycle = XYLIFE\naudience = XYAUDIENCE\n[stored]\nkind =\nspace =\nlifecycle =\naudience =\n', encoding='utf-8')
    env = {k:v for k,v in os.environ.items() if not k.startswith(('ASK_', 'SESSIONS_DB_', 'AGENT_SESSIONS_'))}
    env.update(HOME=str(root/'home'), XDG_RUNTIME_DIR=str(runtime), XDG_CONFIG_HOME=str(config), PYTHONDONTWRITEBYTECODE='1')
    cfg = root/'home/.config/agent-sessions/config.json'; cfg.parent.mkdir(parents=True)
    db = root/'sessions.db'; cfg.write_text(json.dumps({'db_path':str(db)}))
    with sqlite3.connect(db) as con:
        con.execute('create table sessions (session_id text, machine text, cli text, project text, cwd text, title text, started_at integer, ended_at integer, model text, model_provider text, parent_session_id text, usage text, meta text)')
        con.execute('create table messages (session_id text, role text, model text, ts integer, text text, seq integer)')
        for i,(sid,body) in enumerate(SESSIONS):
            con.execute('insert into sessions values (?,?,?,?,?,?,?,?,?,?,?,?,?)', (sid,'synthetic','codex','fixture','/tmp',sid,1,2,'test','test',None,'{}','{}'))
            con.execute('insert into messages values (?,?,?,?,?,?)',(sid,'user','test',i+1,body,1))
        con.execute("create virtual table messages_fts using fts5(text, content='messages', content_rowid='rowid', tokenize='trigram')")
        con.execute("insert into messages_fts(messages_fts) values('rebuild')")
    subprocess.run(['recollindex','-c',str(conf),'-z'], env=env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return env
