"""Real Git fixtures only: two clones, a bare remote and the real content gate."""
import dataclasses
import json
import os
from pathlib import Path
import signal
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.parse import quote

import yaml

import explain
from git_sync import Config, Sync, Stop, FRONTMATTER, execute, git, oid, subsequence


# notes mode needs a knowledge repository's validator and layout contract (agents-kb layout).
# Point GIT_SYNC_KB_REPO at a checkout that has them; otherwise these tests are skipped.
KB_REPO = os.environ.get("GIT_SYNC_KB_REPO", "")
INFRA = Path(KB_REPO).expanduser() / "agents/infra"
VALIDATOR = INFRA / "scripts/knowledge_tools.py"
SCRIPT = Path(__file__).with_name("git_sync.py")
if not (KB_REPO and VALIDATOR.is_file()):
    raise unittest.SkipTest("notes mode: set GIT_SYNC_KB_REPO to a knowledge repository checkout")


# Entity pages need an opening (knowledge_tools hygiene, enforced since 2026-11-11).
OPENING = ("# Entity\n\nA fixture entity page used by the sync tests. This opening satisfies the "
           "entity-page rule that requires a title line and a paragraph of at least 80 characters.\n\n")


def note(body="body\n", **fields):
    meta = {"title": "Note", "audience": ["human"], **fields}
    return b"---\n" + yaml.safe_dump(meta, sort_keys=False, allow_unicode=True).encode() + b"---\n" + body.encode()


class SyncTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="knowledge-sync-fixture-")
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.remote, self.a, self.b = (self.base / x for x in ("remote.git", "phone", "computer"))
        execute(["git", "init", "--bare", "--initial-branch=main", str(self.remote)])
        execute(["git", "clone", str(self.remote), str(self.a)])
        self.configure(self.a)
        self.files = {
            "library/one.md": note("one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n"),
            "library/two.md": note("other\n"),
            "library/home.md": note("[Home](../home.md)\n"),
            "wiki/home.md": note("[Home](../home.md)\n", audience=["human", "agents"]),
            "home.md": note("[Wiki](wiki/home.md) [Library](library/home.md)\n"),
            "agents/rules/example.md": note("rule\n", audience=["agents"]),
            "agents/infra/config/knowledge-layout.json": (INFRA / "config/knowledge-layout.json").read_bytes(),
            ".obsidian/app.json": b"{}\n",
            "tool.py": b"print('fixture')\n",
        }
        for name, content in self.files.items():
            self.write(self.a, name, content)
        self.command_gate(self.a, "wiki-index")
        self.command_gate(self.a, "workflows-index")
        self.commit(self.a, list(self.files) + ["agents/infra/generated/wiki-entities.md", "agents/procedures/INDEX.md",
                                                 "agents/infra/generated/entity-workflows.md"])
        self.g(self.a, "push", "origin", "main")
        execute(["git", "clone", str(self.remote), str(self.b)])
        self.configure(self.b)
        self.config = Config(repo=self.a, remote="origin", remote_url=str(self.remote), branch="main",
                             device="phone", state_dir=self.base / "state", commit_message="fixture notes",
                             merge_message="fixture merge", exclusive_worktree=True, quiet_seconds=0,
                             validator=str(VALIDATOR))
        self.initial = oid(self.a)

    def g(self, repo, *args):
        return git(repo, *args)

    def configure(self, repo):
        self.g(repo, "config", "user.name", "Sync Fixture")
        self.g(repo, "config", "user.email", "fixture@example.invalid")
        hooks = repo.parent / (repo.name + "-hooks")
        hooks.mkdir()
        self.g(repo, "config", "core.hooksPath", str(hooks))

    def write(self, repo, path, data):
        target = repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return target

    def commit(self, repo, paths):
        self.g(repo, "add", "--", *paths)
        self.g(repo, "commit", "-m", "fixture")

    def command_gate(self, repo, command):
        r = execute([sys.executable, str(VALIDATOR), command, "--root", str(repo)])
        self.assertEqual(r.returncode, 0, r.stderr.decode())

    def remote_change(self, path, content):
        self.g(self.b, "pull", "--ff-only")
        self.write(self.b, path, content)
        self.commit(self.b, [path])
        self.g(self.b, "push", "origin", "main")
        return oid(self.b)

    def sync(self, cls=Sync):
        return cls(self.config).sync(editor_paused=True)

    # Not named `fail`: unittest calls self.fail() itself when an assertion fails.
    def stops(self, reason, cls=Sync):
        with self.assertRaises(Stop) as caught:
            self.sync(cls)
        self.assertEqual(caught.exception.result["reason"], reason, caught.exception.result)
        return caught.exception.result

    def test_local_edit_push_and_settings_preserved(self):
        content = note("ordinary replacement\n")
        self.write(self.a, "library/one.md", content)
        settings = self.write(self.a, ".obsidian/app.json", b'{"device":true}\n')
        result = self.sync()
        self.assertEqual(result["status"], "synced")
        self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), content)
        self.assertEqual(settings.read_bytes(), b'{"device":true}\n')
        self.assertEqual(self.g(self.a, "diff", "--cached", "--name-only"), b"")
        self.assertEqual(self.g(self.a, "diff", "--name-only"), b".obsidian/app.json\n")
        self.assertEqual(self.g(self.a, "log", "-1", "--format=%s").strip(), b"fixture notes")

    def test_incoming_fast_forward_and_noop_create_no_commits(self):
        remote = self.remote_change("library/one.md", note("remote edit\n"))
        self.assertEqual(self.sync()["head"], remote)
        self.assertEqual(self.sync()["head"], remote)
        self.assertEqual(oid(self.remote, "main"), remote)

    def test_nothing_to_sync_ends_after_the_fetch(self):
        import io
        self.config = dataclasses.replace(self.config, validator=str(self.base / "validator.py"))
        (self.base / "validator.py").write_text("raise SystemExit('must not run')\n")
        sync = Sync(self.config)
        sync.progress = io.StringIO()
        result = sync.sync(editor_paused=True)
        self.assertEqual((result["status"], result["head"], result["pushed_commits"]), ("synced", self.initial, 0))
        self.assertFalse(list(sync.run_dir.glob("merge-*")))
        self.assertNotIn("משלב", sync.progress.getvalue())
        # A commit that was not pushed yet is still checked before it goes out.
        self.write(self.a, "library/one.md", note("committed by hand\n"))
        self.commit(self.a, ["library/one.md"])
        self.stops("validation_failed")
        self.assertEqual(oid(self.remote, "main"), self.initial)

    def test_disjoint_additions_merge(self):
        original = self.files["library/one.md"]
        local = original.replace(b"two\n", b"two\nlocal addition\n")
        remote = original.replace(b"eight\n", b"eight\nremote addition\n")
        self.write(self.a, "library/one.md", local)
        self.remote_change("library/one.md", remote)
        result = self.sync()
        merged = (self.a / "library/one.md").read_bytes()
        self.assertEqual(result["copies"], [])
        self.assertTrue(subsequence(local, merged))
        self.assertTrue(subsequence(remote, merged))
        self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), merged)

    def test_true_conflict_copy_preserves_raw_blob_and_body(self):
        local = note("phone version\n", permalink="active-note", inject="always", scope=["project:demo"])
        remote = note("computer version\n")
        self.write(self.a, "library/one.md", local)
        self.remote_change("library/one.md", remote)
        result = self.sync()
        self.assertEqual(result["status"], "copies_created")
        self.assertEqual((self.a / "library/one.md").read_bytes(), remote)
        self.assertEqual(len(result["copies"]), 1)
        copied = (self.a / result["copies"][0]).read_bytes()
        match = FRONTMATTER.match(copied)
        self.assertEqual(copied[match.end():], local[FRONTMATTER.match(local).end():])
        meta = yaml.safe_load(match.group(1))
        self.assertEqual(meta["lifecycle"], "history")
        for key in ("permalink", "scope", "inject"):
            self.assertNotIn(key, meta)
        self.assertEqual(self.g(self.a, "cat-file", "blob", meta["conflict_local_blob"]), local)
        journal = json.loads((Path(result["recovery"]) / "journal.json").read_text())
        self.assertEqual(self.g(self.a, "show", journal["ref_prefix"] + "/local:library/one.md"), local)
        self.assertEqual(self.sync()["copies"], [])
        self.g(self.b, "pull", "--ff-only")
        self.assertEqual((self.b / result["copies"][0]).read_bytes(), copied)

    def test_clean_git_merge_with_replacements_creates_copy(self):
        original = self.files["library/one.md"]
        local = original.replace(b"one\n", b"ONE\n")
        remote = original.replace(b"nine\n", b"NINE\n")
        self.write(self.a, "library/one.md", local)
        self.remote_change("library/one.md", remote)
        result = self.sync()
        self.assertEqual(len(result["copies"]), 1)
        self.assertEqual((self.a / "library/one.md").read_bytes(), remote)

    def test_identical_parallel_edits_need_no_copy(self):
        content = note("identical\n")
        self.write(self.a, "library/one.md", content)
        self.remote_change("library/one.md", content)
        self.assertEqual(self.sync()["copies"], [])

    def test_parallel_new_file_creates_copy(self):
        self.write(self.a, "library/new.md", note("left\n"))
        self.remote_change("library/new.md", note("right\n"))
        self.assertEqual(len(self.sync()["copies"]), 1)

    def test_unicode_literal_paths_crlf_and_missing_final_newline(self):
        name = "library/-\u05e4\u05ea\u05e7 [x]* with\ttab.md"
        original = note("first\nsecond").replace(b"\n", b"\r\n")
        self.write(self.a, name, original)
        self.sync()
        self.g(self.b, "pull", "--ff-only")
        local, remote = original + b" local", original + b" remote"
        self.write(self.a, name, local)
        self.remote_change(name, remote)
        result = self.sync()
        copied = (self.a / result["copies"][0]).read_bytes()
        self.assertEqual(copied[FRONTMATTER.match(copied).end():], local[FRONTMATTER.match(local).end():])
        self.assertEqual((self.a / name).read_bytes(), remote)

    def test_conflict_copy_collision_stops(self):
        local, remote = note("local\n"), note("remote\n")
        self.write(self.a, "library/one.md", local)
        self.remote_change("library/one.md", remote)
        left = git(self.a, "hash-object", "--stdin", data=local)
        right = git(self.a, "hash-object", "--stdin", data=remote)
        name, _ = Sync(self.config).conflict_copy("library/one.md", local, left.decode().strip(), right.decode().strip())
        collision = self.write(self.a, name, note("existing different content\n"))
        before = oid(self.remote, "main")
        self.stops("conflict_copy_collision")
        self.assertEqual(collision.read_bytes(), note("existing different content\n"))
        self.assertEqual(oid(self.remote, "main"), before)

    def test_wiki_copy_not_in_current_entities(self):
        path = "wiki/devices/example/example.md"
        seed = note(OPENING + "seed\n", audience=["human", "agents"], navigation_exclude="fixture")
        self.write(self.a, path, seed)
        self.sync()
        self.g(self.b, "pull", "--ff-only")
        self.write(self.a, path, seed.replace(b"seed", b"phone"))
        self.remote_change(path, seed.replace(b"seed", b"computer"))
        result = self.sync()
        self.assertEqual(len(result["copies"]), 1)
        self.assertNotIn(b"conflict", (self.a / "agents/infra/generated/wiki-entities.md").read_bytes())
        self.command_gate(self.a, "pre-commit")

    def test_stage_owned_by_another_actor_is_unchanged(self):
        self.write(self.a, "library/one.md", note("index unique\n"))
        self.g(self.a, "add", "--", "library/one.md")
        self.write(self.a, "library/one.md", note("worktree unique\n"))
        index = Sync(self.config).index_bytes()
        self.stops("staged_changes")
        self.assertEqual(Sync(self.config).index_bytes(), index)
        self.assertEqual(self.g(self.a, "show", ":library/one.md"), note("index unique\n"))
        self.assertEqual((self.a / "library/one.md").read_bytes(), note("worktree unique\n"))

    def test_git_operation_and_lock_not_removed(self):
        for filename in ("index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD"):
            path = self.a / ".git" / filename
            path.write_bytes(b"owned elsewhere")
            self.stops("git_operation_in_progress")
            self.assertEqual(path.read_bytes(), b"owned elsewhere")
            path.unlink()

    def test_protected_dirty_file_and_deleted_file_that_is_not_a_note_stop(self):
        self.write(self.a, "tool.py", b"another agent\n")
        self.stops("protected_local_change")
        self.write(self.a, "tool.py", self.files["tool.py"])
        (self.a / "tool.py").unlink()
        result = self.stops("unsupported_local_change")
        self.assertIn("(נמחק): tool.py", explain.failure(result))
        self.assertEqual(oid(self.a), self.initial)

    def test_deleted_file_that_is_not_a_note_in_a_commit_made_by_hand_stops(self):
        (self.a / "tool.py").unlink()
        self.commit(self.a, ["tool.py"])
        self.assertEqual(self.stops("local_deletion_or_rename")["path"], "tool.py")
        self.assertEqual(oid(self.remote, "main"), self.initial)

    def test_modify_delete_conflict_stops_after_local_commit(self):
        self.write(self.a, "library/one.md", note("local edit\n"))
        (self.b / "library/one.md").unlink()
        self.commit(self.b, ["library/one.md"])
        self.g(self.b, "push", "origin", "main")
        remote = oid(self.remote, "main")
        self.stops("structural_conflict")
        self.assertEqual(self.g(self.a, "show", "HEAD:library/one.md"), note("local edit\n"))
        self.assertEqual(oid(self.remote, "main"), remote)

    def test_symlink_and_binary_notes_stop(self):
        (self.a / "library/one.md").unlink()
        (self.a / "library/one.md").symlink_to(self.base / "outside")
        self.stops("unsupported_local_change")
        (self.a / "library/one.md").unlink()
        self.write(self.a, "library/one.md", b"binary\x00data")
        self.stops("binary_note")
        self.assertEqual(oid(self.a), self.initial)

    def test_offline_local_commit_then_reconnect(self):
        self.write(self.a, "library/one.md", note("offline edit\n"))
        offline = self.remote.with_name("temporarily-offline.git")
        self.remote.rename(offline)
        self.stops("fetch_failed")
        local = oid(self.a)
        self.assertNotEqual(local, self.initial)
        self.assertEqual(self.g(self.a, "show", "HEAD:library/one.md"), note("offline edit\n"))
        offline.rename(self.remote)
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(oid(self.remote, "main"), local)

    def test_missing_git_identity_stops_at_plan_not_mid_sync(self):
        """בלי זהות committer, ‏plan כבר אומר מה חסר, ו־sync לא משאיר stage באמצע."""
        self.write(self.a, "library/one.md", note("needs a commit\n"))
        self.g(self.a, "config", "--unset", "user.name")
        self.g(self.a, "config", "--unset", "user.email")
        self.g(self.a, "config", "user.useConfigOnly", "true")
        # execute() drops GIT_* variables, so global identity is isolated through HOME.
        home = self.base / "empty-home"
        home.mkdir()
        isolated = {"HOME": str(home), "XDG_CONFIG_HOME": str(home)}
        saved = {k: os.environ.get(k) for k in [*isolated, "EMAIL", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL",
                                                 "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]}
        try:
            for k in saved:
                os.environ.pop(k, None)
            os.environ.update(isolated)
            with self.assertRaises(Stop) as caught:
                Sync(self.config).inspect()
            self.assertEqual(caught.exception.result["reason"], "missing_git_identity")
            self.stops("missing_git_identity")
            self.assertEqual(self.g(self.a, "diff", "--cached", "--name-only"), b"")
            self.assertEqual(oid(self.a), self.initial)
        finally:
            for k, v in saved.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
            self.g(self.a, "config", "user.name", "Sync Fixture")
            self.g(self.a, "config", "user.email", "fixture@example.invalid")

    def test_progress_lines_on_stream_and_result_unchanged(self):
        import io
        self.write(self.a, "library/one.md", note("progress\n"))
        sync = Sync(self.config)
        sync.progress = io.StringIO()
        result = sync.sync(editor_paused=True)
        self.assertEqual(result["status"], "synced")
        lines = sync.progress.getvalue().splitlines()
        text = "\n".join(lines)
        for stage in ["בודק את העותק", "1 פתקים מקומיים", "pre-commit", "נשמר קומיט מקומי",
                      "מביא את main", "משלב", "העותק עודכן", "דוחף 1 קומיטים", "הסתיים"]:
            self.assertIn(stage, text)
        self.assertTrue(all(line.startswith("[") and "s] " in line for line in lines), lines)
        # Silent by default when used as a library; nothing is printed without a stream.
        quiet = Sync(self.config)
        self.assertIsNone(quiet.progress)

    def test_cli_progress_goes_to_stderr_and_json_to_stdout(self):
        self.write(self.a, "library/one.md", note("cli\n"))
        cfg = self.base / "profile.json"
        cfg.write_text(json.dumps({k: (str(v) if isinstance(v, Path) else v)
                                   for k, v in dataclasses.asdict(self.config).items()}))
        run = subprocess.run([sys.executable, str(SCRIPT), "sync", "--config", str(cfg), "--editor-paused"],
                             capture_output=True, text=True, timeout=120)
        self.assertEqual(json.loads(run.stdout)["status"], "synced", run.stderr)
        self.assertIn("הסתיים", run.stderr)
        run = subprocess.run([sys.executable, str(SCRIPT), "sync", "--config", str(cfg), "--editor-paused", "--quiet"],
                             capture_output=True, text=True, timeout=120)
        self.assertEqual(run.stderr, "")
        self.assertIn(json.loads(run.stdout)["status"], {"synced"})

    def test_readonly_plan_does_not_touch_index_refs_or_state(self):
        self.write(self.a, "library/one.md", note("dirty\n"))
        sync = Sync(self.config)
        index, refs, files = sync.index_bytes(), self.g(self.a, "show-ref"), sync.fingerprint()
        result = sync.inspect()
        self.assertEqual(result["files"], ["library/one.md"])
        self.assertEqual(sync.index_bytes(), index)
        self.assertEqual(self.g(self.a, "show-ref"), refs)
        self.assertEqual(sync.fingerprint(), files)
        self.assertFalse(self.config.state_dir.exists())

    def test_wrong_remote_and_missing_editor_ack_stop(self):
        with self.assertRaises(Stop) as caught:
            Sync(self.config).sync()
        self.assertEqual(caught.exception.result["reason"], "exclusive_paused_editor_required")
        self.g(self.a, "config", "remote.origin.pushurl", str(self.base / "wrong.git"))
        self.stops("remote_identity_changed")
        self.assertEqual(oid(self.a), self.initial)

    def test_concurrent_edit_before_apply_preserved(self):
        fixture = self
        self.remote_change("library/one.md", note("upstream\n"))
        class Writer(Sync):
            def checkpoint(self, phase, **values):
                super().checkpoint(phase, **values)
                if phase == "before_apply":
                    fixture.write(fixture.a, "library/one.md", note("new live edit\n"))
        self.stops("worktree_changed", Writer)
        self.assertEqual((self.a / "library/one.md").read_bytes(), note("new live edit\n"))
        self.assertEqual(oid(self.a), self.initial)

    def test_concurrent_stage_before_commit_preserved(self):
        fixture = self
        self.write(self.a, "library/one.md", note("mine\n"))
        class Writer(Sync):
            def checkpoint(self, phase, **values):
                super().checkpoint(phase, **values)
                if phase == "before_stage":
                    fixture.write(fixture.a, "tool.py", b"other actor\n")
                    fixture.g(fixture.a, "add", "--", "tool.py")
        self.stops("worktree_changed", Writer)
        self.assertEqual(self.g(self.a, "show", ":tool.py"), b"other actor\n")
        self.assertEqual(oid(self.a), self.initial)

    def test_remote_advances_before_push_recomputes(self):
        fixture = self
        self.write(self.a, "library/one.md", note("mine\n"))
        class Racer(Sync):
            raced = False
            def checkpoint(self, phase, **values):
                super().checkpoint(phase, **values)
                if phase == "before_push" and not self.raced:
                    self.raced = True
                    fixture.remote_change("library/two.md", note("remote racer\n"))
        self.assertEqual(self.sync(Racer)["status"], "synced")
        self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), note("mine\n"))
        self.assertEqual(self.g(self.remote, "show", "main:library/two.md"), note("remote racer\n"))

    def test_precommit_hook_failure_keeps_staging_and_remote(self):
        hook = self.base / "phone-hooks/pre-commit"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o700)
        self.write(self.a, "library/one.md", note("kept after hook failure\n"))
        self.stops("git_failed")
        self.assertEqual(oid(self.remote, "main"), self.initial)
        self.assertEqual(self.g(self.a, "show", ":library/one.md"), note("kept after hook failure\n"))

    def test_separate_gitdir_and_linked_worktree(self):
        other = self.base / "shared-storage"
        private = self.base / "private.git"
        result = execute(["git", "clone", "--separate-git-dir=" + str(private),
                          "--config", "core.symlinks=false", str(self.remote), str(other)])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.configure(other)
        self.config = dataclasses.replace(self.config, repo=other)
        self.write(other, "library/one.md", note("separate gitdir\n"))
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual((other / ".git").read_text(), "gitdir: " + str(private) + "\n")

    def test_interrupted_after_local_commit_can_resume(self):
        self.write(self.a, "library/one.md", note("survives interruption\n"))
        class Interrupted(Sync):
            def checkpoint(self, phase, **values):
                super().checkpoint(phase, **values)
                if phase == "local_committed":
                    raise KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt):
            self.sync(Interrupted)
        self.assertEqual(self.g(self.a, "show", "HEAD:library/one.md"), note("survives interruption\n"))
        self.assertEqual(self.sync()["status"], "synced")

    def test_actual_merge_result_checked_even_with_custom_driver(self):
        attributes = self.write(self.a, ".gitattributes", b"library/*.md merge=keep-local\n")
        self.commit(self.a, [".gitattributes"])
        self.g(self.a, "push", "origin", "main")
        self.g(self.a, "config", "merge.keep-local.driver", "true")
        original = self.files["library/one.md"]
        self.write(self.a, "library/one.md", original.replace(b"two\n", b"two\nleft\n"))
        self.remote_change("library/one.md", original.replace(b"eight\n", b"eight\nright\n"))
        remote = oid(self.remote, "main")
        self.stops("merge_did_not_preserve_content")
        self.assertEqual(oid(self.remote, "main"), remote)
        self.assertTrue(attributes.exists())

    def add_shared(self, *paths):
        for path in paths:
            self.write(self.a, path, note(f"shared text of {path}\n" * 5))
        self.commit(self.a, list(paths))
        self.g(self.a, "push", "origin", "main")

    def remote_move(self, *moves):
        self.g(self.b, "pull", "--ff-only")
        for before, after in moves:
            (self.b / after).parent.mkdir(parents=True, exist_ok=True)
            self.g(self.b, "mv", "--", before, after)
        self.g(self.b, "commit", "-m", "move fixture")
        self.g(self.b, "push", "origin", "main")

    def test_unrelated_remote_rename_does_not_stop_a_local_edit(self):
        self.write(self.a, "library/one.md", note("local\n"))
        self.remote_move(("library/two.md", "library/renamed.md"))
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), note("local\n"))
        self.assertFalse((self.a / "library/two.md").exists())
        self.assertEqual((self.a / "library/renamed.md").read_bytes(), self.files["library/two.md"])

    def test_remote_rename_of_a_locally_edited_note_stops(self):
        self.write(self.a, "library/two.md", note("local edit of the moved note\n"))
        self.remote_move(("library/two.md", "library/renamed.md"))
        remote = oid(self.remote, "main")
        result = self.stops("parallel_rename")
        self.assertIn("library/two.md → library/renamed.md", explain.failure(result))
        self.assertTrue(result["saved_locally"])
        self.assertEqual(oid(self.remote, "main"), remote)
        self.assertEqual((self.a / "library/two.md").read_bytes(), note("local edit of the moved note\n"))

    def test_remote_rename_onto_a_locally_added_note_stops(self):
        self.write(self.a, "library/new.md", note("mine\n"))
        self.remote_move(("library/two.md", "library/new.md"))
        self.stops("parallel_rename")
        self.assertEqual((self.a / "library/new.md").read_bytes(), note("mine\n"))

    def test_new_note_in_a_folder_the_remote_moved_stops(self):
        self.add_shared("library/old/sub/a.md", "library/old/sub/b.md")
        # The second one is not next to a moved file, but its folder is gone as well.
        for path in ("library/old/sub/mine.md", "library/old/mine.md"):
            self.write(self.a, path, note("mine\n"))
        self.remote_move(("library/old/sub/a.md", "library/new/sub/a.md"),
                         ("library/old/sub/b.md", "library/new/sub/b.md"))
        remote = oid(self.remote, "main")
        result = self.stops("parallel_folder_move")
        self.assertIn("library/old/mine.md", explain.failure(result))
        self.assertEqual(oid(self.remote, "main"), remote)
        for path in ("library/old/sub/mine.md", "library/old/mine.md"):
            self.assertEqual((self.a / path).read_bytes(), note("mine\n"))

    def test_new_note_stays_put_when_only_some_files_left_its_folder(self):
        self.add_shared("library/project/a.md", "library/project/b.md", "library/project/c.md")
        self.write(self.a, "library/project/mine.md", note("mine\n"))
        self.remote_move(("library/project/a.md", "library/archive/a.md"),
                         ("library/project/b.md", "library/archive/b.md"))
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.g(self.remote, "show", "main:library/project/mine.md"), note("mine\n"))
        self.assertEqual(self.g(self.remote, "ls-tree", "--name-only", "main", "library/archive/"),
                         b"library/archive/a.md\nlibrary/archive/b.md\n")

    def test_generated_files_next_to_a_remote_rename_do_not_stop(self):
        self.write(self.a, "wiki/devices/new/new.md", note(OPENING, audience=["human", "agents"]))
        self.write(self.a, "wiki/home.md", note("[New](devices/new/new.md)\n", audience=["human", "agents"]))
        self.remote_move(("agents/rules/example.md", "agents/rules/moved/example.md"))
        self.assertEqual(self.sync()["status"], "synced")
        self.command_gate(self.a, "pre-commit")

    # Local moves and deletions (decided 2026-12-10): a move goes in as a move and the links follow
    # it; a deletion goes in, but never over an edit made elsewhere.

    def move(self, repo, before, after):
        """A move the way an editor makes it: the file system only, nothing staged."""
        (repo / after).parent.mkdir(parents=True, exist_ok=True)
        (repo / before).rename(repo / after)

    def remote_delete(self, path):
        self.g(self.b, "pull", "--ff-only")
        self.g(self.b, "rm", "-q", "--", path)
        self.g(self.b, "commit", "-m", "delete fixture")
        self.g(self.b, "push", "origin", "main")

    def linked_pages(self):
        """A note and an agents/ page (not a note) that both link to library/two.md."""
        self.add_shared("library/index.md")
        self.write(self.a, "library/index.md", note("[Two](two.md) and [web](https://example.invalid/two.md)\n"))
        self.write(self.a, "agents/tasks/log.md", note("- [the note](../../library/two.md)\n", audience=["agents"]))
        self.commit(self.a, ["library/index.md", "agents/tasks/log.md"])
        self.g(self.a, "push", "origin", "main")

    def test_local_move_goes_in_as_a_move_and_links_follow(self):
        self.linked_pages()
        self.move(self.a, "library/two.md", "library/sub/two.md")
        self.assertEqual(Sync(self.config).inspect()["moves"], [{"from": "library/two.md", "to": "library/sub/two.md"}])
        result = self.sync()
        self.assertEqual(result["status"], "synced")
        self.assertEqual(result["moved"], [{"from": "library/two.md", "to": "library/sub/two.md"}])
        self.assertEqual(result["relinked"], ["agents/tasks/log.md", "library/index.md"])
        self.assertEqual(self.g(self.remote, "show", "main:library/sub/two.md"), self.files["library/two.md"])
        self.assertIn(b"R100\tlibrary/two.md\tlibrary/sub/two.md",
                      self.g(self.remote, "show", "--format=", "--name-status", "-M", "main"))
        self.assertEqual(self.g(self.remote, "show", "main:library/index.md"),
                         note("[Two](sub/two.md) and [web](https://example.invalid/two.md)\n"))
        self.assertEqual(self.g(self.remote, "show", "main:agents/tasks/log.md"),
                         note("- [the note](../../library/sub/two.md)\n", audience=["agents"]))
        self.assertEqual((self.a / "agents/tasks/log.md").read_bytes(), self.g(self.remote, "show", "main:agents/tasks/log.md"))
        self.assertEqual(self.g(self.a, "status", "--porcelain", "--untracked-files=no"), b"")
        text = explain.success(result)
        self.assertIn("הועבר: library/two.md → library/sub/two.md", text)
        self.assertIn("עודכנו קישורים ב־2 קבצים", text)

    def test_tracked_symlink_to_a_page_is_not_relinked(self):
        # A knowledge repository keeps symlinks such as AGENTS.md at its root. Found on a laptop on
        # 2026-12-10: the link pass stopped on it with symlink_path.
        (self.a / "AGENTS.md").symlink_to("home.md")
        self.commit(self.a, ["AGENTS.md"])
        self.g(self.a, "push", "origin", "main")
        self.move(self.a, "library/two.md", "library/sub/two.md")
        result = self.sync()
        self.assertEqual(result["status"], "synced", result)
        self.assertEqual(result["moved"], [{"from": "library/two.md", "to": "library/sub/two.md"}])
        self.assertTrue((self.a / "AGENTS.md").is_symlink())
        self.assertEqual(self.g(self.remote, "ls-tree", "main", "AGENTS.md").split()[0], b"120000")

    def test_hebrew_names_and_obsidian_shortest_link_outside_the_notes(self):
        name = "סיכום פגישה — Example ועוד.md"
        self.add_shared("library/פרויקטים/" + name)
        page = "agents/tasks/תחזוקה/walkthrough.md"
        encoded = "../../../library/%D7%A4%D7%A8%D7%95%D7%99%D7%A7%D7%98%D7%99%D7%9D/" + quote(name)
        self.write(self.a, page, note(f"- [הסיכום]({encoded}) נשמר\n", audience=["agents"]))
        self.commit(self.a, [page])
        self.g(self.a, "push", "origin", "main")
        self.move(self.a, "library/פרויקטים/" + name, "library/פרויקטים/נושאים-שונים/" + name)
        # Obsidian updated the link in its "shortest path" form, which only Obsidian resolves.
        self.write(self.a, page, note(f"- [הסיכום]({name.replace(' ', '%20')}) נשמר\n", audience=["agents"]))
        result = self.sync()
        self.assertEqual(result["status"], "synced")
        target = "../../../library/" + quote("פרויקטים/נושאים-שונים/" + name)
        self.assertEqual(self.g(self.remote, "show", "main:" + page),
                         note(f"- [הסיכום]({target}) נשמר\n", audience=["agents"]))

    def test_other_edits_outside_the_notes_still_stop_next_to_a_move(self):
        self.linked_pages()
        self.move(self.a, "library/two.md", "library/sub/two.md")
        self.write(self.a, "agents/tasks/log.md", note("- [the note](../../library/sub/two.md)\nmore\n", audience=["agents"]))
        self.assertEqual(self.stops("protected_local_change")["path"], "agents/tasks/log.md")
        self.assertEqual(oid(self.remote, "main"), oid(self.a))

    def test_local_delete_goes_in_and_links_left_behind_are_reported(self):
        self.linked_pages()
        before = oid(self.a)
        (self.a / "library/two.md").unlink()
        result = self.sync()
        self.assertEqual(result["deleted"], ["library/two.md"])
        self.assertFalse(self.g(self.remote, "ls-tree", "--name-only", "main", "library/two.md"))
        self.assertEqual(sorted(b["path"] for b in result["broken_links"]), ["agents/tasks/log.md", "library/index.md"])
        self.assertIn("קישורים לפתק שנמחק", explain.success(result))
        self.assertNotEqual(oid(self.remote, "main"), before)

    def test_many_deletions_wait_for_confirmation_but_moves_do_not_count(self):
        paths = [f"library/batch/{i}.md" for i in range(6)]
        self.add_shared(*paths)
        for path in paths:
            self.move(self.a, path, path.replace("batch", "archive"))
        self.assertEqual(len(self.sync()["moved"]), 6)
        for path in paths:
            (self.a / path.replace("batch", "archive")).unlink()
        head = oid(self.a)
        result = self.stops("many_deletions")
        self.assertEqual((result["count"], oid(self.a), oid(self.remote, "main")), (6, head, head))
        self.assertIn("--allow-deletions", explain.failure(result))
        sync = Sync(self.config)
        sync.allow_deletions = True
        self.assertEqual(len(sync.sync(editor_paused=True)["deleted"]), 6)

    def test_local_move_and_remote_edit_meet_at_the_new_place(self):
        self.move(self.a, "library/one.md", "library/sub/one.md")
        remote = self.files["library/one.md"].replace(b"ten\n", b"ten\nremote line\n")
        self.remote_change("library/one.md", remote)
        result = self.sync()
        self.assertEqual((result["status"], result["copies"]), ("synced", []))
        self.assertEqual(self.g(self.remote, "show", "main:library/sub/one.md"), remote)
        self.assertFalse(self.g(self.remote, "ls-tree", "--name-only", "main", "library/one.md"))

    def test_local_move_with_an_edit_that_conflicts_keeps_both_at_the_new_place(self):
        local = self.files["library/one.md"].replace(b"five\n", b"FIVE here\n")
        self.move(self.a, "library/one.md", "library/sub/one.md")
        self.write(self.a, "library/sub/one.md", local)
        remote = self.files["library/one.md"].replace(b"five\n", b"FIVE there\n")
        self.remote_change("library/one.md", remote)
        result = self.sync()
        self.assertEqual(result["status"], "copies_created")
        self.assertEqual((self.a / "library/sub/one.md").read_bytes(), remote)
        self.assertTrue(result["copies"][0].startswith("library/sub/one (conflict phone-"))
        self.assertIn(b"FIVE here", (self.a / result["copies"][0]).read_bytes())
        self.assertFalse((self.a / "library/one.md").exists())

    def test_local_delete_never_wins_over_a_remote_edit(self):
        (self.a / "library/one.md").unlink()
        remote = self.remote_change("library/one.md", note("edited there\n"))
        result = self.sync()
        self.assertEqual(result["kept"], [{"path": "library/one.md", "why": "edited_remotely"}])
        self.assertEqual((self.a / "library/one.md").read_bytes(), note("edited there\n"))
        self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), note("edited there\n"))
        self.assertIn("לא נמחק, כי בינתיים נערך בשרת", explain.success(result))
        self.assertNotEqual(oid(self.remote, "main"), remote)

    def test_local_delete_of_a_note_moved_remotely_keeps_it_there(self):
        (self.a / "library/two.md").unlink()
        self.remote_move(("library/two.md", "library/sub/two.md"))
        result = self.sync()
        self.assertEqual(result["kept"], [{"path": "library/sub/two.md", "why": "moved_remotely", "from": "library/two.md"}])
        self.assertEqual((self.a / "library/sub/two.md").read_bytes(), self.files["library/two.md"])

    def test_local_move_of_a_note_deleted_remotely_keeps_it(self):
        self.move(self.a, "library/two.md", "library/sub/two.md")
        self.remote_delete("library/two.md")
        result = self.sync()
        self.assertEqual(result["kept"], [{"path": "library/sub/two.md", "why": "deleted_remotely"}])
        self.assertEqual(self.g(self.remote, "show", "main:library/sub/two.md"), self.files["library/two.md"])

    def test_moves_to_two_places_stop_until_one_is_chosen(self):
        self.move(self.a, "library/two.md", "library/here/two.md")
        self.remote_move(("library/two.md", "library/there/two.md"))
        result = self.stops("rename_conflict")
        self.assertEqual((result["here"], result["there"]), ("library/here/two.md", "library/there/two.md"))
        self.assertIn("להעביר אותו גם כאן ל־library/there/two.md", explain.failure(result))
        self.move(self.a, "library/here/two.md", "library/there/two.md")
        self.assertEqual(self.sync()["status"], "synced")

    def test_move_onto_a_file_the_remote_created_stops(self):
        self.move(self.a, "library/two.md", "library/sub/new.md")
        self.remote_change("library/sub/new.md", note("a different note\n"))
        self.assertEqual(self.stops("move_collision")["path"], "library/sub/new.md")
        self.assertTrue((self.a / "library/sub/new.md").exists())

    def test_move_committed_by_hand_next_to_a_remote_edit_of_a_linking_page(self):
        """What happened on a laptop (2026-12-10): a move and its link fix were committed by hand,
        and the agents/ page with the link changed on the remote too."""
        self.linked_pages()
        self.g(self.a, "mv", "--", "library/two.md", "library/two-moved.md")
        self.write(self.a, "agents/tasks/log.md", note("- [the note](two-moved.md)\n", audience=["agents"]))
        self.commit(self.a, ["agents/tasks/log.md"])
        self.remote_change("agents/tasks/log.md", note("- [the note](../../library/two.md)\n- remote line\n",
                                                       audience=["agents"]))
        result = self.sync()
        self.assertEqual(result["status"], "synced")
        self.assertEqual(self.g(self.remote, "show", "main:agents/tasks/log.md"),
                         note("- [the note](../../library/two-moved.md)\n- remote line\n", audience=["agents"]))
        self.assertEqual(self.g(self.remote, "show", "main:library/index.md"),
                         note("[Two](two-moved.md) and [web](https://example.invalid/two.md)\n"))

    def test_invalid_metadata_does_not_stage_or_commit(self):
        self.write(self.a, "library/one.md", b"missing metadata\n")
        index = Sync(self.config).index_bytes()
        self.stops("validation_failed")
        self.assertEqual(Sync(self.config).index_bytes(), index)
        self.assertEqual(oid(self.a), self.initial)

    def break_base(self, path="agents/rules/example.md", content=b"no header\n"):
        """A file that this device did not touch, already broken in the history both sides share."""
        self.write(self.a, path, content)
        self.commit(self.a, [path])
        self.g(self.a, "push", "origin", "main")
        self.initial = oid(self.a)

    def test_own_invalid_note_is_described_and_nothing_is_saved(self):
        # A header that is there but incomplete: a template would add a second one, so it is described.
        self.write(self.a, "library/רשימה חדשה.md", b"---\ntags: [x]\n---\nbody\n")
        result = self.stops("validation_failed")
        self.assertEqual([(p["code"], p["path"], p["mine"]) for p in result["problems"]],
                         [("missing_header", "library/רשימה חדשה.md", True)])
        self.assertFalse(result["saved_locally"])
        self.assertNotIn("headers", result)
        self.assertEqual((self.a / "library/רשימה חדשה.md").read_bytes(), b"---\ntags: [x]\n---\nbody\n")
        self.assertEqual(oid(self.a), self.initial)
        text = explain.failure(result)
        for part in ["קובץ אחד לא עבר בדיקה", "פתק שלך", 'title: "רשימה חדשה"', "audience: [human]", "לא נדחף כלום"]:
            self.assertIn(part, text)

    def test_note_without_a_header_gets_the_template_and_waits_for_a_title(self):
        """Decided 2026-12-10: the header is added for the person, who only fills in the title."""
        name = "library/רשימה חדשה.md"
        self.write(self.a, name, b"no header\n")
        (self.a / name).chmod(0o644)
        result = self.stops("validation_failed")
        self.assertEqual([(p["code"], p["path"], p["mine"], p["header_added"]) for p in result["problems"]],
                         [("missing_title", name, True, True)])
        self.assertEqual(result["headers"], [{"path": name, "title": ""}])
        self.assertEqual((self.a / name).read_bytes(), b'---\ntitle: ""\naudience: [human]\n---\nno header\n')
        self.assertEqual((self.a / name).stat().st_mode & 0o777, 0o644)
        self.assertEqual(oid(self.a), self.initial)
        text = explain.failure(result)
        for part in ["הוספתי בראשו תבנית כותרת", "נשאר למלא בה את title", "לא נדחף כלום"]:
            self.assertIn(part, text)
        self.assertNotIn("להדביק", text)
        self.write(self.a, name, (self.a / name).read_bytes().replace(b'title: ""', "title: רשימה".encode()))
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.g(self.remote, "show", "main:" + name),
                         "---\ntitle: רשימה\naudience: [human]\n---\nno header\n".encode())

    def test_note_with_a_heading_gets_it_as_its_title_and_goes_out(self):
        name = "library/מכתב.md"
        body = "# המכתב השני\r\nגוף\r\n".encode()
        self.write(self.a, name, body)
        result = self.sync()
        self.assertEqual(result["status"], "synced")
        self.assertEqual(result["headers"], [{"path": name, "title": "המכתב השני"}])
        expected = '---\r\ntitle: "המכתב השני"\r\naudience: [human]\r\n---\r\n'.encode() + body
        self.assertEqual(self.g(self.remote, "show", "main:" + name), expected)
        self.assertEqual((self.a / name).read_bytes(), expected)
        self.assertEqual(self.g(self.a, "status", "--porcelain"), b"")
        self.assertIn("נוספה כותרת: library/מכתב.md (title: המכתב השני)", explain.success(result))

    def test_note_edited_while_its_template_is_added_keeps_the_edit(self):
        name = "library/רשימה חדשה.md"
        self.write(self.a, name, b"no header\n")
        test = self

        class Editing(Sync):
            def run_validator(self, path, command, *args, **kwargs):
                found = super().run_validator(path, command, *args, **kwargs)
                test.write(test.a, name, b"no header, and a line typed meanwhile\n")
                return found

        self.assertNotIn("headers", self.stops("validation_failed", cls=Editing))
        self.assertEqual((self.a / name).read_bytes(), b"no header, and a line typed meanwhile\n")

    def test_old_problem_fixed_on_remote_does_not_block_local_notes(self):
        """The base is broken and the fix is on the remote: it must be possible to reach it."""
        self.break_base()
        self.g(self.b, "pull", "--ff-only")
        fixed = self.remote_change("agents/rules/example.md", note("fixed\n", audience=["agents"]))
        self.write(self.a, "library/one.md", note("my edit\n"))
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), note("my edit\n"))
        self.assertIn(fixed, self.g(self.remote, "log", "--format=%H", "main").decode())
        self.command_gate(self.a, "pre-commit")

    def test_old_problem_in_an_indexed_wiki_page_does_not_block_either(self):
        """Here the index build fails before the content check does."""
        page = note(OPENING, audience=["human", "agents"])
        self.write(self.a, "wiki/devices/new/new.md", page)
        self.write(self.a, "wiki/home.md", note("[New](devices/new/new.md)\n", audience=["human", "agents"]))
        self.assertEqual(self.sync()["status"], "synced")
        self.break_base("wiki/devices/new/new.md", page.replace(b"- agents\n", b""))
        self.remote_change("wiki/devices/new/new.md", page)
        self.write(self.a, "library/one.md", note("my edit\n"))
        self.assertEqual(self.sync()["status"], "synced")

    def test_old_problem_not_fixed_yet_keeps_the_note_locally_and_blocks_the_push(self):
        self.break_base()
        self.write(self.a, "library/one.md", note("my edit\n"))
        os.environ["KNOWLEDGE_DEFER_UNCHANGED"] = "1"    # inherited by accident; must not reach the push
        self.addCleanup(os.environ.pop, "KNOWLEDGE_DEFER_UNCHANGED", None)
        result = self.stops("validation_failed")
        self.assertEqual([(p["path"], p["mine"]) for p in result["problems"]], [("agents/rules/example.md", False)])
        self.assertTrue(result["saved_locally"])
        self.assertEqual(oid(self.remote, "main"), self.initial)
        self.assertEqual(self.g(self.a, "show", "HEAD:library/one.md"), note("my edit\n"))
        text = explain.failure(result)
        for part in ["לא מהשינויים שלך", "נשמרו במכשיר הזה", "אין לך מה לתקן"]:
            self.assertIn(part, text)
        # Once it is fixed on the remote, the same note goes out.
        self.g(self.b, "pull", "--ff-only")
        self.remote_change("agents/rules/example.md", note("fixed\n", audience=["agents"]))
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), note("my edit\n"))

    def test_generated_file_missing_from_the_base_is_added(self):
        self.break_base()
        self.break_base("agents/rules/machines/testbox/rules/one.md",
                        note("rule\n", audience=["agents"], scope=["machine:testbox"]))
        self.remote_change("agents/rules/example.md", note("fixed\n", audience=["agents"]))
        self.write(self.a, "library/one.md", note("my edit\n"))
        self.assertEqual(self.sync()["status"], "synced")
        self.assertIn(b"generated: true", self.g(self.remote, "show", "main:agents/rules/machines/testbox/AGENTS.md"))
        self.command_gate(self.a, "pre-commit")

    def test_own_problem_blocks_even_next_to_an_old_one(self):
        self.break_base()
        self.write(self.a, "library/one.md", b"mine is broken too\n")
        result = self.stops("validation_failed")
        self.assertEqual({p["path"]: p["mine"] for p in result["problems"]},
                         {"agents/rules/example.md": False, "library/one.md": True})
        self.assertEqual(oid(self.a), self.initial)

    def test_old_problem_passes_the_repository_hook_too(self):
        self.break_base()
        self.remote_change("agents/rules/example.md", note("fixed\n", audience=["agents"]))
        hook = self.base / "phone-hooks/pre-commit"
        hook.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(VALIDATOR))} '
                        'pre-commit --root "$(git rev-parse --show-toplevel)"\n')
        hook.chmod(0o700)
        self.write(self.a, "library/one.md", note("my edit\n"))
        self.assertEqual(self.sync()["status"], "synced")

    def test_validator_that_describes_nothing_has_its_output_shown(self):
        old = self.base / "old_validator.py"
        old.write_text("import sys\nif sys.argv[1] == 'pre-commit':\n    sys.exit('plain text complaint {x}')\n")
        self.config = dataclasses.replace(self.config, validator=str(old))
        self.write(self.a, "library/one.md", note("edit\n"))
        result = self.stops("validation_failed")
        self.assertEqual(result["problems"], [])
        self.assertIn("plain text complaint {x}", explain.failure(result))

    def test_cli_explains_to_a_person_and_keeps_json_for_scripts(self):
        self.write(self.a, "library/one.md", b"---\ntags: [x]\n---\nno title\n")
        cfg = self.base / "profile.json"
        cfg.write_text(json.dumps({k: (str(v) if isinstance(v, Path) else v)
                                   for k, v in dataclasses.asdict(self.config).items()}))
        command = [sys.executable, str(SCRIPT), "sync", "--config", str(cfg), "--editor-paused"]
        run = subprocess.run(command, capture_output=True, text=True, timeout=120)
        self.assertEqual(run.returncode, 2)
        self.assertEqual(json.loads(run.stdout)["reason"], "validation_failed")
        self.assertIn("[missing_header]  library/one.md", run.stderr)
        # At a terminal only the explanation is shown.
        outer, inner = os.openpty()
        run = subprocess.run(command, stdout=inner, stderr=inner, timeout=120)
        os.close(inner)
        shown = b""
        try:
            while chunk := os.read(outer, 65536):
                shown += chunk
        except OSError:
            pass                      # Linux reports the closed terminal as EIO
        os.close(outer)
        self.assertEqual(run.returncode, 2)
        self.assertIn("[missing_header]  library/one.md", shown.decode())
        self.assertNotIn('"status"', shown.decode())

    def test_new_note_index_and_generated_outputs(self):
        self.write(self.a, "wiki/devices/new/new.md", note(OPENING + "entity\n", audience=["human", "agents"]))
        self.write(self.a, "wiki/home.md", note("[New](devices/new/new.md)\n", audience=["human", "agents"]))
        self.assertEqual(self.sync()["status"], "synced")
        self.command_gate(self.a, "pre-commit")
        changed = self.g(self.a, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").decode().splitlines()
        self.assertEqual(set(changed), {"wiki/devices/new/new.md", "wiki/home.md", "agents/infra/generated/wiki-entities.md"})

    def test_extra_root_note_requires_explicit_selection(self):
        self.write(self.a, "-root.md", note("explicit\n"))
        self.stops("protected_local_change")
        self.config = dataclasses.replace(self.config, extra_notes=("-root.md",))
        self.assertEqual(self.sync()["status"], "synced")

    def test_second_sync_cannot_take_live_lock(self):
        first = Sync(self.config)
        with first.lock():
            self.stops("sync_already_running")

    def test_remote_dirty_settings_collision_preserved(self):
        self.write(self.a, ".obsidian/app.json", b'{"local":true}\n')
        self.remote_change(".obsidian/app.json", b'{"remote":true}\n')
        self.stops("git_failed")
        self.assertEqual((self.a / ".obsidian/app.json").read_bytes(), b'{"local":true}\n')
        self.assertEqual(oid(self.a), self.initial)

    def test_push_rejection_retains_local_commit(self):
        hook = self.remote / "hooks/pre-receive"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o700)
        self.write(self.a, "library/one.md", note("pending push\n"))
        self.stops("push_not_accepted")
        self.assertNotEqual(oid(self.a), self.initial)
        self.assertEqual(oid(self.remote, "main"), self.initial)
        hook.unlink()
        self.assertEqual(self.sync()["status"], "synced")

    def test_ignored_local_file_is_not_overwritten_by_incoming_file(self):
        path = "library/incoming.md"
        exclude = self.a / ".git/info/exclude"
        with exclude.open("a") as stream:
            stream.write("\n/" + path + "\n")
        private = note("private ignored draft\n")
        self.write(self.a, path, private)
        self.assertEqual(self.g(self.a, "status", "--porcelain"), b"")
        remote = self.remote_change(path, note("new remote note\n"))
        self.stops("git_failed")
        self.assertEqual((self.a / path).read_bytes(), private)
        self.assertEqual(oid(self.a), self.initial)
        self.assertEqual(oid(self.remote, "main"), remote)
        self.assertEqual(self.g(self.a, "diff", "--cached", "--name-only"), b"")

    def test_interruption_at_each_transaction_boundary(self):
        for boundary in ("prepared", "before_stage", "local_committed", "fetched", "candidate_ready",
                         "before_apply", "applied", "before_push", "pushed"):
            with self.subTest(boundary=boundary):
                content = note("interrupted at " + boundary + "\n")
                self.write(self.a, "library/one.md", content)
                class Interrupted(Sync):
                    def checkpoint(self, phase, **values):
                        super().checkpoint(phase, **values)
                        if phase == boundary:
                            raise KeyboardInterrupt
                with self.assertRaises(KeyboardInterrupt):
                    self.sync(Interrupted)
                self.assertEqual((self.a / "library/one.md").read_bytes(), content)
                self.assertEqual(self.sync()["status"], "synced")
                self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), content)

    def test_cli_sigterm_during_push_kills_owned_child_and_resumes(self):
        profile = self.base / "profile.json"
        profile.write_text(json.dumps(dataclasses.asdict(self.config), default=str))
        marker = self.base / "hook.pid"
        hook = self.base / "phone-hooks/pre-push"
        hook.write_text("#!/bin/sh\nprintf '%s\\n' \"$$\" > " + shlex.quote(str(marker)) + "\nsleep 30\n")
        hook.chmod(0o700)
        self.write(self.a, "library/one.md", note("process interruption\n"))
        process = subprocess.Popen([sys.executable, str(SCRIPT), "sync", "--config", str(profile), "--editor-paused"],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.monotonic() + 10
            while not marker.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(marker.exists())
            child = int(marker.read_text())
            process.send_signal(signal.SIGTERM)
            stdout, stderr = process.communicate(timeout=5)
            self.assertEqual(process.returncode, 130, stderr.decode())
            self.assertEqual(json.loads(stdout)["status"], "interrupted")
            proc = Path(f"/proc/{child}/stat")
            if proc.exists():
                self.assertEqual(proc.read_text().split(") ", 1)[1].split()[0], "Z")
            self.assertEqual(oid(self.remote, "main"), self.initial)
        finally:
            if process.poll() is None:
                process.send_signal(signal.SIGTERM)
                process.communicate(timeout=5)
        hook.unlink()
        self.assertEqual(self.sync()["status"], "synced")

    def test_edit_after_push_is_reported_pending(self):
        fixture = self
        self.write(self.a, "library/one.md", note("pushed\n"))
        class Writer(Sync):
            def checkpoint(self, phase, **values):
                super().checkpoint(phase, **values)
                if phase == "pushed":
                    fixture.write(fixture.a, "library/one.md", note("not yet pushed\n"))
        self.assertEqual(self.sync(Writer)["status"], "local_changes_pending")
        self.assertEqual((self.a / "library/one.md").read_bytes(), note("not yet pushed\n"))
        self.assertEqual(self.g(self.remote, "show", "main:library/one.md"), note("pushed\n"))

    def test_private_worktrees_materialize_rule_symlinks_for_android(self):
        source = "agents/rules/machines/fixture/rules/01.md"
        alias = "agents/rules/machines/fixture/rules/02.md"
        incoming_alias = "agents/rules/machines/fixture/rules/03.md"
        output = "agents/rules/machines/fixture/AGENTS.md"
        self.write(self.a, source, note("fixture rule\n", audience=["agents"], scope=["machine:fixture"]))
        (self.a / alias).symlink_to("01.md")
        result = execute([sys.executable, str(VALIDATOR), "build-agents", "--root", str(self.a), "--machine", "fixture"])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.commit(self.a, [source, alias, output])
        self.g(self.a, "push", "origin", "main")
        self.g(self.b, "pull", "--ff-only")
        self.g(self.a, "config", "core.symlinks", "false")
        (self.a / alias).unlink()
        (self.a / alias).write_text("01.md")
        self.assertEqual(self.g(self.a, "status", "--porcelain"), b"")
        (self.b / incoming_alias).symlink_to("01.md")
        self.commit(self.b, [incoming_alias])
        self.g(self.b, "push", "origin", "main")
        self.write(self.a, "library/one.md", note("local Android edit\n"))
        self.assertEqual(self.sync()["status"], "synced")
        self.assertEqual(self.g(self.a, "config", "core.symlinks").strip(), b"false")
        for name in (alias, incoming_alias):
            self.assertFalse((self.a / name).is_symlink())
            self.assertEqual((self.a / name).read_text(), "01.md")
        self.assertEqual(self.g(self.a, "status", "--porcelain"), b"")
        self.command_gate(self.a, "pre-commit")

    def test_generated_entity_and_machine_conflicts_are_rebuilt(self):
        source = "agents/rules/machines/fixture/rules/01.md"
        output = "agents/rules/machines/fixture/AGENTS.md"
        self.write(self.a, source, note("fixture instruction\n", audience=["agents"], scope=["machine:fixture"]))
        result = execute([sys.executable, str(VALIDATOR), "build-agents", "--root", str(self.a), "--machine", "fixture"])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.commit(self.a, [source, output])
        self.g(self.a, "push", "origin", "main")
        self.g(self.b, "pull", "--ff-only")
        self.write(self.b, "wiki/devices/right/right.md", note(OPENING + "remote entity\n", audience=["human", "agents"], navigation_exclude="fixture"))
        remote_config = dataclasses.replace(self.config, repo=self.b, device="computer")
        self.assertEqual(Sync(remote_config).sync(True)["status"], "synced")
        self.write(self.a, "wiki/devices/left/left.md", note(OPENING + "local entity\n", audience=["human", "agents"], navigation_exclude="fixture"))
        result = self.sync()
        self.assertEqual(result["status"], "synced")
        self.assertEqual(result["copies"], [])
        for name in ("agents/infra/generated/wiki-entities.md", output):
            content = (self.a / name).read_text()
            self.assertIn("left", content)
            self.assertIn("right", content)
            self.assertNotIn("<<<<<<<", content)
        self.command_gate(self.a, "pre-commit")


if __name__ == "__main__":
    unittest.main()
