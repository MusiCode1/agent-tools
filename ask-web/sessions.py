"""Search and read agent sessions the way a person wants them.

`ask` answers agents, so it returns every matching message. Most of those are
instructions the CLI injected, not something anyone wrote. Here those messages are
excluded in SQL, before any row is cut off, and results are grouped by session.
"""
import importlib.machinery
import importlib.util
import os
import re
import sys
import time

ROW_LIMIT = 400
SNIPPET_BEFORE, SNIPPET_LENGTH = 120, 320
MESSAGE_LIMIT = 30_000
TAIL_LIMIT = 8_000
PAGE = 200

# A message that starts this way was written by a tool, not by a person or an agent.
INJECTED = (
    "# AGENTS.md instructions", "<user_info>", "<environment_context>", "<t3_code_instructions>",
    "<model_switch>", "<skills_instructions>", "<recommended_plugins>", "<permissions",
    "<collaboration_mode>", "<local-command-", "<INSTRUCTIONS>", "<command-name>",
    "[tool_result", "[Tool:", "[reasoning:", "[thinking:", "Base directory for this skill",
    "The following is the Codex agent", "<turn_aborted>",
    "[Previous conversation summary]", "This session is being continued", "Context handoff",
)
# The first message of a conversation can carry a real request after its instructions,
# so reading a session keeps these and extracts the request.
MIXED = ("<t3_code_instructions>", "<user_info>", "<environment_context>", "# AGENTS.md instructions")
WRAPPERS = ("system-reminder", "system_reminder", "environment_context", "t3_code_instructions",
            "user_info", "timestamp", "agent_skills", "rules", "git_status", "open_and_recently_viewed_files",
            "INSTRUCTIONS")
WRAPPED = re.compile("|".join(rf"<{tag}\b[^>]*>.*?</{tag}>" for tag in WRAPPERS), re.S)
REQUEST = re.compile(r"<(user_query|user_request)>(.*?)(?:</\1>|\Z)", re.S)
HIDDEN_TITLES = ("Guardian review",)


def load_ask(path):
    """Import the ask script, which has no .py suffix."""
    sys.dont_write_bytecode = True
    loader = importlib.machinery.SourceFileLoader("ask_engine", path)
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("ask_engine", loader))
    loader.exec_module(module)
    return module


def readable(text, mixed=False):
    """The part of a message that was actually said, or "" when there is none."""
    text = text or ""
    request = REQUEST.search(text)
    if request:
        text = request.group(2)
    elif mixed or text.startswith(MIXED):
        return ""
    text = WRAPPED.sub("", text).strip()
    if text.startswith(INJECTED) or (text.startswith('{"') and text.endswith("}")):
        return ""
    return text


def title_of(raw):
    """A session title worth showing, or "" when the stored one is injected text."""
    first = next((line.strip() for line in readable(raw).splitlines() if line.strip()), "")
    if first.startswith(("<", "You are Codex")) or first in ("New Agent", "ok"):
        return ""
    return first[:120]


class Sessions:
    def __init__(self, ask):
        self.ask = ask

    def search(self, term, since="", limit=40):
        ask = self.ask
        parts = ask.term_parts(term)
        words = [re.compile(r.pattern, r.flags) for r in (ask.part_re(p) for p in parts) if r]
        # The index is made of three-letter pieces, so it cannot look up anything shorter.
        phrases = [p for p in (" ".join(w.strip("*") for w in p) for p in parts) if len(p) >= 3]
        if not words or not phrases:
            return []
        needle = " ".join(max(parts, key=lambda p: len(" ".join(p))))
        needle = needle.replace(ask.GERSHAYIM, '"').strip("*")
        phrase = " ".join(w for p in parts for w in p).replace(ask.GERSHAYIM, '"').strip("*")
        where = ["messages_fts match ?", "m.role in ('user', 'assistant')", "coalesce(s.title, '') not in (%s)"
                 % ",".join("?" * len(HIDDEN_TITLES))]
        params = [" AND ".join(map(ask.fts_phrase, phrases)), *HIDDEN_TITLES]
        for prefix in INJECTED:
            where.append("substr(m.text, 1, ?) <> ?")
            params += [len(prefix), prefix]
        if since:
            where.append("m.ts >= ?")
            params.append(int(time.mktime(time.strptime(since, "%Y-%m-%d")) * 1000))
        # Show the place where the words stand together, or else the longest of them.
        place = "coalesce(nullif(instr(lower(m.text), lower(?)), 0), instr(lower(m.text), lower(?)))"
        sql = ("select m.session_id, m.role, m.ts, s.project, s.cli, s.title, "
               f"substr(m.text, max(1, {place} - {SNIPPET_BEFORE}), {SNIPPET_LENGTH}) "
               "from messages_fts f join messages m on m.rowid = f.rowid "
               "join sessions s on s.session_id = m.session_id "
               f"where {' and '.join(where)} order by f.rowid desc limit {ROW_LIMIT}")
        with ask._sessions_connection() as con:
            rows = con.execute(sql, [phrase, needle, *params]).fetchall()

        groups, seen = {}, {}
        for session_id, role, ts, project, cli, title, text in rows:
            text = " ".join(re.sub(r"</?[a-zA-Z_][\w-]*>", " ", text or "").split())
            if not any(w.search(text) for w in words):
                continue
            # A resumed or forked session repeats its history; show it once.
            if seen.setdefault(text, session_id) != session_id:
                continue
            together = 2 if phrase.lower() in text.lower() else 1 if all(w.search(text) for w in words) else 0
            # The best snippet has the words together; between equals, the person's own words win.
            score = (together, role == "user")
            group = groups.setdefault(session_id, {
                "id": session_id, "title": title_of(title), "project": project or "", "cli": cli or "",
                "ts": ts or 0, "text": text, "score": score})
            if score > group["score"]:
                group.update(text=text, score=score)
            group["ts"] = max(group["ts"], ts or 0)
        ranked = sorted(groups.values(), key=lambda g: (-g["score"][0], -g["ts"]))[:limit]
        for group in ranked:
            del group["score"]
        return ranked

    def read(self, session_id):
        with self.ask._sessions_connection() as con:
            head = con.execute("select title, project, cli, started_at from sessions where session_id = ?",
                               [session_id]).fetchone()
            if not head:
                return None
            skip = [p for p in INJECTED if p not in MIXED]
            # Instructions can run to half a megabyte and the request is at their end.
            mixed = " or ".join(["substr(text, 1, ?) = ?"] * len(MIXED))
            sql = (f"select role, ts, {mixed} as mixed, case when {mixed} then substr(text, -{TAIL_LIMIT}) "
                   f"else substr(text, 1, {MESSAGE_LIMIT + 1}) end "
                   "from messages where session_id = ? and role in ('user', 'assistant') "
                   + "".join(" and substr(text, 1, ?) <> ?" for _ in skip)
                   + " order by seq, rowid limit ? offset ?")
            starts = [x for p in MIXED for x in (len(p), p)]
            filters = [x for p in skip for x in (len(p), p)]
            rows = []
            while True:
                page = con.execute(sql, [*starts, *starts, session_id, *filters, PAGE, len(rows)]).fetchall()
                rows += page
                if len(page) < PAGE:
                    break
        messages = []
        for role, ts, is_mixed, text in rows:
            text = readable(text, bool(is_mixed))
            if not text or (messages and messages[-1]["role"] == role and messages[-1]["text"] == text[:MESSAGE_LIMIT]):
                continue
            messages.append({"role": role, "ts": ts or 0, "text": text[:MESSAGE_LIMIT],
                             "cut": len(text) > MESSAGE_LIMIT})
        title, project, cli, started = head
        return {"id": session_id, "title": title_of(title), "project": project or "", "cli": cli or "",
                "ts": started or 0, "messages": messages}
