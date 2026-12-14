import type { Ref } from "../../bindings/github.com/iiishop/CoDesk/internal/access/models";
import type { ReferenceChoice } from "./useChatReferences";
import type { Catalog } from "../access/catalog";
import { refKey } from "../access/catalog";

import type { ChatInput } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
export type FileItem = ChatInput & {
  key: string;
  selected?: boolean;
  kind?: "image" | "link" | "file";
  image?: File;
  archived?: string;
};
export type SourceDraft = {
  files?: FileItem[];
  checked: Ref[];
  excluded: Ref[];
  manualOnly: boolean;
  query: string;
  expanded?: boolean;
};
export function invalidateLinks(d: SourceDraft): SourceDraft {
  if (!d.files?.some((f) => f.kind === "link")) return d;
  return {
    ...d,
    files: d.files.map((f) =>
      f.kind === "link"
        ? {
            key: f.key,
            kind: "link",
            state: "expired",
            label: "网页",
            selected: f.selected,
          }
        : f,
    ),
  };
}
export const emptySources: SourceDraft = {
  checked: [],
  excluded: [],
  manualOnly: false,
  query: "",
};
export function fragment({ ref }: ReferenceChoice): Ref {
  switch (ref.kind) {
    case "entity":
      return { ...ref, kind: "field", part: "name" };
    case "work_item":
      return { ...ref, kind: "work_field", part: "title" };
    default:
      return ref;
  }
}
export const same = (a: Ref, b: Ref) =>
  a.id === b.id && a.kind === b.kind && (a.part ?? "") === (b.part ?? "");
export const excludes = (x: Ref, r: Ref) =>
  x.id === r.id && (!x.part || same(x, r));
export function removeSource(d: SourceDraft, r: Ref): SourceDraft {
  return {
    ...d,
    checked: d.checked.filter((x) => !excludes(r, x)),
    excluded: [...d.excluded.filter((x) => !excludes(r, x)), r],
  };
}
export function manualSources(chosen: ReferenceChoice[], checked: Ref[]) {
  const refs = chosen.filter((c) => c.ref.kind !== "document").map(fragment);
  return [...refs, ...checked.filter((r) => !refs.some((x) => same(x, r)))];
}
export function inspect(data: Catalog, r: Ref) {
  const family = data.items.filter((i) =>
    r.kind === "document"
      ? i.ref.kind === "paragraph" && i.ref.id === r.id
      : same(r, i.ref),
  );
  const current = family.find((i) => i.ref.revision === r.revision);
  const newer = family.find(
    (i) => i.ref.revision !== r.revision && i.selectable,
  );
  return {
    current,
    newer,
    reason: !current
      ? newer
        ? "stale"
        : "unavailable"
      : !current.selectable
        ? "unsupported"
        : "",
  };
}
export function validateSources(
  manual: Ref[],
  all: Ref[],
  excluded: Ref[],
  manualOnly: boolean,
) {
  return (
    all.length <= 32 &&
    (!manualOnly || all.length === manual.length) &&
    manual.every((r, i) => all[i] && refKey(all[i]) === refKey(r)) &&
    all.every(
      (r, i) =>
        !excluded.some((x) => excludes(x, r)) &&
        !all.slice(0, i).some((x) => same(x, r)),
    )
  );
}
