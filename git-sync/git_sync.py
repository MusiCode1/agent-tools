#!/usr/bin/env python3
"""Explicit Git synchronization for a working tree, in one of three modes.

notes   commit the local notes of an exclusively owned, paused editor tree,
        merge in a private worktree with recoverable conflict copies, push.
mirror  keep a read-only mirror of the remote branch: never commit; update
        with a fast-forward only, and report (do not touch) any local change.
append  move a pending append-only log from outside the repository into a
        tracked file through a private worktree, commit and push; the local
        working tree is never touched.

The JSON profile lives outside the repository. Read-only commands never fetch,
refresh the index, create locks, or install dependencies. Recovery refs and the
private journal are intentionally retained; this tool has no pruning command.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import stat
import subprocess
import sys
import time
import uuid

import yaml

import explain
from links import Tree, relink_bytes


# notes mode: the knowledge repository's own validator and layout contract.
DEFAULT_VALIDATOR = "agents/infra/scripts/knowledge_tools.py"
CONTRACT = "agents/infra/config/knowledge-layout.json"
# The validator writes the problems it found to this file, as a JSON list, and with DEFER=1 it only
# warns about files that did not change. A validator that does not know them simply ignores them.
PROBLEMS_ENV = "KNOWLEDGE_PROBLEMS_FILE"
DEFER_ENV = "KNOWLEDGE_DEFER_UNCHANGED"
MODES = ("notes", "mirror", "append")
OPERATIONS = ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD",
              "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG", "index.lock")
FRONTMATTER = re.compile(rb"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", re.S)
PROTECTED_NAMES = {"AGENTS.md", "CLAUDE.md", "GEMINI.md"}
# More notes than this deleted at once (moves do not count) is more likely a lost folder or a broken
# mount than a decision; it waits for --allow-deletions. Decided 2026-12-10.
MAX_DELETIONS = 5


class Stop(Exception):
    def __init__(self, reason, *, status="needs_attention", **details):
        self.result = {"status": status, "reason": reason, **details}
        super().__init__(reason)


def execute(argv, *, cwd=None, data=None, timeout=45, extra_env=None):
    # Do not inherit a caller's alternate index, worktree or command-scope Git
    # configuration. Authentication helpers still receive their normal tokens.
    # A caller's DEFER must not weaken the full check before a push.
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("GIT_") and k not in {PROBLEMS_ENV, DEFER_ENV}}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", LC_ALL="C.UTF-8", **(extra_env or {}))
    process = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               start_new_session=True)
    try:
        out, err = process.communicate(data, timeout=timeout)
    except BaseException as exc:
        # Only the process group created by this invocation is ours to kill.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.communicate()
        if isinstance(exc, subprocess.TimeoutExpired):
            raise Stop("command_timeout", command=Path(argv[0]).name) from exc
        raise
    return subprocess.CompletedProcess(argv, process.returncode, out, err)


def git(root, *args, check=True, data=None, timeout=45, native_symlinks=False, extra_env=None):
    options = ["-c", "core.symlinks=true"] if native_symlinks else []
    result = execute(["git", "--literal-pathspecs", *options, "-C", str(root), *args],
                     data=data, timeout=timeout, extra_env=extra_env)
    if check and result.returncode:
        # Raw stderr may contain remote credentials or user content.
        raise Stop("git_failed", command=args[0], returncode=result.returncode)
    return result.stdout if check else result


def oid(root, ref="HEAD"):
    return git(root, "rev-parse", "--verify", ref).decode().strip()


def relative_path(value):
    if not isinstance(value, str) or not value or "\0" in value:
        raise Stop("invalid_path")
    p = PurePosixPath(value)
    if p.is_absolute() or str(p) != value or any(x in {".", ".."} for x in p.parts):
        raise Stop("invalid_path", path=value)
    return p


def safe_file(root, name):
    p = root / relative_path(name)
    for parent in [p, *p.parents]:
        if parent == root:
            return p
        if parent.is_symlink():
            raise Stop("symlink_path", path=name)
    raise Stop("path_outside_repository", path=name)


def atomic_write(path, data, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        with temporary.open("xb") as stream:
            os.chmod(temporary, mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        temporary.unlink(missing_ok=True)


def names(raw):
    return [x.decode("utf-8") for x in raw.split(b"\0") if x]


def rewrite(path, data):
    """Replace a file in the person's working tree, keeping its permissions."""
    atomic_write(path, data, path.stat().st_mode & 0o777 if path.is_file() else 0o644)


def with_header(data, template):
    """`data` with the validator's `template` at its top, in the file's own line endings, after a
    byte-order mark. None when the file already starts a header: a second one would only break it."""
    bom = b"\xef\xbb\xbf" if data.startswith(b"\xef\xbb\xbf") else b""
    body = data[len(bom):]
    if body.lstrip().startswith(b"---"):
        return None
    head = template.encode("utf-8")
    head += b"" if head.endswith(b"\n") else b"\n"
    if body.split(b"\n", 1)[0].endswith(b"\r"):
        head = head.replace(b"\n", b"\r\n")
    return bom + head + body


def header_title(data):
    match = FRONTMATTER.match(data.removeprefix(b"\xef\xbb\xbf"))
    meta = yaml.safe_load(match.group(1)) if match else None
    return str(meta.get("title") or "") if isinstance(meta, dict) else ""


def tree(root, ref):
    result = {}
    for item in git(root, "ls-tree", "-r", "-z", ref).split(b"\0"):
        if item:
            info, name = item.split(b"\t", 1)
            mode, kind, blob = info.decode().split()
            result[name.decode()] = (mode, kind, blob)
    return result


def subsequence(original, changed):
    """Byte-line preservation, including ordering, multiplicity and line endings."""
    remaining = iter(changed.splitlines(keepends=True))
    return all(any(line == candidate for candidate in remaining)
               for line in original.splitlines(keepends=True))


def generated_path(name):
    return (name in {"agents/infra/generated/wiki-entities.md", "agents/procedures/INDEX.md",
                     "agents/infra/generated/entity-workflows.md"}
            or re.fullmatch(r"agents/rules/machines/[^/]+/AGENTS\.md", name) is not None)


@dataclass
class Config:
    repo: Path
    remote: str
    remote_url: str
    branch: str
    device: str
    state_dir: Path
    commit_message: str
    merge_message: str = ""
    mode: str = "notes"
    validator: str = DEFAULT_VALIDATOR
    pending: str = ""
    target: str = ""
    json_lines: bool = False
    note_roots: tuple = ("library", "wiki")
    extra_notes: tuple = ()
    exclusive_worktree: bool = False
    quiet_seconds: float = 3
    command_timeout: int = 45
    max_attempts: int = 3

    @classmethod
    def load(cls, path):
        values = json.loads(path.read_text())
        for key in ("repo", "state_dir"):
            values[key] = Path(values[key]).expanduser().resolve()
        if values.get("pending"):
            values["pending"] = str(Path(values["pending"]).expanduser().resolve())
        return cls(**values)

    def validator_path(self):
        p = Path(self.validator).expanduser()
        return p if p.is_absolute() else self.repo / relative_path(self.validator)

    def allowed(self, name):
        p = relative_path(name)
        if p.suffix.lower() != ".md" or p.name in PROTECTED_NAMES:
            return False
        if any(x.startswith(".") for x in p.parts):
            return False
        return (any(name.startswith(root + "/") for root in self.note_roots)
                or (len(p.parts) == 1 and name in self.extra_notes))

    def validate(self):
        for value in (self.remote, self.device):
            if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,31}", value):
                raise Stop("invalid_identifier")
        if not isinstance(self.remote_url, str) or not self.remote_url:
            raise Stop("missing_remote_identity")
        if not isinstance(self.branch, str) or self.branch.startswith("-"):
            raise Stop("invalid_branch")
        if not 1 <= self.max_attempts <= 5 or not 1 <= self.command_timeout <= 120:
            raise Stop("invalid_limits")
        if not 0 <= self.quiet_seconds <= 300:
            raise Stop("invalid_quiet_window")
        if self.mode not in MODES:
            raise Stop("invalid_mode", mode=self.mode)
        if not self.commit_message.strip() and self.mode != "mirror":
            raise Stop("missing_commit_message")
        if self.state_dir.is_relative_to(self.repo):
            raise Stop("state_must_be_outside_worktree")
        if self.mode == "append":
            if not self.pending or Path(self.pending).is_relative_to(self.repo):
                raise Stop("pending_must_be_outside_worktree")
            relative_path(self.target)
            return
        if self.mode == "mirror":
            return
        for root in self.note_roots:
            if relative_path(root).parts[0] not in {"library", "wiki"}:
                raise Stop("protected_root", path=root)
        for name in self.extra_notes:
            if len(relative_path(name).parts) != 1 or not self.allowed(name):
                raise Stop("invalid_extra_note", path=name)
        if not self.merge_message.strip():
            raise Stop("missing_commit_message")


class Sync:
    def __init__(self, config):
        self.c = config
        config.validate()
        self.validator = config.validator_path()
        self.root = config.repo
        self.run_dir = None
        self.record = {}
        self.copies = set()
        self.mine = set()             # paths changed on this device, to tell whose a content problem is
        self.deferred = set()
        self.progress = None          # a text stream for human progress lines (stderr), or None
        self.started = time.monotonic()
        self.allow_deletions = False  # --allow-deletions: more than MAX_DELETIONS at once is intended
        # What this run did with local moves and deletions, for the result.
        self.moved, self.deleted, self.kept, self.relinked, self.broken = {}, [], [], set(), []
        self.headers = []             # notes of yours that got the validator's header template

    def say(self, message):
        if self.progress is not None:
            print(f"[{time.monotonic() - self.started:5.1f}s] {message}", file=self.progress, flush=True)

    def g(self, *args, **kwargs):
        return git(self.root, *args, timeout=self.c.command_timeout, **kwargs)

    def private_git(self, path, *args, **kwargs):
        return git(path, *args, timeout=self.c.command_timeout, native_symlinks=True, **kwargs)

    def identity(self):
        if Path(self.g("rev-parse", "--show-toplevel").decode().strip()).resolve() != self.root:
            raise Stop("not_repository_root")
        self.g("check-ref-format", "refs/heads/" + self.c.branch)
        branch = self.g("symbolic-ref", "-q", "HEAD").decode().strip()
        if branch != "refs/heads/" + self.c.branch:
            raise Stop("wrong_branch", branch=branch)
        for options in ((), ("--push",)):
            urls = self.g("remote", "get-url", *options, "--all", self.c.remote).decode().splitlines()
            if urls != [self.c.remote_url]:
                raise Stop("remote_identity_changed")
        # Without a committer identity, the commit fails in the middle of sync with a bare
        # git_failed/128; check it here so status and plan already say what is missing.
        if self.g("var", "GIT_COMMITTER_IDENT", check=False).returncode:
            raise Stop("missing_git_identity", fix="git config user.name … && git config user.email …")
        if self.g("config", "--bool", "core.sparseCheckout", check=False).stdout.strip() == b"true":
            raise Stop("sparse_checkout_unsupported")
        if self.c.mode == "notes" and (not safe_file(self.root, CONTRACT).is_file()
                                       or not self.validator.is_file()):
            raise Stop("knowledge_contract_missing")
        common = Path(self.g("rev-parse", "--path-format=absolute", "--git-common-dir").decode().strip())
        if self.c.state_dir.is_relative_to(common.resolve()):
            raise Stop("state_must_be_outside_gitdir")

    def idle(self):
        self.identity()
        for name in OPERATIONS:
            path = Path(self.g("rev-parse", "--path-format=absolute", "--git-path", name).decode().strip())
            if path.exists():
                raise Stop("git_operation_in_progress", operation=name)
        if self.g("diff", "--cached", "--name-only", "-z"):
            raise Stop("staged_changes")

    def inspect(self):
        self.idle()
        selected, deleted, linked, settings = [], [], [], []
        entries = tree(self.root, "HEAD")
        for item in self.g("status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=all").split(b"\0"):
            if not item:
                continue
            code, name = item[:2].decode(), item[3:].decode()
            if name.startswith(".obsidian/"):
                settings.append(name)
                continue
            note = self.c.allowed(name)
            if code == " D" and note and entries.get(name, ("",))[0] == "100644":
                # A deleted note; if a new note has its content, Git pairs the two as a move.
                deleted.append(name)
                continue
            if code == " M" and not note and name.endswith(".md"):
                # Allowed only as the link updates of a local move: local_commit() checks that.
                linked.append(name)
                continue
            if code not in {" M", "??"}:
                raise Stop("unsupported_local_change", path=name, change=code)
            if not note:
                raise Stop("protected_local_change", path=name)
            path = safe_file(self.root, name)
            if not path.is_file() or (name in entries and entries[name][0] != "100644"):
                raise Stop("unsupported_file_type", path=name)
            if path.stat().st_mode & 0o111:
                raise Stop("executable_note", path=name)
            selected.append(name)
        if linked and not deleted:
            raise Stop("protected_local_change", path=linked[0])
        # For the read-only plan: moves that kept the content as it was. A sync also pairs a moved
        # note that was edited on the way, by similarity.
        moves, blobs = [], {entries[name][2]: name for name in deleted}
        for name in selected:
            if deleted and name not in entries:
                blob = self.g("hash-object", "--", name).decode().strip()
                if blob in blobs:
                    moves.append({"from": blobs.pop(blob), "to": name})
        return {"status": "ready", "head": oid(self.root), "files": sorted(selected), "deleted": sorted(deleted),
                "moves": moves, "link_updates": sorted(linked), "device_settings": sorted(settings),
                "network_checked": False}

    def fingerprint(self):
        # Ignored caches and external symlink targets are never traversed.
        paths = names(self.g("ls-files", "--cached", "--others", "--exclude-standard", "-z"))
        result = {}
        for name in sorted(set(paths)):
            path = self.root / relative_path(name)
            try:
                mode = path.lstat().st_mode
            except FileNotFoundError:
                result[name] = ["missing"]
                continue
            if stat.S_ISLNK(mode):
                result[name] = ["link", os.readlink(path)]
            elif stat.S_ISREG(mode):
                data = safe_file(self.root, name).read_bytes()
                result[name] = ["file", mode & 0o111, hashlib.sha256(data).hexdigest()]
            else:
                raise Stop("unsupported_file_type", path=name)
        return result

    def index_bytes(self):
        path = Path(self.g("rev-parse", "--path-format=absolute", "--git-path", "index").decode().strip())
        return path.read_bytes()

    def guard(self, head, files, index=None):
        self.identity()
        if oid(self.root) != head or self.fingerprint() != files:
            raise Stop("worktree_changed")
        if index is not None and self.index_bytes() != index:
            raise Stop("index_changed")

    def checkpoint(self, phase, **values):
        self.record.update(phase=phase, **values)
        atomic_write(self.run_dir / "journal.json",
                     json.dumps(self.record, ensure_ascii=True, indent=2).encode() + b"\n")

    def save_ref(self, label, value):
        ref = self.record["ref_prefix"] + "/" + label
        self.g("update-ref", ref, value, "0" * len(value))
        return ref

    def push(self, commit):
        """Push by ref name: some remote helpers (go-git based ones) refuse a bare commit id as the source."""
        ref = self.save_ref("push", commit)
        try:
            return self.g("push", "--porcelain", self.c.remote, f"{ref}:refs/heads/{self.c.branch}", check=False)
        finally:
            self.g("update-ref", "-d", ref, commit)

    @contextmanager
    def lock(self):
        key = hashlib.sha256(str(self.root).encode()).hexdigest()[:24]
        state = self.c.state_dir / key
        state.mkdir(parents=True, exist_ok=True, mode=0o700)
        if state.is_symlink() or state.stat().st_uid != os.getuid() or state.stat().st_mode & 0o077:
            raise Stop("insecure_state_directory")
        fd = os.open(state / "lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise Stop("sync_already_running", status="busy") from exc
            run = uuid.uuid4().hex
            self.run_dir = state / run
            self.run_dir.mkdir(mode=0o700)
            self.record = {"repo": str(self.root), "run": run,
                           "ref_prefix": "refs/knowledge-sync/" + run}
            yield
        finally:
            os.close(fd)

    def worktree(self, label, head):
        path = self.run_dir / label
        # The private filesystem supports links even when Android's shared
        # editor tree requires core.symlinks=false. Do not change common config.
        self.g("worktree", "add", "--detach", str(path), head, native_symlinks=True)
        self.checkpoint("worktree_created", worktree=str(path))
        return path

    def run_validator(self, path, command, *args, defer=False):
        """Run the repository's validator; return its result and the problems it described.

        defer: a problem in a file that did not change here only warns. The fix may already be on the
        remote, and stopping before the fetch would keep it from ever arriving. The merged result is
        always checked in full before it is applied and pushed.
        """
        report = self.run_dir / "problems.json"
        report.unlink(missing_ok=True)
        result = execute([sys.executable, str(self.validator), command, "--root", str(path), *args],
                         timeout=self.c.command_timeout,
                         extra_env={PROBLEMS_ENV: str(report), **({DEFER_ENV: "1"} if defer else {})})
        try:
            found = [dict(x) for x in json.loads(report.read_text(encoding="utf-8"))]
        except (OSError, ValueError, TypeError):
            found = []                # no problems, or a validator that does not describe them
        problems = []
        for problem in found:
            name = problem.get("path") or ""
            problems.append({**{k: str(problem.get(k) or "") for k in ("code", "path", "message", "fix", "template")},
                             "mine": name in self.mine if name else None})
        if result.returncode == 0:
            for name in sorted({p["path"] for p in problems} - self.deferred):
                self.deferred.add(name)
                self.say(f"בעיה בקובץ שלא שינית, אולי כבר תוקנה בשרת: {name}")
        return result, problems

    def rejected(self, reason, result, problems, evidence, **details):
        output = result.stdout + result.stderr
        atomic_write(self.run_dir / evidence, output)
        if not problems:              # nothing structured to explain: show what the validator said
            details["output"] = output.decode("utf-8", "replace").strip()[-2000:]
        return Stop(reason, problems=problems, evidence=str(self.run_dir / evidence), **details)

    def validate(self, path, command="pre-commit", defer=False):
        result, problems = self.run_validator(path, command, defer=defer)
        if result.returncode:
            raise self.rejected("validation_failed", result, problems, "validation-error.txt", command=command)

    def validate_notes(self, scratch, selected):
        """The check of the local commit. A note of yours with no header at all gets the template the
        validator offers at its top: audience by its folder, title from its first heading or empty.
        With a title the sync goes on; with an empty one it stops, and the template is in your working
        tree, ready to fill in. Decided 2026-12-10."""
        result, problems = self.run_validator(scratch, "pre-commit", defer=True)
        if not result.returncode:
            return
        added = {}
        for problem in problems:
            name = problem["path"]
            if problem.get("template") and name in selected and name not in added:
                before = safe_file(scratch, name).read_bytes()
                after = with_header(before, problem["template"])
                if after is not None:
                    atomic_write(safe_file(scratch, name), after)
                    added[name] = (before, after)
        if added:
            self.stage(scratch, set(added))
            result, problems = self.run_validator(scratch, "pre-commit", defer=True)
            self.headers = [{"path": name, "title": header_title(after)} for name, (_, after) in sorted(added.items())]
        if not result.returncode:
            return                    # the working tree gets the notes with their headers with the rest
        written = []
        for name, (before, after) in sorted(added.items()):
            target = safe_file(self.root, name)
            if target.is_file() and target.read_bytes() == before:   # not if you are editing it now
                rewrite(target, after)
                written.append(name)
        for problem in problems:
            problem["header_added"] = problem["path"] in written
        self.headers = [h for h in self.headers if h["path"] in written]
        raise self.rejected("validation_failed", result, problems, "validation-error.txt",
                            command="pre-commit", **({"headers": self.headers} if self.headers else {}))

    def stage(self, path, paths):
        # A literal NUL-delimited enumeration, never a directory, glob or -A.
        if paths:
            git(path, "add", "--pathspec-from-file=-", "--pathspec-file-nul",
                data=b"\0".join(x.encode() for x in sorted(paths)) + b"\0",
                timeout=self.c.command_timeout, native_symlinks=path != self.root)

    def generated(self, path, defer=False):
        layout = json.loads(safe_file(path, CONTRACT).read_text())
        outputs = [layout["outputs"]["entities"], layout["outputs"]["workflows"]]
        if (outputs != ["agents/infra/generated/wiki-entities.md", "agents/procedures/INDEX.md"]
                or layout["roots"]["machine_rules"] != "agents/rules/machines"):
            raise Stop("generation_contract_changed")
        # workflows-index also writes the index of runbooks that sit next to their entity
        # (added 2026-11-04); a note edit can legitimately change it.
        extra = layout["outputs"].get("entity_workflows")
        if extra is not None:
            if extra != "agents/infra/generated/entity-workflows.md":
                raise Stop("generation_contract_changed")
            outputs.append(extra)
        for command in ("wiki-index", "workflows-index"):
            self.validate(path, command, defer)
        machines = safe_file(path, layout["roots"]["machine_rules"])
        if machines.is_dir():
            for folder in sorted(machines.iterdir()):
                if folder.is_symlink() or not (folder / "rules").is_dir():
                    continue
                result, problems = self.run_validator(path, "build-agents", "--machine", folder.name, defer=defer)
                if result.returncode:
                    raise self.rejected("generated_output_failed", result, problems, "generation-error.txt",
                                        machine=folder.name)
                outputs.append(str((folder / "AGENTS.md").relative_to(path)))
        return outputs

    def renames(self, run, *spec):
        """Moves ({old: new}) and deletions between two trees, paired by Git's rename detection."""
        records = iter(names(run("diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", *spec)))
        moves, removed = {}, []
        for change in records:
            before = next(records)
            if change[0] in "RC":
                after = next(records)
                if change[0] == "R":
                    moves[before] = after
            elif change[0] == "D":
                removed.append(before)
        return moves, sorted(removed)

    def relink_tree(self, path, moves, removed):
        """Rewrite, in the tree at `path`, every Markdown link to a moved note. Returns the files it
        changed and the links left pointing at a deleted note."""
        modes = {}
        for item in self.private_git(path, "ls-files", "-s", "-z").split(b"\0"):
            if item:
                info, name = item.split(b"\t", 1)
                modes[name.decode("utf-8")] = info.split()[0].decode()
        files = list(modes)
        result, origins, gone = Tree(files), {new: old for old, new in moves.items()}, frozenset(removed)
        changed, broken = set(), []
        for name in files:
            # Regular files only: a tracked symlink (AGENTS.md → CLAUDE.md) is a link target, not a page.
            if modes[name] != "100644" or not name.endswith(".md") or generated_path(name):
                continue
            file = safe_file(path, name)
            if not file.is_file():
                continue
            data = file.read_bytes()
            new, lost = relink_bytes(name, data, moves, result, origins.get(name), gone)
            broken += [{"path": name, "target": target} for target in lost]
            if new != data:
                atomic_write(file, new)
                changed.add(name)
        return changed, broken

    def local_commit(self, inspection, files, index):
        selected, deleted, linked = inspection["files"], inspection["deleted"], inspection["link_updates"]
        head = inspection["head"]
        if not selected and not deleted:
            return head
        self.mine = set(selected) | set(deleted) | set(linked)
        scratch = self.worktree("prepare", head)
        for name in selected:
            source = safe_file(self.root, name)
            if time.time() - source.stat().st_mtime < self.c.quiet_seconds:
                raise Stop("editing_not_quiet", path=name, status="busy")
            data = source.read_bytes()
            if b"\0" in data:
                raise Stop("binary_note", path=name)
            data.decode("utf-8")
            atomic_write(self.run_dir / "originals" / hashlib.sha256(name.encode()).hexdigest(), data)
            atomic_write(safe_file(scratch, name), data)
        for name in deleted:
            safe_file(scratch, name).unlink()
        relinked = set()
        if deleted:
            self.stage(scratch, set(selected) | set(deleted))
            moves, removed = self.renames(lambda *a: self.private_git(scratch, *a), "--cached", head)
            if len(removed) > MAX_DELETIONS and not self.allow_deletions:
                raise Stop("many_deletions", count=len(removed), changes=[{"path": p} for p in removed])
            relinked, self.broken = self.relink_tree(scratch, moves, removed)
            self.mine |= relinked
            self.relinked = set(relinked)
            # Obsidian may have updated the links in a file that is not a note, such as an agents/
            # page. Such a file goes in only as the same link updates, never with other edits.
            tree_now = Tree(names(self.private_git(scratch, "ls-files", "-z")))
            for name in linked:
                theirs, _ = relink_bytes(name, safe_file(self.root, name).read_bytes(), moves, tree_now)
                if theirs != safe_file(scratch, name).read_bytes():
                    raise Stop("protected_local_change", path=name)
        outputs = self.generated(scratch, defer=True)
        # --no-renames: a move must list its old path too, or the deletion half stays behind.
        changed = (set(names(self.private_git(scratch, "diff", "--no-renames", "--name-only", "-z")))
                   | set(names(self.private_git(scratch, "diff", "--no-renames", "--cached", "--name-only", "-z", head)))
                   | set(selected) | set(deleted))
        # A generated file that the base lacks altogether is untracked, so diff does not list it.
        changed |= set(outputs) & set(names(self.private_git(scratch, "ls-files", "--others",
                                                             "--exclude-standard", "-z")))
        if changed - set(outputs) - set(selected) - set(deleted) - relinked:
            raise Stop("unexpected_generated_change")
        self.stage(scratch, changed - set(deleted))   # deletions are staged already, and gone from the index
        self.say("בודק את תוכן הפתקים (pre-commit)…")
        self.validate_notes(scratch, selected)
        expected_tree = oid(scratch, self.private_git(scratch, "write-tree").decode().strip())
        self.checkpoint("before_stage", selected=selected, deleted=deleted, staged_paths=sorted(changed))
        self.guard(head, files, index)
        # Generated files and rewritten links go back into the working tree; the notes themselves
        # are already there as they are.
        rewritten = set()
        for name in sorted(changed - set(deleted)):
            data, target = safe_file(scratch, name).read_bytes(), safe_file(self.root, name)
            if not target.is_file() or target.read_bytes() != data:
                rewrite(target, data)
                rewritten.add(name)
        expected_files = self.fingerprint()
        # Only those may have changed since the initial snapshot.
        for name in set(files) | set(expected_files):
            if name not in rewritten and files.get(name) != expected_files.get(name):
                raise Stop("worktree_changed")
        self.idle()
        self.stage(self.root, changed)
        for name in deleted:          # staged as deleted, so no longer listed at all
            expected_files.pop(name, None)
        self.guard(head, expected_files)
        if self.g("write-tree").decode().strip() != expected_tree:
            raise Stop("unexpected_staging")
        self.validate(self.root, defer=True)
        # The repository's own pre-commit hook usually runs the same validator.
        self.g("commit", "-m", self.c.commit_message, extra_env={DEFER_ENV: "1"})
        current = oid(self.root)
        if oid(self.root, "HEAD^{tree}") != expected_tree or oid(self.root, "HEAD^") != head:
            raise Stop("unexpected_commit")
        self.guard(current, expected_files)
        self.idle()
        self.checkpoint("local_committed", local=current)
        self.say("נשמר קומיט מקומי")
        # Align our detached scratch HEAD with its identical index/worktree;
        # there is no file restoration or modification of a shared branch.
        self.private_git(scratch, "update-ref", "--no-deref", "HEAD", current, head)
        self.g("worktree", "remove", str(scratch))
        return current

    def conflict_copy(self, path, original, local_blob, remote_blob):
        match = FRONTMATTER.match(original)
        if not match:
            raise Stop("conflict_metadata_missing", path=path)
        meta = yaml.safe_load(match.group(1).decode())
        if not isinstance(meta, dict) or not meta.get("title") or not isinstance(meta.get("audience"), list):
            raise Stop("conflict_metadata_invalid", path=path)
        identity = hashlib.sha256((path + "\0" + local_blob + "\0" + remote_blob).encode()).hexdigest()
        note = PurePosixPath(path)
        suffix = f" (conflict {self.c.device}-{identity[:16]}).md"
        stem = note.stem
        while len((stem + suffix).encode()) > 240:
            stem = stem[:-1]
        target = str(note.with_name(stem + suffix))
        header = {"title": f"{meta['title']} (conflict {self.c.device})", "audience": meta["audience"],
                  "lifecycle": "history", "conflict_id": identity, "conflict_source": path,
                  "conflict_device": self.c.device, "conflict_local_blob": local_blob,
                  "conflict_remote_blob": remote_blob}
        eol = b"\r\n" if original.startswith(b"---\r\n") else b"\n"
        rendered = yaml.safe_dump(header, allow_unicode=True, sort_keys=False).encode().replace(b"\n", eol)
        return target, b"---" + eol + rendered + b"---" + eol + original[match.end():]

    def check_renames(self, base, remote, local_changed, base_tree, remote_tree, local_moves=None, local_removed=()):
        """Stop when the remote moved a file that changed here, or the whole folder of a note added here.

        Where such a note belongs now is a person's decision. A move elsewhere is none of its business.
        A note moved on both sides to the same place is one move; to two places, a question. A note
        deleted here and moved there stays where the remote put it (merge_candidate()).
        """
        local_moves = local_moves or {}
        def folders(paths):
            return {str(parent) for path in paths for parent in PurePosixPath(path).parents if parent.name}

        # A folder that still has files on the remote was not moved, even if some of its files were.
        vanished = folders(base_tree) - folders(remote_tree)
        # Generated files are rebuilt after the merge, wherever their neighbours went.
        added = sorted(p for p in local_changed if p not in base_tree and not generated_path(p))
        records = iter(names(self.g("diff", "--name-status", "-z", "--find-renames", base, remote)))
        for change in records:
            before = next(records)
            if change[0] not in "RC":
                continue
            after = next(records)
            move = f"{before} → {after}"
            if before in local_moves:
                if local_moves[before] != after:
                    raise Stop("rename_conflict", path=before, here=local_moves[before], there=after)
                continue
            if after in local_moves.values():
                raise Stop("move_collision", path=after)
            if before in local_removed:
                continue
            if before in local_changed or after in local_changed:
                raise Stop("parallel_rename", path=move)
            moved = folders([before]) & vanished
            for note in added:
                if folders([note]) & moved:
                    raise Stop("parallel_folder_move", path=move, note=note)

    def three_way(self, name, before, left, right, left_blob, right_blob):
        """Merge two edits of one note by lines: (merged, None) when every line of both survives
        in order; otherwise (None, (copy path, copy content)) with the local version as the copy."""
        for data in (before, left, right):
            if b"\0" in data:
                raise Stop("binary_conflict", path=name)
            data.decode("utf-8")
        buffers = []
        for label, data in (("left", left), ("base", before), ("right", right)):
            buffer = self.run_dir / ("merge-" + label)
            atomic_write(buffer, data)
            buffers.append(str(buffer))
        merge = self.g("merge-file", "-p", *buffers, check=False)
        if merge.returncode not in range(0, 128):
            raise Stop("text_merge_failed", path=name)
        if (merge.returncode == 0 and subsequence(before, left) and subsequence(before, right)
                and subsequence(left, merge.stdout) and subsequence(right, merge.stdout)):
            return merge.stdout, None
        return None, self.conflict_copy(name, left, left_blob, right_blob)

    def summary(self):
        """What happened to local moves, deletions and headers; only what there is."""
        result = {"moved": [{"from": old, "to": new} for old, new in sorted(self.moved.items())],
                  "deleted": self.deleted, "kept": self.kept, "relinked": sorted(self.relinked),
                  "broken_links": self.broken, "headers": self.headers}
        return {key: value for key, value in result.items() if value}

    def merge_candidate(self, local, remote, attempt):
        bases = self.g("merge-base", "--all", local, remote).decode().splitlines()
        if len(bases) != 1:
            raise Stop("ambiguous_merge_base")
        base = bases[0]
        b, l, r = (tree(self.root, x) for x in (base, local, remote))
        blob = lambda t, name: self.g("cat-file", "blob", t[name][2])
        local_changed = {p for p in set(b) | set(l) if b.get(p) != l.get(p)}
        remote_changed = {p for p in set(b) | set(r) if b.get(p) != r.get(p)}
        self.mine = set(local_changed)
        # Local moves and deletions, also from commits made by hand since the last sync.
        local_moves, local_removed = self.renames(self.g, base, local)
        local_moves = {old: new for old, new in local_moves.items() if not generated_path(old)}
        local_removed = [p for p in local_removed if not generated_path(p)]
        for old, new in local_moves.items():
            if not (self.c.allowed(old) and self.c.allowed(new)):
                raise Stop("local_deletion_or_rename", path=f"{old} → {new}")
        for old in local_removed:
            if not self.c.allowed(old):
                raise Stop("local_deletion_or_rename", path=old)
        remote_moves, _ = self.renames(self.g, base, remote)
        self.check_renames(base, remote, local_changed, b, r, local_moves, local_removed)
        # The decision for each local move or deletion that the remote also touched. Nothing that
        # either side wrote is lost: a deletion never wins over an edit made elsewhere.
        take, drop, kept, handled = {}, set(), [], set()
        copies, must_preserve = {}, {}
        for old, new in local_moves.items():
            if old in remote_moves:
                continue              # the same move on both sides (check_renames)
            if new in r and new not in b and r[new] != l[new]:
                raise Stop("move_collision", path=new)
            if old not in r:          # deleted there, moved here: the move keeps it
                take[new] = blob(l, new)
                kept.append({"path": new, "why": "deleted_remotely"})
            elif r[old] != b[old]:    # edited there, moved here: the edit goes to the new place
                left, right = blob(l, new), blob(r, old)
                merged, copy = self.three_way(new, blob(b, old), left, right, l[new][2], r[old][2])
                if copy:
                    copies[new] = (*copy, right)
                else:
                    take[new] = merged
                    must_preserve[new] = (left, right)
            else:
                continue
            drop.add(old)
            handled |= {old, new}
        for old in local_removed:
            if old in remote_moves:   # moved there: it stays where the remote put it
                after = remote_moves[old]
                take[after] = blob(r, after)
                kept.append({"path": after, "why": "moved_remotely", "from": old})
                drop.add(old)
                handled |= {old, after}
            elif old in r and r[old] != b[old]:
                take[old] = blob(r, old)
                kept.append({"path": old, "why": "edited_remotely"})
                handled.add(old)
        approximate = Tree((set(l) | set(r)) - set(local_moves) - drop)
        for name in sorted((local_changed & remote_changed) - handled):
            if l.get(name) == r.get(name):
                continue
            if generated_path(name):
                continue  # Rebuilt from checked sources, never textually resolved.
            if local_moves and all(name in t and t[name][0] == "100644" for t in (b, l, r)):
                # Only the link updates of a local move, such as an agents/ page that links to a
                # moved note: the remote version goes in, and the pass below updates its links.
                ours, theirs = (relink_bytes(name, blob(t, name), local_moves, approximate)[0] for t in (b, l))
                if ours == theirs:
                    take[name] = blob(r, name)
                    continue
            if (name not in l or name not in r
                    or any(t.get(name, ("100644",))[0] != "100644" for t in (b, l, r))):
                raise Stop("structural_conflict", path=name)
            if not self.c.allowed(name):
                raise Stop("protected_parallel_edit", path=name)
            left, right = blob(l, name), blob(r, name)
            merged, copy = self.three_way(name, blob(b, name) if name in b else b"", left, right,
                                          l[name][2], r[name][2])
            if copy:
                copies[name] = (*copy, right)
            else:
                must_preserve[name] = (left, right)
        scratch = self.worktree(f"merge-{attempt}", remote if base == local else local)
        if base not in {local, remote}:
            # check_renames() decides about moved folders; Git must not move a local note by itself.
            merge = self.private_git(scratch, "-c", "merge.directoryRenames=false",
                                     "merge", "--no-commit", "--no-ff", remote, check=False)
            if merge.returncode not in {0, 1}:
                raise Stop("merge_failed")
        unresolved = set(names(self.private_git(scratch, "diff", "--name-only", "--diff-filter=U", "-z")))
        unsupported = {p for p in unresolved - set(copies) - set(take) - drop if not generated_path(p)}
        if unsupported:
            raise Stop("unhandled_conflict", paths=sorted(unsupported))
        staged = set()
        for name, data in take.items():
            atomic_write(safe_file(scratch, name), data)
            staged.add(name)
        for name, (target, data, right) in copies.items():
            destination = safe_file(scratch, target)
            if destination.exists() and destination.read_bytes() != data:
                raise Stop("conflict_copy_collision", path=target)
            atomic_write(destination, data)
            atomic_write(safe_file(scratch, name), right)
            staged.update((name, target))
            self.copies.add(target)
        self.stage(scratch, staged)
        if drop:
            self.private_git(scratch, "rm", "-q", "--cached", "--ignore-unmatch", "--pathspec-from-file=-",
                             "--pathspec-file-nul", data=b"\0".join(x.encode() for x in sorted(drop)) + b"\0")
            for name in drop:
                safe_file(scratch, name).unlink(missing_ok=True)
        for name, versions in must_preserve.items():
            actual = safe_file(scratch, name).read_bytes()
            if not all(subsequence(version, actual) for version in versions):
                raise Stop("merge_did_not_preserve_content", path=name)
        relinked = set()
        if local_moves or local_removed:
            # Links to a moved note, wherever they are, also in what the remote just added.
            # A note deleted here and moved there is still reached at its new place.
            moves = {**local_moves, **{k["from"]: k["path"] for k in kept if k["why"] == "moved_remotely"}}
            files = set(names(self.private_git(scratch, "ls-files", "-z")))
            gone = [p for p in local_removed if p not in files and p not in moves]
            relinked, self.broken = self.relink_tree(scratch, moves, gone)
            self.stage(scratch, relinked)
            self.mine |= relinked
            self.moved = {old: new for old, new in local_moves.items() if new in files}
            self.deleted, self.kept = gone, kept
            self.relinked |= relinked
        # Incoming history must already satisfy the contract. Regeneration is limited to a true
        # merge, whose combined index can legitimately differ, and to links this run rewrote.
        merge_head = self.private_git(scratch, "rev-parse", "-q", "--verify", "MERGE_HEAD", check=False)
        if merge_head.returncode == 0 or relinked:
            outputs = self.generated(scratch)
            self.stage(scratch, outputs)
        if self.private_git(scratch, "ls-files", "-u", "-z"):
            raise Stop("unresolved_index")
        self.validate(scratch)
        if merge_head.returncode == 0:
            self.private_git(scratch, "commit", "-m", self.c.merge_message)
        elif self.private_git(scratch, "diff", "--cached", "--quiet", check=False).returncode:
            # A move committed by hand, whose links were not updated yet.
            self.private_git(scratch, "commit", "-m", self.c.commit_message)
        candidate = oid(scratch)
        self.save_ref("candidate-" + str(attempt), candidate)
        self.checkpoint("candidate_ready", candidate=candidate, copies=sorted(self.copies))
        return scratch, candidate

    def fetch(self, attempt):
        self.say(f"מביא את {self.c.branch} מ־{self.c.remote}…")
        target = self.record["ref_prefix"] + f"/remote-{attempt}"
        result = self.g("fetch", "--no-tags", "--no-write-fetch-head", self.c.remote,
                        f"refs/heads/{self.c.branch}:{target}", check=False)
        if result.returncode:
            raise Stop("fetch_failed", status="waiting_remote", returncode=result.returncode)
        remote = oid(self.root, target)
        self.checkpoint("fetched", remote=remote)
        incoming = int(self.g("rev-list", "--count", "HEAD.." + remote).decode().strip() or 0)
        self.say(f"התקבלו {incoming} קומיטים חדשים" if incoming else "אין עדכונים חדשים")
        return remote

    def sync(self, editor_paused=False):
        if self.c.mode != "notes":
            raise Stop("wrong_mode", mode=self.c.mode)
        if self.c.exclusive_worktree is not True or not editor_paused:
            raise Stop("exclusive_paused_editor_required")
        with self.lock():
            try:
                self.say("בודק את העותק…")
                inspection = self.inspect()
                count = len(inspection["files"])
                self.say(f"{count} פתקים מקומיים לשמירה" if count else "אין פתקים מקומיים לשמירה")
                files, index = self.fingerprint(), self.index_bytes()
                before = inspection["head"]
                atomic_write(self.run_dir / "index.before", index)
                before_ref = self.save_ref("before", before)
                self.checkpoint("prepared", before=before, before_ref=before_ref, files=files,
                                selected=inspection["files"])
                local = self.local_commit(inspection, files, index)
                self.save_ref("local", local)
                for attempt in range(self.c.max_attempts):
                    self.idle()
                    files, index = self.fingerprint(), self.index_bytes()
                    local = oid(self.root)
                    remote = self.fetch(attempt)
                    if local == remote:
                        # Nothing to merge, check or push: this is already the server's own state.
                        self.checkpoint("up_to_date", head=local)
                        self.say("הסתיים")
                        pending = oid(self.root) != local or self.fingerprint() != files
                        return {"status": "local_changes_pending" if pending else "synced", "head": local, "copies": sorted(self.copies),
                                "pushed_commits": 0, "recovery": str(self.run_dir)}
                    self.say("משלב ובודק בעותק פרטי…")
                    scratch, candidate = self.merge_candidate(local, remote, attempt)
                    self.checkpoint("before_apply", candidate=candidate)
                    self.guard(local, files, index)
                    self.idle()
                    # Git otherwise overwrites ignored, untracked files by
                    # default, including private device settings or drafts.
                    self.g("merge", "--ff-only", "--no-overwrite-ignore", candidate)
                    self.checkpoint("applied", head=candidate)
                    self.say("העותק עודכן")
                    self.g("worktree", "remove", str(scratch))
                    # A new edit is left for the next explicit invocation; a
                    # background writer may not turn this run into its commit.
                    current = self.inspect()
                    if current["files"] or current["deleted"] or current["head"] != candidate:
                        raise Stop("worktree_changed")
                    log = self.g("log", "--format=%H %s", remote + ".." + candidate).decode().splitlines()
                    push_files, push_index = self.fingerprint(), self.index_bytes()
                    self.checkpoint("before_push", outgoing=log)
                    self.say(f"דוחף {len(log)} קומיטים…" if log else "אין מה לדחוף; מוודא מול השרת…")
                    self.guard(candidate, push_files, push_index)
                    self.idle()
                    result = self.push(candidate)
                    if result.returncode == 0:
                        self.checkpoint("pushed", head=candidate)
                        self.say("הסתיים")
                        pending = (oid(self.root) != candidate or self.fingerprint() != push_files
                                   or self.index_bytes() != push_index)
                        return {"status": "local_changes_pending" if pending else
                                ("copies_created" if self.copies else "synced"),
                                "head": candidate, "copies": sorted(self.copies),
                                "pushed_commits": len(log), **self.summary(), "recovery": str(self.run_dir)}
                    self.checkpoint("push_pending", returncode=result.returncode)
                    self.say(f"השרת לא קיבל את הדחיפה (ניסיון {attempt + 1}/{self.c.max_attempts}); מנסה שוב…")
                raise Stop("push_not_accepted", status="waiting_remote")
            except BaseException as exc:
                self.checkpoint("stopped", last_phase=self.record.get("phase"),
                                reason=exc.result["reason"] if isinstance(exc, Stop) else type(exc).__name__)
                if isinstance(exc, Stop):
                    exc.result["recovery"] = str(self.run_dir)
                    exc.result["saved_locally"] = "local" in self.record
                raise



class Mirror(Sync):
    """A read-only mirror of the remote branch: fast-forward only, never commit."""

    def local_changes(self):
        """Tracked changes only; untracked files are left alone and never block."""
        changes = []
        for item in self.g("status", "--porcelain=v1", "--no-renames", "-z", "--untracked-files=no").split(b"\0"):
            if item:
                changes.append((item[:2].decode(), item[3:].decode()))
        return changes

    def compare(self, name, remote):
        """Where a locally changed file stands against the remote branch."""
        local = self.root / relative_path(name)
        theirs = self.g("cat-file", "-e", f"{remote}:{name}", check=False)
        if theirs.returncode:
            return {"path": name, "on_remote": False}
        remote_data = self.g("show", f"{remote}:{name}")
        local_data = local.read_bytes() if local.is_file() else b""
        remote_lines = set(remote_data.splitlines())
        only_local = [x for x in local_data.splitlines() if x not in remote_lines]
        return {"path": name, "on_remote": True, "same_as_remote": local_data == remote_data,
                "lines_only_local": len(only_local)}

    def status(self):
        self.identity()
        changes = self.local_changes()
        return {"status": "ready" if not changes else "dirty", "mode": "mirror", "head": oid(self.root),
                "changes": [{"path": n, "change": c} for c, n in changes], "network_checked": False}

    def run(self):
        with self.lock():
            try:
                self.idle()
                head = oid(self.root)
                remote = self.fetch(0)
                ahead = int(self.g("rev-list", "--count", remote + "..HEAD").decode().strip() or 0)
                behind = int(self.g("rev-list", "--count", "HEAD.." + remote).decode().strip() or 0)
                changes = self.local_changes()
                if ahead:
                    cherry = self.g("cherry", remote, "HEAD").decode().split()
                    missing = [cherry[i + 1] for i in range(0, len(cherry), 2) if cherry[i] == "+"]
                    raise Stop("diverged", ahead=ahead, behind=behind, not_on_remote_by_patch=missing,
                               changes=[self.compare(n, remote) for _, n in changes])
                if changes:
                    raise Stop("dirty", behind=behind, changes=[self.compare(n, remote) for _, n in changes])
                if not behind:
                    return {"status": "up_to_date", "mode": "mirror", "head": head}
                self.checkpoint("before_apply", head=head, remote=remote)
                self.g("merge", "--ff-only", "--no-overwrite-ignore", remote)
                self.checkpoint("applied", head=remote)
                self.say(f"העץ התקדם ב־{behind} קומיטים")
                return {"status": "updated", "mode": "mirror", "head": remote, "previous": head,
                        "pulled_commits": behind}
            except BaseException as exc:
                self.checkpoint("stopped", last_phase=self.record.get("phase"),
                                reason=exc.result["reason"] if isinstance(exc, Stop) else type(exc).__name__)
                if isinstance(exc, Stop):
                    exc.result["recovery"] = str(self.run_dir)
                raise


class Append(Sync):
    """Move a pending append-only log into a tracked file through a private worktree."""

    def inflight_path(self):
        key = hashlib.sha256(str(self.root).encode()).hexdigest()[:24]
        return self.c.state_dir / key / "append-inflight"

    def status(self):
        self.identity()
        pending, inflight = Path(self.c.pending), self.inflight_path()
        count = lambda p: len(p.read_bytes().splitlines()) if p.is_file() else 0
        return {"status": "ready", "mode": "append", "pending_lines": count(pending),
                "inflight_lines": count(inflight), "target": self.c.target, "network_checked": False}

    def take(self):
        """Resume an earlier inflight batch, or atomically take the pending file."""
        inflight, pending = self.inflight_path(), Path(self.c.pending)
        if not inflight.exists():
            if not pending.is_file() or pending.stat().st_size == 0:
                return []
            try:
                os.replace(pending, inflight)
            except OSError as exc:
                raise Stop("pending_not_movable", detail=type(exc).__name__) from exc
        fd = os.open(inflight, os.O_RDWR | os.O_NOFOLLOW)
        try:
            # A writer that opened the pending file before the move holds its lock while it writes.
            fcntl.flock(fd, fcntl.LOCK_EX)
            data = inflight.read_bytes()
        finally:
            os.close(fd)
        lines = [x for x in data.splitlines() if x.strip()]
        if self.c.json_lines:
            for number, line in enumerate(lines, 1):
                try:
                    json.loads(line)
                except ValueError as exc:
                    raise Stop("invalid_json_line", line=number, evidence=str(inflight)) from exc
        return lines

    def run(self):
        with self.lock():
            try:
                self.identity()
                lines = self.take()
                if not lines:
                    return {"status": "nothing_pending", "mode": "append"}
                self.checkpoint("taken", lines=len(lines), inflight=str(self.inflight_path()))
                for attempt in range(self.c.max_attempts):
                    remote = self.fetch(attempt)
                    scratch = self.worktree(f"append-{attempt}", remote)
                    target = safe_file(scratch, self.c.target)
                    existing = target.read_bytes() if target.is_file() else b""
                    present = set(existing.splitlines())
                    new = [x for x in lines if x not in present]
                    if not new:
                        self.g("worktree", "remove", "--force", str(scratch))
                        self.inflight_path().unlink()
                        return {"status": "already_present", "mode": "append", "lines": len(lines)}
                    if existing and not existing.endswith(b"\n"):
                        existing += b"\n"
                    atomic_write(target, existing + b"\n".join(new) + b"\n")
                    self.stage(scratch, [self.c.target])
                    message = self.c.commit_message.replace("{count}", str(len(new)))
                    committed = self.private_git(scratch, "commit", "-m", message, check=False)
                    if committed.returncode:
                        evidence = self.run_dir / "commit-error.txt"
                        atomic_write(evidence, committed.stdout + committed.stderr)
                        raise Stop("commit_failed", evidence=str(evidence))
                    candidate = oid(scratch)
                    self.checkpoint("before_push", candidate=candidate, lines=len(new))
                    result = self.push(candidate)
                    self.g("worktree", "remove", "--force", str(scratch))
                    if result.returncode == 0:
                        self.inflight_path().unlink()
                        self.checkpoint("pushed", head=candidate)
                        self.say(f"נדחפו {len(new)} שורות")
                        return {"status": "pushed", "mode": "append", "head": candidate, "lines": len(new),
                                "skipped_present": len(lines) - len(new)}
                    self.checkpoint("push_pending", returncode=result.returncode)
                    self.say(f"השרת לא קיבל את הדחיפה (ניסיון {attempt + 1}/{self.c.max_attempts}); מנסה שוב…")
                raise Stop("push_not_accepted", status="waiting_remote")
            except BaseException as exc:
                self.checkpoint("stopped", last_phase=self.record.get("phase"),
                                reason=exc.result["reason"] if isinstance(exc, Stop) else type(exc).__name__)
                if isinstance(exc, Stop):
                    exc.result["recovery"] = str(self.run_dir)
                raise

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["status", "plan", "sync"])
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--editor-paused", action="store_true", help="notes mode: you state that no editor is writing")
    parser.add_argument("--quiet", action="store_true", help="JSON only, nothing on stderr")
    parser.add_argument("--json", action="store_true", help="print the JSON line in a terminal as well")
    parser.add_argument("--allow-deletions", action="store_true",
                        help=f"notes mode: more than {MAX_DELETIONS} notes deleted at once is intended")
    args = parser.parse_args(argv)
    # A person at a terminal reads the explanation; the JSON line is for scripts.
    terminal = args.command == "sync" and not args.quiet and sys.stdout.isatty()

    def finish(result, code, detail=""):
        if code and not args.quiet:
            print("\n" + explain.failure(result, detail), file=sys.stderr, flush=True)
        elif terminal:
            print(explain.success(result), file=sys.stderr, flush=True)
        if args.json or not terminal:
            print(json.dumps(result, ensure_ascii=True))
        return code

    try:
        config = Config.load(args.config)
        runner = {"notes": Sync, "mirror": Mirror, "append": Append}.get(config.mode, Sync)(config)
        if args.command == "sync" and not args.quiet:
            runner.progress = sys.stderr
        runner.allow_deletions = args.allow_deletions
        if config.mode == "notes":
            result = runner.sync(args.editor_paused) if args.command == "sync" else runner.inspect()
            actions = ["commit_selected_notes", "fetch", "merge_in_private_worktree", "fast_forward", "push"]
        else:
            result = runner.run() if args.command == "sync" else runner.status()
            actions = (["fetch", "fast_forward_only_if_clean"] if config.mode == "mirror" else
                       ["take_pending", "fetch", "append_in_private_worktree", "commit", "push"])
        if args.command == "plan":
            result["actions"] = actions
        return finish(result, 0)
    except Stop as exc:
        return finish(exc.result, 3 if exc.result["status"] in {"busy", "waiting_remote"} else 2)
    except (OSError, ValueError, TypeError, KeyError, yaml.YAMLError) as exc:
        # Other exceptions may quote file content, so only a file error is described.
        detail = f"{exc.strerror}: {exc.filename}" if isinstance(exc, OSError) and exc.filename else ""
        return finish({"status": "needs_attention", "reason": type(exc).__name__}, 2, detail)
    except KeyboardInterrupt:
        return finish({"status": "interrupted", "reason": "run_interrupted"}, 130)


if __name__ == "__main__":
    def interrupted(signum, frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupted)
    sys.exit(main())
