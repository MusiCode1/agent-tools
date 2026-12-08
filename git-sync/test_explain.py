"""The text shown to a person. No repository is needed."""
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

import explain

SCRIPT = Path(__file__).with_name("git_sync.py")


def problem(path, mine, code="missing_header"):
    return {"code": code, "path": path, "message": "חסר title. להוסיף:", "fix": 'title: "x"', "mine": mine}


class ExplainTest(unittest.TestCase):
    def test_every_reason_is_explained(self):
        source = SCRIPT.read_text()
        used = set(re.findall(r'(?:Stop|rejected)\(\s*"([a-z_]+)"', source)) | {"run_interrupted"}
        self.assertGreater(len(used), 50)
        self.assertEqual(used, set(explain.REASONS))

    def test_missing_fields_do_not_break_the_message(self):
        for reason in explain.REASONS:
            with self.subTest(reason=reason):
                text = explain.failure({"status": "needs_attention", "reason": reason})
                self.assertTrue(text.startswith("✗ הסנכרון נעצר: "))
                self.assertIn(f"קוד: {reason}", text)

    def test_own_problems_come_first_and_only_they_get_a_fix(self):
        text = explain.failure({"reason": "validation_failed", "saved_locally": False, "recovery": "/state/run",
                                "problems": [problem("agents/a.md", False), problem("library/b.md", True)]})
        self.assertIn("2 קבצים לא עברו בדיקה", text)
        self.assertLess(text.index("library/b.md"), text.index("agents/a.md"))
        self.assertEqual(text.count('title: "x"'), 1)
        self.assertIn('\ntitle: "x"\n', text, "ready to paste, without indentation")
        self.assertNotIn("אין לך מה לתקן", text)
        self.assertIn("/state/run", text)

    def test_long_list_is_cut(self):
        text = explain.failure({"reason": "validation_failed",
                                "problems": [problem(f"library/{n}.md", True) for n in range(25)]})
        self.assertEqual(text.count("[missing_header]"), 20)
        self.assertIn("ועוד 5.", text)

    def test_success_lines(self):
        self.assertIn("נדחף קומיט אחד", explain.success({"status": "synced", "pushed_commits": 1}))
        self.assertIn("library/a (conflict x).md",
                      explain.success({"status": "copies_created", "copies": ["library/a (conflict x).md"]}))
        self.assertIn("להריץ שוב", explain.success({"status": "local_changes_pending"}))

    def test_missing_profile_says_which_file(self):
        with tempfile.TemporaryDirectory() as folder:
            missing = Path(folder) / "no {such} profile.json"
            run = subprocess.run([sys.executable, str(SCRIPT), "plan", "--config", str(missing)],
                                 capture_output=True, text=True)
        self.assertEqual(run.returncode, 2)
        self.assertIn(str(missing), run.stderr)


if __name__ == "__main__":
    unittest.main()
