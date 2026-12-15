"""DEA-766 §19.1. Require execution receipts, including standalone Node entries."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import time

ROOT = Path(__file__).resolve().parent.parent
FRONT = ROOT / "frontend"
CJS = """document-visibility document-dock layers chat-routes chat-recovery veil-escape
access access-duplicates access-inheritance assignment canvas-dock capture-dock
chat-consent directory editor followup reminders""".split()
BROWSERS = {name: f"tests/{name}.cjs" for name in CJS}
ESM = ("agentViewport", "agentLookup", "agentVeil")
BROWSERS.update({name: f"src/test/{name}.mjs" for name in ESM})

# Package-qualified names from go test -json. Reuse #25's real Pi and canvas
# tests in place, so selecting a parent while filtering out a child fails.
SCENARIOS = {
    "01 入职建档": ["workspace/TestTodayThirdQuestionPi", "workspace/TestEventOrganizations/self",
                "workspace/TestEventOrganizations/none"],
    "02 客户走访": ["workspace/TestVisit", "workspace/TestCaptureKnowledgeAndCommitment"],
    "03 CTO交办": ["workspace/TestDelegation", "workspace/TestAssignmentPiRecovery"],
    "04 技术调研": ["workspace/TestResearch"],
    "05 组织关系图": ["canvas/TestPrivateCanvasRoundTrip"],
    "06 跨部门跟进": ["workspace/TestDepartmentProgress", "workspace/TestFollowPi"],
    "07 受众日报": ["workspace/TestBriefAudience", "workspace/TestAudiencePi", "workspace/TestChatDepartmentReportPi"],
    "08 连续纠错": ["workspace/TestPrivatePiTurns/recovery", "workspace/TestIdentityRestart",
                 "workspace/TestDraftPrivateRevision", "workspace/TestDraftLookupOutcomes", "workspace/TestDraftVisibleCoverage", "workspace/TestDraftCitedIntent",
                 "workspace/TestFlowWithdrawnDraftTools", "workspace/TestFlowNoInstructionRelease", "workspace/TestFlowWithdrawalSurvivesEdit/stopped",
                 "workspace/TestFlowWithdrawalSurvivesEdit/ready", "workspace/TestFlowScopeIncomplete",
                 "workspace/TestScopeGap", "workspace/TestLookupScopeGap", "workspace/TestFlowSequence", "workspace/TestFlowDecisionPi", "workspace/TestFlowPreexistingPreview"],
    "09 异常恢复": ["workspace/TestPrivatePiTurns/keep_reply", "workspace/TestAccessRecovery",
                "workspace/TestCaptureAtomicFailure", "workspace/TestChatProcessReopen",
                "workitem/TestChatAcceptanceOrder/pause", "workitem/TestChatAcceptanceOrder/commit",
                "workitem/TestChatAcceptanceOrder/rollback", "workitem/TestChatClearDraft"],
}


def inventory(root=FRONT):
    found = {path.relative_to(root).as_posix()
             for folder in ("tests", "src/test") for ext in ("cjs", "mjs")
             for path in (root / folder).rglob(f"*.{ext}")}
    # agentFrame exports assertions for callers with a live page and board.
    # It has no standalone scenario or completion receipt.
    expected = set(BROWSERS.values()) | {"src/test/agentFrame.mjs"}
    if found != expected:
        raise ValueError(f"browser missing={expected-found} unregistered={found-expected}")


def receipt(name, output):
    lines = [line for line in output.splitlines() if line.startswith("BROWSER_PASS")]
    if lines != [f"BROWSER_PASS {name}"]:
        raise ValueError(f"{name}: invalid completion markers {lines}")


def browser(name):
    start = time.monotonic()
    result = subprocess.run(["node", BROWSERS[name]], cwd=FRONT, stdout=subprocess.PIPE,
                            encoding="utf-8", timeout=240)
    print(result.stdout, end="", flush=True)
    result.check_returncode()
    receipt(name, result.stdout)
    print(f"L3 {name} {time.monotonic()-start:.2f}s", flush=True)


def browsers():
    inventory()
    # Playwright is pinned by npm ci. Never let npx fetch a missing package.
    run = ["node", "node_modules/playwright/cli.js", "install", "chromium"]
    subprocess.run(run, cwd=FRONT, check=True, env={**os.environ, "PLAYWRIGHT_SKIP_BROWSER_GC": "1"})
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(browser, name) for name in BROWSERS]
    for result in results:
        result.result()
    print(f"L3 {len(CJS)} CJS + {len(ESM)} ESM passed", flush=True)


def scenarios(passed):
    for label, cases in SCENARIOS.items():
        missing = set(cases) - passed
        if missing:
            raise ValueError(f"{label} missing {missing}")


def print_scenarios():
    for label, cases in SCENARIOS.items():
        print("L2", label, *cases)


def service():
    passed = set()
    skipped = []
    with subprocess.Popen(["go", "test", "-parallel=4", "-count=1", "-json", ".", "./internal/..."],
                          cwd=ROOT, stdout=subprocess.PIPE, encoding="utf-8") as process:
        for line in process.stdout:
            event = json.loads(line)
            if "Output" in event:
                print(event["Output"], end="")
            if "Test" not in event:
                continue
            name = event["Package"].rsplit("/", 1)[-1] + "/" + event["Test"]
            if event["Action"] == "pass":
                passed.add(name)
            if event["Action"] == "skip":
                skipped.append(name)
        if process.wait():
            raise SystemExit(process.returncode)
    print(f"Go {len(passed)} passed (including subtests), skipped={skipped}")
    if set(skipped) - {"pi/TestOfficialNodeConnectsPi"}:
        raise ValueError(f"unexpected Go skips {skipped}")
    scenarios(passed)
    print_scenarios()


def vitest(report, root=FRONT):
    files = {p.resolve() for kind in ("test", "spec")
             for p in (root / "src").rglob(f"*.{kind}.*") if p.suffix in (".ts", ".tsx", ".js", ".jsx")}
    results = json.loads(report.read_text(encoding="utf-8"))["testResults"]
    if not files or files != {Path(test["name"]).resolve() for test in results}:
        raise ValueError("Vitest source and executed file sets differ")
    titles = []
    for test in results:
        assertions = test["assertionResults"]
        if not assertions or any(case["status"] != "passed" for case in assertions):
            raise ValueError(f"empty or skipped cases in {test['name']}")
        titles.extend(case["fullName"] for case in assertions)
    prefix = "DEA-763 keeps unavailable @本人 actionable until explicit removal"
    if any(titles.count(f"{prefix} (two checked: {value})") != 1 for value in ("true", "false")):
        raise ValueError("missing DEA-763 unavailable mention controls")
    return len(files), len(titles)


if __name__ == "__main__":
    browsers()
