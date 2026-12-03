#!/usr/bin/env python3
"""Read-only sessions search over Hrana. Run with python3 (stdlib only)."""
import json
import html
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import product
import os
import re
import socket
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit

from search_text import part_re, term_parts, window
from sessions_search_http import (
    INVALID_RESPONSE, QUERY_TIMEOUT, TIMED_OUT, UNAUTHORIZED, UNAVAILABLE,
    SessionsError, endpoint, post,
)

COUNT_CAP = 500
PROJECT_ROWID_BUDGET = 4096
SCAN_STEPS = (40, 200, 800)
SESSION_PAGE = 200
MAX_BODY = 65_536
HL_OPEN, HL_CLOSE = "«", "»"
QUERY_ERROR = "sessions search query failed (check the FTS query syntax)"


class SqlRows:
    def __init__(self, result):
        self.columns = [column["name"] for column in result["cols"]]
        self.rows = [tuple(self.decode(cell) for cell in row) for row in result["rows"]]

    @staticmethod
    def decode(cell):
        kind = cell["type"]
        if kind == "null":
            return None
        if kind == "integer":
            return int(cell["value"])
        if kind == "float":
            return float(cell["value"])
        if kind == "text":
            return cell["value"]
        raise ValueError("unexpected Hrana value type")


class ReadDatabase:
    def __init__(self, url, host, authorization):
        self.url = url
        self.headers = {"Host": host, "Authorization": authorization}
        self.deadline = time.monotonic() + QUERY_TIMEOUT

    def queries(self, statements, *, search=False):
        requests = []
        for sql, params in statements:
            args = [{"type": "integer", "value": str(v)} if type(v) is int
                    else {"type": "text", "value": v} for v in params]
            requests.append({"type": "execute", "stmt": {"sql": sql, "args": args}})
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise SessionsError(TIMED_OUT, 504)
        try:
            response = post(self.url, {"requests": [*requests, {"type": "close"}]},
                            self.headers, remaining)
        except HTTPError as exc:
            with exc:
                if exc.code in (401, 403):
                    raise SessionsError(UNAUTHORIZED, 401) from None
                if exc.code in (408, 504):
                    raise SessionsError(TIMED_OUT, 504) from None
                raise SessionsError(UNAVAILABLE, 503) from None
        try:
            results = response["results"]
            if len(results) != len(requests) + 1 or results[-1]["type"] != "ok":
                raise ValueError
            for item in results[:-1]:
                if item["type"] == "error":
                    code = item["error"].get("code", "")
                    if code in ("AUTHORIZATION_FAILED", "AUTH_FAILED", "SQLITE_AUTH"):
                        raise SessionsError(UNAUTHORIZED, 401)
                    if code in ("TRANSACTION_TIMEOUT", "SQLITE_INTERRUPT"):
                        raise SessionsError(TIMED_OUT, 504)
                    if search and code in ("SQLITE_ERROR", "SQL_ERROR"):
                        raise SessionsError(QUERY_ERROR, 400)
                    raise SessionsError("sessions database query failed")
            return [SqlRows(item["response"]["result"]) for item in results[:-1]]
        except (KeyError, TypeError, ValueError):
            raise SessionsError(INVALID_RESPONSE) from None

    def query(self, sql, params=(), *, search=False):
        return self.queries([(sql, params)], search=search)[0]


def fts_query(term):
    """מונח → שאילתת FTS5. מילה עם מקף, נקודה, נתיב או נקודתיים נעטפת במרכאות.

    בלי זה `agents-kb-tools` נקרא כביטוי עם אופרטור ו-`gui-portal` כעמודה,
    וה-DB זורק `no such column`. מחרוזת שכבר מכילה מרכאות משתמשת בתחביר FTS.
    """
    # A complete trigram cannot be a proper prefix of another trigram.
    # Avoid FTS5's more expensive prefix lookup for a single quoted ASCII term.
    quoted_prefix = re.fullmatch(r'\s*("[A-Za-z0-9_]{3,}")\s*\*\s*', term)
    if quoted_prefix:
        return quoted_prefix.group(1)
    if '"' in term:
        return term
    return " ".join(tok if re.fullmatch(r"\w+", tok) else '"' + tok + '"'
                    for tok in term.split())


def short_sid(sid):
    tail = sid.rsplit("/", 1)[-1]
    match = re.search(r"([0-9a-f]{8})(?:[-_][0-9a-f]{4}){0,3}", tail)
    return match.group(1) if match else tail[:12]


FTS_FROM = " from messages_fts f"
MESSAGE_JOIN = " join messages m on m.rowid=f.rowid"
FTS_MATCH = " where messages_fts match ?"
FTS_JOIN = FTS_FROM + MESSAGE_JOIN + " join sessions s on s.session_id=m.session_id" + FTS_MATCH
# Keep MATCH as an ordered FTS scan. A bare f.rowid IN can turn it into
# one FTS seek per eligible rowid instead.
PROJECT_SESSIONS = " from sessions s where (s.project like ? or s.cwd like ?)"
PROJECT_MESSAGES = (" from sessions s cross join messages m indexed by idx_msg_session"
                    " on m.session_id=s.session_id where (s.project like ? or s.cwd like ?)")
WINNER_SQL = ("select f.rowid, m.id, m.session_id, m.role, s.project, s.cli, m.ts, s.title, s.cwd,"
              " snippet(messages_fts,0,?,?,'…',?) from wanted cross join messages_fts f"
              + MESSAGE_JOIN + " join sessions s on s.session_id=m.session_id" + FTS_MATCH
              + " and f.rowid=wanted.rowid")
# Trigram requires at least three characters. Bound the size of the Hebrew
# OR expansion and leave longer literals on the existing path.
SINGLE_WORD = re.compile(r'[ \t\r\n]*("?)([a-zA-Z0-9_]{3,128}|[א-ת]{3,128})\1[ \t\r\n]*')
HEBREW_PREFIX_LETTERS = "ובהלמשכ"
# ASCII separators agree with the regex. The regex already treats the whole
# Hebrew block as word characters, even where unicode61 splits it. Only a
# character outside those ranges can hide the match by joining its token.
POSSIBLE_BOUNDARY = "[^\x01-\x7f\u0590-\u05ff]"
WORD_PAGE_SQL = """
with page(rowid) as materialized ({page_sql}),
word_rows(rowid) as materialized (
    select w.rowid from messages_words_fts w
    where messages_words_fts match ?
      and w.rowid between (select min(rowid) from page) and (select max(rowid) from page)
      and +w.rowid in (select rowid from page)
)
select p.rowid, case when w.rowid is not null
                     or (m.text glob ? and ({compatibility}))
                     or instr(m.text, char(0)) > 0
                     then m.text end
from page p
join messages m on m.rowid = p.rowid
left join word_rows w on w.rowid = p.rowid
order by p.rowid desc
"""


def word_index_query(term):
    """Return an exact-token query and conservative checks for tokenizer gaps."""
    match = SINGLE_WORD.fullmatch(term)
    if not match:
        return None
    word = match[2]
    if word.isascii():
        query = f'"{word}"'
        # Python re.I additionally matches dotted and dotless I. Long s and
        # Kelvin sign also match, and unicode61 already folds those two.
        fold = {"i": "[Iiİı]", "s": "[Ssſ]", "k": "[KkK]"}
        token = "".join(fold.get(ch, f"[{ch}{ch.upper()}]") if ch.isalpha() else ch
                        for ch in word.lower())
        leading = [token]
    else:
        query = " OR ".join(f'"{"".join(prefix)}{word}"' for size in range(4)
                            for prefix in product(HEBREW_PREFIX_LETTERS, repeat=size))
        prefix_glob = f"[{HEBREW_PREFIX_LETTERS}]"
        token = word
        leading = [prefix_glob * size + token for size in range(4)]
    globs = [f"*{POSSIBLE_BOUNDARY}{start}*" for start in leading]
    globs.append(f"*{token}{POSSIBLE_BOUNDARY}*")
    if "i" in word.lower():
        globs.append("*[İı]*")
    return query, globs


def search_page(sql, params, word_query):
    if word_query is None:
        return sql, params
    query, globs = word_query
    # GLOB stops at NUL. The separate instr check allows the regex to find
    # a match after NUL in a row that entered the page via another occurrence.
    compatibility = " or ".join("m.text glob ?" for _ in globs)
    return (WORD_PAGE_SQL.format(page_sql=sql, compatibility=compatibility),
            [*params, query, f"*{POSSIBLE_BOUNDARY}*", *globs])


def search(db, body):
    term = required_text(body, "term")
    requested_limit = body.get("limit")
    if type(requested_limit) is not int:
        raise SessionsError("invalid sessions search limit", 400)
    limit = min(SCAN_STEPS[-1], max(1, requested_limit))
    ctx = integer(body, "context", 1, 2**63 - 1)
    filters = body.get("filters")
    whole_word = body.get("whole_word")
    message_ids = body.get("message_ids", False)
    if not isinstance(filters, dict) or type(whole_word) is not bool or type(message_ids) is not bool:
        raise SessionsError("invalid sessions search options", 400)
    if any(filters.get(key) is not None and not isinstance(filters[key], str)
           for key in ("role", "cli", "project")):
        raise SessionsError("invalid sessions search filter", 400)
    query = fts_query(term)
    regs = [regex for part in term_parts(term) if (regex := part_re(part))]
    read_text = whole_word and bool(regs)
    word_query = word_index_query(term) if read_text else None
    role, cli, project = (filters.get(key) for key in ("role", "cli", "project"))
    message_filter, message_args = "", []
    if role:
        message_filter += " and m.role = ?"
        message_args.append(role)
    if "since_ms" in filters:
        message_filter += " and m.ts >= ?"
        message_args.append(integer(filters, "since_ms", -(2**63), 2**63 - 1))

    cli_filter = " and s.cli = ?" if cli else ""
    cli_args = [cli] if cli else []
    if project:
        project_args = [f"%{project}%", f"%{project}%", *cli_args]
        # Bound message visits before role/time filtering. The probe only
        # chooses a plan; both search plans apply the complete predicates.
        probe = db.query("select count(*) from (select 1" + PROJECT_MESSAGES + cli_filter
                         + " limit ?)", [*project_args, PROJECT_ROWID_BUDGET + 1], search=True)
        if probe.rows[0][0] <= PROJECT_ROWID_BUDGET:
            project_match = (FTS_MATCH + " and +f.rowid in (select m.rowid" + PROJECT_MESSAGES
                             + cli_filter + message_filter + ")")
            cond = FTS_FROM + project_match
            page_cond = FTS_FROM + (MESSAGE_JOIN if read_text and not word_query else "") + project_match
            params = [query, *project_args, *message_args]
        else:
            cond = page_cond = (FTS_FROM + MESSAGE_JOIN + FTS_MATCH + message_filter
                                + " and m.session_id in (select s.session_id" + PROJECT_SESSIONS
                                + cli_filter + ")")
            params = [query, *message_args, *project_args]
    else:
        cond = page_cond = FTS_JOIN + message_filter + cli_filter
        params = [query, *message_args, *cli_args]
    if word_query:
        # Keep trigram candidate pages for the public scanned count and the
        # cap. Intersect each page with the word index before sending text.
        columns = "select f.rowid"
    else:
        columns = "select f.rowid, m.text" if read_text else "select f.rowid, null"
    count_order = " order by f.rowid desc" if project else ""
    count_sql = "select count(*) from (select 1" + cond + count_order + " limit ?)"
    page_sql = columns + page_cond
    order = " order by f.rowid desc limit ?"
    count, first = db.queries([
        (count_sql, [*params, COUNT_CAP]),
        search_page(page_sql + order, [*params, SCAN_STEPS[0]], word_query),
    ], search=True)
    total = count.rows[0][0]
    hits, scanned = [], 0
    page = first.rows
    for step, cap in enumerate(SCAN_STEPS):
        if step:
            page = db.query(*search_page(page_sql + " and f.rowid < ?" + order,
                                         [*params, page[-1][0], cap - scanned], word_query),
                            search=True).rows
        scanned += len(page)
        winners = []
        for rowid, full_text in page:
            # The word page returns NULL for rows that need no regex check.
            if word_query and full_text is None:
                continue
            if full_text is not None and not any(reg.search(full_text) for reg in regs):
                continue
            winners.append((rowid, full_text))
            if len(hits) + len(winners) == limit:
                break
        if winners:
            token_count = min(max(ctx * 5, 10), 64)
            rowids = [rowid for rowid, _ in winners]
            values = ",".join("(?)" for _ in rowids)
            snippets = db.query(f"with wanted(rowid) as (values {values}) " + WINNER_SQL,
                                [*rowids, HL_OPEN, HL_CLOSE, token_count, query], search=True)
            by_rowid = {rowid: fields for rowid, *fields in snippets.rows}
            for rowid, full_text in winners:
                fields = by_rowid.get(rowid)
                if fields is None:
                    continue
                mid, sid, role, project, cli, ts, title, cwd, snip = fields
                text = html.unescape((snip or "").replace(HL_OPEN, "").replace(HL_CLOSE, ""))
                if full_text is not None and not any(reg.search(text) for reg in regs):
                    text = window(full_text, regs, min(ctx, 64))
                hit = {"session": sid, "short": short_sid(sid),
                       "role": role, "project": project, "cli": cli, "ts": ts,
                       "title": title, "cwd": cwd, "text": " ".join(text.split())}
                if message_ids:
                    hit["id"] = mid
                hits.append(hit)
        if len(hits) >= limit or scanned < cap:
            break
    return {"source": "sessions", "total": total, "capped": total >= COUNT_CAP,
            "hits": hits, "scanned": scanned}


def get_session(db, body):
    ref = required_text(body, "ref")
    result = db.query("select * from sessions where session_id = ?", [ref])
    rows = result.rows
    if not rows:
        result = db.query("select * from sessions where instr(session_id, ?) > 0", [ref])
        sid_column = result.columns.index("session_id")
        rows = [r for r in result.rows if ref in r[sid_column].rsplit("/", 1)[-1]]
    if not rows:
        raise SessionsError(f"אין סשן התואם {ref!r}", 404)
    matches = [dict(zip(result.columns, row)) for row in rows]
    if len(matches) > 1:
        if len({short_sid(row["session_id"]) for row in matches}) == 1:
            counts = db.queries([("select count(*) from messages where session_id = ?",
                                  [row["session_id"]]) for row in matches])
            matches = [max(zip(matches, counts), key=lambda pair: pair[1].rows[0][0])[0]]
        else:
            return {"total": len(matches), "matches": [
                {"short": short_sid(row["session_id"]), "project": row["project"],
                 "cli": row["cli"], "title": " ".join((row["title"] or "").split())[:52]}
                for row in matches[:8]]}
    session = matches[0]
    sid = session["session_id"]
    messages = []
    while True:
        page = db.query("select role, model, ts, text from messages where session_id = ?"
                        " order by seq, rowid limit ? offset ?",
                        [sid, SESSION_PAGE, len(messages)])
        messages.extend(dict(zip(page.columns, row)) for row in page.rows)
        if len(page.rows) < SESSION_PAGE:
            return {"session": {"id": sid, **session}, "messages": messages}


def get_message(db, body):
    ref = required_text(body, "ref")
    around = integer(body, "around", 0, 200)
    rows = db.query("select rowid, id, session_id from messages where id = ?", [ref]).rows
    if not rows:
        # Escape GLOB metacharacters, so a literal prefix remains indexable.
        prefix = re.sub(r"[?*\[\]]", lambda m: f"[{m[0]}]", ref)
        rows = db.query("select rowid, id, session_id from messages where id glob ? limit 2",
                        [prefix + "*"]).rows
    if not rows:
        raise SessionsError(f"אין הודעה התואמת {ref!r}", 404)
    if len(rows) > 1:
        raise SessionsError("יותר מהודעה אחת תואמת — להאריך את המזהה", 409)
    rowid, mid, sid = rows[0]
    session, messages = db.queries([
        ("select session_id as id, project, cli, cwd, title from sessions where session_id = ?", [sid]),
        ("""with ordered as (
               select rowid, row_number() over (order by seq, rowid) as pos
               from messages where session_id = ?
           ), nearby as (
               select rowid, pos from ordered
               where pos between (select pos from ordered where rowid = ?) - ?
                             and (select pos from ordered where rowid = ?) + ?
           )
           select m.id, m.role, m.model, m.ts, m.text
           from nearby join messages m on m.rowid = nearby.rowid order by nearby.pos""",
         [sid, rowid, around, rowid, around]),
    ])
    if not session.rows or not messages.rows:
        raise SessionsError("sessions message unavailable", 404)
    return {"session": dict(zip(session.columns, session.rows[0])),
            "messages": [{**dict(zip(messages.columns, row)), "match": row[0] == mid}
                         for row in messages.rows]}


def required_text(body, key):
    value = body.get(key)
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        raise SessionsError(f"invalid sessions search {key}", 400)
    return value


def integer(body, key, low, high):
    value = body.get(key)
    if type(value) is not int or not low <= value <= high:
        raise SessionsError(f"sessions search {key} must be between {low} and {high}", 400)
    return value


class SearchHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_POST(self):
        try:
            handler = {"/search": search, "/session": get_session, "/msg": get_message}.get(self.path)
            if handler is None:
                raise SessionsError("unknown sessions search endpoint", 404)
            auth = self.headers.get("Authorization", "")
            if not re.fullmatch(r"Bearer [a-zA-Z0-9._~+/-]+=*", auth, re.IGNORECASE):
                raise SessionsError(UNAUTHORIZED, 401)
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= MAX_BODY:
                    raise ValueError
                self.connection.settimeout(QUERY_TIMEOUT)
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    raise ValueError
            except (ValueError, RecursionError):
                raise SessionsError("invalid sessions search request body", 400) from None
            db = ReadDatabase(self.server.db_url, self.server.db_host, auth)
            result = handler(db, body)
            status = 200
        except SessionsError as exc:
            status, result = exc.status, {"error": str(exc)}
        except (OSError, UnicodeError):
            status, result = 400, {"error": "invalid sessions search request"}
        wire = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(wire)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(wire)


class SearchServer(ThreadingHTTPServer):
    def __init__(self, address, db_url, db_host):
        self.db_url = db_url
        self.db_host = db_host
        if ":" in address[0]:
            self.address_family = socket.AF_INET6
        super().__init__(address, SearchHandler)

    def handle_error(self, request, client_address):
        # Tracebacks and access/error logs must not disclose request or session data.
        pass


def main():
    listen = os.environ.get("SESSIONS_SEARCH_LISTEN", "127.0.0.1:18083")
    try:
        parts = urlsplit("//" + listen)
        if (not parts.hostname or parts.port is None or parts.path
                or parts.username is not None or parts.query or parts.fragment):
            raise ValueError
        address = (parts.hostname, parts.port)
    except ValueError:
        raise SystemExit("SESSIONS_SEARCH_LISTEN must be HOST:PORT") from None
    host = os.environ.get("SESSIONS_DB_HOST", "sessions.localhost")
    if not re.fullmatch(r"sessions(?:\.[A-Za-z0-9_-]+)*", host):
        raise SystemExit("SESSIONS_DB_HOST must route to namespace sessions")
    try:
        db_url = endpoint("SESSIONS_DB_URL", "/v3/pipeline", libsql=True)
    except SessionsError as exc:
        raise SystemExit(str(exc)) from None
    with SearchServer(address, db_url, host) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
