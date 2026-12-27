#!/usr/bin/env python3
"""1:1 parity, edge-case, and latency tests for the compiled agent-hooks binary."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import unittest


BIN = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / ".build/agent-hooks"
AGENT_TOOLS = Path(__file__).resolve().parents[2]
AGENTS_CONFIG = AGENT_TOOLS.parent / "agents-config"
PY_KILL = AGENTS_CONFIG / "agents/infra/hooks/kill-by-name-gate.py"
PY_TRIGGER = AGENTS_CONFIG / "agents/infra/hooks/rule-trigger-gate.py"
PY_DC = AGENT_TOOLS / "drive-coding-hooks/agent_state_gate.py"
PY_TEMP = AGENT_TOOLS / "temp-rules/gate.py"


def run_bin(args, payload, env):
    raw = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
    return subprocess.run([str(BIN), *args], input=raw, text=True, capture_output=True, env=env, timeout=15)


def run_py(script, payload, env):
    raw = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
    return subprocess.run(["python3", str(script)], input=raw, text=True, capture_output=True, env=env, timeout=15)


class ParityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.env = os.environ.copy()
        self.env["HOME"] = str(self.root / "home")
        self.env["XDG_CONFIG_HOME"] = str(self.root / "config")
        self.env["XDG_CACHE_HOME"] = str(self.root / "cache")
        self.env["XDG_STATE_HOME"] = str(self.root / "state")
        self.env["XDG_RUNTIME_DIR"] = str(self.root / "runtime")
        for key in ("HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"):
            Path(self.env[key]).mkdir(parents=True, exist_ok=True)

        self.registry_path = self.root / "rule-triggers.json"
        self.registry_path.write_text(json.dumps({
            "rules": [
                {
                    "id": "170-push-on-done",
                    "trigger": r"\bgit\s+(?:-C\s+\S+\s+)?(?:push|commit|add)\b",
                    "paths": ["170-push-on-done.md"],
                    "text": "REMINDER_170",
                },
                {
                    "id": "03-search-before-blocked",
                    "on": "failure",
                    "trigger": r"permission denied|command not found",
                    "paths": ["03-search-before-blocked.md"],
                    "text": "REMINDER_03",
                },
                {
                    "id": "broken-rx",
                    "trigger": "[unclosed",
                    "paths": [],
                    "text": "NEVER",
                },
            ]
        }, ensure_ascii=False), encoding="utf-8")

        self.clone_dir = self.root / "store-clone"
        self._init_temp_rules_repo()

        self.temp_rules_cfg = Path(self.env["XDG_CONFIG_HOME"]) / "temp-rules/config.json"
        self.temp_rules_cfg.parent.mkdir(parents=True, exist_ok=True)
        self.temp_rules_cfg.write_text(json.dumps({
            "timezone": "Asia/Jerusalem",
            "max_days": 14,
            "stores": {"test": {"github": "x/y", "branch": "main", "dir": "directives"}},
            "environments": {
                "testhost": {
                    "hostname": socket.gethostname(),
                    "store": "test",
                    "clone": str(self.clone_dir),
                    "tool": str(AGENT_TOOLS / "temp-rules"),
                    "clients": ["claude", "codex"],
                }
            },
        }), encoding="utf-8")

        self.hooks_cfg_path = Path(self.env["XDG_CONFIG_HOME"]) / "agent-hooks/config.json"
        self.hooks_cfg_path.parent.mkdir(parents=True, exist_ok=True)
        self._write_hooks_config()

    def tearDown(self):
        self.tmp.cleanup()

    def _write_hooks_config(self, max_chars=9500):
        self.hooks_cfg_path.write_text(json.dumps({
            "enabled": {
                "claude": {
                    "pre-bash": ["drive-coding-state", "temp-rules", "rule-trigger"],
                    "post-tool": ["rule-trigger"],
                    "post-failure": ["rule-trigger"],
                    "temp-rules": ["temp-rules"],
                },
                "codex": {
                    "pre-bash": ["temp-rules", "rule-trigger"],
                    "post-tool": ["rule-trigger"],
                    "temp-rules": ["temp-rules"],
                },
                "cursor": {
                    "pre-bash": ["temp-rules", "rule-trigger"],
                    "post-tool": ["rule-trigger"],
                    "post-failure": ["rule-trigger"],
                    "temp-rules": ["temp-rules"],
                },
            },
            "maxContextChars": max_chars,
            "hooks": {
                "rule-trigger": {"registry": str(self.registry_path)},
                "drive-coding-state": {"python": "python3", "script": str(PY_DC), "timeoutMs": 4500},
                "temp-rules": {"python": "python3", "script": str(PY_TEMP), "config": str(self.temp_rules_cfg), "timeoutMs": 12000},
            },
        }), encoding="utf-8")

    def _git(self, *args):
        subprocess.run(["git", "-C", str(self.clone_dir), *args], check=True, capture_output=True)

    def _init_temp_rules_repo(self):
        self.clone_dir.mkdir(parents=True, exist_ok=True)
        self._git("init", "-b", "main")
        self._git("config", "user.name", "Test")
        self._git("config", "user.email", "test@example.com")
        (self.clone_dir / "directives").mkdir()
        (self.clone_dir / "directives/README.md").write_text("# readme\n", encoding="utf-8")
        self._git("add", "directives/README.md")
        self._git("commit", "-m", "init")
        oid = subprocess.check_output(["git", "-C", str(self.clone_dir), "rev-parse", "HEAD"], text=True).strip()
        ref = self.clone_dir / ".git/refs/remotes/origin/main"
        ref.parent.mkdir(parents=True, exist_ok=True)
        ref.write_text(oid + "\n", encoding="utf-8")

    def _commit_directive(self, filename, content=None):
        path = self.clone_dir / "directives" / filename
        if content is None:
            if path.exists():
                path.unlink()
            self._git("add", "-A")
            self._git("commit", "-m", f"remove {filename}")
        else:
            path.write_text(content, encoding="utf-8")
            self._git("add", str(path.relative_to(self.clone_dir)))
            self._git("commit", "-m", f"add {filename}")
        oid = subprocess.check_output(["git", "-C", str(self.clone_dir), "rev-parse", "HEAD"], text=True).strip()
        (self.clone_dir / ".git/refs/remotes/origin/main").write_text(oid + "\n", encoding="utf-8")
        return oid

    def test_kill_by_name_parity_including_unicode(self):
        cases = [
            "echo hello",
            "kill 12345",
            "grep pkill notes.txt",
            "pkill node",
            "sudo killall -9 python3",
            "echo ok; /usr/bin/pkill foo",
            "pgrep python | xargs kill",
            "kill $(pgrep node)",
            "kill `pidof server`",
            "pkillא",  # Unicode word char after pkill: must match Python (allow!)
            "pkill node # allow-pkill: 12345678😀",   # 9 chars -> must block like Python!
            "pkill node # allow-pkill: 123456789😀",  # 10 chars -> must allow like Python!
        ]
        for cmd in cases:
            payload = {"session_id": "s1", "cwd": "/tmp", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": cmd}}
            r_bin = run_bin(["--hook", "kill-by-name"], payload, self.env)
            r_py = run_py(PY_KILL, payload, self.env)
            self.assertEqual(r_bin.returncode, r_py.returncode, f"rc mismatch on {cmd!r}")
            if r_py.returncode == 2:
                self.assertEqual(r_bin.stderr, r_py.stderr, f"stderr mismatch on {cmd!r}")
            else:
                self.assertEqual(json.loads(r_bin.stdout), {})

        # Cursor top-level command
        cur = {"conversation_id": "c1", "hook_event_name": "beforeShellExecution", "cursor_version": "1.0", "command": "pkill vim"}
        self.assertEqual(run_bin(["--hook", "kill-by-name"], cur, self.env).returncode, 2)

        # Invalid JSON fails open
        bad = run_bin(["--hook", "kill-by-name"], "{broken", self.env)
        self.assertEqual(bad.returncode, 0)
        self.assertEqual(json.loads(bad.stdout), {})

    def test_rule_trigger_pre_post_failure_and_subagent_isolation(self):
        # 1. Parent gets reminder once
        p1 = {"session_id": "sess-rt", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": "git push origin main"}}
        r1 = run_bin(["pre-bash"], p1, self.env)
        self.assertEqual(r1.returncode, 0)
        d1 = json.loads(r1.stdout)
        self.assertIn("REMINDER_170", d1["hookSpecificOutput"]["additionalContext"])

        # 2. Second call in same parent is silent
        r2 = run_bin(["pre-bash"], p1, self.env)
        self.assertEqual(json.loads(r2.stdout), {})

        # 3. Subagent with agent_id still gets reminder
        p_sub = {**p1, "agent_id": "child-1"}
        r_sub = run_bin(["pre-bash"], p_sub, self.env)
        self.assertIn("REMINDER_170", json.loads(r_sub.stdout)["hookSpecificOutput"]["additionalContext"])

        # 4. PostToolUse marks read so PreToolUse stays silent
        p_read = {"session_id": "sess-read", "hook_event_name": "PostToolUse", "tool_name": "Read", "tool_input": {"file_path": "/a/170-push-on-done.md"}}
        self.assertEqual(json.loads(run_bin(["post-tool"], p_read, self.env).stdout), {})
        p_push_after_read = {"session_id": "sess-read", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": "git commit -m hi"}}
        self.assertEqual(json.loads(run_bin(["pre-bash"], p_push_after_read, self.env).stdout), {})

        # 5. Cursor PostToolUseFailure uses error_message and additional_context
        p_fail = {"conversation_id": "cur-1", "cursor_version": "2026", "hook_event_name": "postToolUseFailure", "error_message": "cat: /root/x: Permission denied"}
        r_fail = run_bin(["post-failure"], p_fail, self.env)
        self.assertEqual(json.loads(r_fail.stdout), {"additional_context": "REMINDER_03"})

    def test_temp_rules_cache_delivery_cancellation_and_packed_refs(self):
        p = {"session_id": "sess-tr", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": "echo hi"}}
        # 1. First call populates empty cache
        r1 = run_bin(["pre-bash"], p, self.env)
        self.assertEqual(json.loads(r1.stdout), {})
        cache_file = Path(self.env["XDG_CACHE_HOME"]) / "agent-hooks-temp-rules-empty.json"
        self.assertTrue(cache_file.exists())

        # 2. Second call hits cache (no python/git)
        r2 = run_bin(["pre-bash"], p, self.env)
        self.assertEqual(json.loads(r2.stdout), {})

        # 3. Publish active directive -> cache invalidates -> Python delivers it
        directive_md = (
            "---\n"
            'title: "Test Directive"\n'
            "audience: [agents]\n"
            "type: temporary-rule\n"
            'valid_from: "2026-01-01T00:00:00+00:00"\n'
            'valid_until: "2030-01-01T00:00:00+00:00"\n'
            "overrides: []\n"
            "machines: []\n"
            "---\n\n"
            "TEMP_DIRECTIVE_BODY\n\n"
            "## בקשת המשתמש\n"
            '- 2026-01-01 00:00: "test"\n'
        )
        self._commit_directive("test-dir.md", directive_md)
        r3 = run_bin(["pre-bash"], p, self.env)
        ctx3 = json.loads(r3.stdout)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("TEMP_DIRECTIVE_BODY", ctx3)

        # 4. Cancel directive -> conversation file exists -> Python delivers farewell!
        self._commit_directive("test-dir.md", None)
        r4 = run_bin(["pre-bash"], p, self.env)
        ctx4 = json.loads(r4.stdout)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("הנחיה זמנית הסתיימה", ctx4)

        # 5. Packed refs fallback (remove loose ref)
        self._git("pack-refs", "--all")
        loose = self.clone_dir / ".git/refs/remotes/origin/main"
        if loose.exists():
            loose.unlink()
        r5 = run_bin(["pre-bash"], {"session_id": "sess-packed", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": "echo hi"}}, self.env)
        self.assertEqual(r5.returncode, 0)
        self.assertEqual(json.loads(r5.stdout), {})

    def test_context_merge_priority_and_budget(self):
        directive_md = (
            "---\n"
            'title: "Priority Directive"\n'
            "audience: [agents]\n"
            "type: temporary-rule\n"
            'valid_from: "2026-01-01T00:00:00+00:00"\n'
            'valid_until: "2030-01-01T00:00:00+00:00"\n'
            "overrides: []\n"
            "machines: []\n"
            "---\n\n"
            "PRIORITY_TEMP_RULE\n\n"
            "## בקשת המשתמש\n"
            '- 2026-01-01 00:00: "test"\n'
        )
        self._commit_directive("prio.md", directive_md)
        p = {"session_id": "sess-merge", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": "git push origin main"}}
        r = run_bin(["pre-bash"], p, self.env)
        ctx = json.loads(r.stdout)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("PRIORITY_TEMP_RULE", ctx)
        self.assertIn("REMINDER_170", ctx)
        self.assertLess(ctx.index("PRIORITY_TEMP_RULE"), ctx.index("REMINDER_170"))

        # Tight budget drops rule-trigger while keeping temp-rules
        self._write_hooks_config(max_chars=400)
        p2 = {"session_id": "sess-budget", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": "git push origin main"}}
        r2 = run_bin(["pre-bash"], p2, self.env)
        ctx2 = json.loads(r2.stdout)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("PRIORITY_TEMP_RULE", ctx2)
        self.assertNotIn("REMINDER_170", ctx2)

    def test_drive_coding_deny_stops_downstream_hooks_and_codex_disabled(self):
        agent_uuid = "11111111-2222-3333-4444-555555555555"

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                if self.path.endswith("/state"):
                    self.wfile.write(json.dumps({"pending": {"permission": {"title": "Bash"}}}).encode())
                else:
                    self.wfile.write(json.dumps({"agent": {"cliKind": "claude"}}).encode())
            def log_message(self, fmt, *args):
                pass

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            cmd = f'curl -s http://127.0.0.1:{port}/api/agents/{agent_uuid}/rpc -d \'{{"method":"session/prompt"}}\' && git push'
            p = {"session_id": "sess-dc", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": cmd}}
            # Claude: denied by drive-coding-state, AND rule-trigger marker NOT created!
            r_claude = run_bin(["pre-bash", "--vendor", "claude"], p, self.env)
            d = json.loads(r_claude.stdout)
            self.assertEqual(d["hookSpecificOutput"]["permissionDecision"], "deny")
            marker = Path(self.env["XDG_RUNTIME_DIR"]) / "agent-rules/sess-dc/170-push-on-done"
            self.assertFalse(marker.exists(), "downstream rule-trigger must not mutate state on deny")

            # Codex: drive-coding-state is NOT enabled, so it does not deny
            r_codex = run_bin(["pre-bash", "--vendor", "codex"], {**p, "session_id": "sess-dc-codex"}, self.env)
            d_codex = json.loads(r_codex.stdout)
            self.assertNotIn("permissionDecision", d_codex.get("hookSpecificOutput", {}))
            self.assertIn("REMINDER_170", d_codex["hookSpecificOutput"]["additionalContext"])
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(ParityTests)
    res = unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if res.wasSuccessful() else 1)
