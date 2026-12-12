import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class DocumentPolicy(unittest.TestCase):
    def test_index_and_worktree(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def git(*args):
                subprocess.run(["git", *args], cwd=root, check=True)

            def add(name, content=""):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")

            def check():
                return subprocess.run([sys.executable, Path(__file__).with_name("check_document_policy.py")],
                                      cwd=root, capture_output=True, text=True)

            git("init", "-q")
            add(".gitignore", "node_modules/\ndist/\n")
            for name in ("README.md", "AGENTS.md", "DESIGN.md", "frontend/node_modules/x/README.md", "dist/build.md"):
                add(name)
            git("add", ".")
            self.assertEqual(check().returncode, 0)
            bad = ["dist/tracked.md", "QA.md", "nested/DESIGN.md", "nested/review notes.MD", "docs/evidence/log.zip"]
            for name in bad:
                add(name)
            git("add", "-f", *bad[:2])
            result = check()
            self.assertEqual(result.returncode, 1)
            for name in bad + ["Multica"]:
                self.assertIn(name, result.stderr)
