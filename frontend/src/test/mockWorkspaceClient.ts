import { enums } from "./workspaceContract.json";
import { vi } from "vitest";
import type {
  Config as ConnectorConfig,
  Execution as ConnectorExecution,
  Metadata as ConnectorMetadata,
  Snapshot as ConnectorSnapshot,
} from "../../bindings/github.com/iiishop/CoDesk/internal/connector/models";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  AgentRun,
  Alias,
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
  ProposalDecision,
  ProposalContent,
  Ref,
  SearchHit,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  hasConnectorCapability,
  isEmptyConnectorConfig,
  isValidConnectorConfig,
  isValidConnectorId,
  utf8ByteLength,
  WORK_ITEM_LINKABLE_KINDS,
  WORK_ITEM_PRIORITIES,
  WORK_ITEM_STATUSES,
} from "../services/workItemContract";
import {
  emptyRef,
  normalizeModelSettings,
  normalizeModelStatus,
  validateModelApiKey,
  type WorkspaceClient,
} from "../services/workspaceClient";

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
  connectors?: ConnectorMetadata[];
  connectorConfigs?: Record<string, ConnectorConfig>;
  externalExecutions?: Record<string, ConnectorExecution>;
  connectorCheckErrors?: Record<string, string>;
  connectorConfirmMode?: "linked" | "submission_unknown" | "error";
  connectorConfirmError?: string;
  connectorSyncError?: string;
  connectorReconcileToLinked?: boolean;
  connectorNextSnapshots?: Record<string, ConnectorSnapshot>;
}

const DEFAULT_CONNECTORS: ConnectorMetadata[] = [
  {
    providerId: "multica",
    displayName: "Multica",
    capabilities: ["sync_items", "dispatch_work", "emit_events"],
    development: true,
    idFormat: "uuid",
  },
];

const VALID_WI_STATUSES = new Set<string>(WORK_ITEM_STATUSES);
const VALID_WI_PRIORITIES = new Set<string>(WORK_ITEM_PRIORITIES);
const VALID_WI_LINK_KINDS = new Set<string>(WORK_ITEM_LINKABLE_KINDS);

function emptySnapshot(): ConnectorSnapshot {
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
  const exchangeHistory = [...exchanges];
  const messages = new Map<string, string>();
  const claims: Claim[] = [...(seed.claims ?? [])];
  const commitments: Commitment[] = [...(seed.commitments ?? [])];
  const documents: Document[] = [...(seed.documents ?? [])];
  const docHistory: Record<string, Document[]> = {};
  for (const d of documents) {
    docHistory[d.ref.id] = [d];
  }
  const links: ObjectLink[] = [...(seed.links ?? [])];
  const evidenceMap: Record<string, Evidence> = { ...(seed.evidence ?? {}) };
  let modelStatus: ModelStatus = normalizeModelStatus(
    seed.modelStatus ?? {
      provider: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      model: "",
      hasKey: false,
      state: "needs_model",
    },
  );
  let storedModelApiKey = modelStatus.hasKey ? "mock-saved-key" : "";
  let generation = 0;
  let lastContext: ContextSnapshot = {
    schemaVersion: 1,
    ref: emptyRef(),
    generation: 0,
    label: "",
  };
  let proposals: Proposal[] = [];
  let pinnedSource: Ref | undefined;
  const pinnedEntities = new Map<string, Ref>();
  // AgentRun omits the backend run-source table. For restored seed runs
  // derive the original source from evidence, never from an edited draft.
  function loadRun(run: AgentRun, page?: Ref) {
    proposals = structuredClone(run.proposals ?? []);
    const first = proposals[0];
    const source = page?.id
      ? page
      : (first?.claim?.evidence?.[0]?.source ??
        first?.commitment?.evidence?.source);
    pinnedSource = source && { ...source };
    pinnedEntities.clear();
    for (const { ref } of entities) pinnedEntities.set(ref.id, { ...ref });
  }
  if (seed.activeRun) loadRun(seed.activeRun);
  const decisions = new Map<string, ProposalDecision>();
  const conflictProposalIds = seed.conflictProposalIds ?? new Set<string>();
  const workItems: WorkItem[] = (seed.workItems ?? []).map((w) => ({
    ...w,
    blockedBy: w.blockedBy ? [...w.blockedBy] : [],
    blocks: w.blocks ? [...w.blocks] : [],
  }));
  const connectors: ConnectorMetadata[] = (
    seed.connectors ?? DEFAULT_CONNECTORS
  ).map((c) => ({
    ...c,
    capabilities: c.capabilities ? [...c.capabilities] : null,
  }));
  const connectorConfigs: Record<string, ConnectorConfig> = {};
  for (const c of connectors) {
    connectorConfigs[c.providerId] = { path: "", workspace: "", project: "" };
  }
  for (const [pid, cfg] of Object.entries(seed.connectorConfigs ?? {})) {
    connectorConfigs[pid] = { ...cfg };
  }
  const externalExecutions: Record<string, ConnectorExecution> = {};
  for (const [k, v] of Object.entries(seed.externalExecutions ?? {})) {
    externalExecutions[k] = {
      ...v,
      request: { ...v.request, ref: { ...v.request.ref } },
      target: { ...v.target },
      snapshot: { ...v.snapshot },
    };
  }
  const mockControls = {
    connectorCheckErrors: { ...(seed.connectorCheckErrors ?? {}) },
    connectorConfirmMode: seed.connectorConfirmMode ?? "linked",
    connectorConfirmError: seed.connectorConfirmError ?? "",
    connectorSyncError: seed.connectorSyncError ?? "",
    connectorReconcileToLinked: seed.connectorReconcileToLinked ?? false,
    connectorNextSnapshots: { ...(seed.connectorNextSnapshots ?? {}) },
  };
  let nextSeq = 100;

  const findConnector = (providerId: string): ConnectorMetadata => {
    const found = connectors.find((c) => c.providerId === providerId);
    if (!found) {
      throw new Error("connector_not_found");
    }
    return found;
  };

  const projectWorkItem = (item: WorkItem): WorkItem => {
    const curBlockedBy: Ref[] = (item.blockedBy ?? [])
      .map((b) => workItems.find((w) => w.ref.id === b.id)?.ref)
      .filter((r): r is Ref => Boolean(r))
      .map((r) => ({ ...r }));
    const curBlocks: Ref[] = workItems
      .filter((w) => (w.blockedBy ?? []).some((b) => b.id === item.ref.id))
      .map((w) => ({ ...w.ref }));
    const exec = externalExecutions[item.ref.id];
    return {
      ...item,
      ref: { ...item.ref },
      blockedBy: curBlockedBy,
      blocks: curBlocks,
      externalPhase: exec?.phase ?? item.externalPhase ?? "",
      providerId: exec?.providerId ?? item.providerId ?? "",
    };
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

  const collections: Record<string, { ref: Ref }[]> = {
    entity: entities,
    exchange: exchanges,
    document: documents,
    commitment: commitments,
    claim: claims,
    work_item: workItems,
  };

  function checkRef(ref: Ref, kind = ref.kind, create = false) {
    if (create && !ref.id && !ref.revision && (!ref.kind || ref.kind === kind))
      return;
    if (!enums.object.includes(kind) || ref.kind !== kind || !ref.id)
      throw new Error("invalid object reference");
    const found = collections[kind].find((item) => item.ref.id === ref.id);
    if (!found) throw new Error("object_not_found");
    if (found.ref.revision !== ref.revision)
      throw new Error("revision_conflict");
  }

  function entity(id: string, kind?: string) {
    const found = entities.find((item) => item.ref.id === resolveId(id));
    if (!found || (kind && found.kind !== kind))
      throw new Error("invalid entity");
    return found.ref.id;
  }

  function documentAt(id: string, revision: number) {
    const live = documents.find((d) => d.ref.id === id);
    if (!live) return undefined;
    return revision === 0
      ? live
      : docHistory[id]?.find((d) => d.ref.revision === revision);
  }

  function evidenceBody({ kind, id, revision }: Ref) {
    if (revision < 1) return undefined;
    if (kind === "document") return documentAt(id, revision)?.markdown;
    if (kind === "exchange" && exchanges.some((ex) => ex.ref.id === id))
      return exchangeHistory.find(
        (ex) => ex.ref.id === id && ex.ref.revision === revision,
      )?.body;
    if (kind === "conversation_message" && revision === 1)
      return messages.get(id);
  }

  function checkEvidence(anchor: EvidenceAnchor) {
    if (!enums.source.includes(anchor.source.kind))
      throw new Error("unsupported evidence source");
    const body = evidenceBody(anchor.source);
    if (body === undefined) throw new Error("object_not_found");
    const { startByte, endByte, quote } = anchor;
    if (startByte === 0 && endByte === 0 && quote) {
      const start = body.indexOf(quote);
      if (start < 0 || body.includes(quote, start + quote.length))
        throw new Error("evidence quote must identify a unique position");
    } else if (!(
      startByte >= 0 &&
      endByte > startByte &&
      endByte <= new TextEncoder().encode(body).length
    )) {
      throw new Error("invalid evidence source or range");
    }
  }

  function requireCurrent(ref: Ref) {
    if (
      !collections[ref.kind]?.some(
        (item) => item.ref.id === ref.id && item.ref.revision === ref.revision,
      )
    )
      throw new Error(
        "revision_conflict: source object was updated after proposal generation",
      );
  }

  function validateExtraction(
    kind: string,
    { claim, commitment, document }: ProposalContent,
    source: Ref | undefined,
  ) {
    const empty = (ref: Ref) =>
      ref.kind === "" && ref.id === "" && ref.revision === 0;
    let anchor: EvidenceAnchor;
    let ids: string[];
    if (kind === "claim") {
      if (
        !claim ||
        commitment ||
        document ||
        claim.evidence?.length !== 1 ||
        !empty(claim.supersedes) ||
        claim.replaceMode ||
        claim.status !== "confirmed" ||
        !claim.subjectId ||
        !claim.objectId ||
        claim.subjectId === claim.objectId ||
        claim.value ||
        (claim.predicate !== "reports_to" &&
          claim.predicate !== "collaborates_with")
      )
        throw new Error(
          "proposal must remain an evidence-backed relationship addition",
        );
      anchor = claim.evidence[0];
      ids = [claim.subjectId, claim.objectId, claim.projectId];
    } else {
      if (
        kind !== "commitment" ||
        !commitment ||
        claim ||
        document ||
        !commitment.evidence ||
        !empty(commitment.ref) ||
        commitment.completion ||
        (commitment.status !== "agreed" && commitment.status !== "tentative") ||
        commitment.exchangeId !==
          (source?.kind === "exchange" ? source.id : "") ||
        !commitment.promisorId ||
        !commitment.promiseeId ||
        commitment.promisorId === commitment.promiseeId ||
        !commitment.body?.trim() ||
        new TextEncoder().encode(commitment.body).length > 8192
      )
        throw new Error(
          "proposal must remain an evidence-backed commitment addition",
        );
      anchor = commitment.evidence;
      ids = [commitment.promisorId, commitment.promiseeId];
    }
    if (
      !source ||
      (source.kind !== "exchange" && source.kind !== "document") ||
      anchor.source.kind !== source.kind ||
      anchor.source.id !== source.id ||
      anchor.source.revision !== source.revision
    )
      throw new Error("proposal requires evidence from the pinned source");
    for (const id of ids) {
      if (!id) continue;
      const ref = pinnedEntities.get(id);
      if (!ref) throw new Error("entity was outside the source context");
      requireCurrent(ref);
    }
  }

  // Like Agent.Decide, serialize the revision check, write and receipt together.
  let decisionTail = Promise.resolve();
  async function applyDecision(decision: ProposalDecision): Promise<Proposal> {
    if (
      !decision.operationId?.trim() ||
      decision.revision < 1 ||
      (decision.decision !== "accept" && decision.decision !== "reject") ||
      (decision.decision === "reject" && decision.edit)
    )
      throw new Error("invalid proposal decision");
    const found = proposals.find((p) => p.id === decision.id);
    if (!found) throw new Error("proposal not found");
    if (found.state !== "pending") {
      const prior = decisions.get(found.id);
      if (
        prior &&
        prior.operationId === decision.operationId &&
        prior.decision === decision.decision &&
        prior.revision === decision.revision
      )
        return found;
      throw new Error("revision_conflict");
    }
    if (decision.revision !== found.revision)
      throw new Error("revision_conflict");
    if (
      decision.decision === "accept" &&
      conflictProposalIds.has(decision.id)
    ) {
      throw new Error(
        "revision_conflict: source object was updated after proposal generation",
      );
    }
    if (pinnedSource) requireCurrent(pinnedSource);
    let result: Ref = emptyRef();
    const content = decision.edit ?? found;
    if (decision.decision === "accept") {
      const { claim, commitment, document } = content;
      if (found.kind === "document") {
        if (
          !document ||
          claim ||
          commitment ||
          !document.title?.trim() ||
          !document.markdown?.trim() ||
          document.ref.id ||
          document.ref.kind ||
          document.ref.revision
        )
          throw new Error("brief must be saved as a new Markdown document");
        result = (await client.saveDocument(document)).ref;
      } else {
        validateExtraction(found.kind, content, pinnedSource);
        result = claim
          ? (await client.saveClaim(claim)).ref
          : (await client.saveCommitment(commitment!)).ref;
      }
    }
    const updated: Proposal = {
      ...found,
      claim: content.claim,
      commitment: content.commitment,
      document: content.document,
      revision: found.revision + 1,
      state: decision.decision === "accept" ? "accepted" : "rejected",
      result,
    };
    decisions.set(found.id, { ...decision });
    proposals = proposals.map((p) => (p.id === updated.id ? updated : p));
    return updated;
  }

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
      if (
        !enums.entity.includes(draft.kind) ||
        !draft.name?.trim() ||
        draft.aliases?.some((a: Alias) => !a.text?.trim())
      )
        throw new Error("invalid entity");
      checkRef(draft.ref, "entity", true);
      const isNew = !draft.ref.id;
      const id = isNew ? `ent_${++nextSeq}` : draft.ref.id;
      const rev = isNew ? 1 : draft.ref.revision + 1;
      const existing = entities.find((e) => e.ref.id === id);
      if (existing && existing.kind !== draft.kind)
        throw new Error("entity kind changed");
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
      checkRef(source, "entity");
      checkRef(target, "entity");
      if (source.id === target.id || redirects[target.id] === source.id) {
        throw new Error("merge would create redirect cycle");
      }
      const targetEnt = entities.find((e) => e.ref.id === target.id);
      if (
        !targetEnt ||
        entities.find((e) => e.ref.id === source.id)?.kind !== targetEnt.kind
      )
        throw new Error("invalid entity merge");
      const merged = {
        ...targetEnt,
        ref: { ...target, revision: target.revision + 1 },
      };
      entities[entities.indexOf(targetEnt)] = merged;
      redirects[source.id] = target.id;
      const idx = entities.findIndex((e) => e.ref.id === source.id);
      if (idx >= 0) entities.splice(idx, 1);
      return merged;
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
      if (!draft.title?.trim() || !draft.participants?.length)
        throw new Error("invalid exchange");
      draft.participants.forEach((id: string) => entity(id, "person"));
      checkRef(draft.ref, "exchange", true);
      const id = draft.ref.id || `ex_${++nextSeq}`;
      const saved: ExchangeDraft = {
        ...draft,
        ref: { kind: "exchange", id, revision: (draft.ref.revision || 0) + 1 },
      };
      const idx = exchanges.findIndex((item) => item.ref.id === id);
      if (idx >= 0) exchanges[idx] = saved;
      else exchanges.unshift(saved);
      exchangeHistory.push(saved);
      return saved;
    }),
    recordConversationMessage: vi.fn(async (message) => {
      if (
        !message.sessionId?.trim() ||
        !message.body?.trim() ||
        message.position < 0
      )
        throw new Error("invalid conversation message");
      const id = `msg_${++nextSeq}`;
      messages.set(id, message.body);
      return { kind: "conversation_message", id, revision: 1 };
    }),
    getEvidence: vi.fn(async (id: string) => {
      const ev = evidenceMap[id];
      if (!ev) throw new Error("evidence not found");
      return ev;
    }),

    claimTimeline: vi.fn(async (q) => {
      const refTime = q.validAt || new Date().toISOString();
      return claims.filter((c) => {
        if (
          q.entityId &&
          c.subjectId !== q.entityId &&
          c.objectId !== q.entityId
        )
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
      if (
        !draft.evidence?.length ||
        draft.evidence.length > 20 ||
        Boolean(draft.objectId) === Boolean(draft.value)
      ) {
        throw new Error(
          "claim requires one object or value and supporting evidence",
        );
      }
      if (
        !enums.predicate.includes(draft.predicate) ||
        !enums.layer.includes(draft.layer) ||
        !enums.status.includes(draft.status)
      )
        throw new Error("invalid claim");
      const relationship =
        draft.predicate === "reports_to" ||
        draft.predicate === "collaborates_with";
      const kind = relationship ? "person" : undefined;
      const subject = entity(draft.subjectId, kind);
      const object = draft.objectId && entity(draft.objectId, kind);
      if (draft.projectId) entity(draft.projectId, "project");
      if (
        (relationship && (!object || subject === object)) ||
        (draft.predicate === "reports_to" && draft.projectId) ||
        (draft.predicate === "collaborates_with" &&
          (!draft.projectId || !draft.validTo))
      )
        throw new Error("invalid relationship");
      const validFrom = draft.validFrom || new Date().toISOString();
      if (
        !Number.isFinite(Date.parse(validFrom)) ||
        (draft.validTo && !(Date.parse(draft.validTo) > Date.parse(validFrom)))
      )
        throw new Error("invalid claim interval");

      const previous = claims.find((c) => c.ref.id === draft.supersedes.id);
      if (draft.supersedes.id) {
        checkRef(draft.supersedes, "claim");
        if (
          !previous ||
          previous.changedAt ||
          resolveId(previous.subjectId) !== subject ||
          previous.predicate !== draft.predicate
        )
          throw new Error("revision_conflict");
        if (!enums.mode.includes(draft.replaceMode))
          throw new Error("invalid replacement mode");
        if (
          draft.replaceMode === "transition" &&
          (previous.status !== "confirmed" ||
            draft.status !== "confirmed" ||
            Date.parse(validFrom) <= Date.parse(previous.validFrom) ||
            (previous.validTo &&
              Date.parse(validFrom) > Date.parse(previous.validTo)))
        )
          throw new Error("invalid transition");
        if (draft.replaceMode === "correction" && draft.status === "pending")
          throw new Error("correction requires a decision");
      } else if (draft.replaceMode)
        throw new Error("replacement requires a claim reference");

      for (const anchor of draft.evidence) {
        checkEvidence(anchor);
        if (!enums.stance.includes(anchor.stance || "support"))
          throw new Error("invalid evidence stance");
      }
      const normalizedRefs = draft.evidence.map((anchor: EvidenceAnchor) => ({
        id: `ev_${++nextSeq}`,
        stance: anchor.stance || "support",
      }));
      if (previous) {
        claims[claims.indexOf(previous)] = {
          ...previous,
          ref: { ...previous.ref, revision: previous.ref.revision + 1 },
          changedAt: new Date().toISOString(),
          ...(draft.replaceMode === "transition"
            ? { validTo: validFrom }
            : { status: "superseded" }),
        };
      }
      const saved: Claim = {
        ...draft,
        validFrom,
        ref: { kind: "claim", id: `clm_${++nextSeq}`, revision: 1 },
        recordedAt: new Date().toISOString(),
        evidenceRefs: normalizedRefs,
      };
      claims.push(saved);
      return saved;
    }),

    listCommitments: vi.fn(async (q) => {
      if (
        !enums.direction.includes(q.direction) ||
        (q.direction && !q.personId)
      )
        throw new Error("invalid commitment direction");
      return commitments.filter((c) => {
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
      });
    }),
    getCommitment: vi.fn(async (id: string) => {
      const found = commitments.find((c) => c.ref.id === id);
      if (!found) throw new Error("commitment not found");
      return found;
    }),
    saveCommitment: vi.fn(async (draft) => {
      checkRef(draft.ref, "commitment", true);
      const prev = commitments.find((c) => c.ref.id === draft.ref.id);
      if (
        !enums.commitment.includes(draft.status) ||
        !draft.body?.trim() ||
        entity(draft.promisorId, "person") ===
          entity(draft.promiseeId, "person")
      )
        throw new Error("invalid commitment");
      if (
        draft.exchangeId &&
        !exchanges.some((ex) => ex.ref.id === draft.exchangeId)
      )
        throw new Error("invalid exchange");
      if (
        ((prev?.status === "fulfilled" || prev?.status === "cancelled") &&
          draft.status !== prev.status) ||
        (prev?.status === "agreed" && draft.status === "tentative") ||
        (draft.status === "fulfilled" &&
          ((prev?.status !== "agreed" && prev?.status !== "fulfilled") ||
            (!draft.completion && !prev?.completionEvidenceId))) ||
        (draft.completion && draft.status !== "fulfilled")
      )
        throw new Error("invalid commitment transition");
      if (draft.evidence) checkEvidence(draft.evidence);
      if (draft.completion) checkEvidence(draft.completion);
      const id = draft.ref.id || `cmt_${++nextSeq}`;
      const rev = (draft.ref.revision || 0) + 1;
      const saved: Commitment = {
        ...draft,
        ref: { kind: "commitment", id, revision: rev },
        evidenceId: draft.evidence
          ? `ev_${++nextSeq}`
          : (prev?.evidenceId ?? ""),
        completionEvidenceId: draft.completion
          ? `ev_${++nextSeq}`
          : (prev?.completionEvidenceId ?? ""),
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
      const found = documentAt(id, revision);
      if (!found) throw new Error("object_not_found");
      return found;
    }),
    saveDocument: vi.fn(async (draft) => {
      if (!draft.title?.trim()) throw new Error("invalid Markdown document");
      checkRef(draft.ref, "document", true);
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
      const base = file.filename.split(/[\\/]/).pop() ?? "";
      if (!/\.md$/i.test(base)) throw new Error("expected a .md file");
      return client.saveDocument({
        ref: emptyRef(),
        title: base.slice(0, -3),
        markdown: file.markdown.replace(/^\uFEFF/, ""),
      });
    }),
    exportMarkdown: vi.fn(async (id: string, revision: number) => {
      const found = documentAt(id, revision);
      if (!found) throw new Error("document not found");
      return { filename: `${found.title}.md`, markdown: found.markdown };
    }),

    linkObjects: vi.fn(async (link) => {
      if (
        (link.source.kind === "work_item" &&
          !VALID_WI_LINK_KINDS.has(link.target.kind)) ||
        (link.target.kind === "work_item" &&
          !VALID_WI_LINK_KINDS.has(link.source.kind))
      )
        throw new Error("invalid work_item link");
      if (
        !enums.role.includes(link.role) ||
        (link.source.kind === link.target.kind &&
          link.source.id === link.target.id)
      )
        throw new Error("invalid link");
      checkRef(link.source);
      checkRef(link.target);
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
          hits.push({
            ref: e.ref,
            title: e.name,
            snippet: `别名/名称命中：${e.name}`,
          });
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
      checkRef(ref);
      if (ref.kind === "entity" && workItems.some((w) => w.ownerId === ref.id))
        throw new Error(
          "revision_conflict: entity is still referenced as work item owner",
        );
      if (ref.kind === "work_item") {
        if (externalExecutions[ref.id]?.phase === "submission_unknown")
          throw new Error(
            "revision_conflict: cannot delete work item in submission_unknown phase",
          );
        const now = new Date().toISOString();
        for (const w of workItems) {
          if (w.blockedBy && w.blockedBy.some((b) => b.id === ref.id)) {
            w.blockedBy = w.blockedBy.filter((b) => b.id !== ref.id);
            w.ref = { ...w.ref, revision: w.ref.revision + 1 };
            w.updatedAt = now;
          }
        }
        delete externalExecutions[ref.id];
      }
      const items = collections[ref.kind];
      items.splice(
        items.findIndex((item) => item.ref.id === ref.id),
        1,
      );
      for (let i = links.length - 1; i >= 0; i -= 1) {
        const { source, target } = links[i];
        if (
          (source.kind === ref.kind && source.id === ref.id) ||
          (target.kind === ref.kind && target.id === ref.id)
        )
          links.splice(i, 1);
      }
    }),
    rebuildSearch: vi.fn(async () => undefined),

    syncContext: vi.fn(async (page) => {
      generation += 1;
      let label = "";
      if (page.ref.kind === "entity") {
        label =
          entities.find((e) => e.ref.id === page.ref.id)?.name ?? page.ref.id;
      } else if (page.ref.kind === "document") {
        label =
          documents.find((d) => d.ref.id === page.ref.id)?.title ?? page.ref.id;
      } else if (page.ref.kind === "exchange") {
        label =
          exchanges.find((ex) => ex.ref.id === page.ref.id)?.title ??
          page.ref.id;
      } else if (page.ref.kind === "work_item") {
        label =
          workItems.find((w) => w.ref.id === page.ref.id)?.title ?? page.ref.id;
      }
      lastContext = { ...page, generation, label };
      return lastContext;
    }),
    getContext: vi.fn(async () => lastContext),
    generate: vi.fn(async (gen: number, kind: string) => {
      if (seed.activeRun) {
        loadRun(seed.activeRun, lastContext.ref);
        return structuredClone({ ...seed.activeRun, generation: gen, kind });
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
    listActiveProposals: vi.fn(async () => structuredClone(proposals)),
    decide: vi.fn((decision: ProposalDecision) => {
      const result = decisionTail.then(() => applyDecision(decision));
      // Each caller gets its own rejection. A failed write must not block retries.
      decisionTail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }),

    getModelConfig: vi.fn(async () => normalizeModelStatus(modelStatus)),
    setModelConfig: vi.fn(async (input) => {
      const normalized = normalizeModelSettings(input);
      if (normalized.clearKey) {
        storedModelApiKey = "";
      } else if (normalized.apiKey === "") {
        if (!storedModelApiKey) {
          throw new Error("enter a valid API key");
        }
        if (
          modelStatus.baseUrl !== normalized.baseUrl ||
          modelStatus.provider !== normalized.provider
        ) {
          throw new Error(
            "re-enter the API key when changing providers or endpoints",
          );
        }
      } else {
        storedModelApiKey = validateModelApiKey(normalized.apiKey);
      }
      const hasKey = storedModelApiKey.length > 0;
      modelStatus = normalizeModelStatus({
        provider: normalized.provider,
        baseUrl: normalized.baseUrl,
        model: normalized.model,
        ...(normalized.supportsVision !== undefined
          ? { supportsVision: normalized.supportsVision }
          : {}),
        hasKey,
        state: hasKey ? "ready" : "needs_model",
      });
      return normalizeModelStatus(modelStatus);
    }),
    testModelConfig: vi.fn(async (input) => {
      if (input.clearKey) {
        throw new Error("enter an API key to test the connection");
      }
      const normalized = normalizeModelSettings(input);
      if (normalized.apiKey === "") {
        if (!storedModelApiKey) {
          throw new Error("enter a valid API key");
        }
        if (
          modelStatus.baseUrl !== normalized.baseUrl ||
          modelStatus.provider !== normalized.provider
        ) {
          throw new Error(
            "re-enter the API key when changing providers or endpoints",
          );
        }
      } else {
        validateModelApiKey(normalized.apiKey);
      }
      return undefined;
    }),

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
        externalPhase: externalExecutions[id]?.phase ?? "",
        providerId: externalExecutions[id]?.providerId ?? "",
      };
      if (existingIdx >= 0) workItems[existingIdx] = saved;
      else workItems.unshift(saved);
      return projectWorkItem(saved);
    }),

    listConnectors: vi.fn(async () =>
      connectors.map((c) => ({
        ...c,
        capabilities: c.capabilities ? [...c.capabilities] : [],
      })),
    ),
    getConnectorConfig: vi.fn(async (providerId: string) => {
      findConnector(providerId);
      return {
        ...(connectorConfigs[providerId] ?? {
          path: "",
          workspace: "",
          project: "",
        }),
      };
    }),
    saveConnectorConfig: vi.fn(
      async (providerId: string, config: ConnectorConfig) => {
        const meta = findConnector(providerId);
        if (
          !isEmptyConnectorConfig(config) &&
          !isValidConnectorConfig(config, meta.idFormat)
        ) {
          throw new Error("invalid_connector_config");
        }
        connectorConfigs[providerId] = { ...config };
      },
    ),
    checkConnector: vi.fn(
      async (providerId: string, config: ConnectorConfig) => {
        const meta = findConnector(providerId);
        if (!isValidConnectorConfig(config, meta.idFormat)) {
          throw new Error("invalid_connector_config");
        }
        const err = mockControls.connectorCheckErrors[providerId];
        if (err) {
          throw new Error(err);
        }
      },
    ),
    prepareExternalDispatch: vi.fn(async (providerId: string, dispatch) => {
      const meta = findConnector(providerId);
      if (!hasConnectorCapability(meta, "dispatch_work")) {
        throw new Error("unsupported_connector_capability");
      }
      const cfg = connectorConfigs[providerId] ?? {
        path: "",
        workspace: "",
        project: "",
      };
      if (
        !isValidConnectorConfig(cfg, meta.idFormat) ||
        dispatch.ref.kind !== "work_item" ||
        !dispatch.ref.id ||
        dispatch.ref.revision <= 0 ||
        !dispatch.title.trim() ||
        utf8ByteLength(dispatch.title) > 512 ||
        utf8ByteLength(dispatch.description) > 131072 ||
        (dispatch.title + dispatch.description).includes("\0") ||
        !isValidConnectorId(dispatch.project, meta.idFormat) ||
        (dispatch.assignee !== "" &&
          !isValidConnectorId(dispatch.assignee, meta.idFormat))
      ) {
        throw new Error("invalid_dispatch");
      }
      const wi = workItems.find((w) => w.ref.id === dispatch.ref.id);
      if (
        !wi ||
        wi.ref.revision !== dispatch.ref.revision ||
        wi.status === "cancelled"
      ) {
        throw new Error(
          "revision_conflict: work item version or status mismatch",
        );
      }
      const existing = externalExecutions[wi.ref.id];
      if (existing && existing.phase !== "pending") {
        throw new Error(
          "revision_conflict: external execution is already submitted or linked",
        );
      }
      const opId = `op_${providerId}_${++nextSeq}`;
      const exec: ConnectorExecution = {
        providerId,
        operationId: opId,
        request: { ...dispatch, ref: { ...dispatch.ref } },
        target: { ...cfg, project: dispatch.project },
        phase: "pending",
        issueId: "",
        identifier: "",
        snapshot: emptySnapshot(),
        lastSync: "",
        syncError: "",
      };
      externalExecutions[wi.ref.id] = exec;
      wi.externalPhase = "pending";
      wi.providerId = providerId;
      return { ...exec };
    }),
    confirmExternalDispatch: vi.fn(
      async (providerId: string, operationId: string, confirmed: boolean) => {
        const meta = findConnector(providerId);
        if (!hasConnectorCapability(meta, "dispatch_work")) {
          throw new Error("unsupported_connector_capability");
        }
        if (!confirmed) {
          throw new Error("confirmation_required");
        }
        const entry = Object.entries(externalExecutions).find(
          ([, ex]) =>
            ex.providerId === providerId && ex.operationId === operationId,
        );
        if (!entry) {
          throw new Error("not_found: operation not found");
        }
        const [itemId, exec] = entry;
        if (exec.phase !== "pending") {
          return { ...exec };
        }
        const cfg = connectorConfigs[providerId] ?? {
          path: "",
          workspace: "",
          project: "",
        };
        if (
          !isValidConnectorConfig(cfg, meta.idFormat) ||
          cfg.workspace !== exec.target.workspace ||
          cfg.path !== exec.target.path
        ) {
          throw new Error("revision_conflict: connector target config changed");
        }
        const checkErr = mockControls.connectorCheckErrors[providerId];
        if (checkErr) {
          throw new Error(checkErr);
        }
        const wi = workItems.find((w) => w.ref.id === itemId);
        if (
          !wi ||
          wi.ref.revision !== exec.request.ref.revision ||
          wi.status === "cancelled"
        ) {
          throw new Error("revision_conflict: work item changed before confirm");
        }
        // Reserve submission_unknown before external write
        exec.phase = "submission_unknown";
        wi.externalPhase = "submission_unknown";
        wi.providerId = providerId;
        if (
          mockControls.connectorConfirmMode === "error" ||
          mockControls.connectorConfirmMode === "submission_unknown"
        ) {
          exec.syncError =
            mockControls.connectorConfirmError || "connector_unavailable";
          return { ...exec };
        }
        const issueNum = ++nextSeq;
        exec.phase = "linked";
        exec.issueId = `01900000-0000-7000-8000-${String(issueNum).padStart(12, "0")}`;
        exec.identifier =
          providerId === "multica"
            ? `DEA-${issueNum}`
            : `${providerId.toUpperCase()}-${issueNum}`;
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
        wi.providerId = providerId;
        return { ...exec };
      },
    ),
    getExternalExecution: vi.fn(
      async (providerId: string, workItemId: string) => {
        findConnector(providerId);
        const exec = externalExecutions[workItemId];
        if (!exec || exec.providerId !== providerId) {
          throw new Error("not_found: external execution not found");
        }
        return { ...exec };
      },
    ),
    syncExternalExecution: vi.fn(
      async (providerId: string, workItemId: string) => {
        const meta = findConnector(providerId);
        if (!hasConnectorCapability(meta, "sync_items")) {
          throw new Error("unsupported_connector_capability");
        }
        const exec = externalExecutions[workItemId];
        if (!exec || exec.providerId !== providerId) {
          throw new Error("not_found: external execution not found");
        }
        if (exec.phase === "pending") {
          throw new Error("confirmation_required");
        }
        const cfg = connectorConfigs[providerId] ?? {
          path: "",
          workspace: "",
          project: "",
        };
        if (cfg.workspace !== exec.target.workspace) {
          exec.syncError = "workspace_mismatch";
          return { ...exec };
        }
        if (mockControls.connectorSyncError) {
          exec.syncError = mockControls.connectorSyncError;
          return { ...exec };
        }
        if (exec.phase === "submission_unknown") {
          if (!mockControls.connectorReconcileToLinked) {
            exec.syncError = "connector_unavailable";
            return { ...exec };
          }
          const issueNum = ++nextSeq;
          exec.phase = "linked";
          exec.issueId = `01900000-0000-7000-8000-${String(issueNum).padStart(12, "0")}`;
          exec.identifier =
            providerId === "multica"
              ? `DEA-${issueNum}`
              : `${providerId.toUpperCase()}-${issueNum}`;
          const wi = workItems.find((w) => w.ref.id === workItemId);
          if (wi) {
            wi.externalPhase = "linked";
            wi.providerId = providerId;
          }
        }
        const nextSnap = mockControls.connectorNextSnapshots[workItemId];
        if (nextSnap) {
          if (
            !nextSnap.status ||
            nextSnap.revision < exec.snapshot.revision
          ) {
            exec.syncError = "invalid_external_response";
            return { ...exec };
          }
          exec.snapshot = { ...nextSnap };
        }
        exec.lastSync = new Date().toISOString();
        exec.syncError = "";
        return { ...exec };
      },
    ),
  };

  return {
    client,
    entities,
    documents,
    exchanges,
    commitments,
    claims,
    workItems,
    connectors,
    connectorConfigs,
    externalExecutions,
    mockControls,
  };
}
