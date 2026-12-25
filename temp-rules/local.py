"""This machine: configuration, the local clone, and what each conversation was told."""

from contextlib import contextmanager, suppress
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import time


KEEP_STATE = 30 * 24 * 60 * 60
LOG_SIZE = 1_000_000
LOCK_WAIT = 2
# Left over from work on another repository, these win over git -C.
GIT_PLACE = ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE")


class LocalError(RuntimeError):
    """The configuration or the clone of this machine cannot be used."""


def xdg_path(kind, default, *parts):
    return Path(os.environ.get(f"XDG_{kind}_HOME") or default).expanduser().joinpath(*parts)


class Config:
    def __init__(self, data):
        self.timezone = data["timezone"]
        self.max_days = data.get("max_days", 14)
        self.stores = data["stores"]
        self.shared = {name for name, store in self.stores.items() if store.get("shared")}
        self.environments = data["environments"]
        self.reads = {name: item["store"] for name, item in self.environments.items()}
        self.routes = data.get("routes", {})
        host = os.uname().nodename
        self.machine = next((name for name, item in self.environments.items() if item["hostname"] == host), None)
        if self.machine is None:
            raise LocalError(f"המכונה {host} לא מוגדרת בתצורה של temp-rules")
        self.here = self.environments[self.machine]
        self.store = self.stores[self.here["store"]]
        self.clone = os.path.expanduser(self.here["clone"])
        self.ref = f"refs/remotes/origin/{self.store['branch']}"
        self.source = f"git -C {self.clone} show origin/{self.store['branch']}:{self.store['dir']}"


def load_config():
    path = xdg_path("CONFIG", "~/.config", "temp-rules", "config.json")
    try:
        return Config(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError, KeyError) as error:
        raise LocalError(f"התצורה {path} לא נקראה: {error!r}") from error


def git(clone, *args, content=None, timeout=3):
    try:
        return subprocess.run(
            ["git", "-C", clone, *args], input=content, capture_output=True, timeout=timeout, check=True,
            env={name: value for name, value in os.environ.items() if name not in GIT_PLACE},
        ).stdout
    except subprocess.CalledProcessError as error:
        raise LocalError(f"git {args[0]}: {error.stderr.decode(errors='replace').strip()}") from error
    except subprocess.TimeoutExpired as error:
        raise LocalError(f"git {args[0]}: אין תשובה תוך {timeout} שניות") from error


def read_directives(config):
    """Contents by identifier, from the remote branch as last fetched.

    Reading the ref and not the working tree means a fetch is enough to publish a
    directive, whatever state other agents left the checkout in.
    """
    listing = git(config.clone, "ls-tree", "-z", config.ref, "--", config.store["dir"].rstrip("/") + "/")
    entries = {}
    for entry in filter(None, listing.decode().split("\0")):
        meta, path = entry.split("\t", 1)
        name = path.rsplit("/", 1)[-1]
        if name.endswith(".md") and name != "README.md":
            entries[name[:-3]] = meta.split()[2]
    if not entries:
        return {}
    data = git(config.clone, "cat-file", "--batch", content="".join(f"{blob}\n" for blob in entries.values()).encode())
    files, position = {}, 0
    for name in entries:
        end = data.index(b"\n", position)
        size = int(data[position:end].split()[2])
        files[name] = data[end + 1:end + 1 + size].decode()
        position = end + size + 2
    return files


class Conversation:
    """What one conversation, or one subagent inside it, was already told."""

    def __init__(self, session, agent):
        name = ".".join(re.sub(r"[^A-Za-z0-9_-]", "_", part)[:80] for part in (session, agent) if part)
        self.folder = xdg_path("STATE", "~/.local/state", "temp-rules", "conversations")
        self.path = self.folder / f"{name}.json"

    def exists(self):
        return self.path.exists()

    @contextmanager
    def locked(self):
        # Parallel tool calls run this hook in parallel, and only one of them should speak.
        self.folder.mkdir(parents=True, exist_ok=True)
        with self.path.with_suffix(".lock").open("a") as lock:
            give_up = time.monotonic() + LOCK_WAIT
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() > give_up:
                        raise TimeoutError(f"{lock.name} is held by another hook") from None
                    time.sleep(0.02)
            yield

    def load(self):
        try:
            return json.loads(self.path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return {}

    def save(self, known):
        if not known:
            self.path.unlink(missing_ok=True)
            return
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(known, ensure_ascii=False), encoding="utf-8")
        temporary.replace(self.path)
        for old in self.folder.iterdir():
            with suppress(OSError):  # other conversations save here at the same time
                if old.stat().st_mtime < time.time() - KEEP_STATE:
                    old.unlink()


def log(**record):
    path = xdg_path("CACHE", "~/.cache", "temp-rules.jsonl")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists() and path.stat().st_size > LOG_SIZE:
            path.replace(path.with_suffix(".old.jsonl"))
        with path.open("a", encoding="utf-8") as target:
            target.write(json.dumps({"ts": round(time.time(), 3), **record}, ensure_ascii=False) + "\n")
    except OSError:
        pass  # the notice matters more than its record
