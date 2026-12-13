import copied from "../../tests/copied-title.json";
import duplicates from "../../tests/duplicate-documents.json";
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

it("keeps owner labels stable across ordering, prefix collisions and child filters", () => {
  const [doc, part, extra] = fixture.catalog.items;
  const copy = (item: typeof doc, id: string) => ({
    ...item,
    ref: { ...item.ref, id },
  });
  const a = "ABCDEF01",
    b = "ABCDEF02";
  const items = [
    copy(doc, a),
    copy(doc, b),
    copy(part, a),
    copy(part, b),
    copy(extra, a),
  ];
  const data = catalog({ ...fixture.catalog, items });
  const reversed = catalog({ ...fixture.catalog, items: [...items].reverse() });
  expect(data.labels).toEqual(reversed.labels);
  for (const item of data.items) expect(item.label).toContain(item.ref.id);
  expect(items[0].label).toBe("纪要");
  expect(new Set(data.labels.values()).size).toBe(items.length);
});

it("disambiguates same-ID refs by revision, kind and part", () => {
  const [doc] = fixture.catalog.items;
  const items = [
    doc.ref,
    { ...doc.ref, revision: 2 },
    { ...doc.ref, kind: "entity" },
    { ...doc.ref, part: "1" },
    { ...doc.ref, part: "2" },
  ].map((ref) => ({ ...doc, ref }));
  const data = catalog({ ...fixture.catalog, items });
  expect(new Set(data.labels.values()).size).toBe(items.length);
});

it.each(duplicates.previews.map((changes) => ({ changes })))(
  "matches the owner label to each inherited Ref in the Iris replay",
  ({ changes }) => {
    const draft = { ...duplicates.catalog.draft, version: "v1" };
    const data = catalog({ ...duplicates.catalog, draft });
    const ref = changes[0].ref;
    const binding = {
      ref,
      scopes: null,
      override: ["a"],
      ai: "deny",
      models: null,
    };
    const { rows } = checkedPreview(
      data,
      { ...draft, bindings: [binding] },
      { token: "test", changes },
    );
    expect(rows.map((row) => row.label)).toEqual(
      ["纪要", "纪要 · 段落 1", "纪要 · 段落 2"].map(
        (label) => label + " · #" + ref.id.slice(0, 6),
      ),
    );
  },
);

it("keeps copied display names distinct through chained copies, order and filtering", () => {
  const { items } = copied.catalog;
  const chain = {
    ...items[2],
    ref: { ...items[2].ref, id: "CHAIN1" },
    label: "纪要 · #RCGPEW · #CHRZ62",
  };
  const all = [chain, ...items];
  const data = catalog({ ...copied.catalog, items: all });
  const reversed = catalog({ ...copied.catalog, items: [...all].reverse() });
  expect(data.labels).toEqual(reversed.labels);
  expect(new Set(data.labels.values()).size).toBe(all.length);
  expect(data.items[0].label).toBe(chain.label + " · #CHAIN1");
  for (const { draft, changes } of copied.cases) {
    const { ref } = draft.bindings[0];
    const family = data.items.filter((item) => item.ref.id === ref.id);
    const tag = " · #" + ref.id.slice(0, 6);
    expect(family.map((item) => item.label)).toEqual(
      items
        .filter((item) => item.ref.id === ref.id)
        .map((item) => item.label + tag),
    );
    const { rows } = checkedPreview(data, draft, { changes, token: "preview" });
    expect(rows.map((row) => row.label)).toEqual([family[0].label]);
  }
  expect(items[2].label).toBe("纪要 · #RCGPEW");
});
