import { expect, it } from "vitest";
import fixture from "../../tests/inherited-preview.json";
import { catalog, checkedPreview } from "./catalog";

const { draft, preview } = fixture;
const data = catalog(fixture.catalog);
const [root, one, two] = preview.changes;
it("displays the host's whole-document and inherited paragraph changes", () => {
  expect(
    checkedPreview(data, draft, preview).rows.map((row) => row.label),
  ).toEqual(["纪要", "纪要 · 段落 1", "纪要 · 段落 2"]);
});
it.each([
  ["missing direct binding", [one, two]],
  ["repeated binding", [root, root]],
  ["repeated child", [root, one, one]],
  ["unknown member", [root, { ...one, after: ["unknown"] }]],
  ["missing version", [root, { ...one, ref: { ...one.ref, revision: 2 } }]],
  ["wrong part", [root, { ...one, ref: { ...one.ref, part: "3" } }]],
  [
    "unrelated catalog item",
    [root, { ...one, ref: fixture.catalog.items[7].ref }],
  ],
  ["incomplete change", [root, { ...one, before: undefined }]],
] as const)("rejects %s", (_, changes) => {
  expect(() =>
    checkedPreview(data, draft, {
      ...preview,
      changes: [...changes] as typeof preview.changes,
    }),
  ).toThrow();
});
