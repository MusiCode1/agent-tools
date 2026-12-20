"""Resolve and read local files or verified indexed Git documents."""
import base64
import hashlib
import hmac
import json
import os
import re
import subprocess
from dataclasses import dataclass
from fnmatch import fnmatch
from pathlib import Path
from urllib.parse import quote

TEXT_LIMIT = 2_000_000
DENIED = (".env", ".env.*", "*.pem", "*.key", "id_rsa*", "id_ed25519*", ".credentials*", "auth.json",
          "oauth_creds.json", "*token*.json", ".git", ".ssh")
MARKDOWN = (".md", ".markdown", ".mdx")
REVISION = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})")
SHA256 = re.compile(r"[a-f0-9]{64}")
INDEXED = "indexed:"


class IndexedDocumentUnavailable(Exception):
    """A mapped path has no currently verifiable reading."""


def allowed_parts(path):
    return bool(path.parts) and not any(
        part == ".." or any(fnmatch(part, rule) for rule in DENIED) for part in path.parts)


def git(root, *args):
    # Do not let ambient Git overrides, replace refs, or on-demand fetches change the source.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    done = subprocess.run(
        ["git", "--no-replace-objects", "--literal-pathspecs", "-C", root, *args],
        capture_output=True, check=True, timeout=2, stdin=subprocess.DEVNULL,
        env={**env, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": ""})
    return done.stdout


@dataclass(frozen=True)
class IndexedRepository:
    index_root: Path
    git_root: Path
    remote: str

    def blob(self, path, revision):
        root = self.git_root
        if root.resolve(strict=True) != root or (root / path).resolve() != root / path:
            return None
        if os.fsdecode(git(root, "rev-parse", "--show-toplevel").rstrip(b"\n")) != str(root):
            return None
        origins = git(root, "config", "--local", "--get-all", "remote.origin.url").splitlines()
        if origins != [self.remote.encode()]:
            return None
        tree = git(root, "ls-tree", "-z", f"{revision}^{{commit}}", "--", str(path))
        meta, tab, name = tree.partition(b"\t")
        if not tab or name != os.fsencode(path) + b"\0":
            return None
        mode, kind, oid = meta.decode().split()
        if mode not in {"100644", "100755"} or kind != "blob" or not REVISION.fullmatch(oid):
            return None
        size = int(git(root, "cat-file", "-s", oid))
        if not 0 < size <= TEXT_LIMIT:
            return None
        return git(root, "cat-file", "blob", oid)


class Documents:
    def __init__(self, roots, vaults, indexed_repositories=None, key=None):
        self.roots = [Path(os.path.expanduser(r)).resolve() for r in roots]
        # Longest first, so a vault inside another folder wins.
        self.vaults = sorted(((Path(os.path.expanduser(p)).resolve(), name) for p, name in vaults.items()),
                             key=lambda item: -len(str(item[0])))
        self.indexed_repositories = {}
        self.key = key
        for rid, entry in (indexed_repositories or {}).items():
            index_root = Path(entry["index_root"])
            git_root = Path(entry["git_root"]).expanduser()
            if (not key or not index_root.is_absolute() or index_root.name != rid
                    or not git_root.is_absolute() or git_root != git_root.resolve()
                    or not allowed_parts(index_root)
                    or not any(git_root == root or (git_root.is_relative_to(root)
                                                    and allowed_parts(git_root.relative_to(root)))
                               for root in self.roots)
                    or not entry["remote"]
                    or any(index_root.is_relative_to(repo.index_root)
                           or repo.index_root.is_relative_to(index_root)
                           for repo in self.indexed_repositories.values())):
                raise ValueError(f"invalid indexed repository: {rid}")
            self.indexed_repositories[rid] = IndexedRepository(index_root, git_root, entry["remote"])

    @staticmethod
    def absolute(path):
        target = Path(path)
        return target if target.is_absolute() else Path.home() / target

    def mapping(self, path):
        """Match a configured index namespace, before considering local filesystem paths."""
        target = self.absolute(path)
        normalized = Path(os.path.normpath(target))
        for rid, repo in self.indexed_repositories.items():
            if target.is_relative_to(repo.index_root) or normalized.is_relative_to(repo.index_root):
                inner = normalized.relative_to(repo.index_root) if target == normalized else None
                return rid, repo, inner if inner is not None and allowed_parts(inner) else None
        return None

    def proof_prefixes(self):
        return [f"--document-proof-prefix={repo.index_root}" for repo in self.indexed_repositories.values()]

    def verified_bytes(self, repo, inner, revision, digest):
        if (inner is None or not isinstance(revision, str) or not REVISION.fullmatch(revision)
                or not isinstance(digest, str) or not SHA256.fullmatch(digest)):
            return None
        try:
            raw = repo.blob(inner, revision)
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            return None
        if raw is not None and b"\0" not in raw and hashlib.sha256(raw).hexdigest() == digest:
            return raw
        return None

    def signature(self, payload):
        return hmac.digest(self.key, b"ask-web indexed document v1\0" + payload, "sha256").hex()

    @staticmethod
    def verified_anchor(raw, anchor):
        if not isinstance(anchor, dict):
            return None
        start, end, quote = (anchor.get(key) for key in ("start_line", "end_line", "text"))
        if (type(start) is not int or type(end) is not int or not 1 <= start <= end <= start + 4
                or not isinstance(quote, str) or not 0 < len(quote) <= 360):
            return None
        try:
            lines = raw.decode("utf-8").split("\n")
        except UnicodeDecodeError:
            return None
        if end <= len(lines) and quote == "\n".join(line.rstrip("\r") for line in lines[start - 1:end]):
            return {"start_line": start, "end_line": end, "text": quote}
        return None

    def indexed_hit(self, mapping, proof, anchor=None):
        rid, repo, inner = mapping
        if inner is None:
            return None, False
        target = repo.index_root / inner
        row = {"path": str(target), "name": target.stem, "where": [rid, *inner.parent.parts]}
        # If proof or the exact Git object is unavailable, the result must never open the latest file.
        revision, digest = proof.get("revision"), proof.get("sha256")
        if (proof.get("path") == str(target) and proof.get("repository") == rid
                and (raw := self.verified_bytes(repo, inner, revision, digest)) is not None):
            fields = [str(target), revision, digest]
            if anchor := self.verified_anchor(raw, anchor):
                row["source_anchor"] = {"start_line": anchor["start_line"], "end_line": anchor["end_line"]}
                fields.append(row["source_anchor"])
            payload = json.dumps(fields, separators=(",", ":"), ensure_ascii=False).encode()
            token = base64.urlsafe_b64encode(payload).decode()
            return {**row, "reader": INDEXED + token + "." + self.signature(payload)}, True
        return {**row, "reader": INDEXED + str(target)}, False

    def read_indexed(self, reader):
        try:
            token, _, signature = reader.removeprefix(INDEXED).rpartition(".")
            payload = base64.b64decode(token, altchars=b"-_", validate=True)
            if not self.key or not hmac.compare_digest(self.signature(payload), signature):
                raise ValueError
            path, revision, digest, *anchors = json.loads(payload)
            mapping = self.mapping(path)
            if mapping:
                _, repo, inner = mapping
                raw = self.verified_bytes(repo, inner, revision, digest)
                if raw is not None:
                    info = {"path": path, "name": Path(path).stem, "obsidian": "", "revision": revision}
                    if anchors:
                        # The signed range was checked against these exact bytes at issuance.
                        info["source_anchor"] = anchors[0]
                    return self.format_document(Path(path), info, raw)
        except (TypeError, ValueError):
            pass
        raise IndexedDocumentUnavailable

    def locate(self, path):
        """An absolute, allowed, existing file for a path that ask returned; otherwise None."""
        target = self.absolute(path)
        try:
            target = target.resolve()
        except (OSError, RuntimeError, ValueError):
            return None
        root = next((r for r in self.roots if target.is_relative_to(r)), None)
        if root is None or self.mapping(str(target)) or not allowed_parts(target.relative_to(root)):
            return None
        return target if target.is_file() else None

    def obsidian(self, target):
        for folder, vault in self.vaults:
            if target.is_relative_to(folder) and target.suffix in MARKDOWN:
                inner = str(target.relative_to(folder).with_suffix(""))
                return f"obsidian://open?vault={quote(vault, safe='')}&file={quote(inner, safe='')}"
        return ""

    def label(self, target):
        """Folder names that tell the reader where the file lives."""
        root = next(r for r in self.roots if target.is_relative_to(r))
        return list(target.relative_to(root).parent.parts)

    def describe(self, target):
        return {"path": str(target), "name": target.stem, "where": self.label(target)}

    def read(self, path):
        if path.startswith(INDEXED):
            return self.read_indexed(path)
        if self.mapping(path):
            raise IndexedDocumentUnavailable
        target = self.locate(path)
        if target is None:
            return None
        info = {**self.describe(target), "obsidian": self.obsidian(target)}
        with target.open("rb") as file:
            raw = file.read(TEXT_LIMIT + 1)
        return self.format_document(target, info, raw)

    @staticmethod
    def format_document(target, info, raw):
        if b"\0" in raw[:8192]:
            return {**info, "kind": "binary", "text": ""}
        info["kind"] = "markdown" if target.suffix in MARKDOWN else "text"
        info["cut"] = len(raw) > TEXT_LIMIT
        info["text"] = raw[:TEXT_LIMIT].decode("utf-8", errors="replace")
        return info
