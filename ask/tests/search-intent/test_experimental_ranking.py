#!/usr/bin/env python3
"""Unit contracts for experimental ranking on a frozen Recoll result stream."""
import os
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch


ASK = runpy.run_path(str(Path(__file__).resolve().parents[2] / "ask"))
SEARCH = ASK["search_knowledge"]


def document(path, body, *, title="quartz mode", **fields):
    mtype = "text/html" if path.endswith(".html") else "text/plain"
    return {"url": f"file:///fixture/{path}", "title": title, "body": body, "mtype": mtype, **fields}


class Query:
    def __init__(self, docs):
        self.docs = docs
        self.executions = []
        self.snippet_calls = []

    def execute(self, term, *, stemming):
        self.executions.append((term, stemming))
        return len(self.docs)

    def __iter__(self):
        return iter(self.docs)

    def getsnippets(self, doc, *, maxoccs, ctxwords, nohl):
        self.snippet_calls.append((doc["url"], ctxwords))
        return [(1, "", doc["body"])] if doc["body"] else []


class ExperimentalRanking(unittest.TestCase):
    def search(self, docs, *, limit=3, options=None, **private):
        query = Query(docs)
        with patch.dict(SEARCH.__globals__, {"recoll_metadata": lambda *_: {"metadata": "ok"}}):
            result = SEARCH(None, query, "/fixture", "quartz mode", limit, 10, True,
                            options or {}, **private)
        return result, query

    def test_same_scan_and_eligibility_with_body_match_and_diversity(self):
        metadata_only = document("notes/a.html", "different words")
        repeated = [document(f"notes/{name}.html", "quartz mode requires review")
                    for name in ("b", "c", "d")]
        code = document("src/limits.py", "quartz mode has a limit")
        archived = document("wiki/archive/old.html", "quartz mode used to be unlimited", lifecycle="history")
        docs = [metadata_only, archived, *repeated, repeated[-1], code]
        trace = {}
        result, query = self.search(docs, experimental_ranking=True, ranking_trace=trace)
        self.assertEqual(query.executions, [("quartz mode", 1)])
        self.assertEqual(result["scanned"], len(docs))
        self.assertEqual(trace["scanned"][1], ("/fixture/wiki/archive/old.html", ""))
        eligible = trace["eligible"]
        self.assertNotIn(trace["scanned"][1], eligible)
        self.assertEqual(len(eligible), 6)
        self.assertEqual(trace["candidates"], list(dict.fromkeys(eligible)))
        self.assertEqual(trace["baseline"][0], ("/fixture/notes/a.html", ""))
        self.assertEqual(trace["experimental"][:2],
                         [("/fixture/notes/b.html", ""), ("/fixture/src/limits.py", "")])
        self.assertEqual([hit["path"] for hit in result["hits"]],
                         [path for path, _ in trace["experimental"]])
        self.assertEqual(len([call for call in query.snippet_calls if call[1] == 24]), 5)
        self.assertTrue(result["truncated"])
        self.assertNotIn("ranking_trace", result)

    def test_scan_cap_is_applied_before_ranking(self):
        docs = [document(f"{i}.html", "other words") for i in range(3)]
        docs.append(document("strong.html", "quartz mode"))
        trace = {}
        with patch.dict(SEARCH.__globals__, {"KNOWLEDGE_SCAN_MAX": 3}):
            result, _ = self.search(docs, experimental_ranking=True, ranking_trace=trace)
        self.assertTrue(result["scan_capped"])
        self.assertTrue(result["truncated"])
        self.assertEqual(trace["scan_cap"], result["scanned"])
        self.assertEqual(trace["scanned"], trace["candidates"])
        self.assertEqual(trace["baseline"], trace["experimental"])

    def test_intent_authority_over_equal_body_match(self):
        draft = document("draft.html", "quartz mode", kind="decision",
                         lifecycle="current", kbstatus="proposed")
        accepted = document("official.html", "quartz mode", kind="decision",
                            lifecycle="current", kbstatus="accepted")
        result, _ = self.search([draft, accepted], options={"intent": "decisions"},
                                experimental_ranking=True)
        self.assertEqual([hit["decision_status"] for hit in result["hits"]], ["accepted", "proposed"])

    def test_stable_tie_preserves_internal_document_identity(self):
        docs = [document("bundle.html", "quartz mode", ipath=name) for name in ("z", "a")]
        orders = []
        for rows in (docs, docs[::-1]):
            trace = {}
            self.search(rows, limit=2, experimental_ranking=True, ranking_trace=trace)
            self.assertEqual(len(trace["candidates"]), 2)
            orders.append(trace["experimental"])
        self.assertEqual(orders[0], orders[1])
        self.assertEqual([ipath for _, ipath in orders[0]], ["a", "z"])

    def test_default_and_exact_query_keep_legacy_order_and_snippet_budget(self):
        docs = [document("a.html", "other words"), document("b.html", "quartz mode")]
        with patch.dict(os.environ, {"ASK_EXPERIMENTAL_RANKING": "1"}):
            result, query = self.search(docs, limit=1, options={"experimental_ranking": True})
        self.assertEqual(result["hits"][0]["path"], "/fixture/a.html")
        self.assertEqual(query.snippet_calls, [(docs[0]["url"], 10)])
        trace = {}
        exact, query = self.search(docs, limit=1, options={"exact_query": True},
                                   experimental_ranking=True, ranking_trace=trace)
        self.assertEqual(exact, result)
        self.assertEqual(trace["baseline"], trace["experimental"])
        self.assertEqual(query.snippet_calls, [(docs[0]["url"], 10)])

    def test_troubleshoot_trace_includes_existing_final_snippet_sort(self):
        docs = [document("a.html", "other words"), document("b.html", "quartz mode")]
        trace = {}
        result, _ = self.search(docs, options={"intent": "troubleshoot"}, ranking_trace=trace)
        self.assertEqual(trace["baseline"], [("/fixture/b.html", ""), ("/fixture/a.html", "")])
        self.assertEqual([hit["path"] for hit in result["hits"]], [p for p, _ in trace["baseline"]])


if __name__ == "__main__":
    unittest.main()
