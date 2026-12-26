#!/usr/bin/env python3
"""Compare native Recoll search with the Python reference on real synthetic indexes."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import unittest

from test_comms_parity import native, reference
from test_sessions_parity import canonical


@unittest.skipUnless(shutil.which("recollindex"), "Recoll indexer required")
class KnowledgeParity(reference.NativeKnowledgeTest):
    maxDiff = 5000

    def compare(self, *args, code=0):
        self.env["ASK_RECOLL_WORKER"] = str(Path(os.environ["ASK_RECOLL_WORKER"]).resolve())
        self.env["COLUMNS"] = "80"
        baseline = subprocess.run([sys.executable, reference.ASK, *args], env=self.env, text=True,
                                  capture_output=True, timeout=15)
        result = native(args, self.env)
        self.assertEqual(baseline.returncode, code, baseline.stderr + baseline.stdout)
        self.assertEqual((baseline.returncode, baseline.stderr, canonical(baseline.stdout)),
                         (result.returncode, result.stderr, canonical(result.stdout)), args)
        return result.stdout

    def ask(self, *args, code=0):
        return json.loads(self.compare("--knowledge", "--json", *args, code=code))

    def test_diary_search_and_status(self):
        self.note("one/entry.txt", "a synthetic diary entry with testneedle")
        self.note("two/entry.txt", "another entry with testneedle")
        self.index()
        self.conf.rename(self.home / ".recoll-diary")
        for args in [("--diary", "testneedle"), ("--diary", "--json", "testneedle"), ("--diary", "--status", "--json")]:
            self.compare(*args)

    def test_linked_checkouts_deduplicate_only_equal_documents(self):
        for root in ("checkout", "fork", "changed", "independent"):
            self.note(root + "/README.md", "linked widget" if root != "changed" else "changed widget")
        parent = self.data / "checkout" / ".git" / "worktrees"
        parent.mkdir(parents=True)
        (self.data / "independent" / ".git").mkdir()
        for root in ("fork", "changed"):
            marker = self.data / root / ".git"
            linked = parent / root
            linked.mkdir()
            (linked / "gitdir").write_text(str(marker))
            (linked / "commondir").write_text("../..")
            marker.write_text("gitdir: " + str(linked))
        self.index()
        hits = self.ask("widget")["results"][0]["hits"]
        self.assertEqual(len(hits), 3)
        equivalent = {hit["path"].split("/")[-2] for hit in hits if hit.get("copies")}
        self.assertTrue(equivalent in ({"checkout"}, {"fork"}))

    def test_status_text_and_partial_failure(self):
        self.note("wiki/runbook.md", kind="runbook", space="wiki", lifecycle="current", audience="agents")
        self.index()
        self.compare("--knowledge", "--status", "--json")
        self.compare("--knowledge", "--status")
        self.compare("widget", "--project", "elsewhere", "--json")
        db = self.home / "broken.db"
        db.write_text("invalid database fixture")
        self.env["SESSIONS_DB_URL"] = db.as_uri()
        self.compare("widget", "--json")
        self.compare("--knowledge", "--compact", "widget", "--max-output", "350")
        self.compare("--knowledge", "--compact", "widget", "--max-output", "2", code=2)


if __name__ == "__main__":
    unittest.main()
