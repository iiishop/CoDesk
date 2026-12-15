import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import build
import regression as gate


class Collection(unittest.TestCase):
    def test_package_service_budget(self):
        for platform, flags in (("windows-x64", ["-timeout=15m"]), ("macos-arm64", [])):
            with self.subTest(platform=platform), patch.object(build, "run") as run:
                build.package_tests(platform)
                run.assert_called_once_with("go", "test", "-parallel=4", "-count=1", "-v",
                                            *flags, ".", "./internal/...")

    def test_browser_inventory(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for path in gate.BROWSERS.values():
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).touch()
            (root / "src/test/agentFrame.mjs").touch()
            for name in ("agentViewport", "agentLookup", "agentVeil"):
                self.assertEqual(gate.BROWSERS[name], f"src/test/{name}.mjs")
            gate.inventory(root)
            extra = root / "tests/nested/extra.cjs"
            extra.parent.mkdir()
            extra.touch()
            with self.assertRaises(ValueError):
                gate.inventory(root)
            extra.unlink()
            (root / "src/test/agentViewport.mjs").unlink()
            with self.assertRaises(ValueError):
                gate.inventory(root)

    def test_browser_receipt(self):
        line = "BROWSER_PASS layers\n"
        gate.receipt("layers", line)
        for output in ["", line * 2, line.strip() + " skip", "BROWSER_PASS other", line + "BROWSER_PASS other"]:
            with self.assertRaises(ValueError):
                gate.receipt("layers", output)

    def test_scenarios(self):
        required = {case for cases in gate.SCENARIOS.values() for case in cases}
        self.assertEqual(len(gate.SCENARIOS), 9)
        gate.scenarios(required)
        for case in required:
            with self.assertRaises(ValueError):
                gate.scenarios(required - {case})

    def test_vitest_receipts(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src").mkdir()
            source = root / "src/profiles.test.tsx"
            source.touch()
            report = root / "report.json"
            rows = [{"status": "passed", "fullName":
                     f"DEA-763 keeps unavailable @本人 actionable until explicit removal (two checked: {value})"}
                    for value in ("true", "false")]

            def check(cases):
                report.write_text(json.dumps({"testResults": [
                    {"name": str(source), "assertionResults": cases}]}), encoding="utf-8")
                gate.vitest(report, root)

            check(rows)
            for invalid in [[], rows[:1], rows[:1] * 2, rows + [dict(rows[0], status="pending")]]:
                with self.assertRaises(ValueError):
                    check(invalid)
            (root / "src/lost.spec.ts").touch()
            with self.assertRaises(ValueError):
                check(rows)
