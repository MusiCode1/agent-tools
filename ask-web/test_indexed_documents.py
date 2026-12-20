#!/usr/bin/env python3
"""Verify that mapped search results open the exact document from their index generation."""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_ask_web import load_server
from documents import IndexedDocumentUnavailable

ASK = Path(__file__).resolve().parents[1] / "ask" / "ask"
REMOTE = "https://example.test/team/source"
DOCS = ("deploy/runtime/README.md", "deploy/runtime/.recoll/example-docs/sample.md", "next/README.md")


class IndexedDocumentsTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup((temp := tempfile.TemporaryDirectory()).cleanup)
        self.home = Path(temp.name)
        self.projects = self.home / "projects"
        self.origin = self.projects / "source"
        self.repo = self.projects / "checkouts/selected"
        self.repo.mkdir(parents=True)
        self.git("init", "-q")
        self.git("remote", "add", "origin", REMOTE)
        self.raw = {}
        for i, relative in enumerate(DOCS):
            target = self.repo / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            self.raw[relative] = f"# Unique {i}\r\n\r\nproofneedle   & text\n".encode()
            target.write_bytes(self.raw[relative])
        (self.repo / ".env").write_text("private")
        (self.repo / "alias.md").symlink_to(DOCS[0])
        self.commit("published")
        self.old = self.git("rev-parse", "HEAD")
        self.web = load_server()
        self.config = {**self.web.DEFAULTS, "roots": [str(self.projects)], "ask": str(ASK),
                       "indexed_repositories": {"source": {"index_root": str(self.origin),
                                                          "git_root": str(self.repo), "remote": REMOTE}}}
        self.search = self.web.Search(self.config, b"fixture key")

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], text=True).strip()

    def commit(self, message):
        self.git("add", ".")
        self.git("-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", "commit", "-qm", message)

    def hit(self, relative, raw=None, **changes):
        path = str(self.origin / relative)
        if raw is None:
            raw = self.raw[relative]
        proof = {"path": path, "repository": "source", "revision": self.old,
                 "sha256": hashlib.sha256(raw).hexdigest(), **changes}
        return {"path": path, "title": "Shared title", "document_proof": proof,
                "snippets": [{"text": "indexed excerpt", "provenance": "indexed"}]}

    def rows(self, *hits):
        return self.search.document_reply({"source": "knowledge", "hits": hits})["hits"]

    def test_exact_paths_win_over_working_tree_and_other_copies(self):
        self.origin.mkdir()
        conflicting = self.origin / DOCS[0]
        conflicting.parent.mkdir(parents=True)
        conflicting.write_text("unverified local duplicate")
        (self.repo / DOCS[0]).write_text("changed checked-out version")
        self.commit("synced but unindexed")
        rows = self.rows(*(self.hit(relative) for relative in DOCS))
        self.assertEqual([row["path"] for row in rows], [str(self.origin / part) for part in DOCS])
        for row, relative in zip(rows, DOCS):
            read = self.search.read_document(row["reader"])
            self.assertEqual(read["path"], row["path"])
            self.assertEqual(read["text"].encode(), self.raw[relative])
        (self.repo / DOCS[0]).unlink()
        self.assertEqual(self.search.read_document(rows[0]["reader"])["text"].encode(), self.raw[DOCS[0]])

    def test_anchor_is_validated_against_the_signed_version(self):
        hit = self.hit(DOCS[0])
        hit["source_anchor"] = {"start_line": 3, "end_line": 3, "text": "proofneedle   & text"}
        hit["match_provenance"] = {"mode": "partial", "matches": []}
        hit["enrichment"] = {"description": "Generated metadata", "matched_keywords": ["additional"]}
        row, = self.rows(hit)
        self.assertEqual(row["source_anchor"], {"start_line": 3, "end_line": 3})
        self.assertEqual(row["enrichment"], hit["enrichment"])
        self.assertEqual(row["match_provenance"], hit["match_provenance"])
        self.assertNotIn("Generated metadata", row["text"])
        (self.repo / DOCS[0]).write_text("new unindexed content")
        self.commit("changed")
        read = self.search.read_document(row["reader"])
        self.assertEqual(read["source_anchor"], row["source_anchor"])
        self.assertEqual(read["text"].encode(), self.raw[DOCS[0]])

        hit["source_anchor"]["text"] = "Generated metadata"
        bad, = self.rows(hit)
        self.assertIsNone(bad["source_anchor"])
        self.assertNotIn("source_anchor", self.search.read_document(bad["reader"]))
        self.assertEqual(self.search.read_document(bad["reader"])["text"].encode(), self.raw[DOCS[0]])

    def test_missing_stale_and_conflicting_proof_fails_closed(self):
        unrelated = self.hit(DOCS[0])
        unrelated.pop("document_proof")
        wrong_scope = self.hit(DOCS[0], repository="another")
        other_file = self.hit(DOCS[1])
        other_file["path"] = str(self.origin / DOCS[0])
        for bad in (unrelated, wrong_scope, other_file,
                    self.hit(DOCS[0], b"changed content"),
                    self.hit(DOCS[0], revision="f" * 40),
                    self.hit("missing.md", b"no matching object")):
            with self.subTest(path=bad["path"]):
                row, = self.rows(bad)
                self.assertEqual(row["text"], "")
                with patch.object(self.search, "ask") as ask:
                    with self.assertRaises(IndexedDocumentUnavailable):
                        self.search.read_document(row["reader"])
                    ask.assert_not_called()

    def test_root_proof_cannot_be_forged_and_policy_is_rechecked(self):
        row, = self.rows(self.hit(DOCS[0]))
        token, signature = row["reader"].split(".")
        replacement = "1" if signature[-1] == "0" else "0"
        for invalid in (token + "." + signature[:-1] + replacement, str(self.origin / DOCS[0])):
            with self.assertRaises(IndexedDocumentUnavailable):
                self.search.documents.read(invalid)
        self.assertEqual(self.rows(self.hit(".env", b"private")), [])
        self.assertEqual(self.rows(self.hit(f"../source/{DOCS[0]}", b"traversal")), [])
        self.assertEqual(self.rows(self.hit("alias.md", DOCS[0].encode()))[0]["text"], "")
        (self.repo / DOCS[0]).unlink()
        (self.repo / DOCS[0]).symlink_to("/etc/passwd")
        with self.assertRaises(IndexedDocumentUnavailable):
            self.search.read_document(row["reader"])
        self.git("remote", "set-url", "origin", "https://example.test/other/source")
        with self.assertRaises(IndexedDocumentUnavailable):
            self.search.read_document(self.rows(self.hit(DOCS[1]))[0]["reader"])

    def test_unauthorized_config_and_legacy_paths(self):
        with self.assertRaises(ValueError):
            self.web.Search({**self.config, "roots": [str(self.home / "elsewhere")]}, b"fixture key")
        legacy = self.projects / "plain.md"
        legacy.write_text("unmapped")
        self.assertEqual(self.search.read_document(str(legacy))["text"], "unmapped")
        self.assertEqual(self.search.document_reply({"source": "diary", "hits": [self.hit(DOCS[0])]}),
                         {"hits": []})

    def test_real_recoll_two_generations_and_legacy_links(self):
        if shutil.which("recollindex") is None:
            self.skipTest("Recoll indexer unavailable")
        try:
            import recoll.recoll  # noqa: F401
        except ImportError:
            self.skipTest("Recoll Python bindings unavailable")
        for relative, heading in ((DOCS[0], b"cedar-relay"), (DOCS[2], b"granite-relay calibration procedure")):
            self.raw[relative] = b"# " + heading + b"\r\n\r\nproofneedle   & text\n"
            (self.repo / relative).write_bytes(self.raw[relative])
        (self.repo / "split-identifier.txt").write_text("granite relay calibration procedure")
        self.commit("recovery fixtures")
        self.old = self.git("rev-parse", "HEAD")
        state = self.home / "refresh"
        state.mkdir()
        shutil.copytree(self.repo, self.origin, ignore=shutil.ignore_patterns(".git", ".env", "alias.md"))
        base = self.home / ".recoll"
        generations = base / "ask-generations"
        generations.mkdir(parents=True)
        (base / "ask-read.lock").touch()
        active = base / "ask-active"

        def publish(label, revision, receipt=True):
            confdir = generations / f"generation-{label}"
            confdir.mkdir()
            (confdir / "mimeconf").write_text("[index]\ntext/markdown = internal text/plain\n")
            (confdir / "recoll.conf").write_text(f"topdirs = {self.origin}\nskippedNames = .git\n")
            subprocess.run(["recollindex", "-c", confdir], check=True, capture_output=True)
            if receipt:
                marker = {"schema": 1, "metadata": "ok", "last_index_success": "2025-01-01T10:00:00Z",
                          "repositories": {"source": revision}}
                (confdir / "ask-index-status.json").write_text(json.dumps(marker))
            active.unlink(missing_ok=True)
            active.symlink_to(confdir)

        environment = {"HOME": str(self.home), "ASK_REFRESH_STATE": str(state)}
        with patch.dict(os.environ, environment, clear=True):
            (state / "repos.json").write_text(json.dumps(
                {"schema": 1, "repositories": {"source": {"synced_revision": "e" * 40}}}))
            publish("first", self.old)
            results = self.search.search("docs", "proofneedle", "", 20)["hits"]
            lookup = {row["path"]: row["reader"] for row in results}
            target = str(self.origin / DOCS[0])
            self.assertEqual(set(lookup), {str(self.origin / doc) for doc in DOCS})
            previous = lookup[target]
            anchor = self.search.read_document(previous)["source_anchor"]
            self.assertEqual(anchor, {"start_line": 3, "end_line": 3})
            self.assertEqual(self.search.read_document(target)["text"].encode(), self.raw[DOCS[0]])

            policy = self.home / "policy.json"
            policy.write_text(json.dumps({"schema": 1, "repositories": {"source": [DOCS[0]]}}))
            snapshot = self.home / "enrichment.json"
            raw = self.raw[DOCS[0]]
            query = "cedardiscovery"
            start = raw.index(b"proofneedle")
            snapshot.write_text(json.dumps({
                "schema": 1,
                "policy_sha256": hashlib.sha256(policy.read_bytes()).hexdigest(),
                "documents": [{"repository": "source", "path": DOCS[0], "revision": self.old,
                               "sha256": hashlib.sha256(raw).hexdigest(),
                               "metadata": {"description": "Generated metadata", "keywords_he": ["תרגול"],
                                            "keywords_en": [query], "aliases": [], "symptoms": [], "questions": [],
                                            "entities": [], "intents": [], "source_offsets": {query: [start, start + 11]}}}],
            }))
            enrichment_env = {"ASK_ENRICHMENT_INDEX": str(snapshot), "ASK_ENRICHMENT_POLICY": str(policy),
                              "ASK_ENRICHMENT_PROJECTS": str(self.projects)}
            argv = ["--knowledge", "--json", "--", query]
            with patch.dict(os.environ, enrichment_env):
                (state / "repos.json").write_text(json.dumps({"schema": 1, "repositories": {
                    "source": {"sync_status": "ok", "synced_revision": self.old},
                }}))
                denied = self.search.cli(argv, ["diary"])
                self.assertNotEqual(denied["code"], 0)
                self.assertNotIn(query, denied["stdout"])
                permitted = self.search.cli(argv, ["knowledge"])
                self.assertEqual(permitted["code"], 0, permitted["stderr"])
                hit, = json.loads(permitted["stdout"])["results"][0]["hits"]
                self.assertEqual(hit["enrichment"]["matched_keywords"], [query])
                self.assertEqual(hit["source_anchor"]["start_line"], 3)
                self.assertNotIn("reader", hit)
                cli = self.search.cli(["--reader-receipts", *argv], ["knowledge"])
                self.assertEqual(cli["code"], 0, cli["stderr"])
                hit, = json.loads(cli["stdout"])["results"][0]["hits"]
                signed = hit["reader"]
                reading = self.search.cli(["doc", signed], ["knowledge"])
                self.assertIn("3: proofneedle   & text", reading["stdout"])
                self.assertNotIn(query, reading["stdout"])
                later = self.search.cli(["doc", signed, "--start", "3"], ["knowledge"])
                self.assertNotIn("1: # Unique", later["stdout"])
                self.assertIn("3: proofneedle   & text", later["stdout"])
                for args, scope in ((["doc", signed], ["diary"]), (["doc", "indexed:/etc/passwd"], ["knowledge"])):
                    rejected = self.search.cli(args, scope)
                    self.assertNotEqual(rejected["code"], 0)
                    self.assertEqual(rejected["stdout"], "")
                result, = self.search.search("docs", query, "", 20)["hits"]
                self.assertEqual(result["path"], target)
                self.assertEqual(result["source_anchor"], anchor)
                self.assertEqual(self.search.read_document(result["reader"])["text"].encode(), raw)

            flexible_query = "how can i find information about the granite-relay calibration procedure"
            enrichment_query = "cedar-relay cedardiscovery"

            def cli_result(query, *flags):
                call = self.search.cli(["--knowledge", "--json", *flags, "--", query], ["knowledge"])
                self.assertEqual(call["code"], 0, call)
                return json.loads(call["stdout"])["results"][0]

            def cli_paths(result):
                return [str(self.home / row["path"]) for row in result["hits"]]

            for flexible, enriched in ((False, False), (False, True), (True, False), (True, True)):
                controls = {key: value if enriched else "" for key, value in enrichment_env.items()}
                controls.update(ASK_FLEXIBLE_SEARCH=str(int(flexible)), ASK_SEARCH_TELEMETRY="1")
                with self.subTest(flexible=flexible, enriched=enriched), patch.dict(os.environ, controls):
                    recovered = cli_result(flexible_query)
                    discovered = cli_result(enrichment_query)
                    self.assertEqual(cli_paths(recovered),
                                     [str(self.origin / DOCS[2])] if flexible else [])
                    self.assertEqual(cli_paths(discovered), [target] if enriched else [])
                    self.assertEqual(recovered["search_telemetry"]["flexible"]["new_candidates"], int(flexible))
                    self.assertEqual(discovered["search_telemetry"]["enrichment"]["new_candidates"], int(enriched))
                    for query in (flexible_query, enrichment_query):
                        self.assertEqual(cli_result(query, "--original")["hits"], [])
                        self.assertEqual(cli_result(query, "--document-since", "2099-01-01")["hits"], [])
                    self.assertEqual(cli_result("unrelated-relay cedardiscovery")["hits"], [])
                    if enriched:
                        row, = self.search.search("docs", enrichment_query, "", 5)["hits"]
                        self.assertEqual(row["enrichment"]["matched_keywords"], ["cedardiscovery"])
                        self.assertEqual(row["match_provenance"]["matches"][0]["term"], "cedar-relay")
                        self.assertEqual(row["source_anchor"], anchor)
                        self.assertEqual(self.search.read_document(row["reader"])["text"].encode(), raw)
                    if flexible:
                        row, = recovered["hits"]
                        self.assertEqual(row["match_provenance"]["mode"], "partial")
                        self.assertEqual(self.search.search("docs", flexible_query, "", 5)["hits"][0]["path"],
                                         str(self.origin / DOCS[2]))

            changed = b"# New generation\n\nproofneedle in second version\n"
            for root in (self.repo, self.origin):
                (root / DOCS[0]).write_bytes(changed)
            self.commit("new generation")
            publish("second", self.git("rev-parse", "HEAD"))
            with patch.dict(os.environ, {**enrichment_env, "ASK_SEARCH_TELEMETRY": "1"}):
                result = cli_result(enrichment_query)
                self.assertEqual(result["hits"], [])
                self.assertEqual(result["search_telemetry"]["enrichment"]["reason"], "generation_unavailable")
            self.assertEqual(self.search.read_document(target)["text"].encode(), changed)
            self.assertEqual(self.search.read_document(previous)["text"].encode(), self.raw[DOCS[0]])
            old_reading = self.search.cli(["doc", signed], ["knowledge"])
            self.assertIn(self.old, old_reading["stdout"])
            self.assertIn("3: proofneedle   & text", old_reading["stdout"])
            self.assertNotIn("second version", old_reading["stdout"])

            publish("stale-receipt", self.old)
            with self.assertRaises(IndexedDocumentUnavailable):
                self.search.read_document(target)
            publish("without-receipt", self.old, receipt=False)
            with self.assertRaises(IndexedDocumentUnavailable):
                self.search.read_document(target)


if __name__ == "__main__":
    unittest.main()
