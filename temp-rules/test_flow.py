"""The hook and the command against real Git repositories and a stand-in for gh.

Two environments share this host: "east" runs the command, and reaches "west"
through its route. West reads another store, which gets no quotes.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest


HERE = Path(__file__).resolve().parent
QUOTE = "בלי התראות עד הלילה"
TEXT = "לא שולחים התראות."
GH = '''#!/usr/bin/env python3
import base64, json, os, subprocess, sys
from pathlib import Path

HUB = Path(os.environ["HUB"])
asked = json.load(sys.stdin)["variables"]


def git(repo, *args, content=None, **env):
    return subprocess.run(["git", "-C", str(HUB / repo), *args], input=content, capture_output=True, check=True,
                          env={**os.environ, **env}).stdout.decode().strip()


def commit(repo, head, change):
    index = {"GIT_INDEX_FILE": str(HUB / f"{repo}.index")}
    git(repo, "read-tree", head, **index)
    for item in change["deletions"]:
        git(repo, "update-index", "--index-info", content=f"0 {'0' * 40}\\t{item['path']}\\n".encode(), **index)
    for item in change["additions"]:
        blob = git(repo, "hash-object", "-w", "--stdin", content=base64.b64decode(item["contents"]))
        git(repo, "update-index", "--add", "--cacheinfo", f"100644,{blob},{item['path']}", **index)
    message = change["message"]["headline"] + "\\n\\n" + change["message"]["body"]
    new = git(repo, "commit-tree", git(repo, "write-tree", **index), "-p", head, "-m", message)
    git(repo, "update-ref", "refs/heads/main", new, head)


def answer(value):
    print(json.dumps(value))
    sys.exit("errors" in value)


repo = asked["name"] if "name" in asked else asked["input"]["branch"]["repositoryNameWithOwner"].split("/")[1]
if (HUB / f"{repo}.down").exists():
    answer({"data": None, "errors": [{"type": "FORBIDDEN", "message": "no access"}]})
head = git(repo, "rev-parse", "main")
if "input" not in asked:
    names = git(repo, "ls-tree", "--name-only", asked["tree"]).splitlines()
    entries = [{"name": name, "object": {"text": git(repo, "show", f"{asked['tree']}/{name}") + "\\n"}} for name in names]
    answer({"data": {"repository": {"ref": {"target": {"oid": head}}, "object": {"entries": entries}}}})
moved = HUB / f"{repo}.moved"
if moved.exists():
    moved.unlink()
    commit(repo, head, {"deletions": [], "additions": [{"path": "other", "contents": "eA=="}],
                        "message": {"headline": "someone else", "body": ""}})
    head = git(repo, "rev-parse", "main")
if asked["input"]["expectedHeadOid"] != head:
    answer({"data": None, "errors": [{"type": "STALE_DATA", "message": "Expected branch to point elsewhere"}]})
commit(repo, head, {**asked["input"]["fileChanges"], "message": asked["input"]["message"]})
answer({"data": {"createCommitOnBranch": {"commit": {"oid": git(repo, "rev-parse", "main")}}}})
'''


class FlowTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "bin").mkdir()
        (self.root / "bin" / "gh").write_text(GH)
        (self.root / "bin" / "gh").chmod(0o755)
        self.hub = self.root / "hub"
        stores = {
            "own": {"github": "me/own", "branch": "main", "dir": "rules/temporary"},
            "team": {"github": "me/team", "branch": "main", "dir": "agents/temporary", "requests": False},
        }
        for name, store in stores.items():
            self.git("init", "-q", "--bare", "-b", "main", str(self.hub / name))
            seed = self.root / f"seed-{name}"
            self.git("clone", "-q", str(self.hub / name), str(seed))
            (seed / store["dir"]).mkdir(parents=True)
            (seed / store["dir"] / "README.md").write_text("מה יש כאן\n")
            self.git("-C", str(seed), "add", "--", store["dir"])
            self.git("-C", str(seed), "commit", "-q", "-m", "start")
            self.git("-C", str(seed), "push", "-q", "origin", "HEAD:main")
        environments = {name: {
            "hostname": f"{name}.example", "store": store, "clone": str(self.root / name / "clone"),
            "tool": str(HERE), "clients": ["claude", "codex"],
        } for name, store in (("east", "own"), ("west", "team"))}
        routes = {"east": {"west": [*self.shell("west"), "{command}"]}}
        for name in environments:
            self.git("clone", "-q", str(self.hub / environments[name]["store"]), environments[name]["clone"])
            here = {key: {**item, "hostname": os.uname().nodename} if key == name else item for key, item in environments.items()}
            config = self.root / name / "home" / ".config" / "temp-rules" / "config.json"
            config.parent.mkdir(parents=True)
            config.write_text(json.dumps({"timezone": "UTC", "stores": stores, "environments": here, "routes": routes}))
            self.assertEqual(self.run_tool("install", "claude", name=name).returncode, 0)

    def variables(self, name="east"):
        return {
            "HOME": str(self.root / name / "home"), "HUB": str(self.hub), "PYTHONDONTWRITEBYTECODE": "1",
            "PATH": f"{self.root / 'bin'}:{Path(sys.executable).parent}:{os.environ['PATH']}",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
        }

    def shell(self, name):
        return ["env", "-i", *(f"{key}={value}" for key, value in self.variables(name).items()), "sh", "-c"]

    def git(self, *args):
        return subprocess.run(["git", *args], env=self.variables(), capture_output=True, text=True, check=True).stdout

    def run_tool(self, *args, name="east", text=""):
        return subprocess.run([str(HERE / "temp-rule"), *args], env=self.variables(name), input=text, capture_output=True, text=True)

    def add(self, identifier="quiet-hours", *extra, duration="8h"):
        return self.run_tool("add", identifier, "--title", "בלי התראות", "--for", duration, "--quote", QUOTE,
                             "--overrides", "30-notify", *extra, text=TEXT)

    def hook(self, event="UserPromptSubmit", *, name="east", session="s1", raw=None, **fields):
        payload = {"hook_event_name": event, "session_id": session, **fields}
        result = subprocess.run([sys.executable, str(HERE / "gate.py")], env=self.variables(name), text=True,
                                input=json.dumps(payload) if raw is None else raw, capture_output=True, check=True)
        self.assertEqual(result.stderr, "")
        return json.loads(result.stdout)

    def told(self, *args, **fields):
        output = self.hook(*args, **fields)
        return output["hookSpecificOutput"]["additionalContext"] if output else None

    def rewrite(self, change):
        """Edit the stored directive by hand, from the checkout of east."""
        clone = self.root / "east" / "clone"
        self.git("-C", str(clone), "merge", "-q", "--ff-only", "origin/main")
        path = clone / "rules/temporary/quiet-hours.md"
        path.write_text(change(path.read_text()))
        self.git("-C", str(clone), "commit", "-q", "-am", "edited by hand")
        self.git("-C", str(clone), "push", "-q", "origin", "HEAD:main")

    def stored(self, name, path):
        return self.git("-C", str(self.hub / name), "show", f"main:{path}")

    def subjects(self, name):
        return self.git("-C", str(self.hub / name), "log", "--format=%s", "main").splitlines()

    def events(self, name="east"):
        path = self.root / name / "home" / ".cache" / "temp-rules.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    # --- the life of a directive ---

    def test_add_extend_end(self):
        self.assertEqual(self.hook("SessionStart", source="startup"), {})
        self.assertEqual((self.events(), list(self.root.glob("*/home/.local"))), ([], []))

        added = self.add("quiet-hours", "--trailer", "Signed: someone")
        self.assertEqual((added.returncode, added.stderr), (0, ""))
        self.assertIn("פעילה: east, west", added.stdout)
        self.assertIn(QUOTE, self.stored("own", "rules/temporary/quiet-hours.md"))
        self.assertNotIn(QUOTE, self.stored("team", "agents/temporary/quiet-hours.md"))
        self.assertIn("Signed: someone", self.git("-C", str(self.hub / "own"), "log", "-1", "--format=%b", "main"))
        self.assertEqual(self.git("-C", str(self.root / "east" / "clone"), "status", "--porcelain"), "")

        told = self.told()
        self.assertIn(TEXT, told)
        check = told.split("לאימות המקור: `")[1].split("`")[0]
        self.assertIn(QUOTE, subprocess.run(check, shell=True, env=self.variables(), capture_output=True, text=True).stdout)
        self.assertIsNone(self.told())
        self.assertIsNone(self.told("PreToolUse", tool_name="Bash"))
        self.assertIn(TEXT, self.told(name="west"))

        extended = self.run_tool("extend", "quiet-hours", "--for", "10h", "--quote", "עוד שעתיים")
        self.assertEqual((extended.returncode, extended.stderr), (0, ""))
        self.assertIn("עוד שעתיים", self.stored("own", "rules/temporary/quiet-hours.md"))
        self.assertIn("עודכנה", self.told("SessionStart", source="resume"))
        self.assertIsNone(self.told())

        ended = self.run_tool("end", "quiet-hours", "--quote", "אפשר להפסיק")
        self.assertEqual((ended.returncode, ended.stderr), (0, ""))
        self.assertIn("בוטלה: east, west", ended.stdout)
        self.assertIn("אפשר להפסיק", self.git("-C", str(self.hub / "own"), "log", "-1", "--format=%b", "main"))
        self.assertNotIn("אפשר להפסיק", self.git("-C", str(self.hub / "team"), "log", "-1", "--format=%b", "main"))
        self.assertIn("בוטלה לפני המועד", self.told())
        self.assertIsNone(self.told())
        self.assertIsNone(self.told(session="opened-later"))
        self.assertEqual([event["action"] for event in self.events()], ["new", "changed", "cancelled"])
        self.assertEqual(len(self.subjects("own")), 4)

    def test_expiry_needs_no_commit(self):
        self.add()
        until = datetime.now(timezone.utc) + timedelta(seconds=3)
        self.rewrite(lambda content: re.sub(r'valid_until: "[^"]*"', f'valid_until: "{until.isoformat()}"', content))
        self.assertIn(TEXT, self.told())
        time.sleep(max(0, (until - datetime.now(timezone.utc)).total_seconds()))
        self.assertIn("ההנחיה הסתיימה ב", self.told())
        self.assertIsNone(self.told())
        self.assertIsNone(self.told(session="opened-later"))
        self.assertEqual(self.add("another-one").returncode, 0)
        self.assertEqual(self.git("-C", str(self.hub / "own"), "ls-tree", "--name-only", "main:rules/temporary").split(),
                         ["README.md", "another-one.md"])

    # --- who hears it ---

    def test_subagents_and_lost_context(self):
        self.add()
        self.assertIn(TEXT, self.told("SessionStart", source="startup"))
        self.assertIn(TEXT, self.told("SubagentStart", agent_id="a1", agent_type="Explore"))
        self.assertIsNone(self.told("PreToolUse", agent_id="a1", tool_name="Bash"))
        self.assertIsNone(self.told())
        self.assertIn("הפעולה שהתחלת", self.told("PreToolUse", session="s2", tool_name="Bash"))
        self.assertIn(TEXT, self.told(session="s2"))
        self.assertIsNone(self.told(session="s2"))
        self.assertIn(TEXT, self.told("SessionStart", source="compact"))
        self.assertIsNone(self.told("SessionStart", source="resume"))

    def test_parallel_tool_calls_hear_it_once(self):
        self.add()
        with ThreadPoolExecutor(6) as pool:
            answers = list(pool.map(lambda _: self.hook("PreToolUse", tool_name="Bash"), range(6)))
        self.assertEqual(sum(bool(answer) for answer in answers), 1)

    def test_cursor(self):
        self.add()
        cursor = {"cursor_version": "2026.12.10", "session": None, "conversation_id": "c1"}
        self.assertEqual(self.hook("subagentStart", **cursor), {})
        self.assertEqual(list(self.hook("beforeSubmitPrompt", **cursor)), ["additional_context"])
        self.assertEqual(self.hook("preToolUse", **cursor), {})

    def test_only_some_environments(self):
        self.assertIn("פעילה: east\n", self.add("quiet-hours", "--only", "east").stdout)
        self.assertEqual(self.subjects("team"), ["start"])
        self.assertIn("פעילה: west\n", self.add("only-west", "--skip", "east").stdout)
        self.assertEqual(len(self.subjects("own")), 2)
        self.assertIn("(quiet-hours)", self.run_tool("status").stdout)

    # --- when something is wrong ---

    def test_hook_never_fails(self):
        self.add()
        for raw in ("", "{", "[]", "null", '{"hook_event_name": 1, "session_id": 2}'):
            with self.subTest(raw):
                self.assertEqual(self.hook(raw=raw), {})
        self.assertEqual({event["action"] for event in self.events()}, {"error"})
        (self.root / "east" / "clone").rename(self.root / "east" / "gone")
        self.assertEqual(self.hook(), {})
        (self.root / "east" / "gone").rename(self.root / "east" / "clone")
        self.assertIn(TEXT, self.told())

    def test_a_broken_file_hides_only_itself(self):
        self.add()
        self.told()
        self.rewrite(lambda content: "נערך ונשבר\n")
        self.assertIsNone(self.told())
        self.assertIn("quiet-hours.md לא נקרא", self.add("another-one").stdout)
        self.assertIn(TEXT, self.told())

    def test_someone_else_pushed_meanwhile(self):
        (self.hub / "own.moved").touch()
        self.assertEqual(self.add().returncode, 0)
        self.assertEqual(self.subjects("own")[1:], ["someone else", "start"])

    def test_one_store_refuses(self):
        (self.hub / "team.down").touch()
        added = self.add()
        self.assertEqual(added.returncode, 1)
        self.assertIn("me/team: no access", added.stderr)
        self.assertIn("פעילה: east\n", added.stdout)
        self.assertIn("temp-rule extend quiet-hours --until", added.stdout)
        (self.hub / "team.down").unlink()
        until = added.stdout.split('--until "')[1].split('"')[0]
        completed = self.run_tool("extend", "quiet-hours", "--until", until, "--quote", QUOTE)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertIn("פעילה: east, west", completed.stdout)

    def test_an_environment_is_unreachable(self):
        (self.root / "west" / "clone").rename(self.root / "west" / "gone")
        added = self.add()
        self.assertEqual(added.returncode, 1)
        self.assertIn("פעילה: east\n", added.stdout)
        self.assertIn("west לא עודכנה", added.stdout)
        (self.root / "west" / "gone").rename(self.root / "west" / "clone")
        checked = self.run_tool("status")
        self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
        self.assertIn("פעילה: east, west", checked.stdout)
        self.assertIn("אין מ־west דרך להגיע אליה", self.run_tool("status", name="west").stdout)

    def test_refused_requests(self):
        self.add()
        for name, result in {
            "same name": self.add(duration="9h"), "bad name": self.add("רק"), "too long": self.add("long-one", duration="15d"),
            "unknown environment": self.add("north-only", "--only", "north"),
            "no such directive": self.run_tool("end", "missing-one", "--quote", QUOTE),
            "empty quote": self.run_tool("extend", "quiet-hours", "--for", "1h", "--quote", " "),
        }.items():
            with self.subTest(name):
                self.assertEqual(result.returncode, 2)
                self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(len(self.subjects("own")), 2)

    # --- wiring ---

    def test_install(self):
        settings = self.root / "east" / "home" / ".claude" / "settings.json"
        settings.write_text('{"model": "x", "hooks": {"Stop": []}}')
        added = self.add()
        self.assertEqual(added.returncode, 1)
        self.assertIn("פעילה: west\n", added.stdout)
        self.assertIn("בלי הוק ל־claude: east\nבלי הוק ל־codex: east, west", added.stdout)
        self.assertEqual(self.run_tool("install", "claude").returncode, 0)
        written = json.loads(settings.read_text())
        self.assertEqual(written["model"], "x")
        command = written["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        result = subprocess.run(["sh", "-c", command], env=self.variables(), text=True, capture_output=True,
                                input=json.dumps({"hook_event_name": "PreToolUse", "session_id": "s", "tool_name": "Bash"}))
        self.assertIn(TEXT, result.stdout)
        self.assertIn("כבר מחווט", self.run_tool("install", "claude").stdout)
        self.assertEqual(json.loads(settings.read_text()), written)
        backup, = (self.root / "east" / "home" / ".local/state/temp-rules/backup").iterdir()
        self.assertEqual(backup.read_text(), '{"model": "x", "hooks": {"Stop": []}}')
        self.assertIn("פעילה: east, west", self.run_tool("status").stdout)

    def test_install_leaves_a_linked_file_alone(self):
        source = self.root / "shared.json"
        source.write_text("{}")
        link = self.root / "east" / "home" / ".codex" / "hooks.json"
        link.parent.mkdir()
        link.symlink_to(source)
        self.assertEqual(self.run_tool("install", "codex").returncode, 2)
        self.assertEqual(source.read_text(), "{}")


if __name__ == "__main__":
    unittest.main()
