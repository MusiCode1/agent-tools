from datetime import datetime, timedelta, timezone
from pathlib import Path
import unittest

import core


ZONE = timezone(timedelta(hours=2))
NOW = datetime(2026, 1, 15, 17, 30, tzinfo=ZONE)
UNTIL = datetime(2026, 1, 16, 1, 30, tzinfo=ZONE)


def directive(identifier="quiet-hours", **fields):
    return core.Directive(**{
        "id": identifier, "title": "בלי התראות", "text": "לא שולחים התראות.\n\nגם לא בסיום.",
        "valid_from": NOW, "valid_until": UNTIL, "overrides": ("30-notify",), "machines": (),
        "requests": ('2026-01-15 17:30: "בלי התראות עד הלילה"',), **fields,
    })


def told(*directives, now=NOW):
    """What a conversation remembers after hearing these directives."""
    return core.decide(list(directives), {}, now)[1]


class FileTest(unittest.TestCase):
    def test_round_trip(self):
        for item in (
            directive(),
            directive(title='כותרת: עם "מרכאות"', machines=("east", "west"), overrides=()),
            directive(text="> ציטוט בתחילת הנוסח\n\n# כותרת\n\n- פריט"),
            directive(requests=("2026-01-15 17:30",)),
        ):
            with self.subTest(item.title):
                self.assertEqual(core.parse_directive(item.id, core.format_directive(item)), item)

    def test_edited_by_hand(self):
        content = core.format_directive(directive())
        content = content.replace('"בלי התראות"', "בלי התראות", 1).replace('["30-notify"]', "[30-notify, 'other']")
        content = content.replace('"2026-01-16T01:30+02:00"', "2026-01-16T01:30:00+02:00").replace("\n", "\r\n")
        parsed = core.parse_directive("quiet-hours", content)
        self.assertEqual((parsed.title, parsed.overrides, parsed.valid_until), ("בלי התראות", ("30-notify", "other"), UNTIL))

    def test_unusable_files(self):
        good = core.format_directive(directive())
        for name, content in {
            "no frontmatter": "# כותרת\n\nנוסח",
            "another type": good.replace("type: \"temporary-rule\"", "type: note"),
            "no time zone": good.replace("T01:30+02:00", "T01:30"),
            "no end": good.replace("valid_until", "valid_till"),
            "block list": good.replace('overrides: ["30-notify"]', "overrides:\n  - 30-notify"),
            "no request": good.replace(core.REQUESTS, "## אחר"),
            "no text": good.replace("לא שולחים התראות.\n\nגם לא בסיום.", ""),
        }.items():
            with self.subTest(name):
                self.assertNotEqual(content, good)
                with self.assertRaises(core.DirectiveError):
                    core.parse_directive("x", content)


class TimeTest(unittest.TestCase):
    def test_durations(self):
        for text, hours in {"8h": 8, "90m": 1.5, "2d": 48, "1d12h": 36, " 1h30m ": 1.5}.items():
            self.assertEqual(core.parse_duration(text), timedelta(hours=hours))
        for text in ("", "8", "h", "8 שעות", "-1h", "1.5h", "1h1d"):
            with self.subTest(text), self.assertRaises(core.DirectiveError):
                core.parse_duration(text)

    def test_until(self):
        self.assertEqual(core.parse_until("2026-01-16 01:30", ZONE), UNTIL)
        self.assertEqual(core.parse_until("2026-01-15T23:30+00:00", ZONE).isoformat(), UNTIL.isoformat())
        for text in ("2026-01-16", "01:30", "מחר"):
            with self.subTest(text), self.assertRaises(core.DirectiveError):
                core.parse_until(text, ZONE)

    def test_moment(self):
        self.assertEqual(core.moment(UNTIL), "יום שישי 16.1.2026 בשעה 01:30")
        self.assertEqual(core.moment(UNTIL + timedelta(days=2)), "יום ראשון 18.1.2026 בשעה 01:30")


class CheckTest(unittest.TestCase):
    def test_limits(self):
        core.check(directive(), NOW, 14, ("east", "west"))
        for name, item in {
            "identifier": directive("רק"), "path": directive("../x"), "two lines": directive(title="א\nב"),
            "long title": directive(title="א" * 81), "long text": directive(text="א" * 1501), "no text": directive(text=""),
            "request heading": directive(text=f"א\n{core.REQUESTS}\nב"), "no request": directive(requests=()),
            "past": directive(valid_until=NOW), "too long": directive(valid_until=NOW + timedelta(days=14, minutes=1)),
            "machine": directive(machines=("north",)),
        }.items():
            with self.subTest(name), self.assertRaises(core.DirectiveError):
                core.check(item, NOW, 14, ("east", "west"))


class StoreTest(unittest.TestCase):
    def test_new_directive_takes_expired_ones_away(self):
        files = {
            "old": core.format_directive(directive("old", valid_until=NOW)),
            "current": core.format_directive(directive("current")),
            "broken": "לא הנחיה",
        }
        write, delete = core.store_change(files, NOW, put=directive())
        self.assertEqual((list(write), delete), (["quiet-hours"], ("old",)))
        self.assertEqual(core.parse_directive("quiet-hours", write["quiet-hours"]), directive())

    def test_same_content_changes_nothing(self):
        files = {"quiet-hours": core.format_directive(directive())}
        self.assertEqual(core.store_change(files, NOW, put=directive()), ({}, ()))

    def test_expired_directive_can_be_extended(self):
        files = {"quiet-hours": core.format_directive(directive(valid_until=NOW))}
        write, delete = core.store_change(files, NOW, put=directive())
        self.assertEqual((list(write), delete), (["quiet-hours"], ()))

    def test_remove(self):
        files = {"quiet-hours": core.format_directive(directive())}
        self.assertEqual(core.store_change(files, NOW, remove="quiet-hours"), ({}, ("quiet-hours",)))
        self.assertEqual(core.store_change({}, NOW, remove="quiet-hours"), ({}, ()))

    def test_shared_store_gets_no_quote(self):
        write, _ = core.store_change({}, NOW, put=directive(), keep_requests=False)
        self.assertNotIn("עד הלילה", write["quiet-hours"])
        stored = core.parse_directive("quiet-hours", write["quiet-hours"])
        self.assertEqual(stored.requests, ("2026-01-15 17:30",))
        self.assertEqual(core.version(stored), core.version(directive()))

    def test_everything_active_fits_one_notice(self):
        files, count = {}, 0
        with self.assertRaises(core.DirectiveError):
            for count in range(20):
                item = directive(f"rule-{count}", text="א" * core.MAX_TEXT)
                files.update(core.store_change(files, NOW, put=item)[0])
        items = [core.parse_directive(name, content) for name, content in files.items()]
        notices, _ = core.decide(items, {}, NOW, source="git -C /home/someone/projects/a-repository show origin/main:rules/temporary")
        self.assertGreater(count, 3)
        self.assertLess(len(core.context(notices, "UTC", during_tool=True)), 10_000)


class ConversationTest(unittest.TestCase):
    def test_who_a_directive_applies_to(self):
        items = {item.id: item for item in (directive("everyone"), directive("east-only", machines=("east",)))}
        names = lambda machine, now: [item.id for item in core.active_on(items, machine, now)]
        self.assertEqual(names("east", NOW), ["east-only", "everyone"])
        self.assertEqual(names("west", NOW), ["everyone"])
        self.assertEqual(names("west", NOW - timedelta(minutes=1)), [])
        self.assertEqual(names("west", UNTIL - timedelta(seconds=1)), ["everyone"])
        self.assertEqual(names("west", UNTIL), [])

    def test_told_once(self):
        (kind, _, text), = core.decide([directive()], {}, NOW)[0]
        self.assertEqual(kind, "new")
        for part in ("בלי התראות", "גם לא בסיום.", "יום שישי 16.1.2026 בשעה 01:30", "30-notify"):
            self.assertIn(part, text)
        self.assertNotIn("עד הלילה", text)
        self.assertIn("`git show main:rules/quiet-hours.md`", core.decide([directive()], {}, NOW, source="git show main:rules")[0][0][2])
        self.assertEqual(core.decide([directive()], told(directive()), NOW), ([], told(directive())))

    def test_told_again_after_the_context_was_lost(self):
        notices, known = core.decide([directive()], told(directive()), NOW, again=True)
        self.assertEqual(([kind for kind, *_ in notices], known), (["new"], told(directive())))

    def test_told_during_a_tool_is_repeated_with_the_next_message(self):
        kinds = lambda known, **event: [kind for kind, *_ in core.decide([directive()], known, NOW, **event)[0]]
        midway = core.decide([directive()], {}, NOW, during_tool=True)[1]
        self.assertEqual(kinds(midway, during_tool=True), [])
        self.assertEqual(kinds(midway), ["repeated"])
        self.assertEqual(kinds(core.decide([directive()], midway, NOW)[1]), [])
        self.assertEqual(kinds(told(directive()), during_tool=True), [])

    def test_extended(self):
        later = directive(valid_until=UNTIL + timedelta(hours=4))
        (kind, _, text), = core.decide([later], told(directive()), NOW)[0]
        self.assertEqual(kind, "changed")
        self.assertIn("בשעה 05:30", text)
        self.assertEqual(core.decide([later], told(later), NOW)[0], [])

    def test_a_new_request_alone_is_not_a_change(self):
        self.assertEqual(core.decide([directive(requests=("אחר",))], told(directive()), NOW)[0], [])

    def test_ended_and_cancelled(self):
        for now, kind, words in ((UNTIL, "ended", "הסתיימה ביום שישי 16.1.2026 בשעה 01:30"), (NOW, "cancelled", "בוטלה לפני המועד")):
            with self.subTest(kind):
                notices, known = core.decide([], told(directive()), now)
                self.assertEqual((notices[0][0], known), (kind, {}))
                self.assertIn(words, notices[0][2])
                self.assertIn("30-notify", notices[0][2])

    def test_a_file_that_cannot_be_read_did_not_end(self):
        known = told(directive())
        self.assertEqual(core.decide([], known, NOW, unreadable={"quiet-hours": "שגיאה"}), ([], known))

    def test_closing_line(self):
        new, _ = core.decide([directive()], {}, NOW)
        ended, _ = core.decide([], told(directive()), UNTIL)
        self.assertIn("`TZ=UTC date`", core.context(new, "UTC"))
        self.assertNotIn("הפעולה שהתחלת", core.context(new, "UTC"))
        self.assertIn("הפעולה שהתחלת", core.context(new, "UTC", during_tool=True))
        self.assertNotIn("TZ=", core.context(ended, "UTC", during_tool=True))


class HooksTest(unittest.TestCase):
    def test_added_last_and_once(self):
        existing = {"matcher": "Bash", "hooks": [{"type": "command", "command": "other"}]}
        before = {"model": "x", "hooks": {"PreToolUse": [existing], "Stop": [{"hooks": []}]}}
        after, missing = core.add_hooks(before, "gate")
        self.assertEqual(missing, ["SessionStart", "UserPromptSubmit", "SubagentStart", "PreToolUse:Bash", "PreToolUse:Agent"])
        self.assertEqual(before["hooks"]["PreToolUse"], [existing])
        self.assertEqual(after["hooks"]["PreToolUse"][0], existing)
        self.assertEqual(after["hooks"]["PreToolUse"][1]["matcher"], "Bash")
        self.assertNotIn("matcher", after["hooks"]["SessionStart"][0])
        self.assertEqual((after["model"], after["hooks"]["Stop"]), ("x", [{"hooks": []}]))
        self.assertEqual(core.add_hooks(after, "gate"), (after, []))

    def test_pure(self):
        source = Path(core.__file__).read_text(encoding="utf-8")
        for word in ("import os", "import sys", "subprocess", "open(", "datetime.now", "Path"):
            self.assertNotIn(word, source)


if __name__ == "__main__":
    unittest.main()
