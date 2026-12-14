// DEA-767: keep expectations independent of the loops and their input data.
// Count only completed assertions, not visits or iterations started.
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

export const required = {
  "chat-routes": [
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
