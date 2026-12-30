"""Local ACP history. Only chats created by this adapter are eligible for resume."""

import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID


class History:
    def __init__(self, path: Path):
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.directory = path.parent
        self.db = sqlite3.connect(path)
        self.db.executescript("""
          CREATE TABLE IF NOT EXISTS chats(
            id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS messages(
            id TEXT PRIMARY KEY, chat TEXT NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS by_chat ON messages(chat);
        """)

    def turn_lock(self, sid: str) -> Path:
        return self.directory / f"{UUID(sid)}.lock"

    def exists(self, sid: str, cwd: str) -> bool:
        return bool(self.db.execute("SELECT 1 FROM chats WHERE id=? AND cwd=?", (sid, cwd)).fetchone())

    def recent(self, cwd, offset, limit):
        return self.db.execute(
            """SELECT id,cwd,updated FROM chats
            WHERE (? IS NULL OR cwd=?) ORDER BY updated DESC,id LIMIT ? OFFSET ?""",
            (cwd, cwd, limit, offset),
        ).fetchall()

    def record(self, sid: str, cwd: str, role: str, mid: str, text: str):
        with self.db:
            self.db.execute(
                """INSERT INTO chats VALUES(?,?,?)
                ON CONFLICT(id) DO UPDATE SET updated=excluded.updated""",
                (sid, cwd, datetime.now(UTC).isoformat()),
            )
            self.db.execute("INSERT INTO messages VALUES(?,?,?,?)", (mid, sid, role, text))

    def replay(self, sid):
        return self.db.execute("SELECT role,id,body FROM messages WHERE chat=? ORDER BY rowid", (sid,))

    def close(self):
        self.db.close()
