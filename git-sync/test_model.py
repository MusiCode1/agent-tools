"""A model test of notes mode: generated sequences of edits, moves, deletions and syncs.

Two devices run git-sync against one remote; a third clone stands for edits made on GitHub or by
another agent, with plain Git. Hypothesis generates the sequences and, when a rule breaks, shrinks
the sequence to the shortest one that still breaks it. The rules (decided 2026-12-10):

1. Nothing written is lost. A line stays in a note or in a conflict copy, unless a person deleted
   the note it was in; and a deletion never wins over an edit made elsewhere.
2. A sync that succeeds leaves the device equal to the remote, with nothing left to commit.
3. A note has one place: no two notes (other than conflict copies) carry the same identity.
4. Links follow moves: every link in the index to a note that still exists reaches it.
5. A sync that does not succeed stops for a documented reason, and changes nothing it should not.

The content checks of the knowledge repository are replaced by a validator that accepts
everything: they are tested in test_notes.py, and here they would only slow the search down.

    uv run --group test python -m unittest test_model
    GIT_SYNC_MODEL_EXAMPLES=200 uv run --group test python -m unittest test_model   # a longer search
"""
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import tempfile
import unittest

from hypothesis import settings, strategies as st
from hypothesis.stateful import RuleBasedStateMachine, initialize, invariant, precondition, rule

from git_sync import Config, Stop, Sync, execute, git, oid
from links import LINK, Tree, relink, resolve

FOLDERS = ("f1", "f2", "f3")
DEVICES = ("phone", "laptop")
# The stops a person resolves by hand; anything else is a failure of the tool.
DOCUMENTED = {"structural_conflict", "rename_conflict", "move_collision", "parallel_rename",
              "parallel_folder_move", "many_deletions"}
LAYOUT = {"outputs": {"entities": "agents/infra/generated/wiki-entities.md",
                      "workflows": "agents/procedures/INDEX.md"},
          "roots": {"machine_rules": "agents/rules/machines"}}
IDENTITY = re.compile(r"^id: (n\d+)$", re.M)


def note(identity, lines=()):
    return "".join(["---\n", f'title: "{identity}"\n', "audience: [human]\n", "---\n",
                    f"id: {identity}\n", *(f"{line}\n" for line in lines)])


class NotesModel(RuleBasedStateMachine):
    @initialize()
    def setup(self):
        self.base = Path(tempfile.mkdtemp(prefix="git-sync-model-"))
        remote = self.base / "remote.git"
        execute(["git", "init", "-q", "--bare", "--initial-branch=main", str(remote)])
        validator = self.base / "validator.py"
        validator.write_text("raise SystemExit(0)\n")
        self.web = self.clone("web")
        self.notes = {}               # identity → its path at creation (the model only needs names)
        # The generated indexes exist in a real repository; this validator does not write them.
        files = {"agents/infra/config/knowledge-layout.json": json.dumps(LAYOUT),
                 **{path: "generated\n" for path in LAYOUT["outputs"].values()}}
        for number in range(4):
            identity = f"n{number}"
            files[f"library/{FOLDERS[number % 2]}/{identity}.md"] = note(identity)
            self.notes[identity] = True
        files["library/index.md"] = note("index", [f"- [{identity}]({FOLDERS[int(identity[1:]) % 2]}/{identity}.md)"
                                                   for identity in self.notes])
        for name, text in files.items():
            self.write(self.web, name, text)
        git(self.web, "add", "--", *files)
        git(self.web, "commit", "-q", "-m", "fixture")
        git(self.web, "push", "-q", "origin", "main")
        self.devices = {}
        for device in DEVICES:
            path = self.clone(device)
            config = Config(repo=path, remote="origin", remote_url=str(remote), branch="main", device=device,
                            state_dir=self.base / f"state-{device}", commit_message="notes",
                            merge_message="merge", exclusive_worktree=True, quiet_seconds=0,
                            validator=str(validator))
            self.devices[device] = (path, config)
        self.stuck = set()
        self.counter = 0
        self.written = set()          # every line ever written
        self.discarded = set()        # lines in notes that a person deleted

    def teardown(self):
        if hasattr(self, "base"):
            shutil.rmtree(self.base, ignore_errors=True)

    # Helpers.

    def clone(self, name):
        path = self.base / name
        execute(["git", "clone", "-q", str(self.base / "remote.git"), str(path)])
        git(path, "config", "user.name", "Model")
        git(path, "config", "user.email", "model@example.invalid")
        return path

    @staticmethod
    def write(root, name, text):
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)

    def token(self):
        self.counter += 1
        line = f"line {self.counter}"
        self.written.add(line)
        return line

    @staticmethod
    def find(root, identity):
        """The note's path in a working tree, ignoring conflict copies."""
        for path in sorted((root / "library").rglob("*.md")):
            if "(conflict" not in path.name and IDENTITY.search(path.read_text()) and \
                    IDENTITY.search(path.read_text()).group(1) == identity:
                return path
        return None

    def remote_files(self):
        remote = self.base / "remote.git"
        names = git(remote, "ls-tree", "-r", "-z", "--name-only", "main").decode().split("\0")
        return {name: git(remote, "show", f"main:{name}").decode() for name in names if name.endswith(".md")}

    # Actions on a device's working tree, the way an editor makes them.

    @precondition(lambda self: len(self.stuck) < len(DEVICES))
    @rule(device=st.sampled_from(DEVICES), identity=st.sampled_from(["n0", "n1", "n2", "n3"]))
    def edit(self, device, identity):
        if device in self.stuck:
            return
        path = self.find(self.devices[device][0], identity)
        if path:
            path.write_text(path.read_text() + self.token() + "\n")

    @rule(device=st.sampled_from(DEVICES), folder=st.sampled_from(FOLDERS))
    def create(self, device, folder):
        if device in self.stuck:
            return
        identity = f"n{len(self.notes) + 10}"
        self.notes[identity] = True
        self.write(self.devices[device][0], f"library/{folder}/{identity}.md", note(identity, [self.token()]))

    @rule(device=st.sampled_from(DEVICES), identity=st.sampled_from(["n0", "n1", "n2", "n3"]),
          folder=st.sampled_from(FOLDERS), obsidian=st.booleans())
    def move(self, device, identity, folder, obsidian):
        if device in self.stuck:
            return
        root = self.devices[device][0]
        path = self.find(root, identity)
        target = root / "library" / folder / f"{identity}.md"
        if not path or path == target or target.exists():
            return
        target.parent.mkdir(parents=True, exist_ok=True)
        path.rename(target)
        index = root / "library/index.md"
        if obsidian and index.exists():
            # Obsidian updates the link in its "shortest path" form: the bare file name.
            text = re.sub(rf"\[{identity}\]\([^)]*\)", f"[{identity}]({identity}.md)", index.read_text())
            index.write_text(text)

    @rule(device=st.sampled_from(DEVICES), identity=st.sampled_from(["n0", "n1", "n2", "n3"]))
    def delete(self, device, identity):
        if device in self.stuck:
            return
        path = self.find(self.devices[device][0], identity)
        if path:
            self.discarded |= set(path.read_text().splitlines())
            path.unlink()

    # Changes on the remote, made with plain Git by someone else.

    def web_change(self, change):
        git(self.web, "pull", "-q", "--ff-only")
        if change():
            git(self.web, "add", "-A", "--", "library")
            git(self.web, "commit", "-q", "-m", "web")
            git(self.web, "push", "-q", "origin", "main")

    @rule(identity=st.sampled_from(["n0", "n1", "n2", "n3"]))
    def web_edit(self, identity):
        def change():
            path = self.find(self.web, identity)
            if path:
                path.write_text(path.read_text() + self.token() + "\n")
            return path
        self.web_change(change)

    @rule(identity=st.sampled_from(["n0", "n1", "n2", "n3"]), folder=st.sampled_from(FOLDERS))
    def web_move(self, identity, folder):
        def change():
            path = self.find(self.web, identity)
            target = self.web / "library" / folder / f"{identity}.md"
            if not path or path == target or target.exists():
                return False
            target.parent.mkdir(parents=True, exist_ok=True)
            old, new = (str(p.relative_to(self.web)) for p in (path, target))
            path.rename(target)
            index = self.web / "library/index.md"
            files = [str(p.relative_to(self.web)) for p in (self.web / "library").rglob("*.md")]
            index.write_text(relink("library/index.md", index.read_text(), {old: new}, Tree(files))[0])
            return True
        self.web_change(change)

    @rule(identity=st.sampled_from(["n0", "n1", "n2", "n3"]))
    def web_delete(self, identity):
        def change():
            path = self.find(self.web, identity)
            if path:
                self.discarded |= set(path.read_text().splitlines())
                path.unlink()
            return path
        self.web_change(change)

    # The sync itself.

    @rule(device=st.sampled_from(DEVICES))
    def sync(self, device):
        if device in self.stuck:
            return
        root, config = self.devices[device]
        before = oid(self.base / "remote.git", "main")
        try:
            Sync(config).sync(editor_paused=True)
        except Stop as stop:
            reason = stop.result["reason"]
            assert reason in DOCUMENTED, stop.result
            if not stop.result.get("saved_locally"):
                assert oid(self.base / "remote.git", "main") == before, "a stopped sync pushed"
            self.stuck.add(device)
            return
        # 2. equal to the remote, with nothing left over.
        assert oid(root) == oid(self.base / "remote.git", "main")
        assert git(root, "status", "--porcelain", "--untracked-files=all") == b"", \
            git(root, "status", "--porcelain").decode()
        files = self.remote_files()
        # 3. one place per note.
        places = {}
        for name, text in files.items():
            match = IDENTITY.search(text)
            if match and "(conflict" not in name:
                assert match.group(1) not in places, (match.group(1), places.get(match.group(1)), name)
                places[match.group(1)] = name
        # 4. links follow moves.
        tree = Tree(files)
        for line in files.get("library/index.md", "").splitlines():
            for link in LINK.finditer(line):
                identity = link.group(0)[1:link.group(0).index("]")]
                target = resolve("library", link.group(2))
                if identity in places:
                    assert target == places[identity], (identity, link.group(0), places[identity])
                    assert target in tree

    # 1. nothing lost, after every step.
    @invariant()
    def nothing_lost(self):
        if not hasattr(self, "base"):
            return
        seen = set()
        for text in self.remote_files().values():
            seen |= set(text.splitlines())
        # Not the web clone: it pushes every change at once, and its stale copy of a note would hide
        # a line that a device's sync dropped from the remote.
        for root in [path for path, _ in self.devices.values()]:
            for path in (root / "library").rglob("*.md"):
                seen |= set(path.read_text().splitlines())
        lost = self.written - self.discarded - seen
        assert not lost, sorted(lost)


NotesModel.TestCase.settings = settings(
    max_examples=int(os.environ.get("GIT_SYNC_MODEL_EXAMPLES", "25")),
    stateful_step_count=int(os.environ.get("GIT_SYNC_MODEL_STEPS", "20")),
    deadline=None, database=None)
TestNotesModel = NotesModel.TestCase

if __name__ == "__main__":
    unittest.main()
