#!/usr/bin/env python3
"""Compare the CLI contract using the reference suite's synthetic comms fixtures."""
import os
from pathlib import Path
import subprocess
import sys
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


if __name__ == "__main__":
    unittest.main()
