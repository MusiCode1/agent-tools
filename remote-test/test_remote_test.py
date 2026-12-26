"""Exercise the client with real Git, replacing only the SSH transport and test tools."""

import fcntl
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent


class RemoteTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / "checkout"
        self.repo.mkdir()
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        self.env = {
            **os.environ,
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "HOME": str(self.root),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_AUTHOR_NAME": "Test",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.invalid",
            "GIT_COMMITTER_EMAIL": "test@example.invalid",
        }
        self.env.pop("GIT_SSH_COMMAND", None)
        self.env.pop("GIT_SSH", None)
        self.mirror = self.root / ".cache/heavy-run/remote-test/drive-coding.git"
        self.jobs = self.mirror.parent / "jobs"
        self.mirror.parent.mkdir(parents=True)
        self.git("init", "-q", "--bare", str(self.mirror))
        self.git("init", "-q")
        self.git("config", "ssh.variant", "ssh")
        self.git("remote", "add", "runner", "heavy-run-runner:drive-coding.git")
        self.commit("tracked", "committed\n")

        tools = {
            "ssh": f"""#!/usr/bin/env python3
import os, sys
command = sys.argv[-1]
with open(os.path.expanduser("~/ssh.log"), "a") as log:
    print(command, file=log)
if command.startswith("studio-runner "):
    import base64, hashlib, json, shlex
    operation, *args = shlex.split(command)[1:]
    case = os.environ.get("STUDIO_TEST_CASE", "")
    if operation == "probe":
        capabilities = ["dashboard_metadata"] if os.environ.get("STUDIO_DASHBOARD") else []
        print(json.dumps({{"protocol": "studio-runner/1", "ready": case != "unavailable", "capabilities": capabilities}}))
        sys.exit(0)
    if operation == "run" and case in {{"lost-run", "capacity-changed"}}:
        sys.exit(255)
    if operation == "release" and case == "capacity-changed":
        print(json.dumps({{"fallback_safe": True}}))
        sys.exit(0)
    job = {{
        "id": args[0], "state": {{"upload": "uploaded", "status": "succeeded"}}.get(operation, "running"),
        "log_size": 0, "cleanup": "verified", "delivery": "none", "exit_code": 0, "artifacts": [],
    }}
    if operation == "upload":
        assert b"committed" in sys.stdin.buffer.read()
    if case == "artifact":
        body = b"artifact contents"
        if operation == "artifacts":
            sys.stdout.buffer.write(body)
            sys.exit(0)
        job["artifacts"] = [{{"path": "result.txt", "size": len(body), "sha256": hashlib.sha256(body).hexdigest()}}]
    if operation == "reserve":
        spec = json.loads(base64.urlsafe_b64decode(args[1] + "=="))
        assert spec["sha"] and spec["argv"]
        with open(os.path.expanduser("~/studio-spec.json"), "w") as record:
            json.dump(spec, record)
        if case in {{"rejected", "rejected-with-receipt", "unsafe-rejection"}}:
            receipt = {{"id": args[0]}} if case == "rejected-with-receipt" else None
            print(json.dumps({{"accepted": False, "fallback_safe": case != "unsafe-rejection",
                               "reason": "busy", "job": receipt}}))
            sys.exit(0)
    print(json.dumps({{"accepted": True, "job": job}}))
    sys.exit(0)
if command == "remote-test-dashboard-probe":
    if os.environ.get("BACKUP_DASHBOARD"):
        print("remote-test-dashboard/1")
        sys.exit(0)
    sys.exit(3)
if command.startswith("git-receive-pack") and os.environ.get("FAIL_PUSH"):
    sys.exit("original push error")
if command.startswith("remote-test-run") and os.environ.get("FAIL_SSH"):
    print("original SSH error", file=sys.stderr)
    sys.exit(255)
if command.startswith("remote-test-run-v3 "):
    import shlex
    fields = shlex.split(command)
    command = shlex.join(["remote-test-run-v2", *fields[1:7], *fields[10:]])
os.environ["SSH_ORIGINAL_COMMAND"] = command
os.execv({str(HERE / "runner")!r}, [{str(HERE / "runner")!r}])
""",
            "heavy-run": """#!/usr/bin/env python3
import os, sys
if sys.argv[1:] == ["status", "--local"]:
    print("runner queue")
    sys.exit(0)
assert sys.argv[1] == "--local"
command = sys.argv[sys.argv.index("--") + 1:]
os.execvp(command[0], command)
""",
            "bun": """#!/bin/sh
set -eu
test "$1" = install
test "$2" = --frozen-lockfile
mkdir -p node_modules
echo install >> "$HOME/installs"
[ -z "${FAIL_INSTALL:-}" ]
""",
        }
        for name, script in tools.items():
            target = bin_dir / name
            target.write_text(script)
            target.chmod(0o755)

    def git(self, *args):
        return subprocess.check_output(["git", *args], env=self.env, cwd=self.repo, text=True)

    def commit(self, file, data):
        (self.repo / file).write_text(data)
        self.git("add", "--", file)
        self.git("commit", "-qm", file)

    def run_cli(self, *args, stdin=None, **overrides):
        return subprocess.run(
            [str(HERE / "remote-test"), *args], env={**self.env, **overrides},
            cwd=self.repo, input=stdin, text=True, capture_output=True, timeout=20,
        )

    def test_larger_studio_budget_requires_a_verified_backup_budget(self):
        self.git("config", "remote-test.studioHost", "studio-test")
        args = ("--target", "auto", "--studio-memory-mib", "4096")
        blocked = self.run_cli(*args, "--", "true", STUDIO_TEST_CASE="rejected")
        self.assertEqual(blocked.returncode, 3, blocked.stderr)
        self.assertNotIn("backup runner", blocked.stderr)
        permitted = self.run_cli(*args, "--allow-backup-default-memory", "--", "true", STUDIO_TEST_CASE="rejected")
        self.assertEqual(permitted.returncode, 0, permitted.stderr)
        self.assertIn("backup runner", permitted.stderr)
        fenced = self.run_cli(*args, "--allow-backup-default-memory", "--", "true",
                              STUDIO_TEST_CASE="capacity-changed")
        self.assertEqual(fenced.returncode, 0, fenced.stderr)
        self.assertIn("backup runner", fenced.stderr)
        ambiguous = self.run_cli(*args, "--allow-backup-default-memory", "--", "true", STUDIO_TEST_CASE="lost-run")
        self.assertEqual(ambiguous.returncode, 3, ambiguous.stderr)
        self.assertNotIn("backup runner", ambiguous.stderr)

    def test_dirty_worktree_exits_before_contacting_runner(self):
        for filename in ("untracked", "tracked"):
            (self.repo / filename).write_text("changed")
            result = self.run_cli("--", "true")
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("יש שינויים לא מקומטים", result.stderr)
            self.assertFalse((self.root / "ssh.log").exists())
            (self.repo / filename).unlink()
        self.git("checkout", "--", "tracked")

    def test_push_and_ssh_failures_preserve_diagnostics_without_local_execution(self):
        for variable, error in (("FAIL_PUSH", "original push error"), ("FAIL_SSH", "original SSH error")):
            result = self.run_cli("--", "touch", str(self.repo / "ran-local"), **{variable: "1"})
            self.assertEqual(result.returncode, 3, result.stderr)
            self.assertIn(error, result.stderr)
            self.assertFalse((self.repo / "ran-local").exists())

    def test_prints_both_commands_with_quoting_and_preserves_output_and_status(self):
        script = 'cat tracked; cat; printf "%s" "$1" >&2; exit "$2"'
        for rc in (0, 3, 37, 126, 255):
            label = "a label with spaces"
            special = "one 'two'; $(false)"
            result = self.run_cli("--label", label, "--", "sh", "-c", script, "sh", special, str(rc),
                                  stdin="streamed input\n")
            self.assertEqual(result.returncode, rc, result.stderr)
            self.assertEqual(result.stdout, "committed\nstreamed input\n")
            self.assertTrue(result.stderr.endswith(special), result.stderr)
            push, ssh = result.stderr.splitlines()[:2]
            self.assertRegex(push, r"^git push --force --no-follow-tags --no-verify runner [0-9a-f]{40}:refs/heads/rt/[0-9a-f]{24}$")
            self.assertEqual(shlex.split(shlex.split(ssh)[-1])[-7:], ["--", "sh", "-c", script, "sh", special, str(rc)])
        refs = self.git("--git-dir", str(self.mirror), "for-each-ref", "--format=%(refname)").splitlines()
        self.assertEqual(len(refs), 1, refs)

    def test_studio_routes_selected_labels_and_delivers_verified_artifacts(self):
        self.git("config", "--local", "remote-test.studioHost", "studio-test")
        self.git("config", "--local", "remote-test.studioLabel", "eligible")
        output = self.root / "artifacts"
        result = self.run_cli("--label", "eligible", "--artifact", "result.txt",
                              "--artifact-dir", str(output), "--", "true", STUDIO_TEST_CASE="artifact")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([path.read_text() for path in output.glob("*/result.txt")], ["artifact contents"])
        self.assertNotIn("git-receive-pack", (self.root / "ssh.log").read_text())

    def test_only_confirmed_pre_start_rejection_can_fall_back(self):
        self.git("config", "--local", "remote-test.studioHost", "studio-test")
        for case in ("unavailable", "rejected", "unsafe-rejection", "lost-run"):
            with self.subTest(case=case):
                log = self.root / "ssh.log"
                log.unlink(missing_ok=True)
                result = self.run_cli("--target", "auto", "--", "true", STUDIO_TEST_CASE=case)
                safe = case in ("unavailable", "rejected")
                self.assertEqual(result.returncode, 0 if safe else 3, result.stderr)
                calls = log.read_text()
                self.assertEqual("git-receive-pack" in calls, safe)
                if case == "lost-run":
                    runs = [line for line in calls.splitlines() if line.startswith("studio-runner run ")]
                    self.assertEqual(len(runs), 2)
                    self.assertEqual(len(set(runs)), 1)
                    self.assertIn("studio-status", result.stderr)

    def test_dashboard_links_a_large_budget_fallback_without_changing_routing(self):
        self.git("config", "--local", "remote-test.studioHost", "studio-test")
        self.git("config", "--local", "remote-test.dashboardProject", "example")
        for case, number, reason in (
            ("rejected-with-receipt", "2", "studio_rejected"),
            ("rejected", "1", "studio_rejected"),
            ("capacity-changed", "2", "studio_released"),
        ):
            with self.subTest(case=case):
                log = self.root / "ssh.log"
                log.unlink(missing_ok=True)
                result = self.run_cli("--target", "auto", "--studio-memory-mib", "4096",
                                      "--allow-backup-default-memory", "--", "true",
                                      STUDIO_TEST_CASE=case, STUDIO_DASHBOARD="1", BACKUP_DASHBOARD="1")
                self.assertEqual(result.returncode, 0, result.stderr)
                calls = [shlex.split(line) for line in log.read_text().splitlines()]
                studio_id = next(call[2] for call in calls if call[:2] == ["studio-runner", "reserve"])
                backups = [call for call in calls if call[0] == "remote-test-run-v3"]
                self.assertEqual(len(backups), 1)
                self.assertEqual(backups[0][7:10], [studio_id, number, reason])
                labels = json.loads((self.root / "studio-spec.json").read_text())["dashboard"]
                self.assertEqual(labels["logical_id"], studio_id)
                self.assertEqual(labels["project"], "example")

    def test_runner_push_does_not_run_local_pre_push_hook(self):
        hook = self.repo / ".git/hooks/pre-push"
        hook.write_text('#!/bin/sh\ntouch "$HOME/pre-push-ran"\nexit 1\n')
        hook.chmod(0o755)
        result = self.run_cli("--", "true")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "pre-push-ran").exists())

    def assert_no_job_directories(self):
        self.assertEqual(list(self.jobs.glob("job-*")), [])

    def test_job_files_are_removed_after_success_failure_and_setup_failure(self):
        self.commit("bun.lock", "first")
        for count, rc in enumerate((0, 37, 255), 1):
            script = 'test -d node_modules && touch output "$TMPDIR/temp"; exit "$1"'
            result = self.run_cli("--", "sh", "-ec", script, "sh", str(rc))
            self.assertEqual(result.returncode, rc, result.stderr)
            self.assert_no_job_directories()
            self.assertEqual((self.root / "installs").read_text().splitlines(), ["install"] * count)

        result = self.run_cli("--", "touch", str(self.root / "ran"), FAIL_INSTALL="1")
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertIn("returned non-zero exit status", result.stderr)
        self.assertFalse((self.root / "ran").exists())
        self.assert_no_job_directories()

    def test_concurrent_jobs_get_independent_checkouts_and_keep_active_lease(self):
        ready = self.root / "ready"
        release = self.root / "release"
        command = 'pwd > "$HOME/ready"; while [ ! -e "$HOME/release" ]; do sleep 0.02; done'
        first = subprocess.Popen(
            [str(HERE / "remote-test"), "--", "sh", "-ec", command],
            env=self.env, cwd=self.repo, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        try:
            until = time.monotonic() + 8
            while not ready.exists() and first.poll() is None and time.monotonic() < until:
                time.sleep(0.02)
            self.assertTrue(ready.is_file(), "the first remote job did not start")
            first_checkout = Path(ready.read_text().strip())
            result = self.run_cli("--", "pwd")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotEqual(Path(result.stdout.strip()), first_checkout)
            self.assertTrue(first_checkout.is_dir(), "the second job deleted the first checkout")
        finally:
            release.touch()
            _, error = first.communicate(timeout=10)
        self.assertEqual(first.returncode, 0, error)
        self.assert_no_job_directories()

    def test_orphan_collector_preserves_locked_jobs_and_removes_unlocked_jobs(self):
        job = self.jobs / "job-orphan"
        job.mkdir(parents=True)
        (job / "partial-build").touch()
        with (job / "lease").open("xb") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            result = self.run_cli("--", "true")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(job.exists())
        result = self.run_cli("--", "true")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_no_job_directories()

    def test_v2_reports_pending_cleanup_separately_from_test_status(self):
        script = """import os, time
import sys
if os.fork() == 0:
    for fd in (0, 1, 2):
        os.close(fd)
    for _ in range(500):
        if os.path.exists(os.path.expanduser("~/release")):
            break
        time.sleep(0.02)
    os._exit(0)
sys.exit(int(sys.argv[1]))
"""
        try:
            for status, expected in ((0, 3), (37, 37)):
                result = self.run_cli("--", "python3", "-c", script, str(status))
                self.assertEqual(result.returncode, expected, result.stderr)
                self.assertIn(f"runner cleanup incomplete (test exit {status})", result.stderr)
            self.assertEqual(len(list(self.jobs.glob("job-*"))), 2)
        finally:
            (self.root / "release").touch()
        until = time.monotonic() + 8
        while list(self.jobs.glob("job-*")) and time.monotonic() < until:
            result = self.run_cli("--", "true")
            self.assertEqual(result.returncode, 0, result.stderr)
            time.sleep(0.02)
        self.assert_no_job_directories()

    def test_status_does_not_require_clean_worktree(self):
        (self.repo / "dirty").touch()
        result = self.run_cli("status")
        self.assertEqual((result.returncode, result.stdout), (0, "runner queue\n"), result.stderr)


if __name__ == "__main__":
    unittest.main()
