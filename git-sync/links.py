"""Markdown links to a note that moved or was deleted.

A note moves from `old` to `new`. Every relative Markdown link that pointed at `old` is rewritten to
reach `new` from the file that holds it. So are the links inside the moved note itself, which were
written relative to its old folder, and the bare file names that Obsidian writes when it updates a
link in its "shortest path" format. A link that already reaches an existing file is never touched,
so the rewrite can run again on its own output and change nothing.

Wiki links (`[[name]]`) are not rewritten: Obsidian resolves them by name, not by folder.
"""
from __future__ import annotations

import posixpath
import re
from urllib.parse import quote, unquote

# [text](target) and ![alt](target), with an optional "title". A target is either <in angle
# brackets> or has no spaces, and may hold one level of balanced parentheses.
LINK = re.compile(r'(!?\[[^\]\n]*\]\()(<[^<>\n]*>|[^\s()<>]*(?:\([^\s()]*\)[^\s()<>]*)*)((?:[ \t]+"[^"\n]*")?\))')
FENCE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})")
CODE_SPAN = re.compile(r"(`+)(?:(?!\1).)*?\1")
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


class Tree:
    """The files of the result, and the folders that hold them."""

    def __init__(self, files):
        self.files = set(files)
        self.folders = {folder for f in self.files for folder in _parents(posixpath.dirname(f))}

    def __contains__(self, path):
        return path in self.files or path in self.folders


def _parents(folder):
    while folder:
        yield folder
        folder = posixpath.dirname(folder)


def resolve(folder, path):
    """The repository path that `path`, written in a file in `folder`, points at; None if outside."""
    if not path or path.startswith(("/", "#")) or SCHEME.match(path):
        return None
    joined = posixpath.normpath(posixpath.join(folder, unquote(path)))
    if joined == "." or joined == ".." or joined.startswith("../"):
        return None
    return joined


def _split(target):
    angle = target.startswith("<") and target.endswith(">")
    raw = target[1:-1] if angle else target
    path, hash_, fragment = raw.partition("#")
    return angle, path, hash_ + fragment


def _render(angle, folder, path, fragment):
    relative = posixpath.relpath(path, folder or ".")
    return f"<{relative}{fragment}>" if angle else quote(relative) + fragment


def relink(name, text, moves, tree, origin=None, deleted=frozenset()):
    """Rewrite the links of note `name` for `moves` ({old: new}). Returns (text, broken targets).

    origin: where the note was before it moved, if it did; its relative links were written there.
    tree: the files of the result (a Tree). deleted: notes deleted on purpose, reported as broken.
    """
    folder = posixpath.dirname(name)
    before = posixpath.dirname(origin) if origin else folder
    by_name = {}
    for new in moves.values():
        by_name.setdefault(posixpath.basename(new), []).append(new)
    broken = []

    def fix(match):
        angle, path, fragment = _split(match.group(2))
        here = resolve(folder, path)
        if here is None or here in tree:
            return match.group(0)
        for base in dict.fromkeys((folder, before)):
            target = resolve(base, path)
            if target is None:
                continue
            if target in moves and moves[target] in tree:
                return match.group(1) + _render(angle, folder, moves[target], fragment) + match.group(3)
            if base != folder and target in tree:
                return match.group(1) + _render(angle, folder, target, fragment) + match.group(3)
            if target in deleted:
                broken.append(path)
                return match.group(0)
        # Obsidian's "shortest path": the file name alone when it is unique in the vault, and the
        # path from the vault's root when it is not. Only a note that moved is looked up this way.
        bare = posixpath.normpath(unquote(path))
        found = (by_name.get(bare) or by_name.get(bare + ".md") or []) if "/" not in bare else \
            [new for new in moves.values() if new in (bare, bare + ".md")]
        if len(found) == 1 and found[0] in tree:
            return match.group(1) + _render(angle, folder, found[0], fragment) + match.group(3)
        return match.group(0)

    out, fence = [], None
    for line in text.splitlines(keepends=True):
        opening = FENCE.match(line)
        if opening and (fence is None or opening.group(1).startswith(fence)):
            fence = opening.group(1)[0] * 3 if fence is None else None
            out.append(line)
        elif fence is not None or "](" not in line:
            out.append(line)
        else:
            parts, last = [], 0
            for span in CODE_SPAN.finditer(line):
                parts += [LINK.sub(fix, line[last:span.start()]), span.group(0)]
                last = span.end()
            out.append("".join(parts) + LINK.sub(fix, line[last:]))
    return "".join(out), broken


def relink_bytes(name, data, moves, tree, origin=None, deleted=frozenset()):
    """relink() for file content; text that is not UTF-8 is left as it is."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return data, []
    result, broken = relink(name, text, moves, tree, origin, deleted)
    return result.encode("utf-8"), broken
