// DEA-767: keep expectations independent of the loops and their input data.
// Count only completed assertions, not visits or iterations started.
import { writeSync } from "node:fs";
import { parse } from "node:path";
import assert from "node:assert/strict";

const directory = [
  "1440x900-1",
  "1081x720-1",
  "1080x720-1",
  "980x720-1",
  "879x720-1",
  "640x720-1",
  "639x720-1",
  "420x720-1",
  "390x720-1",
  "320x360-1",
  "820x450-1",
  "1280x900-1",
  "1280x900-1.25",
  "1280x900-1.5",
  "1280x900-1.75",
  "1280x900-2",
];

// Enumerate the Cartesian product without reading the inputs of the test.
function matrix(first, ...axes) {
  return axes.reduce(
    (keys, axis) => keys.flatMap(key => axis.map(value => key + "-" + value)),
    first,
  );
}

const both = ["1440x900", "390x844"];
const sidebar = ["expanded", "collapsed"];
const modes = ["rich", "source"];

export const required = {
  "capture-dock": [
    ...matrix(["今日概览", "待审批与提醒"], ["820x720", "1440x720"]),
    "cancel-320x720", "edit-320x720",
    ...matrix(["320x720-439", "1440x960-1687"], ["dock", "inbox"], [0, 1]),
  ],
  "canvas-dock": [
    "ask-whole", "ask-selection", "ask-crop", "ask-supplement", "ask-stale", "ask-prepare",
    ...matrix(["744x660", "768x656-warning", "1000x680", "1440x900"], sidebar),
    ...matrix(["768x656-retry"], sidebar),
    ...matrix(["640x660"], ["draft", "long"], [...sidebar, "reopened"]),
    "640x660-selection", "640x660-detach", "640x660-send",
  ],
  agentViewport: [
    "320x360", "390x450", "640x360", "640x450", "820x450", "390x720",
    "320x580", "320x581", "320x600", "320x640", "390x581", "639x581",
    "640x581", "320x568-consent-2x",
  ],
  agentVeil: matrix(["980x720"], ["escape", "click-escape", "parent", "nested", "reopen", "menu"]),
  agentLookup: ["partial", "workitems", "plan-0", "plan-1", "plan-2", "plan-3", "memory", "ime", "keyless", "flow-1440", "flow-390", "flow-320", "flow-reopen", "flow-fence", "flow-receipt", "flow-note", "flow-identity", "flow-limit", "flow-conflict-retry"],
  "veil-escape": ["980x720-immediate"],
  editor: ["toggle", "task", "grow", "shrink-roundtrip", "diagram-error", "insert", "source-write"],
  "document-dock": [
    "1440x960-inline", "820x760-paste", "820x760-reopen", "820x760-replace",
    ...matrix(["1440x960", "820x760"], sidebar, modes),
    "diagram-error", "save", "history", "download", "canvas", "batch",
    "anchor", "source-link", "rich-link", "archive-recovery",
  ],
  "document-visibility": [
    ...matrix(["820x760", "640x660"], sidebar, modes, ["canvas", "menu"]),
    ...matrix(["820x760"], modes, ["end", "up", "saved", "down"]),
    ...matrix(["640x660", "820x660", "820x760"], sidebar, modes, ["full"]),
  ],
  "chat-consent": [
    "1280x720-body-revision",
    "390x720-unconfigured", "390x720-retry",
    "390x720-ready-initial", "390x720-delayed-initial",
    "390x720-delayed-escape", "390x720-delayed-cancel",
    "390x720-ready", "390x720-delayed", "390x720-filter", "720x450-filter",
    ...matrix(["720x450", "390x720"], ["required", "Tab", "Shift+Tab", "send"]),
    "820x720-revoke", "390x720-resend",
  ],
  access: [
    "1440x900-denied", "1440x900-recheck", "1440x900-exception",
    "760x980-private", "760x980-audience", "760x980-separate",
    "390x844-expired", "390x844-deny", "390x844-export",
  ],
  "access-inheritance": [
    "1440x900-apply", "390x844-history", "760x980-add", "760x980-remove",
  ],
  "access-duplicates": [
    ...matrix(both, ["RCGPEW", "CHRZ62"], ["override", "history"]),
    ...matrix(both, ["D3PITG", "M74N4M"], ["document", "1", "2", "history", "report", "audience"]),
  ],
  assignment: [
    "1440x900-consent",
    ...matrix(both, ["adjust", "primary"]),
    ...matrix(["panel", "chat"], ["unresolved", "research", "operations", "both"]),
    "1100x900-750", "1109x900-759", "1110x900-760", "1111x900-761",
    "1440x900-edit", "760x980-narrow", "390x844-validation", "390x844-cancel",
    "390x844-preview", "390x844-apply", "390x844-undo",
  ],
  directory: [
    "identity-pages", "exchange-scope",
    ...matrix(["person", "organization", "project", "topic"],
      ["1080-按标签筛选", "1080-focus", "1081-wide", "640-drawer", "639-create"]),
    "person-1080-按组织筛选", "person-1080-按部门筛选",
    ...matrix(["documents", "workitems"], ["820-focus", "1081-wide", "1080-create"]),
    "documents-1440-collapse", "documents-820-reopen",
    "980-close", "980-org", "980-team", "980-tag", "980-scroll", "980-clear", "320-narrow",
  ],
  followup: [
    ...matrix(both, ["waiting", "report", "query"]),
    "1440x900-due",
    ...matrix([...both, "760x980"], ["diff"]),
  ],
  reminders: matrix(both, ["today", "waiting", "blocked", "brief", "audience", "weekly", "rules", "unavailable", "system"]),
  "chat-routes": [
    "roster-390", "roster-640",
    "workspace",
    "workitems",
    "organization?category=person",
    "organization?category=organization",
    "organization?category=project",
    "organization?category=topic",
    "documents",
    "canvas",
    "system",
  ],
  "chat-recovery": ["1280x900", "390x720", "640x360", "320x540"].flatMap(
    (size) => [size + "-auto", size + "-manual"],
  ),
  layers: [
    "mention-reopen-420", "mention-reopen-1280",
    "canvas-1280", "canvas-420", "canvas-980",
    ...directory.map((id) => "consent-" + id),
    ...directory
      .filter((id) => !["1440x900-1", "1081x720-1", "1280x900-1"].includes(id))
      .flatMap((id) => ["drawer-0-" + id, "drawer-1-" + id]),
    "empty-320x360-1",
    "locked-980x720-1",
    ...["820x450", "640x450", "640x360", "320x720", "820x720"].flatMap(
      (size) => ["first-" + size, "last-" + size],
    ),
    ...["320x540", "820x450", "640x360", "1280x900"].flatMap((size) => [
      "mention-" + size,
      "stack-" + size,
    ]),
  ],
};

export function verifyScenarios(expected, completed) {
  assert.ok(
    expected.length && new Set(expected).size === expected.length,
    "empty or duplicate scenario requirements",
  );
  // Sorting preserves duplicate executions while allowing different run orders.
  assert.deepEqual([...completed].sort(), [...expected].sort());
}

// Common to the App harness and standalone editor. Register only after cleanup.
// An ESM entry may still fail assertions after withDockPage returns.
export function finishBrowser(completed, id = parse(process.argv[1]).name) {
  assert.ok(Object.hasOwn(required, id), "missing scenario requirements for " + id);
  verifyScenarios(required[id], completed);
  console.log(id, "verified scenarios", completed.length);
  process.once("exit", code => {
    if (code === 0) writeSync(1, `BROWSER_PASS ${id}\n`);
  });
}
