import type {
  ChatRequest,
  DisclosureCatalog,
  ChatPlan,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { refKey, selectorKey } from "../access/catalog";
import { validateSources } from "./chatSources";
import {
  createOperationId,
  type WorkspaceClient,
} from "../services/workspaceClient";

function sameTarget(
  a: ChatRequest["audienceTarget"],
  b: ChatRequest["audienceTarget"],
) {
  return a && b
    ? a.label === b.label && selectorKey(a.selector) === selectorKey(b.selector)
    : !a && !b;
}

export function matchesTarget(
  q: Pick<ChatRequest, "audience" | "audienceTarget">,
  entries: DisclosureCatalog["identities"],
) {
  return entries?.some(
    (entry) =>
      sameTarget(entry, q.audienceTarget) &&
      sameAudience(
        entry.selector.kind === "person"
          ? [entry.selector.id]
          : entry.memberIds,
        q.audience,
      ),
  );
}

export function sameAudience(left?: string[] | null, right?: string[] | null) {
  const a = left ?? [],
    b = right ?? [];
  return (
    a.length === b.length &&
    new Set(a).size === a.length &&
    a.every((id) => id && b.includes(id))
  );
}

// The model decides whether and where to look. Carry only the user's choices
// across calls. In particular never promote the last automatic results to pins.
export function nextLookup(
  previous: ChatRequest,
  manual: ChatRequest["sources"],
): ChatRequest {
  const {
    sessionId,
    model,
    baseUrl,
    question,
    version,
    channel,
    excluded,
    manualOnly,
    audience,
  } = previous;
  return {
    task: previous.task.split("_retry_")[0] + "_" + createOperationId("retry"),
    sessionId,
    model,
    baseUrl,
    version,
    channel,
    question,
    scope: "private",
    confirmed: false,
    lookupOf: previous.task,
    ...(previous.audienceTarget
      ? { audienceTarget: previous.audienceTarget }
      : {}),
    ...(previous.flowTask
      ? {
          flowTask: previous.flowTask,
          flowEpoch: previous.flowEpoch,
          flowRevision: previous.flowRevision,
        }
      : {}),
    ...(previous.includeHistory ? { includeHistory: true } : {}),
    sources: manual ?? [],
    excluded: excluded ?? [],
    manualOnly: !!manualOnly,
    ...(audience?.length ? { audience } : {}),
  };
}

export async function currentPermission(ws: WorkspaceClient, q: ChatRequest) {
  const c = await ws.disclosure.AccessCatalog();
  if (
    (q.flowTask && q.audience?.length && !matchesTarget(q, c.identities)) ||
    !q.channel ||
    !q.version ||
    c.channel !== q.channel ||
    c.draft.version !== q.version ||
    q.audience?.some(
      (id) =>
        !c.identities?.some(
          (i) => i.selector.kind === "person" && i.selector.id === id,
        ),
    )
  )
    throw Error("restricted");
  return c;
}

export function verifyPlan(
  req: ChatRequest,
  next: ChatPlan,
  files?: { kind?: string; preview?: string }[],
) {
  const { question, task, sessionId, lookupOf, reviewOf } = req;
  const inputIds = req.inputIds ?? [],
    manual = req.sources ?? [],
    excluded = req.excluded ?? [],
    manualOnly = !!req.manualOnly;
  const q = next.request;
  if (
    (req.flowTask && req.audience?.length && !req.audienceTarget) ||
    !sameTarget(q.audienceTarget, req.audienceTarget) ||
    next.blocked?.length ||
    !sameAudience(q.audience, req.audience)
  )
    throw Error("restricted");
  // An audience decision can remove a pinned fragment. It cannot add
  // another pin, reorder pins or change their revisions.
  const approved =
    req.flowTask && req.audience?.length
      ? manual.filter((pin) =>
          q.sources?.some((r) => refKey(r) === refKey(pin)),
        )
      : manual;
  const context = next.context ?? [];
  const supplied = q.inputIds ?? [],
    memory = q.memory ?? [];
  if (
    (q.audience?.length && memory.length) ||
    context.length !== supplied.length + memory.length ||
    context.length + (q.sources?.length ?? 0) > 32 ||
    (!reviewOf &&
      (JSON.stringify(supplied) !== JSON.stringify(inputIds) ||
        ((!lookupOf || !req.includeHistory || manualOnly) &&
          memory.length > 0) ||
        memory.some((id) =>
          excluded.some((r) => r.kind === "chat" && r.id === id),
        ))) ||
    context.some(
      (v, i) =>
        !v.text?.trim() ||
        !v.sessionId ||
        (i < supplied.length
          ? !["file", "image", "link"].includes(v.kind) ||
            (!reviewOf &&
              (v.kind !== (files?.[i]?.kind ?? "file") ||
                v.text !== files?.[i]?.preview)) ||
            v.id !== supplied[i] ||
            v.sessionId !== sessionId
          : v.kind !== "user" || v.id !== memory[i - supplied.length]),
    )
  )
    throw Error();
  if (
    !q.token?.trim() ||
    q.confirmed ||
    q.question !== question ||
    q.task !== task ||
    q.flowTask !== req.flowTask ||
    q.flowRevision !== req.flowRevision ||
    q.flowEpoch !== req.flowEpoch ||
    q.sessionId !== sessionId ||
    q.version !== req.version ||
    q.channel !== req.channel ||
    q.scope !== "private" ||
    q.baseUrl !== req.baseUrl ||
    q.model !== req.model ||
    q.reviewOf !== reviewOf ||
    q.lookupOf !== lookupOf ||
    (q.includeHistory ?? false) !== (req.includeHistory ?? false) ||
    q.references?.length ||
    q.chunks?.length ||
    (q.sources?.length ?? 0) !== (next.parts?.length ?? 0) ||
    (reviewOf && next.parts?.some((part) => !part.trim())) ||
    (reviewOf
      ? !q.manualOnly
      : !!q.manualOnly !== manualOnly ||
        (!lookupOf &&
          JSON.stringify((q.excluded ?? []).map(refKey)) !==
            JSON.stringify(excluded.map(refKey))) ||
        excluded.some(
          (r) => !q.excluded?.some((x) => refKey(x) === refKey(r)),
        ) ||
        memory.some((id) =>
          q.excluded?.some((r) => r.kind === "chat" && r.id === id),
        ) ||
        !validateSources(
          approved,
          q.sources ?? [],
          q.excluded ?? [],
          !lookupOf || manualOnly,
        ))
  )
    throw Error();
}
