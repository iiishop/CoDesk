import type { WorkspaceClient } from "./workspaceClient";
import type { Entity } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

// Only Go decides which names and aliases match. A mixed snapshot cannot
// safely supply either a directory count or a revisioned @ reference.
export async function lookupEntities(ws: WorkspaceClient, query: string) {
  const current = new Map<string, Entity>();
  for (const entity of await ws.queryEntities("", query)) {
    const { id, kind, revision } = entity.ref;
    if (entity.redirectTo) continue;
    const prior = current.get(id);
    if (
      kind !== "entity" ||
      !id ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (prior && prior.ref.revision !== revision)
    )
      throw Error("revision_conflict");
    current.set(id, entity);
  }
  return [...current.values()];
}
