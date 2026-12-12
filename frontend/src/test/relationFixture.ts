import type {
  Entity,
  OrganizationRelation as Row,
  OrganizationRelationDraft as Draft,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { vi } from "vitest";
const involves = (r: Draft, id: string) =>
  r.source.id === id || r.target.id === id;
function key(r: Draft) {
  const parts = [
    [r.source.id, r.forward],
    [r.target.id, r.reverse],
  ];
  if (r.source.id > r.target.id) parts.reverse();
  return JSON.stringify(
    parts.map(([id, s]) => [id, s.replace(/[A-Z]/g, (c) => c.toLowerCase())]),
  );
}
export function relationFixture(
  entities: Entity[],
  resolve: (id: string) => string,
) {
  const active = new Map<string, Row>(),
    history: Row[] = [];
  const org = (id: string) => {
    const e = entities.find(
      (x) => x.ref.id === id && x.kind === "organization",
    );
    if (!e) throw Error("organization required");
    return e;
  };
  function live(d: Draft) {
    const s = org(d.source.id),
      t = org(d.target.id);
    return {
      ...d,
      source: { ...s.ref },
      target: { ...t.ref },
      sourceName: s.name,
      targetName: t.name,
    };
  }
  const head = (id: string, revision: number) => {
    const row = active.get(id);
    if (!row || row.revision !== revision) throw Error("revision_conflict");
    return live(row);
  };
  function append(d: Draft, action: string, ended = false) {
    const row = {
      ...live(d),
      id: d.id || "rel_" + history.length,
      revision: d.revision + 1,
      changedAt: new Date().toISOString(),
      action,
    };
    history.unshift(row);
    if (ended) active.delete(row.id);
    else active.set(row.id, row);
    return structuredClone(row);
  }
  const duplicate = (d: Draft) =>
    Array.from(active.values()).some((r) => r.id !== d.id && key(r) === key(d));
  return {
    has: (id: string) =>
      Array.from(active.values()).some((r) => involves(r, id)),
    merge: (from: string, to: string) => {
      for (const r of Array.from(active.values()).filter((r) =>
        involves(r, from),
      )) {
        const d = {
          ...r,
          ...(r.source.id === from
            ? { source: org(to).ref }
            : { target: org(to).ref }),
        };
        if (involves(r, to)) append(r, "merged_self", true);
        else if (duplicate(d)) append(r, "merged_duplicate", true);
        else append(d, "redirected");
      }
    },
    api: {
      listOrganizationRelations: vi.fn(async (id: string) => {
        const target = org(resolve(id)).ref.id;
        return Array.from(active.values())
          .filter((r) => involves(r, target))
          .reverse()
          .map((r) => ({ ...r, ...live(r) }));
      }),
      organizationRelationHistory: vi.fn(async (id: string) => {
        const target = org(resolve(id)).ref.id;
        return structuredClone(
          history.filter(
            (r) =>
              resolve(r.source.id) === target ||
              resolve(r.target.id) === target,
          ),
        );
      }),
      saveOrganizationRelation: vi.fn(async (raw: Draft) => {
        const d = {
          ...raw,
          forward: raw.forward.trim(),
          reverse: raw.reverse.trim(),
        };
        if (
          d.source.id === d.target.id ||
          [d.forward, d.reverse].some(
            (s) =>
              !s ||
              s.includes("\0") ||
              new TextEncoder().encode(s).length > 512,
          )
        )
          throw Error("invalid organization relation");
        for (const ref of [d.source, d.target])
          if (
            ref.kind !== "entity" ||
            org(ref.id).ref.revision !== ref.revision
          )
            throw Error("revision_conflict");
        if (d.id || d.revision) {
          const old = head(d.id, d.revision);
          if (!involves(old, d.source.id) || !involves(old, d.target.id))
            throw Error("revision_conflict");
        }
        if (duplicate(d)) throw Error("duplicate organization relation");
        return append(d, d.id ? "edited" : "created");
      }),
      endOrganizationRelation: vi.fn(async (id: string, revision: number) =>
        append(head(id, revision), "ended", true),
      ),
    },
  };
}
