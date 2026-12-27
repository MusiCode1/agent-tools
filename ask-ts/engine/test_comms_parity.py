#!/usr/bin/env python3
"""Compare the CLI contract using the reference suite's synthetic comms fixtures."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import threading
import time
import unittest

ENGINE = Path(__file__).resolve().parent
sys.path.insert(0, str(ENGINE.parents[1] / "ask"))
import test_ask as reference


def native(args, env):
    command = [os.environ["ASK_TS_BIN"]] if "ASK_TS_BIN" in os.environ else [
        os.environ.get("BUN", "bun"), str(ENGINE / "fixture-cli.ts"),
    ]
    return subprocess.run([*command, *args], env=env, text=True, capture_output=True, timeout=30)


class Parity:
    def ask(self, *args):
        env = reference.fixture_env(self.home)
        env.update({key: value for key, value in getattr(self, "env", {}).items()
                    if not key.startswith(("ASK_", "SESSIONS_DB_", "AGENT_SESSIONS_"))})
        env["COLUMNS"] = "80"
        baseline = subprocess.run([sys.executable, str(reference.ASK), *args], env=env, text=True,
                                  capture_output=True, timeout=30)
        result = native(args, env)
        if "--comms" in args or args[0] in ("msg", "chats", "contacts") and "--sessions" not in args or "--src" in args:
            self.assertEqual((baseline.returncode, baseline.stderr, baseline.stdout),
                             (result.returncode, result.stderr, result.stdout), args)
        return result


class CommsSearch(Parity, reference.CommsSearchTest):
    def test_comms_is_never_a_default_source(self):
        result = self.ask("פגישה", "--json")
        self.assertNotIn('"comms"', result.stdout)
        self.assertNotIn('"diary"', result.stdout)

    def test_search_text_and_source_access(self):
        result = self.ask("פגישה", "--src", "comms")
        self.assertEqual(result.returncode, 0)
        self.assertIn("ask msg", result.stdout)
        env = {**reference.fixture_env(self.home), "ASK_SOURCES": "knowledge"}
        for args in [("פגישה", "--comms"), ("msg", self.refs["c1/m1"]), ("chats", "fixture", "--comms")]:
            with self.subTest(args=args):
                baseline = subprocess.run([sys.executable, str(reference.ASK), *args], env=env, text=True,
                                          capture_output=True, timeout=30)
                result = native(args, env)
                self.assertEqual((baseline.returncode, baseline.stderr, baseline.stdout),
                                 (result.returncode, result.stderr, result.stdout))


class CommsRead(Parity, reference.CommsReadTest):
    pass


class CommsSync(unittest.TestCase):
    """--sync in the native engine only: a request file, then the state that sync-watch records."""
    GROUP, PEER, T0 = reference.CommsReadTest.GROUP, reference.CommsReadTest.PEER, reference.CommsReadTest.T0
    setUp = reference.CommsReadTest.setUp

    def watch(self, error=""):
        """Plays comms-index sync-watch: each request gets a pass that starts after the request was seen."""
        self.config.write_text(json.dumps({"db_path": str(self.db), "rcs": {"account": "fixture-rcs", "db": "/none"}}))
        requests = self.home / "sync-requests"
        requests.mkdir(exist_ok=True)
        stop, seen = threading.Event(), []

        def run():
            with sqlite3.connect(self.db) as con:
                while not stop.is_set():
                    names = [path for path in requests.iterdir() if path.suffix == ".req"]
                    if names:
                        started = time.time()
                        keys = reference.comms_index.sync_state(started, started + 0.1, not error, error)
                        reference.comms_index.state_set(con, "rcs", "fixture-rcs", **keys)
                        con.commit()
                        seen.extend(path.name for path in names)
                        for path in names:
                            path.unlink(missing_ok=True)
                    time.sleep(0.02)
        thread = threading.Thread(target=run)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(stop.set)
        return requests, seen

    def ask(self, *args):
        return native(args, self.env)

    def test_reading_waits_for_a_pass_that_started_after_the_request(self):
        requests, seen = self.watch()
        asked = time.time()
        result = self.ask("--comms", "--chat", "Example RCS Group", "--sync", "--json")
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["sync"]["status"], "ok")
        self.assertGreaterEqual(data["sync"]["at"], int(asked * 1000) / 1000)
        self.assertEqual(data["index_updates"], [{"channel": "rcs", "account": "fixture-rcs",
                                                  "last_update": self.T0 + 901, "last_phone_sync": data["sync"]["at"]}])
        self.assertEqual([m["text"] for m in data["messages"]], ["example rcs"])
        self.assertEqual(len(seen), 1)
        self.assertEqual(list(requests.iterdir()), [])
        text = self.ask("--comms", "--chat", "Example RCS Group", "--sync")
        self.assertTrue(text.stdout.startswith("🔒 סנכרון עם הטלפון הושלם · "), text.stdout)
        self.assertIn("· סנכרון עם הטלפון 20", text.stdout.splitlines()[1])

    def test_failure_is_reported_in_reading_and_in_search(self):
        self.watch(error="unpaired")
        result = self.ask("--comms", "--chat", "Example RCS Group", "--sync")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines()[0], "⚠️ סנכרון עם הטלפון נכשל (unpaired) · סנכרון מוצלח אחרון אין")
        data = json.loads(self.ask("example", "--comms", "--sync", "--json").stdout)
        self.assertIn("comms: סנכרון עם הטלפון נכשל (unpaired) · סנכרון מוצלח אחרון אין", data["warnings"])
        self.assertIn("comms: rcs/fixture-rcs לא סונכרן עם הטלפון אף פעם (unpaired)", data["warnings"])

    def test_a_stale_phone_sync_points_to_sync_in_reading_and_in_search(self):
        self.config.write_text(json.dumps({"db_path": str(self.db), "rcs": {"account": "fixture-rcs", "db": "/none"}}))
        started = time.time() - 23 * 60          # the last pass sync-watch ran, 23 minutes ago
        with sqlite3.connect(self.db) as con:
            reference.comms_index.state_set(con, "rcs", "fixture-rcs",
                                            **reference.comms_index.sync_state(started, started + 5, True, ""))
        hint = "הסנכרון האחרון עם הטלפון היה לפני 23 דקות. SMS ו־RCS שהגיעו אחריו עוד לא באינדקס: להוסיף --sync"
        text = self.ask("--comms", "--chat", "Example RCS Group")
        self.assertEqual(text.returncode, 0, text.stderr)
        lines = text.stdout.splitlines()
        self.assertTrue(lines[0].startswith("🔒 עדכון אינדקס אחרון · rcs/fixture-rcs · "), lines)
        self.assertEqual(lines[1], "⚠️ " + hint)
        self.assertEqual(json.loads(self.ask("--comms", "--chat", "Example RCS Group", "--json").stdout)["sync_hint"], hint)
        self.assertIn("⚠️  comms: " + hint, self.ask("example", "--comms").stdout.splitlines())
        search = json.loads(self.ask("example", "--comms", "--json").stdout)
        self.assertIn("comms: " + hint, search["warnings"])
        self.assertIn({"source": "comms", "code": "SYNC_HINT", "message": hint}, search["warning_details"])
        sms = self.ask("--comms", "--chat", "Example Team SMS", "--channel", "sms").stdout.splitlines()
        self.assertIn("⚠️ הסנכרון האחרון עם הטלפון היה לפני 23 דקות. SMS חדש נכנס קודם לערוץ rcs: "
                      "להוסיף rcs ל־--channel ואת --sync", sms)
        whatsapp = json.loads(self.ask("example", "--comms", "--channel", "wa", "--json").stdout)
        self.assertNotIn("SYNC_HINT", [detail["code"] for detail in whatsapp.get("warning_details", [])])
        self.watch(error="unpaired")             # the pass fails, so the last success stays 23 minutes old
        failed = json.loads(self.ask("--comms", "--chat", "Example RCS Group", "--sync", "--json").stdout)
        self.assertEqual(failed["sync"]["status"], "failed")
        self.assertNotIn("sync_hint", failed)
        failed = json.loads(self.ask("example", "--comms", "--sync", "--json").stdout)
        self.assertNotIn("SYNC_HINT", [detail["code"] for detail in failed.get("warning_details", [])])

    def test_without_sync_watch_and_with_a_channel_that_hides_fresh_sms(self):
        self.config.write_text(json.dumps({"db_path": str(self.db), "rcs": {"account": "fixture-rcs", "db": "/none"}}))
        data = json.loads(self.ask("--comms", "--chat", "Example RCS Group", "--sync", "--json").stdout)
        self.assertEqual(data["sync"], {"status": "unavailable"})
        result = self.ask("--comms", "--chat", "Example Team SMS", "--channel", "sms", "--sync")
        self.assertEqual(result.returncode, 2)
        self.assertIn("יש לכלול rcs ב־--channel", result.stderr)


if __name__ == "__main__":
    unittest.main()
