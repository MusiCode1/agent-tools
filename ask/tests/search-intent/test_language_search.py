#!/usr/bin/env python3
"""Exercise the product entry points using only a disposable synthetic index."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import fixture

ROOT = Path(__file__).resolve().parents[3]
ASK = ROOT / "ask/ask"
DOCS = [
    ("Twin", "wiki/one/match.html", "reference", "wiki", "current", "agents", "fable worktree exact"),
    ("Twin", "wiki/two/match.html", "reference", "wiki", "current", "agents", "fable ב־worktree extended"),
    ("Other dash", "wiki/other.html", "reference", "wiki", "current", "agents", "fable וב-worktree"),
    ("Old", "wiki/history/old.html", "reference", "wiki", "history", "agents", "fable ב־worktree"),
    ("Manual", "library/manual.html", "guide", "library", "current", "agents", "fable ב־worktree"),
    ("Lookalike", "wiki/noise.html", "reference", "wiki", "current", "agents", "fable trust משקל clothworktree"),
    ("Prefix", "wiki/prefix.html", "reference", "wiki", "current", "agents", "fable לבדיקות"),
    ("Alias", "wiki/crystal.html", "reference", "wiki", "current", "agents", "quartz גיבוש salt"),
    ("Other sense", "wiki/glass.html", "reference", "wiki", "current", "agents", "glass גיבוש"),
    ("Flags", "wiki/flags.html", "reference", "wiki", "current", "agents",
     " ".join(["padding"] * 90) + " --label --preview --max-output --no-verify literal &amp; tail"),
]


class LanguageSearchTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="ask-language-")
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name).resolve()
        with patch.object(fixture, "DOCS", DOCS):
            cls.env = fixture.create(cls.root)
        aliases = cls.root / "aliases.json"
        aliases.write_text(json.dumps([{"context": ["quartz"], "term": "crystal", "aliases": ["גיבוש"]}]))
        cls.env["ASK_LANGUAGE_ALIASES"] = str(aliases)

    def cli(self, term, *flags, json_output=True, executable=ASK, env=None):
        command = [str(executable), "--knowledge", *(("--json",) if json_output else ()),
                   "-n", "8", *flags, "--", term]
        result = subprocess.run(command, env=env or self.env, capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        return json.loads(result.stdout)["results"][0] if json_output else result.stdout

    @staticmethod
    def names(reply):
        return [Path(hit["path"]).name for hit in reply["hits"]]

    def test_partial_original_results_are_kept_in_order(self):
        flags = ("--facts", "--space", "wiki", "--lifecycle", "current")
        original = self.cli("fable worktree", "--original", *flags)
        adaptive = self.cli("fable worktree", *flags)
        self.assertEqual(self.names(original), ["match.html", "other.html"])
        self.assertEqual(self.names(adaptive), ["match.html", "other.html", "match.html"])
        self.assertEqual(adaptive["hits"][:2], original["hits"])
        self.assertEqual(adaptive["language"]["status"], "expanded")
        forms = {form for row in adaptive["language"]["additions"] for form in row["alternatives"]}
        self.assertEqual(forms, {"ב־worktree"})
        self.assertEqual(self.names(self.cli("fable worktree", "--history")), ["old.html"])
        if old := os.getenv("ASK_LANGUAGE_BASELINE"):
            self.assertEqual(self.names(self.cli("fable worktree", *flags, executable=old)),
                             self.names(original))

    def test_prefixes_scope_and_negative_controls(self):
        self.assertEqual(self.names(self.cli("fable בדיקות")), ["prefix.html"])
        self.assertEqual(self.names(self.cli("quartz crystal")), ["crystal.html"])
        for query in ("glass crystal", "fable שקל", "fable rust"):
            self.assertEqual(self.names(self.cli(query)), [], query)
        self.assertEqual(self.cli("fable worktree", "--document-since", "2099-01-01")["hits"], [])
        self.assertIn("manual.html", self.names(self.cli("fable worktree", "--document-media")))

    def test_literal_syntax_and_partial_expansion(self):
        for query in ('"fable worktree"', "fable AND worktree", "fable -worktree",
                      "fable (worktree OR trust)", "fable worktree*", "filename:match.html worktree",
                      "fable repo/worktree", "fable README.md", "fable --preview", "fable --no-verify"):
            with self.subTest(query=query):
                self.assertEqual(self.cli(query), self.cli(query, "--original"))
        env = {**self.env, "ASK_LANGUAGE_ALIASES": str(self.root / "absent.json")}
        partial = self.cli("fable worktree", env=env)
        self.assertEqual(partial["language"], {"status": "partial", "error_code": "EXPANSION_FAILED"})
        self.assertEqual(partial["hits"], self.cli("fable worktree", "--original")["hits"])

    def test_indexed_text_preserves_flags_in_all_output_formats(self):
        for flag in ("--label", "--preview", "--max-output", "--no-verify"):
            with self.subTest(flag=flag):
                term = flag.removeprefix("--")
                result = self.cli(term, "--original", "--context", "120")
                snippet = result["hits"][0]["snippets"][0]
                self.assertEqual(snippet["provenance"], "indexed")
                self.assertIn(flag, snippet["text"])
                self.assertIn(flag, self.cli(term, "--compact", "--max-output", "320", json_output=False))
                self.assertIn(flag, self.cli(term, "--context", "2", json_output=False))
                self.assertIn(flag, self.cli(term, "--context", "120", "--max-output", "1300")
                              ["hits"][0]["snippets"][0]["text"])

    def test_web_and_remote_cli_use_the_same_engine_and_paths(self):
        sys.path.insert(0, str(ROOT / "ask-web"))
        try:
            import runpy
            web = runpy.run_path(str(ROOT / "ask-web/ask-web"))
        finally:
            sys.path.pop(0)
        with patch.dict(os.environ, self.env, clear=True):
            server = web["Search"]({"ask": str(ASK), "roots": [str(self.root / "corpus")], "obsidian": {}})
            for term, intent, flags in (("fable worktree", "", ["--document-media"]),
                                        ("quartz crystal", "facts", ["--facts"])):
                for original in (False, True):
                    cli_flags = [*flags, "--context", "16", *(["--original"] if original else [])]
                    expected = self.cli(term, *cli_flags)
                    reply = server.search("docs", term, "", 8, intent, original)
                    self.assertEqual([hit["path"] for hit in reply["hits"]],
                                     [hit["path"] for hit in expected["hits"]])
                    self.assertEqual([hit["text"] for hit in reply["hits"]],
                                     [" … ".join(s["text"] for s in hit["snippets"]) for hit in expected["hits"]])
                    remote = server.cli(["--knowledge", "--json", "-n", "8", *cli_flags, "--", term], ["knowledge"])
                    self.assertEqual(remote["code"], 0, remote["stderr"])
                    self.assertEqual(json.loads(remote["stdout"])["results"][0]["hits"], expected["hits"])
                    for hit in reply["hits"]:
                        self.assertEqual(server.documents.read(hit["path"])["path"], hit["path"])


if __name__ == "__main__":
    unittest.main()
