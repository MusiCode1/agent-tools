#!/usr/bin/env python3
"""Compare the NDJSON executable with the installed Recoll Python bindings."""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import unittest

from recoll import recoll

BINARY = Path(sys.argv.pop(1)).resolve()
FIELDS = (
    "url ipath title mtype dbytes kind space lifecycle audience kbtitle kbdescription "
    "kbtags tags keywords rbdesc decision_status verified_on decided_on entity entities "
    "tool domain env kbstatus abstract"
).split()
CUSTOM_FIELDS = FIELDS[5:12] + FIELDS[14:-1]


class IndexFixture:
    def __init__(self, base):
        self.base = base
        self.generations = base / "ask-generations"
        self.generations.mkdir()
        (base / "ask-read.lock").touch()
        self.extractor = base / "extract"
        self.extractor.write_text(
            f"#!{sys.executable}\n"
            "from pathlib import Path\n"
            "import sys\n"
            "header = Path(sys.argv[1]).read_text().split('---', 2)[1]\n"
            "for line in header.splitlines():\n"
            "    if line:\n"
            "        key, value = line.split(':', 1)\n"
            "        print(f'{key} = {value.strip()}')\n"
        )
        self.extractor.chmod(0o700)

    def index(self, generation, docs):
        confdir = self.generations / generation
        confdir.mkdir()
        data = self.base / (generation + "-docs")
        data.mkdir()
        (confdir / "recoll.conf").write_text(
            f'topdirs = "{data}"\n'
            'indexallfilenames = 1\nindexstemminglanguages = english\n'
            f'metadatacmds = ; rclmulti1 = "{self.extractor}" %f\n'
        )
        (confdir / "fields").write_text(
            "[prefixes]\n" + "".join(f"{key} = XY{key.upper()}\n" for key in CUSTOM_FIELDS)
            + "[stored]\n" + "".join(f"{key} =\n" for key in CUSTOM_FIELDS)
        )
        for filename, body in docs.items():
            (data / filename).write_text(
                "---\nkind: runbook\nspace: wiki\nlifecycle: current\n"
                "kbtitle: Recovery guide\nkbdescription: Example instructions\n"
                "audience: agents\ndecision_status: accepted\n"
                f"---\n\n{body}\n"
            )
        subprocess.run(["recollindex", "-c", confdir, "-z"], capture_output=True, check=True, timeout=30)
        return confdir

    def publish(self, confdir):
        candidate = self.base / "ask-next"
        candidate.symlink_to(confdir)
        candidate.replace(self.base / "ask-active")


@contextlib.contextmanager
def worker():
    with subprocess.Popen([BINARY], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, encoding="utf-8") as process:
        try:
            yield process
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            assert process.returncode == 0
            assert process.stderr.read() == ""


def send(process, request):
    process.stdin.write(request + "\n")
    process.stdin.flush()
    if not select.select([process.stdout], [], [], 10)[0]:
        raise TimeoutError("no response from Recoll worker")
    return json.loads(process.stdout.readline())


def request(process, confdir, op, **args):
    return send(process, json.dumps({"op": op, "confdir": str(confdir), **args}))


class WorkerContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="recoll-worker-", dir=os.getenv("ASK_TEST_TMPDIR"))
        cls.addClassCleanup(temp.cleanup)
        cls.fixture = IndexFixture(Path(temp.name))
        cls.first = cls.fixture.index("generation-a", {
            "one.txt": "Widget reset before running. מערכת לשחזור נתונים. <escape> & text.",
            "two.txt": "Widget reset guide with runners. מערכת אחרת.",
            "three.txt": "Running testing walked around the garden.",
        })
        cls.second = cls.fixture.index("generation-b", {"new.txt": "Widget replacement index."})

    def test_query_metadata_stemming_and_snippets(self):
        db = recoll.connect(confdir=str(self.first))
        with worker() as process:
            for expr, stemming, limit, cap in (
                ("widget", 0, 20, 20), ("מערכת", 0, 2, 1),
                ("kind:runbook space:wiki widget", 0, 20, 20),
                ("running", 0, 20, 20), ("running", 1, 20, 20),
                ("absenttoken", 0, 20, 20), ("widget", 0, 0, 0),
            ):
                with self.subTest(expr=expr, stemming=stemming, cap=cap):
                    query = db.query()
                    total = query.execute(expr, stemming=stemming)
                    docs = [doc for _, doc in zip(range(min(limit, cap)), query)]
                    expected = [{field: doc.get(field) for field in FIELDS} for doc in docs]
                    expected_snips = [
                        [list(hit) for hit in query.getsnippets(doc, maxoccs=2, ctxwords=8, nohl=True)]
                        for doc in docs
                    ]
                    actual = request(process, self.first, "query", expr=expr, fields=FIELDS,
                                     stemming=stemming, limit=limit, scan_cap=cap,
                                     with_snippets=True, maxoccs=2, ctxwords=8)
                    self.assertEqual(actual, {"ok": True, "total": total, "docs": expected,
                                              "snippets": expected_snips})
                    self.assertEqual(request(process, self.first, "xquery", expr=expr, stemming=stemming),
                                     {"ok": True, "xquery": query.getxquery()})
            query = db.query()
            self.assertEqual(query.execute("kbtitle:recovery widget", stemming=0), 2)
            doc = list(query)[1]
            self.assertEqual(doc.get("kbtitle"), "Recovery guide")
            expected = [list(hit) for hit in query.getsnippets(doc, maxoccs=2, ctxwords=8, nohl=True)]
            self.assertEqual(request(process, self.first, "snippets", expr="kbtitle:recovery widget",
                                     rank=1, stemming=0, ctxwords=8),
                             {"ok": True, "snippets": expected})

    def test_wildcards_recover_after_errors(self):
        db = recoll.connect(confdir=str(self.first))
        with worker() as process:
            for pattern, maxlen in (("runn*", 32), ("widget", 1), ("nonexistent*", 32)):
                self.assertEqual(request(process, self.first, "term_match", pattern=pattern, maxlen=maxlen),
                                 {"ok": True, "terms": db.termMatch("wildcard", pattern, maxlen=maxlen)})
            for result in (
                send(process, "broken JSON"),
                request(process, self.first / "missing", "open"),
                request(process, self.first, "query", expr='widget OR', stemming=0),
                request(process, self.first, "snippets", expr="widget", rank=100),
            ):
                self.assertFalse(result["ok"])
                self.assertTrue(result["error"])
            self.assertTrue(request(process, self.first, "query", expr="widget")["ok"])

    def test_generation_changes_under_reader_lock(self):
        fixture = self.fixture
        fixture.publish(self.first)
        with worker() as process, (fixture.base / "ask-read.lock").open("rb") as lock:
            self.assertEqual(request(process, fixture.base, "open", resolve_generation=True),
                             {"ok": True, "confdir": str(self.first)})
            before = request(process, fixture.base, "query", expr="widget", resolve_generation=True)
            self.assertEqual(before["total"], 2)

            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fixture.publish(self.second)
            process.stdin.write(json.dumps({"op": "query", "confdir": str(fixture.base),
                                            "expr": "widget", "resolve_generation": True}) + "\n")
            process.stdin.flush()
            self.assertFalse(select.select([process.stdout], [], [], 0.1)[0])
            fcntl.flock(lock, fcntl.LOCK_UN)
            self.assertTrue(select.select([process.stdout], [], [], 10)[0])
            result = json.loads(process.stdout.readline())
            expected = recoll.connect(confdir=str(self.second)).query()
            self.assertEqual(result["total"], expected.execute("widget"))
            doc = next(iter(expected))
            self.assertEqual(result["docs"], [
                {field: doc.get(field) for field in ("url", "ipath", "title", "mtype")}
            ])

    def test_lease_holds_generation_across_requests_and_reads_stored_text(self):
        fixture = self.fixture
        fixture.publish(self.first)
        with worker() as process, (fixture.base / "ask-read.lock").open("rb") as lock:
            result = request(process, fixture.base, "begin", resolve_generation=True)
            self.assertEqual(result["resolved_confdir"], str(self.first))
            with self.assertRaises(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = send(process, json.dumps({"op": "query", "expr": "widget", "stemming": 0}))
            self.assertEqual(result["total"], 2)
            result = send(process, json.dumps({
                "op": "details", "expr": "widget", "stemming": 0, "ranks": [0], "text_ranks": [0],
            }))
            self.assertIn("Widget", result["rows"][0]["text"])
            self.assertTrue(result["rows"][0]["url"].startswith("file://"))
            self.assertEqual(send(process, json.dumps({"op": "end"})), {"ok": True})
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fixture.publish(self.second)
            fcntl.flock(lock, fcntl.LOCK_UN)
            result = request(process, fixture.base, "begin", resolve_generation=True)
            self.assertEqual(result["resolved_confdir"], str(self.second))
            self.assertEqual(send(process, json.dumps({"op": "query", "expr": "widget"}))["total"], 1)
            self.assertEqual(send(process, json.dumps({"op": "end"})), {"ok": True})


if __name__ == "__main__":
    unittest.main()
