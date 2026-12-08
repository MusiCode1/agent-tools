"""Resolve search hits to files and read them, inside the configured roots only."""
import os
from fnmatch import fnmatch
from pathlib import Path
from urllib.parse import quote

TEXT_LIMIT = 2_000_000
DENIED = (".env", ".env.*", "*.pem", "*.key", "id_rsa*", "id_ed25519*", ".credentials*", "auth.json",
          "oauth_creds.json", "*token*.json", ".git", ".ssh")
MARKDOWN = (".md", ".markdown", ".mdx")


class Documents:
    def __init__(self, roots, vaults):
        self.roots = [Path(os.path.expanduser(r)).resolve() for r in roots]
        # Longest first, so a vault inside another folder wins.
        self.vaults = sorted(((Path(os.path.expanduser(p)).resolve(), name) for p, name in vaults.items()),
                             key=lambda item: -len(str(item[0])))

    def locate(self, path):
        """An absolute, allowed, existing file for a path that ask returned; otherwise None."""
        target = Path(path)
        if not target.is_absolute():
            target = Path.home() / target
        try:
            target = target.resolve()
        except (OSError, RuntimeError, ValueError):
            return None
        root = next((r for r in self.roots if target.is_relative_to(r)), None)
        if root is None or any(fnmatch(part, rule) for part in target.relative_to(root).parts for rule in DENIED):
            return None
        target = self.main_checkout(target, root)
        return target if target.is_file() else None

    def main_checkout(self, target, root):
        """A file in a git worktree is shown from the main checkout when it exists there."""
        for folder in target.parents:
            if not folder.is_relative_to(root):
                break
            marker = folder / ".git"
            if marker.is_dir():
                break
            if marker.is_file():
                gitdir = marker.read_text(errors="replace").partition("gitdir:")[2].strip()
                repo = Path(gitdir.partition("/.git/worktrees/")[0])
                candidate = repo / target.relative_to(folder)
                if "/.git/worktrees/" in gitdir and repo.is_relative_to(root) and candidate.is_file():
                    return candidate.resolve()
                break
        return target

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
        target = self.locate(path)
        if target is None:
            return None
        info = {**self.describe(target), "obsidian": self.obsidian(target), "kind": "binary", "text": ""}
        with target.open("rb") as file:
            raw = file.read(TEXT_LIMIT + 1)
        if b"\0" in raw[:8192]:
            return info
        info["kind"] = "markdown" if target.suffix in MARKDOWN else "text"
        info["cut"] = len(raw) > TEXT_LIMIT
        info["text"] = raw[:TEXT_LIMIT].decode("utf-8", errors="replace")
        return info
