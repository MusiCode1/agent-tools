"""Read and score private discovery metadata for a verified Recoll generation."""
import hashlib
import json
import re
import unicodedata
from pathlib import Path

MAX_DOCUMENTS = 600
MAX_CANDIDATES = 12
MAX_DOCUMENT_BYTES = 64_000
MAX_SNAPSHOT_BYTES = 8_000_000
WORD = re.compile(r"[^\W_]+(?:[-_.][^\W_]+)*", re.UNICODE)
REPO_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\Z")
REVISION = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
DIGEST = re.compile(r"[0-9a-f]{64}\Z")
FIELDS = ("description", "keywords_he", "keywords_en", "aliases", "symptoms",
          "questions", "entities", "intents")
SEARCH_FIELDS = FIELDS[1:]
GENERIC = frozenset(("guide", "documentation", "readme", "overview", "setup", "information",
                     "help", "troubleshooting", "technical", "מדריך", "תיעוד", "עזרה", "מידע",
                     "הגדרות", "הוראות", "כללי", "תקלה"))
ALIAS_WORDING = re.compile(
    r"\b(?:also (?:called|known as)|a\.?k\.?a\.?|aliases?|נקרא גם|מכונה גם|כינוי)\b",
    re.IGNORECASE,
)


def read_json(path, limit=MAX_SNAPSHOT_BYTES):
    with Path(path).open("rb") as handle:
        raw = handle.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("JSON too large")
    result = json.loads(raw)
    if not isinstance(result, dict):
        raise ValueError("Expected a JSON object")
    return result, hashlib.sha256(raw).hexdigest()


def synced_revisions(state):
    root = Path(state)
    if (root / "checkout.json").exists():
        return {}
    receipt, _ = read_json(root / "repos.json")
    if receipt.get("schema") != 1 or not isinstance(receipt.get("repositories"), dict):
        return {}
    return {repo: row.get("synced_revision") for repo, row in receipt["repositories"].items()
            if isinstance(row, dict) and row.get("sync_status") == "ok"}


def approved_paths(policy):
    """Only explicit technical-document paths can enter the sidecar."""
    if policy.get("schema") != 1 or not isinstance(policy.get("repositories"), dict):
        raise ValueError("Invalid enrichment policy")
    paths = set()
    for repo, files in policy["repositories"].items():
        if not REPO_NAME.fullmatch(repo) or not isinstance(files, list):
            raise ValueError("Invalid repository allowlist")
        for value in files:
            if not isinstance(value, str):
                raise ValueError("Invalid document path")
            parts = value.split("/")
            if (not all(part and not part.startswith(".") for part in parts)
                    or any(char in value for char in '\r\n\x00\\"')
                    or Path(value).suffix.lower() not in {".md", ".txt", ".rst", ".adoc"}):
                raise ValueError("Invalid document path")
            paths.add((repo, value))
    if len(paths) > MAX_DOCUMENTS:
        raise ValueError("Too many approved documents")
    return paths


def tokens(value):
    return tuple(word.casefold() for word in WORD.findall(unicodedata.normalize("NFC", value)))


def normalized(value):
    return " ".join(tokens(value))


def validated_metadata(response, body):
    """Require a verbatim source anchor for every generated item."""
    if not isinstance(response, dict) or set(response) != set(FIELDS):
        raise ValueError("Unexpected enrichment fields")
    result = {}
    anchors = {}
    seen = set()
    for field in FIELDS:
        values = [response[field]] if field == "description" else response[field]
        if not isinstance(values, list) or len(values) > 8:
            raise ValueError("Invalid enrichment item count")
        clean = []
        for item in values:
            if not isinstance(item, dict) or set(item) != {"value", "quote"}:
                continue
            value, quote = item["value"], item["quote"]
            maximum = 260 if field == "description" else 110
            if (not isinstance(value, str) or not 2 <= len(value) <= maximum or value != value.strip()
                    or any(unicodedata.category(char).startswith("C") for char in value)
                    or not isinstance(quote, str) or not 12 <= len(quote) <= 240 or quote not in body):
                continue
            key = normalized(value)
            if key in seen or key in GENERIC or not key or key.isdecimal():
                continue
            if field == "keywords_he" and not re.search("[א-ת]", value):
                continue
            if field == "keywords_en" and (not re.search("[A-Za-z]", value) or re.search("[א-ת]", value)):
                continue
            if field == "aliases" and (
                    not ALIAS_WORDING.search(quote) or f" {key} " not in f" {normalized(quote)} "):
                continue
            seen.add(key)
            clean.append(value)
            offset = body.find(quote)
            if body.find(quote, offset + 1) < 0:
                anchors[key] = [offset, offset + len(quote)]
        if not clean and field in {"description", "keywords_he", "keywords_en"}:
            raise ValueError("Empty enrichment field after validation")
        result[field] = clean[0] if field == "description" else clean
    result["source_offsets"] = anchors
    return result


def ranked_matches(snapshot, policy, policy_hash, indexed, synced, words):
    """Return bounded candidate hints. The caller must reselect from the primary index."""
    if snapshot.get("schema") != 1 or snapshot.get("policy_sha256") != policy_hash:
        return []
    query = tuple(word for word in tokens(" ".join(words)) if word not in GENERIC)
    if not query:
        return []
    permitted = approved_paths(policy)
    documents = snapshot.get("documents")
    if not isinstance(documents, list) or len(documents) > MAX_DOCUMENTS:
        return []
    matches = []
    for row in documents:
        if not isinstance(row, dict):
            continue
        repo, path = row.get("repository"), row.get("path")
        revision, digest = row.get("revision"), row.get("sha256")
        if (not isinstance(repo, str) or not isinstance(path, str) or (repo, path) not in permitted
                or not isinstance(revision, str) or not REVISION.fullmatch(revision)
                or revision != indexed.get(repo) or revision != synced.get(repo)
                or not isinstance(digest, str) or not DIGEST.fullmatch(digest)):
            continue
        metadata = row.get("metadata")
        if not isinstance(metadata, dict) or not isinstance(metadata.get("description"), str):
            continue
        hits = {}
        for field in SEARCH_FIELDS:
            entries = metadata.get(field)
            if not isinstance(entries, list) or len(entries) > 8:
                break
            for value in entries:
                if not isinstance(value, str) or len(value) > 110:
                    continue
                found = set(tokens(value)).intersection(query)
                if found:
                    hits[(field, value)] = found
        else:
            covered = set().union(*hits.values())
            if not covered:
                continue
            explanations = [{"field": field, "value": value, "terms": sorted(found)}
                            for (field, value), found in hits.items()]
            phrase = " ".join(query)
            score = (
                len(covered),
                any(normalized(item["value"]) == phrase for item in explanations),
                len(set().union(*(hits[key] for key in hits if key[0] in
                                  {"keywords_he", "keywords_en", "aliases"}))),
            )
            matches.append((score, repo, path, {
                "repository": repo, "path": path, "revision": revision, "sha256": digest,
                "description": metadata["description"], "matches": explanations,
                "source_offsets": metadata.get("source_offsets"),
                "keywords": [value for field in ("keywords_he", "keywords_en")
                             for value in metadata[field]
                             if isinstance(value, str) and len(value) <= 110],
            }))
    matches.sort(key=lambda hit: (tuple(-value for value in hit[0]), hit[1], hit[2]))
    return [hit[3] for hit in matches[:MAX_CANDIDATES]]


def complementary_matches(hint, words, source_terms):
    """Require full coverage, with at least one term supplied by enrichment."""
    missing = {word.casefold() for word in words} - source_terms
    matches = [{**entry, "terms": [term for term in entry["terms"] if term in missing]}
               for entry in hint["matches"] if missing.intersection(entry["terms"])]
    if not matches or set().union(*(entry["terms"] for entry in matches)) != missing:
        return []
    # Keep one explanation per newly covered term first, before repeated witnesses.
    # This leaves at most the query length of entries and retains complete coverage.
    needed, selected = set(missing), []
    for entry in matches:
        if needed.intersection(entry["terms"]):
            selected.append(entry)
            needed.difference_update(entry["terms"])
    return selected
