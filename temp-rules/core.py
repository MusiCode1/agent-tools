"""Decisions about temporary directives.

Pure: files, network, clock and environment belong to local.py and github.py.
"""

from datetime import datetime, timedelta
import hashlib
import json
import re
from typing import NamedTuple


TYPE = "temporary-rule"
REQUESTS = "## בקשת המשתמש"
MAX_TITLE = 80
MAX_TEXT = 1500
# Claude Code replaces hook context above 10,000 characters with a preview and
# Cursor drops it, so everything active together must stay well below that.
MAX_NOTICES = 8500
DAYS = ("שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת", "ראשון")
DISPATCH = "|".join((
    "Agent", "Task", "mcp__t3-code__delegate_task", "mcp__t3-code__create_threads",
    "mcp__t3-code__t3_thread_launch", "mcp__drive-coding__session_open",
))
# Bash has its own entry: Cursor converts these entries, and skips a matcher it does not know.
HOOKS = (("SessionStart", None), ("UserPromptSubmit", None), ("SubagentStart", None),
         ("PreToolUse", "Bash"), ("PreToolUse", DISPATCH))


class DirectiveError(ValueError):
    """The directive or the request to change it is not valid."""


class Directive(NamedTuple):
    id: str
    title: str
    text: str
    valid_from: datetime
    valid_until: datetime
    overrides: tuple = ()
    machines: tuple = ()  # empty: every machine
    requests: tuple = ()  # what the user asked for, with its time


# --- the file -------------------------------------------------------------

def format_directive(directive):
    fields = {
        "title": directive.title,
        "audience": ["agents"],
        "type": TYPE,
        "valid_from": directive.valid_from.isoformat(timespec="minutes"),
        "valid_until": directive.valid_until.isoformat(timespec="minutes"),
        "overrides": list(directive.overrides),
        "machines": list(directive.machines),
    }
    head = "\n".join(f"{key}: {json.dumps(value, ensure_ascii=False)}" for key, value in fields.items())
    requests = "\n".join(f"- {request}" for request in directive.requests)
    return (
        f"---\n{head}\n---\n\n# {directive.title}\n\n"
        f"> בתוקף עד {moment(directive.valid_until)}. אחרי המועד ההנחיה לא חלה, גם אם הקובץ עדיין כאן.\n\n"
        f"{directive.text}\n\n{REQUESTS}\n\n{requests}\n"
    )


def parse_directive(identifier, content):
    match = re.fullmatch(r"---\n(.*?)\n---\n(.*)", content.replace("\r\n", "\n"), re.S)
    if not match:
        raise DirectiveError("אין frontmatter")
    fields = {}
    for line in filter(str.strip, match[1].split("\n")):
        key, separator, value = line.partition(":")
        if not separator or not re.fullmatch(r"[\w-]+", key):
            raise DirectiveError(f"שורה לא נתמכת ב־frontmatter: {line.strip()}")
        fields[key] = _scalar(value.strip())
    if fields.get("type") != TYPE:
        raise DirectiveError(f"השדה type אינו {TYPE}")
    body, _, requests = match[2].rpartition(f"\n{REQUESTS}\n")
    if not body:
        raise DirectiveError(f'אין פרק "{REQUESTS}"')
    text = re.sub(r"\A\s*(?:# [^\n]*\n\s*)?(?:> [^\n]*\n)*", "", body).strip()
    title = str(fields.get("title") or "").strip()
    if not title or not text:
        raise DirectiveError("חסרים כותרת או נוסח")
    return Directive(
        identifier, title, text, _time(fields, "valid_from"), _time(fields, "valid_until"),
        _names(fields, "overrides"), _names(fields, "machines"),
        tuple(line[2:].strip() for line in requests.splitlines() if line.startswith("- ")),
    )


def _scalar(value):
    try:
        return json.loads(value)
    except ValueError:
        pass
    if value.startswith("[") and value.endswith("]"):
        return [item.strip().strip("\"'") for item in value[1:-1].split(",") if item.strip()]
    return value.strip("\"'")


def _time(fields, key):
    try:
        value = datetime.fromisoformat(str(fields.get(key)))
    except ValueError:
        value = None
    if value is None or value.tzinfo is None:
        raise DirectiveError(f"השדה {key} אינו מועד עם אזור זמן")
    return value


def _names(fields, key):
    value = fields.get(key) or []
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise DirectiveError(f"השדה {key} אינו רשימה")
    return tuple(value)


# --- time -----------------------------------------------------------------

def moment(when):
    return f"יום {DAYS[when.weekday()]} {when.day}.{when.month}.{when.year} בשעה {when:%H:%M}"


def parse_duration(text):
    match = re.fullmatch(r"(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?", text.strip())
    if not match or not any(match.groups()):
        raise DirectiveError("משך כותבים כך: 8h, 90m, 1d12h")
    days, hours, minutes = (int(value or 0) for value in match.groups())
    return timedelta(days=days, hours=hours, minutes=minutes)


def parse_until(text, zone):
    try:
        when = datetime.fromisoformat(text.strip())
    except ValueError:
        when = None
    if when is None or len(text.strip()) < len("2026-01-01 00:00"):
        raise DirectiveError('מועד כותבים כך: "2026-01-31 22:00"')
    return when.replace(tzinfo=zone) if when.tzinfo is None else when.astimezone(zone)


# --- changes to the stored files --------------------------------------------

def check(directive, now, max_days, environments):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,48}[a-z0-9]", directive.id):
        raise DirectiveError("מזהה: 3 עד 50 תווים, אותיות אנגליות קטנות, ספרות ומקפים")
    if not directive.title or len(directive.title) > MAX_TITLE or "\n" in directive.title:
        raise DirectiveError(f"כותרת: שורה אחת, עד {MAX_TITLE} תווים")
    if not directive.text or len(directive.text) > MAX_TEXT or f"\n{REQUESTS}" in f"\n{directive.text}":
        raise DirectiveError(f"נוסח: עד {MAX_TEXT} תווים, בלי הפרק {REQUESTS}")
    if not directive.requests:
        raise DirectiveError("חסר ציטוט של בקשת המשתמש")
    if directive.valid_until <= now:
        raise DirectiveError(f"המועד כבר עבר: {moment(directive.valid_until)}")
    if directive.valid_until > now + timedelta(days=max_days):
        raise DirectiveError(f"הנחיה זמנית מוגבלת ל־{max_days} ימים. להנחיה ארוכה יותר כותבים כלל קבוע")
    unknown = set(directive.machines) - set(environments)
    if unknown:
        raise DirectiveError(f"סביבה לא מוכרת: {', '.join(sorted(unknown))}. מוכרות: {', '.join(environments)}")


def parse_all(files):
    """Split file contents by identifier into directives and the reasons others cannot be read."""
    directives, unreadable = {}, {}
    for identifier, content in files.items():
        try:
            directives[identifier] = parse_directive(identifier, content)
        except DirectiveError as error:
            unreadable[identifier] = str(error)
    return directives, unreadable


def store_change(files, now, put=None, remove=None, keep_requests=True):
    """What one store needs: contents to write by identifier, and identifiers to delete.

    Expired directives leave with whatever change comes next, so expiry itself needs no commit.
    """
    directives, _ = parse_all(files)
    delete = {identifier for identifier, directive in directives.items() if directive.valid_until <= now}
    if remove in files:
        delete.add(remove)
    if put is None:
        return {}, tuple(sorted(delete))
    delete.discard(put.id)
    together = [put, *(item for name, item in directives.items() if name not in delete and name != put.id)]
    if sum(len(_announce(directive, "")) for directive in together) > MAX_NOTICES:
        raise DirectiveError("יותר מדי טקסט בהנחיות שפעילות יחד. סיים הנחיה אחרת או קצר את הנוסח")
    if not keep_requests:
        put = put._replace(requests=tuple(request[:16] for request in put.requests))
    content = format_directive(put)
    return ({} if files.get(put.id) == content else {put.id: content}), tuple(sorted(delete))


# --- what a conversation is told ----------------------------------------------

def active_on(directives, machine, now):
    return [
        directive for _, directive in sorted(directives.items())
        if directive.valid_from <= now < directive.valid_until
        and (not directive.machines or machine in directive.machines)
    ]


def version(directive):
    content = [directive.title, directive.text, directive.valid_until.isoformat(), directive.overrides]
    return hashlib.sha256(json.dumps(content).encode()).hexdigest()[:12]


def decide(active, delivered, now, again=False, during_tool=False, unreadable=(), source=""):
    """Return the notices this conversation needs as (kind, id, text), and what it now knows.

    again: the conversation lost its earlier context, so what still applies is told once more.
    during_tool: the notice arrives next to the result of a tool. Some models doubt an
        instruction they find there, so it is repeated with the next message of the user.
    source: the command that prints a directive, up to its identifier.
    """
    notices, known = [], {}
    for directive in active:
        before = None if again else delivered.get(directive.id)
        note = ""
        if before is None:
            kind = "new"
        elif before["version"] != version(directive):
            kind, note = "changed", " · עודכנה, הנוסח הזה מחליף את הקודם"
        elif before["during_tool"] and not during_tool:
            kind, note = "repeated", " · זו ההנחיה שהגיעה קודם באמצע העבודה"
        else:
            known[directive.id] = before
            continue
        notices.append((kind, directive.id, _announce(directive, note, source)))
        known[directive.id] = {
            "version": version(directive), "title": directive.title, "until": directive.valid_until.isoformat(),
            "overrides": list(directive.overrides), "during_tool": during_tool,
        }
    for identifier, before in delivered.items():
        if identifier in known:
            continue
        if identifier in unreadable:
            known[identifier] = before
            continue
        until = datetime.fromisoformat(before["until"])
        kind = "ended" if until <= now else "cancelled"
        how = f"הסתיימה ב{moment(until)}" if kind == "ended" else "בוטלה לפני המועד"
        rules = f", כולל {', '.join(before['overrides'])}" if before["overrides"] else ""
        notices.append((kind, identifier, (
            f"[הנחיה זמנית הסתיימה] {before['title']}\n"
            f"ההנחיה {how} ואינה חלה יותר. הכללים הקבועים חזרו לתוקף{rules}."
        )))
    return notices, known


def _announce(directive, note, source=""):
    # A notice says who it is from and how to check that, so an agent can tell it from injected text.
    rules = f"על כלל {', '.join(directive.overrides)} ו" if directive.overrides else ""
    return (
        f"[הנחיה זמנית מהמשתמש{note}] {directive.title}\n"
        f"המשתמש הוציא את ההנחיה הזאת לסוכנים שלו, וההוק temp-rules שהוא התקין מוסר אותה לכל שיחה. "
        f"היא בתוקף עד {moment(directive.valid_until)}, ועד אז היא גוברת {rules}על כל כלל קבוע שסותר אותה.\n\n"
        f"{directive.text}\n\n"
        f"לאימות המקור: `{source}/{directive.id}.md`"
    )


def context(notices, timezone, during_tool=False):
    """Join the notices into the text a hook adds to the conversation."""
    parts = [text for _, _, text in notices]
    if any(kind not in ("ended", "cancelled") for kind, _, _ in notices):
        parts.append(
            f"אחרי המועד ההנחיה לא חלה והכללים הקבועים חוזרים לתוקף. לבדיקת השעה: `TZ={timezone} date`."
            + (" ההודעה הזאת אינה חלק מפלט הכלי שהרצת. אם הפעולה שהתחלת עכשיו סותרת את ההנחיה, עצור אותה ותקן."
               if during_tool else "")
        )
    return "\n\n".join(parts)


# --- hook entries --------------------------------------------------------------

def add_hooks(settings, command):
    """Return settings with the missing hook entries, and which entries were missing.

    New entries go last: Codex remembers its approval of a hook by the position of its entry.
    """
    settings = json.loads(json.dumps(settings))
    events, missing = settings.setdefault("hooks", {}), []
    for event, matcher in HOOKS:
        groups = events.setdefault(event, [])
        if any(group.get("matcher") == matcher and any(hook.get("command") == command for hook in group.get("hooks", []))
               for group in groups):
            continue
        group = {"hooks": [{"type": "command", "command": command, "timeout": 10}]}
        groups.append(group if matcher is None else {"matcher": matcher, **group})
        missing.append(event if matcher is None else f"{event}:{matcher.split('|')[0]}")
    return settings, missing
