import { vi } from "vitest";
import type {
  Config as MulticaConfig,
  Execution as MulticaExecution,
  Snapshot as MulticaSnapshot,
} from "../../bindings/github.com/iiishop/CoDesk/internal/multica/models";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  AgentRun,
  Claim,
  Commitment,
  ContextSnapshot,
  Document,
  Entity,
  Evidence,
  EvidenceAnchor,
  ExchangeDraft,
  ModelStatus,
  ObjectLink,
  Proposal,
  Ref,
  SearchHit,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  isEmptyMulticaConfig,
  isValidMulticaConfig,
  utf8ByteLength,
  UUID_LOWER_RE,
  WORK_ITEM_LINK_ROLES,
  WORK_ITEM_LINKABLE_KINDS,
  WORK_ITEM_PRIORITIES,
  WORK_ITEM_STATUSES,
} from "../services/workItemContract";
import { emptyRef, type WorkspaceClient } from "../services/workspaceClient";

export interface MockWorkspaceSeed {
  entities?: Entity[];
  redirects?: Record<string, string>;
  exchanges?: ExchangeDraft[];
  claims?: Claim[];
  commitments?: Commitment[];
  documents?: Document[];
  links?: ObjectLink[];
  evidence?: Record<string, Evidence>;
  modelStatus?: ModelStatus;
  activeRun?: AgentRun;
  conflictProposalIds?: Set<string>;
  workItems?: WorkItem[];
  multicaConfig?: MulticaConfig;
  multicaExecutions?: Record<string, MulticaExecution>;
  multicaCheckError?: string;
  multicaConfirmMode?: "linked" | "submission_unknown" | "error";
  multicaConfirmError?: string;
  multicaSyncError?: string;
  multicaReconcileToLinked?: boolean;
  multicaNextSnapshots?: Record<string, MulticaSnapshot>;
}

const VALID_WI_STATUSES = new Set<string>(WORK_ITEM_STATUSES);
const VALID_WI_PRIORITIES = new Set<string>(WORK_ITEM_PRIORITIES);
const VALID_LINK_ROLES = new Set<string>(WORK_ITEM_LINK_ROLES);
const VALID_WI_LINK_KINDS = new Set<string>(WORK_ITEM_LINKABLE_KINDS);

function emptySnapshot(): MulticaSnapshot {
  return {
    status: "",
    revision: 0,
    comments: null,
    attachments: null,
    runs: null,
    prs: null,
  };
}

export function createMockWorkspaceClient(seed: MockWorkspaceSeed = {}) {
  const entities: Entity[] = [...(seed.entities ?? [])];
  const redirects: Record<string, string> = { ...(seed.redirects ?? {}) };
  const exchanges: ExchangeDraft[] = [...(seed.exchanges ?? [])];
  const claims: Claim[] = [...(seed.claims ?? [])];
  const commitments: Commitment[] = [...(seed.commitments ?? [])];
  const documents: Document[] = [...(seed.documents ?? [])];
  const docHistory: Record<string, Document[]> = {};
  for (const d of documents) {
    docHistory[d.ref.id] = [d];
  }
  const links: ObjectLink[] = [...(seed.links ?? [])];
  const evidenceMap: Record<string, Evidence> = { ...(seed.evidence ?? {}) };
  let modelStatus: ModelStatus = seed.modelStatus ?? {
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    model: "",
    hasKey: false,
    state: "needs_model",
  };
  let generation = 0;
  let lastContext: ContextSnapshot = {
    schemaVersion: 1,
    ref: emptyRef(),
    generation: 0,
    label: "",
  };
  let proposals: Proposal[] = [...(seed.activeRun?.proposals ?? [])];
  const conflictProposalIds = seed.conflictProposalIds ?? new Set<string>();
  const workItems: WorkItem[] = (seed.workItems ?? []).map((w) => ({
    ...w,
    blockedBy: w.blockedBy ? [...w.blockedBy] : [],
    blocks: w.blocks ? [...w.blocks] : [],
  }));
  let multicaConfig: MulticaConfig = seed.multicaConfig
    ? { ...seed.multicaConfig }
    : { path: "", workspace: "", project: "" };
  const multicaExecutions: Record<string, MulticaExecution> = {};
  for (const [k, v] of Object.entries(seed.multicaExecutions ?? {})) {
    multicaExecutions[k] = {
      ...v,
      request: { ...v.request, ref: { ...v.request.ref } },
      target: { ...v.target },
      snapshot: { ...v.snapshot },
    };
  }
  const mockControls = {
    multicaCheckError: seed.multicaCheckError ?? "",
    multicaConfirmMode: seed.multicaConfirmMode ?? "linked",
    multicaConfirmError: seed.multicaConfirmError ?? "",
    multicaSyncError: seed.multicaSyncError ?? "",
    multicaReconcileToLinked: seed.multicaReconcileToLinked ?? false,
    multicaNextSnapshots: { ...(seed.multicaNextSnapshots ?? {}) },
  };
  let nextSeq = 100;

  const projectWorkItem = (item: WorkItem): WorkItem => {
    const curBlockedBy: Ref[] = (item.blockedBy ?? [])
      .map((b) => workItems.find((w) => w.ref.id === b.id)?.ref)
      .filter((r): r is Ref => Boolean(r))
      .map((r) => ({ ...r }));
    const curBlocks: Ref[] = workItems
      .filter((w) => (w.blockedBy ?? []).some((b) => b.id === item.ref.id))
      .map((w) => ({ ...w.ref }));
    const exec = multicaExecutions[item.ref.id];
    return {
      ...item,
      ref: { ...item.ref },
      blockedBy: curBlockedBy,
      blocks: curBlocks,
      externalPhase: exec?.phase ?? item.externalPhase ?? "",
    };
  };

  const hasRefCurrent = (ref: Ref): boolean => {
    if (!ref.kind || !ref.id || ref.revision <= 0) return false;
    if (ref.kind === "entity") {
      const e = entities.find((x) => x.ref.id === ref.id);
      return Boolean(e && e.ref.revision === ref.revision);
    }
    if (ref.kind === "exchange") {
      const e = exchanges.find((x) => x.ref.id === ref.id);
      return Boolean(e && e.ref.revision === ref.revision);
    }
    if (ref.kind === "commitment") {
      const c = commitments.find((x) => x.ref.id === ref.id);
      return Boolean(c && c.ref.revision === ref.revision);
    }
    if (ref.kind === "document") {
      const d = documents.find((x) => x.ref.id === ref.id);
      return Boolean(d && d.ref.revision === ref.revision);
    }
    if (ref.kind === "claim") {
      const c = claims.find((x) => x.ref.id === ref.id);
      return Boolean(c && c.ref.revision === ref.revision);
    }
    if (ref.kind === "work_item") {
      const w = workItems.find((x) => x.ref.id === ref.id);
      return Boolean(w && w.ref.revision === ref.revision);
    }
    return false;
  };

  const resolveId = (id: string): string => {
    let cur = id;
    const seen = new Set<string>();
    while (redirects[cur] && !seen.has(cur)) {
      seen.add(cur);
      cur = redirects[cur];
    }
    return cur;
  };

  const client: WorkspaceClient = {
    listEntities: vi.fn(async (kind: string) =>
      entities.filter((e) => !kind || e.kind === kind),
    ),
    resolveEntity: vi.fn(async (id: string) => {
      const canonical = resolveId(id);
      const found = entities.find((e) => e.ref.id === canonical);
      if (!found) throw new Error(`entity not found: ${id}`);
      return found;
    }),
    saveEntity: vi.fn(async (draft) => {
      const isNew = !draft.ref.id;
      const id = isNew ? `ent_${++nextSeq}` : draft.ref.id;
      const rev = isNew ? 1 : draft.ref.revision + 1;
      const existing = entities.find((e) => e.ref.id === id);
      const saved: Entity = {
        ref: { kind: "entity", id, revision: rev },
        kind: draft.kind,
        name: draft.name,
        aliases:
          draft.aliases !== null ? draft.aliases : (existing?.aliases ?? []),
        redirectTo: "",
      };
      const idx = entities.findIndex((e) => e.ref.id === id);
      if (idx >= 0) entities[idx] = saved;
      else entities.push(saved);
      return saved;
    }),
    mergeEntities: vi.fn(async (source: Ref, target: Ref) => {
      if (source.id === target.id || redirects[target.id] === source.id) {
        throw new Error("merge would create redirect cycle");
      }
      const targetEnt = entities.find((e) => e.ref.id === target.id);
      if (!targetEnt) throw new Error("target not found");
      redirects[source.id] = target.id;
      const idx = entities.findIndex((e) => e.ref.id === source.id);
      if (idx >= 0) entities.splice(idx, 1);
      return targetEnt;
    }),

    listExchanges: vi.fn(async (personId: string) =>
      personId
        ? exchanges.filter((ex) => ex.participants?.includes(personId))
        : exchanges,
    ),
    getExchange: vi.fn(async (id: string) => {
      const found = exchanges.find((ex) => ex.ref.id === id);
      if (!found) throw new Error("exchange not found");
      return found;
    }),
    saveExchange: vi.fn(async (draft) => {
      const id = draft.ref.id || `ex_${++nextSeq}`;
      const saved: ExchangeDraft = {
        ...draft,
        ref: { kind: "exchange", id, revision: (draft.ref.revision || 0) + 1 },
      };
      exchanges.unshift(saved);
      return saved;
    }),
    recordConversationMessage: vi.fn(async () => ({
      kind: "conversation_message",
      id: `msg_${++nextSeq}`,
      revision: 1,
    })),
    getEvidence: vi.fn(async (id: string) => {
      const ev = evidenceMap[id];
      if (!ev) throw new Error("evidence not found");
      return ev;
    }),

    claimTimeline: vi.fn(async (q) => {
      const refTime = q.validAt || new Date().toISOString();
      return claims.filter((c) => {
        if (q.entityId && c.subjectId !== q.entityId && c.objectId !== q.entityId)
          return false;
        if (q.predicate && c.predicate !== q.predicate) return false;
        if (!q.includeHistory) {
          if (c.status === "superseded" || c.status === "rejected")
            return false;
          if (c.validFrom && c.validFrom > refTime) return false;
          if (c.validTo && c.validTo <= refTime) return false;
        }
        return true;
      });
    }),
    saveClaim: vi.fn(async (draft) => {
      if (!draft.evidence || draft.evidence.length === 0) {
        throw new Error("claim requires one object or value and supporting evidence");
      }
      const normalizedRefs = draft.evidence.map((anchor: EvidenceAnchor) => {
        const stance = anchor.stance || "support";
        if (stance !== "support" && stance !== "contradict") {
          throw new Error("invalid evidence stance");
        }
        return { id: `ev_${++nextSeq}`, stance };
      });
      if (draft.supersedes.id) {
        const prevIdx = claims.findIndex((c) => c.ref.id === draft.supersedes.id);
        if (prevIdx >= 0) {
          if (claims[prevIdx].changedAt) {
            throw new Error(
              "revision_conflict: claim has already been transitioned or corrected",
            );
          }
          const changedAt = new Date().toISOString();
          if (draft.replaceMode === "transition") {
            claims[prevIdx] = {
              ...claims[prevIdx],
              validTo: draft.validFrom,
              changedAt,
            };
          } else if (draft.replaceMode === "correction") {
            claims[prevIdx] = {
              ...claims[prevIdx],
              status: "superseded",
              changedAt,
            };
          }
        }
      }
      const saved: Claim = {
        ...draft,
        ref: { kind: "claim", id: `clm_${++nextSeq}`, revision: 1 },
        recordedAt: new Date().toISOString(),
        evidenceRefs: normalizedRefs,
      };
      claims.push(saved);
      return saved;
    }),

    listCommitments: vi.fn(async (q) =>
      commitments.filter((c) => {
        if (q.personId) {
          if (q.direction === "outgoing" && c.promisorId !== q.personId)
            return false;
          if (q.direction === "incoming" && c.promiseeId !== q.personId)
            return false;
          if (
            !q.direction &&
            c.promisorId !== q.personId &&
            c.promiseeId !== q.personId
          )
            return false;
        }
        if (q.openOnly && c.status !== "agreed" && c.status !== "tentative")
          return false;
        return true;
      }),
    ),
    getCommitment: vi.fn(async (id: string) => {
      const found = commitments.find((c) => c.ref.id === id);
      if (!found) throw new Error("commitment not found");
      return found;
    }),
    saveCommitment: vi.fn(async (draft) => {
      const id = draft.ref.id || `cmt_${++nextSeq}`;
      const rev = (draft.ref.revision || 0) + 1;
      const saved: Commitment = {
        ...draft,
        ref: { kind: "commitment", id, revision: rev },
        evidenceId: "",
        completionEvidenceId: draft.completion ? `ev_${++nextSeq}` : "",
      };
      const idx = commitments.findIndex((c) => c.ref.id === id);
      if (idx >= 0) commitments[idx] = saved;
      else commitments.push(saved);
      return saved;
    }),

    listDocuments: vi.fn(async () =>
      documents.map((d) => ({
        ref: d.ref,
        title: d.title,
        recordedAt: d.recordedAt,
      })),
    ),
    getDocument: vi.fn(async (id: string, revision: number) => {
      if (revision > 0 && docHistory[id]) {
        const revDoc = docHistory[id].find((d) => d.ref.revision === revision);
        if (revDoc) return revDoc;
      }
      const found = documents.find((d) => d.ref.id === id);
      if (!found) throw new Error("document not found");
      return found;
    }),
    saveDocument: vi.fn(async (draft) => {
      const isNew = !draft.ref.id;
      const id = isNew ? `doc_${++nextSeq}` : draft.ref.id;
      const rev = isNew ? 1 : draft.ref.revision + 1;
      const saved: Document = {
        ref: { kind: "document", id, revision: rev },
        title: draft.title,
        markdown: draft.markdown,
        recordedAt: new Date().toISOString(),
      };
      const idx = documents.findIndex((d) => d.ref.id === id);
      if (idx >= 0) documents[idx] = saved;
      else documents.unshift(saved);
      docHistory[id] = [saved, ...(docHistory[id] ?? [])];
      return saved;
    }),
    documentHistory: vi.fn(async (id: string) => docHistory[id] ?? []),
    importMarkdown: vi.fn(async (file) => {
      const id = `doc_${++nextSeq}`;
      const saved: Document = {
        ref: { kind: "document", id, revision: 1 },
        title: file.filename.replace(/\.md$/i, ""),
        markdown: file.markdown,
        recordedAt: new Date().toISOString(),
      };
      documents.unshift(saved);
      docHistory[id] = [saved];
      return saved;
    }),
    exportMarkdown: vi.fn(async (id: string) => {
      const found = documents.find((d) => d.ref.id === id);
      if (!found) throw new Error("document not found");
      return { filename: `${found.title}.md`, markdown: found.markdown };
    }),

    linkObjects: vi.fn(async (link) => {
      if (!VALID_LINK_ROLES.has(link.role)) {
        throw new Error(`invalid link role: ${link.role}`);
      }
      if (
        link.source.kind === "work_item" &&
        !VALID_WI_LINK_KINDS.has(link.target.kind)
      ) {
        throw new Error(`invalid work_item link target: ${link.target.kind}`);
      }
      if (
        link.target.kind === "work_item" &&
        !VALID_WI_LINK_KINDS.has(link.source.kind)
      ) {
        throw new Error(`invalid work_item link source: ${link.source.kind}`);
      }
      if (
        (link.source.kind === "work_item" ||
          link.target.kind === "work_item") &&
        (!hasRefCurrent(link.source) || !hasRefCurrent(link.target))
      ) {
        throw new Error("revision_conflict: link endpoint missing or stale");
      }
      const saved: ObjectLink = {
        id: `lnk_${++nextSeq}`,
        source: link.source,
        target: link.target,
        role: link.role,
      };
      links.push(saved);
      return saved;
    }),
    listLinks: vi.fn(async (kind: string, id: string) =>
      links.filter(
        (l) =>
          (l.source.kind === kind && l.source.id === id) ||
          (l.target.kind === kind && l.target.id === id),
      ),
    ),
    search: vi.fn(async (query: string) => {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const hits: SearchHit[] = [];
      for (const e of entities) {
        if (
          e.name.toLowerCase().includes(q) ||
          e.aliases?.some((a) => a.text.toLowerCase().includes(q))
        ) {
          hits.push({ ref: e.ref, title: e.name, snippet: `别名/名称命中：${e.name}` });
        }
      }
      for (const d of documents) {
        if (
          d.title.toLowerCase().includes(q) ||
          d.markdown.toLowerCase().includes(q)
        ) {
          hits.push({
            ref: d.ref,
            title: d.title,
            snippet: d.markdown.slice(0, 80),
          });
        }
      }
      for (const ex of exchanges) {
        if (
          ex.title.toLowerCase().includes(q) ||
          ex.body.toLowerCase().includes(q)
        ) {
          hits.push({
            ref: ex.ref,
            title: ex.title,
            snippet: ex.body.slice(0, 80),
          });
        }
      }
      for (const wi of workItems) {
        if (wi.status === "cancelled") continue;
        if (
          wi.title.toLowerCase().includes(q) ||
          wi.goal.toLowerCase().includes(q) ||
          wi.acceptance.toLowerCase().includes(q)
        ) {
          hits.push({
            ref: wi.ref,
            title: wi.title,
            snippet: (wi.goal || wi.acceptance || wi.title).slice(0, 80),
          });
        }
      }
      return hits;
    }),
    deleteObject: vi.fn(async (ref: Ref) => {
      if (ref.kind === "document") {
        const idx = documents.findIndex((d) => d.ref.id === ref.id);
        if (idx >= 0) documents.splice(idx, 1);
      } else if (ref.kind === "entity") {
        if (workItems.some((w) => w.ownerId === ref.id)) {
          throw new Error(
            "revision_conflict: entity is still referenced as work item owner",
          );
        }
        const idx = entities.findIndex((e) => e.ref.id === ref.id);
        if (idx >= 0) entities.splice(idx, 1);
      } else if (ref.kind === "work_item") {
        const idx = workItems.findIndex((w) => w.ref.id === ref.id);
        if (idx < 0) {
          throw new Error("not_found: work item not found");
        }
        if (workItems[idx].ref.revision !== ref.revision) {
          throw new Error("revision_conflict: work item version mismatch");
        }
        const exec = multicaExecutions[ref.id];
        if (exec && exec.phase === "submission_unknown") {
          throw new Error(
            "revision_conflict: cannot delete work item in submission_unknown phase",
          );
        }
        workItems.splice(idx, 1);
        for (const w of workItems) {
          if (w.blockedBy) {
            w.blockedBy = w.blockedBy.filter((b) => b.id !== ref.id);
          }
        }
        for (let i = links.length - 1; i >= 0; i -= 1) {
          if (
            (links[i].source.kind === "work_item" &&
              links[i].source.id === ref.id) ||
            (links[i].target.kind === "work_item" &&
              links[i].target.id === ref.id)
          ) {
            links.splice(i, 1);
          }
        }
        delete multicaExecutions[ref.id];
      }
    }),
    rebuildSearch: vi.fn(async () => undefined),

    syncContext: vi.fn(async (page) => {
      generation += 1;
      let label = "";
      if (page.ref.kind === "entity") {
        label = entities.find((e) => e.ref.id === page.ref.id)?.name ?? page.ref.id;
      } else if (page.ref.kind === "document") {
        label = documents.find((d) => d.ref.id === page.ref.id)?.title ?? page.ref.id;
      } else if (page.ref.kind === "exchange") {
        label = exchanges.find((ex) => ex.ref.id === page.ref.id)?.title ?? page.ref.id;
      } else if (page.ref.kind === "work_item") {
        label = workItems.find((w) => w.ref.id === page.ref.id)?.title ?? page.ref.id;
      }
      lastContext = { ...page, generation, label };
      return lastContext;
    }),
    getContext: vi.fn(async () => lastContext),
    generate: vi.fn(async (gen: number, kind: string) => {
      if (seed.activeRun) {
        proposals = [...(seed.activeRun.proposals ?? [])];
        return { ...seed.activeRun, generation: gen, kind };
      }
      return {
        id: `run_${++nextSeq}`,
        revision: 1,
        generation: gen,
        kind,
        proposals: [],
        invalidProposals: 0,
      };
    }),
    listActiveProposals: vi.fn(async () => proposals),
    decide: vi.fn(async (decision) => {
      if (
        decision.decision === "accept" &&
        conflictProposalIds.has(decision.id)
      ) {
        throw new Error(
          "revision_conflict: source object was updated after proposal generation",
        );
      }
      const found = proposals.find((p) => p.id === decision.id);
      if (!found) throw new Error("proposal not found");
      let result: Ref = emptyRef();
      if (decision.decision === "accept") {
        if (found.kind === "document" && (decision.edit?.document ?? found.document)) {
          const d = decision.edit?.document ?? found.document!;
          const saved = await client.saveDocument(d);
          result = saved.ref;
        } else if (found.kind === "commitment" && (decision.edit?.commitment ?? found.commitment)) {
          const c = decision.edit?.commitment ?? found.commitment!;
          const saved = await client.saveCommitment(c);
          result = saved.ref;
        } else {
          result = { kind: found.kind, id: `res_${++nextSeq}`, revision: 1 };
        }
      }
      const updated: Proposal = {
        ...found,
        revision: found.revision + 1,
        state: decision.decision === "accept" ? "accepted" : "rejected",
        result,
      };
      proposals = proposals.map((p) => (p.id === updated.id ? updated : p));
      return updated;
    }),

    getModelConfig: vi.fn(async () => modelStatus),
    setModelConfig: vi.fn(async (input) => {
      const hasKey = input.clearKey
        ? false
        : Boolean(input.apiKey) || modelStatus.hasKey;
      modelStatus = {
        provider: input.provider || modelStatus.provider,
        baseUrl: input.baseUrl || modelStatus.baseUrl,
        model: input.model || modelStatus.model,
        hasKey,
        state: hasKey ? "ready" : "needs_model",
      };
      return modelStatus;
    }),
    testModelConfig: vi.fn(async () => undefined),

    listWorkItems: vi.fn(async () =>
      [...workItems]
        .sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) ||
            a.ref.id.localeCompare(b.ref.id),
        )
        .map(projectWorkItem),
    ),
    getWorkItem: vi.fn(async (id: string) => {
      const found = workItems.find((w) => w.ref.id === id);
      if (!found) throw new Error("not_found: work item not found");
      return projectWorkItem(found);
    }),
    saveWorkItem: vi.fn(async (draft) => {
      if (
        !draft.title.trim() ||
        utf8ByteLength(draft.title) > 512 ||
        utf8ByteLength(draft.goal) > 65536 ||
        utf8ByteLength(draft.acceptance) > 65536 ||
        (draft.title + draft.goal + draft.acceptance).includes("\0")
      ) {
        throw new Error("invalid work item text");
      }
      if (!VALID_WI_STATUSES.has(draft.status)) {
        throw new Error(`invalid work item status: ${draft.status}`);
      }
      if (!VALID_WI_PRIORITIES.has(draft.priority)) {
        throw new Error(`invalid work item priority: ${draft.priority}`);
      }
      if (
        draft.ownerId &&
        !entities.some((e) => e.ref.id === draft.ownerId)
      ) {
        throw new Error("not_found: owner entity not found");
      }

      const isNew =
        draft.ref.kind === "" &&
        draft.ref.id === "" &&
        draft.ref.revision === 0;
      let existingIdx = -1;
      let id = draft.ref.id;
      let nextRev = 1;
      let createdAt = new Date().toISOString();

      if (isNew) {
        id = `wi_${++nextSeq}`;
      } else {
        if (draft.ref.kind !== "work_item") {
          throw new Error("revision_conflict: invalid work item ref kind");
        }
        existingIdx = workItems.findIndex((w) => w.ref.id === draft.ref.id);
        if (
          existingIdx < 0 ||
          workItems[existingIdx].ref.revision !== draft.ref.revision
        ) {
          throw new Error("revision_conflict: work item version mismatch");
        }
        nextRev = draft.ref.revision + 1;
        createdAt = workItems[existingIdx].createdAt;
      }

      const blockedByInput = draft.blockedBy ?? [];
      const seenBlockers = new Set<string>();
      for (const b of blockedByInput) {
        if (seenBlockers.has(b.id)) {
          throw new Error("revision_conflict: duplicate dependency");
        }
        seenBlockers.add(b.id);
        if (b.id === id) {
          throw new Error("revision_conflict: invalid dependency or cycle");
        }
        if (b.kind !== "work_item") {
          throw new Error("revision_conflict: invalid dependency or cycle");
        }
        const target = workItems.find((w) => w.ref.id === b.id);
        if (!target || target.ref.revision !== b.revision) {
          throw new Error("revision_conflict: invalid dependency or cycle");
        }
        // Transitive cycle detection: check if `id` is reachable from `b.id`
        const visited = new Set<string>();
        const stack = [b.id];
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (cur === id) {
            throw new Error("revision_conflict: invalid dependency or cycle");
          }
          if (visited.has(cur)) continue;
          visited.add(cur);
          const node = workItems.find((w) => w.ref.id === cur);
          for (const dep of node?.blockedBy ?? []) {
            stack.push(dep.id);
          }
        }
      }

      const now = new Date().toISOString();
      const saved: WorkItem = {
        ref: { kind: "work_item", id, revision: nextRev },
        title: draft.title,
        goal: draft.goal,
        acceptance: draft.acceptance,
        status: draft.status,
        priority: draft.priority,
        ownerId: draft.ownerId,
        blockedBy: blockedByInput.map((b: Ref) => ({ ...b })),
        blocks: [],
        createdAt,
        updatedAt: now,
        externalPhase: multicaExecutions[id]?.phase ?? "",
      };
      if (existingIdx >= 0) workItems[existingIdx] = saved;
      else workItems.unshift(saved);
      return projectWorkItem(saved);
    }),

    getMulticaConfig: vi.fn(async () => ({ ...multicaConfig })),
    saveMulticaConfig: vi.fn(async (config) => {
      if (!isEmptyMulticaConfig(config) && !isValidMulticaConfig(config)) {
        throw new Error("invalid_multica_config");
      }
      multicaConfig = { ...config };
    }),
    checkMultica: vi.fn(async (config) => {
      if (!isValidMulticaConfig(config)) {
        throw new Error("invalid_multica_config");
      }
      if (mockControls.multicaCheckError) {
        throw new Error(mockControls.multicaCheckError);
      }
    }),
    prepareMultica: vi.fn(async (dispatch) => {
      if (
        !isValidMulticaConfig(multicaConfig) ||
        dispatch.ref.kind !== "work_item" ||
        !dispatch.title.trim() ||
        utf8ByteLength(dispatch.title) > 512 ||
        utf8ByteLength(dispatch.description) > 131072 ||
        (dispatch.title + dispatch.description).includes("\0") ||
        !UUID_LOWER_RE.test(dispatch.project) ||
        (dispatch.assignee !== "" && !UUID_LOWER_RE.test(dispatch.assignee))
      ) {
        throw new Error("invalid_dispatch");
      }
      const wi = workItems.find((w) => w.ref.id === dispatch.ref.id);
      if (
        !wi ||
        wi.ref.revision !== dispatch.ref.revision ||
        wi.status === "cancelled"
      ) {
        throw new Error("revision_conflict: work item version or status mismatch");
      }
      const existing = multicaExecutions[wi.ref.id];
      if (existing && existing.phase !== "pending") {
        throw new Error(
          "revision_conflict: external execution is already submitted or linked",
        );
      }
      const opId = `op_mc_${++nextSeq}`;
      const exec: MulticaExecution = {
        operationId: opId,
        request: { ...dispatch, ref: { ...dispatch.ref } },
        target: { ...multicaConfig, project: dispatch.project },
        phase: "pending",
        issueId: "",
        identifier: "",
        snapshot: emptySnapshot(),
        lastSync: "",
        syncError: "",
      };
      multicaExecutions[wi.ref.id] = exec;
      wi.externalPhase = "pending";
      return { ...exec };
    }),
    confirmMultica: vi.fn(async (operationId: string, confirmed: boolean) => {
      if (!confirmed) {
        throw new Error("confirmation_required");
      }
      const entry = Object.entries(multicaExecutions).find(
        ([, ex]) => ex.operationId === operationId,
      );
      if (!entry) {
        throw new Error("not_found: operation not found");
      }
      const [itemId, exec] = entry;
      if (exec.phase !== "pending") {
        return { ...exec };
      }
      if (
        multicaConfig.workspace !== exec.target.workspace ||
        multicaConfig.path !== exec.target.path
      ) {
        throw new Error("revision_conflict: multica target config changed");
      }
      if (mockControls.multicaCheckError) {
        throw new Error(mockControls.multicaCheckError);
      }
      const wi = workItems.find((w) => w.ref.id === itemId);
      if (
        !wi ||
        wi.ref.revision !== exec.request.ref.revision ||
        wi.status === "cancelled"
      ) {
        throw new Error("revision_conflict: work item changed before confirm");
      }
      if (
        mockControls.multicaConfirmMode === "error" ||
        mockControls.multicaConfirmMode === "submission_unknown"
      ) {
        exec.phase = "submission_unknown";
        exec.syncError =
          mockControls.multicaConfirmError || "multica_unavailable";
        wi.externalPhase = "submission_unknown";
        return { ...exec };
      }
      const issueNum = ++nextSeq;
      exec.phase = "linked";
      exec.issueId = `01900000-0000-7000-8000-${String(issueNum).padStart(12, "0")}`;
      exec.identifier = `DEA-${issueNum}`;
      exec.syncError = "";
      exec.snapshot = {
        status: "todo",
        revision: 1,
        comments: [],
        attachments: [],
        runs: [],
        prs: [],
      };
      exec.lastSync = new Date().toISOString();
      wi.externalPhase = "linked";
      return { ...exec };
    }),
    getMultica: vi.fn(async (workItemId: string) => {
      const exec = multicaExecutions[workItemId];
      if (!exec) {
        throw new Error("not_found: external execution not found");
      }
      return { ...exec };
    }),
    syncMultica: vi.fn(async (workItemId: string) => {
      const exec = multicaExecutions[workItemId];
      if (!exec) {
        throw new Error("not_found: external execution not found");
      }
      if (exec.phase === "pending") {
        throw new Error("confirmation_required");
      }
      if (multicaConfig.workspace !== exec.target.workspace) {
        exec.syncError = "workspace_mismatch";
        return { ...exec };
      }
      if (mockControls.multicaSyncError) {
        exec.syncError = mockControls.multicaSyncError;
        return { ...exec };
      }
      if (exec.phase === "submission_unknown") {
        if (!mockControls.multicaReconcileToLinked) {
          exec.syncError = "multica_unavailable";
          return { ...exec };
        }
        const issueNum = ++nextSeq;
        exec.phase = "linked";
        exec.issueId = `01900000-0000-7000-8000-${String(issueNum).padStart(12, "0")}`;
        exec.identifier = `DEA-${issueNum}`;
        const wi = workItems.find((w) => w.ref.id === workItemId);
        if (wi) wi.externalPhase = "linked";
      }
      const nextSnap = mockControls.multicaNextSnapshots[workItemId];
      if (nextSnap) {
        if (
          !nextSnap.status ||
          nextSnap.revision < exec.snapshot.revision
        ) {
          exec.syncError = "invalid_multica_response";
          return { ...exec };
        }
        exec.snapshot = { ...nextSnap };
      }
      exec.lastSync = new Date().toISOString();
      exec.syncError = "";
      return { ...exec };
    }),
  };

  return {
    client,
    entities,
    documents,
    exchanges,
    commitments,
    claims,
    workItems,
    multicaExecutions,
    mockControls,
  };
}
