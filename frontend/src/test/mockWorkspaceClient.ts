import { refKey } from "../access/catalog";
import { relationFixture } from "./relationFixture";
import { saveProfile, mergeProfile, profileMatches } from "./profileFixture";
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
  AgentEvidence,
  AgentRun,
  EntityDraft,
  Batch,
  BatchEdit,
  BatchItem,
  BatchSummary,
  ChatAnswer,
  ChatHistory,
  ChatExcerpt,
  ChatMessage as PersistedChatMessage,
  ChatRequest,
  Citation,
  Claim,
  Commitment,
  ContextSnapshot,
  Document,
  EmbedRequest,
  Entity,
  EntryRow,
  Evidence,
  EvidenceAnchor,
  EvidenceWindow,
  ExchangeDraft,
  FileOutcome,
  FolderRow,
  ImportFile,
  ModelStatus,
  ObjectLink,
  Proposal,
  ProposalDecision,
  ProposalContent,
  Receipt,
  RecordFilter,
  Ref,
  Retrieval,
  Review,
  SearchHit,
  StageRequest,
  TypeMatch,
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
  // v0.1.2 seeds
  batches?: Batch[];
  folders?: FolderRow[];
  entries?: EntryRow[];
  types?: BatchItem[];
  records?: BatchItem[];
  chunks?: Citation[];
  recordHistories?: Record<string, string[]>;
  evidenceMode?: "hybrid" | "keyword";
  onChat?: (req: ChatRequest) => Promise<ChatAnswer> | ChatAnswer;
  cancelChatResult?: boolean;
  chatHistory?: ChatHistory;
  embedMode?: "hybrid" | "keyword" | "keyword_provider_unavailable" | "keyword_budget_exceeded";
  enforceEmbedRateLimitMs?: number;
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

  const resolveMockModelApiKey = (normalized: {
    provider: string;
    baseUrl: string;
    apiKey: string;
  }): string => {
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
      return storedModelApiKey;
    }
    return validateModelApiKey(normalized.apiKey);
  };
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
  const batches: Batch[] = structuredClone(seed.batches ?? []);
  const folders: FolderRow[] = structuredClone(
    seed.folders ?? [{ id: "root", parent: "", name: "根目录", rev: 1 }],
  );
  const entries: EntryRow[] = structuredClone(seed.entries ?? []);
  const types: BatchItem[] = structuredClone(seed.types ?? []);
  const records: BatchItem[] = structuredClone(seed.records ?? []);
  const chunks: Citation[] = structuredClone(seed.chunks ?? []);
  const recordHistories: Record<string, string[]> = structuredClone(
    seed.recordHistories ?? {},
  );
  const manuallyEditedRecordIds = new Set<string>();
  const activeChatTasks = new Set<string>();
  const cancelledChatTasks = new Set<string>();
  let chatSessionSeq = 1;
  let chatSessionId = seed.chatHistory?.sessionId || `chat_session_${chatSessionSeq}`;
  let chatHistoryMessages: PersistedChatMessage[] = structuredClone(
    seed.chatHistory?.messages ?? [],
  );
  const histories=new Map([[chatSessionId,chatHistoryMessages]]);
  const inputs=new Map<string,ChatExcerpt>();
  const permissions=new Map<string,string>();
  let lastEmbedCallAt = 0;

  const computeBatchDigest = (items: BatchItem[] | null | undefined): string => {
    const raw = JSON.stringify(items ?? []);
    let h = 2166136261;
    for (let i = 0; i < raw.length; i += 1) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `dg_${(h >>> 0).toString(16).padStart(8, "0")}_${raw.length}`;
  };

  for (const b of batches) {
    if (!b.digest) {
      b.digest = computeBatchDigest(b.items);
    }
  }

  const mockControls = {
    connectorCheckErrors: { ...(seed.connectorCheckErrors ?? {}) },
    connectorConfirmMode: seed.connectorConfirmMode ?? "linked",
    connectorConfirmError: seed.connectorConfirmError ?? "",
    connectorSyncError: seed.connectorSyncError ?? "",
    connectorReconcileToLinked: seed.connectorReconcileToLinked ?? false,
    connectorNextSnapshots: { ...(seed.connectorNextSnapshots ?? {}) },
    evidenceMode: seed.evidenceMode ?? ("hybrid" as "hybrid" | "keyword"),
    onChat: seed.onChat,
    cancelChatResult: seed.cancelChatResult as boolean | undefined,
    embedMode: (seed.embedMode ?? "hybrid") as
      | "hybrid"
      | "keyword"
      | "keyword_provider_unavailable"
      | "keyword_budget_exceeded",
    enforceEmbedRateLimitMs: seed.enforceEmbedRateLimitMs ?? 0,
    manuallyEditedRecordIds,
    conflictBatchIds: new Set<string>(),
    staleCompensationIds: new Set<string>(),
    // Same fragment availability for the owner catalog, preview and send.
    unavailableEntityNames: new Set<string>(),
  };

  const toBatchSummary = (b: Batch): BatchSummary => ({
    batchId: b.batchId,
    rev: b.rev,
    task: b.task,
    state: b.state,
    digest: b.digest,
    itemCount: (b.items ?? []).length,
  });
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

  const relations = relationFixture(entities, resolveId);
  async function restricted(): Promise<never> { throw new Error("restricted"); }
  const receipts = new Map<string, string>();
  let preview: { request: string; token: string } | undefined;
  let previewSeq = 0;
  const lookupInputs = new Map<string,ChatRequest>();
  const reviewInputs = new Map<string,ChatRequest>();
  const successors = new Map<string,string>();
  function issuePreview(req:ChatRequest) {
    preview = undefined;
    if (req.confirmed || req.token || (req.sources?.length ?? 0)>32 || (req.excluded?.length ?? 0)>128) throw Error("restricted");
    validatePrivate(req);
    preview = {request:JSON.stringify(req), token:"preview-"+(++previewSeq)};
    return preview.token;
  }
  function privateCatalog() {
    return {
      channel: "test-channel",
      model: modelStatus.model + " · " + modelStatus.baseUrl,
      draft: { version: "test-version", scopes: [], bindings: [], projects: [] },
      identities: [],
      items: [
        ...entities
          .filter((e) => !e.redirectTo)
          .map((e) => ({
            ref: { ...e.ref, kind: "field", part: "name" },
            label: e.name,
            selectable: !mockControls.unavailableEntityNames.has(e.ref.id),
          })),
        ...documents.flatMap((d) =>
          d.markdown.split(/\n\n/).map((_, i) => ({
            ref: { ...d.ref, kind: "paragraph", part: String(i + 1) },
            label: d.title + " · 段落 " + (i + 1),
            selectable: true,
          })),
        ),
        ...workItems.map((w) => ({
          ref: { ...w.ref, kind: "work_field", part: "title" },
          label: w.title,
          selectable: w.status !== "cancelled",
        })),
      ],
    };
  }
  function validatePrivate(req: ChatRequest) {
    const data = privateCatalog();
    if (
      req.scope !== "private" ||
      req.sessionId !== chatSessionId ||
      req.version !== data.draft.version ||
      req.channel !== data.channel ||
      !req.task ||
      (!req.question.trim() && !req.inputIds?.length) ||
      req.references ||
      req.chunks ||
      !modelStatus.hasKey ||
      req.model !== modelStatus.model ||
      req.baseUrl !== modelStatus.baseUrl
    )
      throw Error("restricted");
    const sources = req.sources ?? [];
    if (
      sources.length > 32 ||
      new Set(sources.map(refKey)).size !== sources.length ||
      sources.some((r) => !data.items.some((i) => i.selectable && refKey(i.ref) === refKey(r)))
    )
      throw Error("invalid_reference:");
  }
  const client: WorkspaceClient = {
    insights: {
      GetInsightRule: vi.fn(async () => ({ version: 1, enabled: false, channel: "", frequency: "daily" })),
      SaveInsightRule: restricted,
      InsightBoard: vi.fn(async () => null),
      OpenInsightSource: restricted,
    },
    disclosure: {
      AccessCatalog: vi.fn(async () => privateCatalog()),
      PreviewAccess: restricted,
      ConfirmAccess: restricted,
      SuggestScope: restricted,
      SuggestScopeFrom: restricted,
      GenerateBriefReport: restricted,
      GenerateReport: restricted,
      ViewReport: restricted,
      ExportReport: restricted,
    },
    recordAssignment: restricted,
    suggestAssignment: restricted,
    assignmentDetails: async () => [],
    checkAssignment: restricted,
    proposeChange: restricted,
    recheckAssignment: restricted,
    queryAssignments: vi.fn(async () => []),
    editAssignment: restricted,
    ...relations.api,
    queryEntities: vi.fn(async (kind: string, query: string) => {
      if (new TextEncoder().encode(query).length > 256 || query.includes("\0"))
        throw Error("revision_conflict");
      const normalize = (v: string) => v.toLowerCase().replace(/\s/g, "");
      const q = normalize(query);
      const now = Date.now();
      return entities.filter((e) =>
        !e.redirectTo && (!kind || e.kind === kind) &&
        (normalize(e.name).includes(q) || e.aliases?.some((a) =>
          (!a.validFrom || Date.parse(a.validFrom) <= now) &&
          (!a.validTo || Date.parse(a.validTo) > now) &&
          normalize(a.text).includes(q))),
      );
    }),
    listEntities: vi.fn(async (kind: string) =>
      entities.filter((e) => !kind || e.kind === kind),
    ),
    resolveEntity: vi.fn(async (id: string) => {
      const canonical = resolveId(id);
      const found = entities.find((e) => e.ref.id === canonical);
      if (!found) throw new Error(`entity not found: ${id}`);
      return found;
    }),
    saveEntity: vi.fn(async (draft: EntityDraft) => {
      checkRef(draft.ref, "entity", true);
      return saveProfile(entities, draft, () => `ent_${++nextSeq}`);
    }),
    mergeEntities: vi.fn(async (source: Ref, target: Ref) => {
      checkRef(source, "entity");
      checkRef(target, "entity");
      if (source.id === target.id || redirects[target.id] === source.id) {
        throw new Error("merge would create redirect cycle");
      }
      const targetEnt = entities.find((e) => e.ref.id === target.id);
      const origin = entities.find((e) => e.ref.id === source.id);
      if (!targetEnt || !origin || origin.kind !== targetEnt.kind)
        throw new Error("invalid entity merge");
      const merged = mergeProfile(entities, origin, targetEnt);
      if (origin.kind === "organization") relations.merge(source.id, target.id);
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
        if (profileMatches(e, q)) {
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
      for (const c of commitments) {
        if (c.body.toLowerCase().includes(q)) hits.push({ref:c.ref, title:c.body, snippet:""});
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
      if (ref.kind === "entity" && relations.has(ref.id)) throw new Error("active organization relation");
      checkRef(ref);
      if (ref.kind === "entity" && entities.some(e=>e.organizationId===ref.id||e.affiliations?.some(a=>a.departmentId===ref.id||a.organizationId===ref.id)))
        throw new Error("entity is referenced by workspace records");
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
      } else {
        storedModelApiKey = resolveMockModelApiKey(normalized);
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
      resolveMockModelApiKey(normalized);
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

    // v0.1.2 Personal Agent global chat, archive batch, folders, open schema & batch review
    chatReviewStatus: vi.fn(async (task:string) => {
      const nextTask=successors.get(task);
      if(nextTask)return {state:"continued",nextTask};
      if(lookupInputs.has(task))return {state:"lookup"};
      return {state:reviewInputs.has(task)?"retry":"unavailable"};
    }),
    chatSessions: vi.fn(async()=>[...histories.keys()].map(id=>({id,active:id===chatSessionId,created:0}))),
    switchChatSession: vi.fn(async(current:string,target:string)=>{
      if(current!==chatSessionId||target&&!histories.has(target))throw Error("revision_conflict");
      preview=undefined;
      if(!target){target="chat_session_"+(++chatSessionSeq);histories.set(target,[])}
      chatSessionId=target;
      chatHistoryMessages=histories.get(target)!;
      return target;
    }),
    setChatMemory: vi.fn(async(id:string,channel:string,mode:string)=>{
      if(![...histories.values()].some(rows=>rows.some(m=>m.id===id&&m.sender==="user"))||
        !(mode==="forget"||mode==="allow"&&channel===privateCatalog().channel))throw Error("restricted");
      permissions.set(id,mode==="forget"?"":channel);
      preview=undefined;
    }),
    openChatHit: vi.fn(async (ref,locator)=>{
      if(locator!==ref.kind+"/"+ref.id)throw Error("restricted");
      if (ref.kind === "entity") {
        const e = await client.resolveEntity(ref.id);
        if (e.ref.id !== ref.id || e.ref.revision !== ref.revision) throw Error("restricted");
        return { hit: { ref, locator, state: e.kind, label: e.name, snippet: "" }, body: e.name };
      }
      const record=ref.kind==="document"?await client.getDocument(ref.id,0):undefined;
      if(!record||record.ref.revision!==ref.revision)throw Error("restricted");
      return {hit:{ref:record.ref,locator,state:"current",label:record.title,snippet:""},body:record.markdown};
    }),
    searchChat: vi.fn(async({query,kinds,states,excluded,cursor}:Parameters<WorkspaceClient["searchChat"]>[0])=>{
      const stateOf = (ref: Ref) => ref.kind === "document" ? "current" :
        entities.find((e) => e.ref.id === ref.id)?.kind ?? "local";
      const hits=(await client.search(query)).filter(h=>
        (!states?.length || states.includes(stateOf(h.ref))) &&
        (!kinds?.length||kinds.includes(h.ref.kind))&&
        !excluded?.some(r=>r.id===h.ref.id&&r.kind===h.ref.kind&&!r.part));
      const start=Number(cursor||0);
      if(!Number.isInteger(start)||start<0||start%50||start>hits.length)throw Error("revision_conflict");
      const items=hits.slice(start,start+50).map(({ref,title,snippet})=>({
        ref,label:title,snippet,state:stateOf(ref),locator:ref.kind+"/"+ref.id
      }));
      return {items,incomplete:true,nextCursor:start+50<hits.length?String(start+50):undefined};
    }),
    archiveChatInput: vi.fn(async()=>{throw Error("unavailable")}),
    describeChatInput: vi.fn(async()=>{throw Error("unavailable")}),
    readChatLink: vi.fn(async()=>{throw Error("unavailable")}),
    prepareChatInput: vi.fn(async({sessionId,task,name,data,url})=>{
      if(sessionId!==chatSessionId||!task||!data||!name||url||!/[.](md|txt)$/i.test(name))return {label:name??"",state:"invalid"};
      const text=new TextDecoder().decode(Uint8Array.from(atob(data),c=>c.charCodeAt(0)));
      const created=Math.floor(Date.now()/1000);
      inputs.set(task,{kind:"file",sessionId,id:task,text,source:name,created});
      return {id:task,state:"ready",label:name,preview:text,expires:created+1800};
    }),
    discardChatInput: vi.fn(async(id:string)=>{if(!inputs.delete(id))throw Error("missing");preview=undefined}),
    planChat: vi.fn(async (input: ChatRequest) => {
      preview=undefined;
      if(input.memory?.length || (input.includeHistory &&
          (input.manualOnly || input.reviewOf || input.audience?.length || input.inputIds?.length)))
        throw Error("restricted");
      let request=input;
      if (input.lookupOf) {
        const prior = lookupInputs.get(input.lookupOf);
        if (!prior || successors.has(input.lookupOf) || input.reviewOf ||
            (input.includeHistory && !prior.includeHistory) ||
            JSON.stringify(input.audience??[])!==JSON.stringify(prior.audience??[]) ||
            input.question!==prior.question || input.sessionId!==prior.sessionId ||
            input.channel!==prior.channel || input.version!==prior.version || input.task===prior.task)
          throw Error("restricted");
        request={...input,excluded:[...(prior.excluded??[]),...(input.excluded??[]).filter(r=>
          !prior.excluded?.some(old=>refKey(r)===refKey(old)))]};
      }
      if(input.reviewOf){
        const frozen=reviewInputs.get(input.reviewOf);
        if(!frozen||successors.has(input.reviewOf)||input.sources||input.excluded||
          input.question!==frozen.question||input.task===input.reviewOf||
          input.sessionId!==frozen.sessionId||input.channel!==frozen.channel||input.version!==frozen.version)throw Error("restricted");
        request={...input,sources:frozen.sources,excluded:frozen.excluded,manualOnly:true,memory:frozen.memory,inputIds:frozen.inputIds};
      }
      const sources = request.sources ?? [];
      if (sources.some(r => request.excluded?.some(x =>
        x.id === r.id && (!x.part || (x.part === r.part && x.kind === r.kind))))) throw Error("restricted");
      const context:ChatExcerpt[]=(request.inputIds??[]).map(id=>{
        const v=inputs.get(id);
        if(!v||v.sessionId!==request.sessionId||v.created+1800<=Date.now()/1000)throw Error("restricted");
        return v;
      });
      for(const id of request.memory??[]){
        const row=[...histories.values()].flat().find(m=>m.id===id&&m.sender==="user");
        if(!row||permissions.get(id)==="")throw Error("restricted");
        context.push({kind:"user",sessionId:chatSessionId,id,created:0,text:row.text});
      }
      const token = issuePreview(request);
      const items = privateCatalog().items;
      const parts = sources.map(ref => items.find(i => refKey(i.ref) === refKey(ref))!.label);
      return {context, request: {...request, token}, blocked: [], reasons: [], parts, incomplete: false};
    }),
    previewChat: vi.fn(async (req:ChatRequest) => {
      if(req.reviewOf||req.excluded?.length)throw Error("restricted");
      return issuePreview(req);
    }),
    chatStatus: vi.fn(async (task:string) => activeChatTasks.has(task) ? "running" : receipts.get(task) ?? "missing"),
    chat: vi.fn(async (req: ChatRequest): Promise<ChatAnswer> => {
      if (!req.confirmed) throw Error("consent_required");
      if (req.scope === "private") {
        const expected = preview;
        preview = undefined;
        validatePrivate(req);
        if (!expected || req.token !== expected.token ||
            JSON.stringify({...req,confirmed:false,token:undefined}) !== expected.request || receipts.has(req.task)) throw Error("restricted");
        receipts.set(req.task,"failed");
      } else if (!req.task.startsWith("synth_") || req.scope !== "workspace" || !req.chunks?.length ||
          !modelStatus.hasKey || req.model !== modelStatus.model || req.baseUrl !== modelStatus.baseUrl) throw Error("restricted");
      if (activeChatTasks.has(req.task)) throw Error("revision_conflict");
      activeChatTasks.add(req.task);
      try {
        if (mockControls.onChat) {
          const custom = await mockControls.onChat(req);
          if (cancelledChatTasks.has(req.task)) {
            throw new Error("chat_cancelled");
          }
          if (custom.batch) {
            const idx = batches.findIndex((b) => b.batchId === custom.batch!.batchId);
            if (idx >= 0) batches[idx] = structuredClone(custom.batch);
            else batches.unshift(structuredClone(custom.batch));
          }
          receipts.set(req.task,"completed");
          if (custom.lookup) lookupInputs.set(req.task,structuredClone(req));
          if (req.lookupOf) successors.set(req.lookupOf,req.task);
          if (custom.retryReview&&!custom.batch) reviewInputs.set(req.task,structuredClone(req));
          if (req.reviewOf) successors.set(req.reviewOf,req.task);
          return structuredClone(custom);
        }
        receipts.set(req.task,"completed");
        if (req.scope === "private") return {
          text:"已回复：" + req.question, evidence:{mode:"keyword", citations:[],objects:[]},batch:null,truncated:false,
        };
        const matchedCitations = chunks.filter((c) => {
          if (req.chunks && req.chunks.length > 0) {
            return req.chunks.includes(c.chunkId);
          }
          const q = req.question.toLowerCase();
          return (
            c.body.toLowerCase().includes(q) ||
            c.section.toLowerCase().includes(q) ||
            q.split(/\s+/).some((w) => w.length > 1 && c.body.toLowerCase().includes(w))
          );
        });
        const citations = (matchedCitations.length > 0 ? matchedCitations : chunks.slice(0, 2)).slice(0, 5);
        const citeTags = citations.map((c) => `[${c.chunkId}]`).join(" ");
        const objects: SearchHit[] = documents.slice(0, 3).map((d) => ({
          ref: { ...d.ref },
          title: d.title,
          snippet: d.markdown.slice(0, 120),
        }));
        let createdBatch: Batch | null = null;
        if (req.chunks && req.chunks.length > 0) {
          const batchId = `batch_${++nextSeq}`;
          const items: BatchItem[] = [
            {
              id: `item_type_${nextSeq}`,
              kind: "knowledge_type",
              title: "交付风险",
              body: "跨文档识别出的项目交付风险与冲突要点",
              fields: [
                { key: "severity", kind: "enum", required: true, options: ["高", "中", "低"] },
                { key: "owner", kind: "text", required: false },
              ],
            },
            {
              id: `item_rec_${nextSeq}`,
              kind: "knowledge_record",
              title: "里程碑日期存在冲突",
              body: "两份导入资料对交付窗口描述不一致，建议确认最新排期。",
              type: `@item_type_${nextSeq}`,
              depends: [`item_type_${nextSeq}`],
              values: {
                severity: {
                  text: "高",
                  layer: "inference",
                  chunkId: citations[0]?.chunkId ?? "",
                  quoteHash: citations[0]?.quoteHash ?? "",
                },
              },
            },
          ];
          createdBatch = {
            batchId,
            rev: 1,
            task: req.task,
            state: "pending",
            digest: computeBatchDigest(items),
            items,
            skipped: [],
          };
          batches.unshift(structuredClone(createdBatch));
        }
        return {
          text: `基于工作空间检索结果，针对「${req.question}」整理如下：${citations[0]?.body ?? "已检索本地资料与记录。"}${citeTags ? ` ${citeTags}` : ""}`,
          evidence: {
            mode: mockControls.evidenceMode,
            citations: structuredClone(citations),
            objects,
          },
          batch: createdBatch,
          truncated: false,
        };
      } finally {
        activeChatTasks.delete(req.task);
      }
    }),
    cancelChat: vi.fn(async (task: string): Promise<boolean> => {
      if (mockControls.cancelChatResult === false) {
        return false;
      }
      cancelledChatTasks.add(task);
      const existed = activeChatTasks.has(task);
      activeChatTasks.delete(task);
      return mockControls.cancelChatResult ?? (existed || Boolean(task));
    }),
    getChatHistory: vi.fn(async (): Promise<ChatHistory> => ({
      sessionId: chatSessionId,
      messages: structuredClone(chatHistoryMessages),
    })),
    appendChatMessage: vi.fn(
      async (sessionId: string, message: PersistedChatMessage): Promise<void> => {
        if (!sessionId || sessionId !== chatSessionId) {
          throw new Error("revision_conflict");
        }
        if (message.sender !== "user" && message.sender !== "assistant") {
          throw new Error("invalid chat sender");
        }
        if (
          !message.text.trim() &&
          !(message.sender === "assistant" && (message.statusNote ?? "").trim())
        ) {
          throw new Error("empty chat message");
        }
        const existing = chatHistoryMessages.find((m) => m.id === message.id);
        if (existing) {
          const same =
            existing.sender === message.sender &&
            existing.text === message.text &&
            (existing.task ?? "") === (message.task ?? "") &&
            (existing.scopeLabel ?? "") === (message.scopeLabel ?? "") &&
            (existing.statusNote ?? "") === (message.statusNote ?? "");
          if (!same) {
            throw new Error("revision_conflict");
          }
          return;
        }
        chatHistoryMessages.push({
          id: message.id,
          sender: message.sender,
          text: message.text,
          ...(message.task ? { task: message.task } : {}),
          ...(message.scopeLabel ? { scopeLabel: message.scopeLabel } : {}),
          ...(message.statusNote ? { statusNote: message.statusNote } : {}),
        });
      },
    ),
    clearChatHistory: vi.fn(async (sessionId: string): Promise<string> => {
      if (!sessionId || sessionId !== chatSessionId) {
        throw new Error("revision_conflict");
      }
      histories.delete(chatSessionId);
      chatHistoryMessages = [];
      chatSessionSeq += 1;
      chatSessionId = `chat_session_${chatSessionSeq}`;
      histories.set(chatSessionId,chatHistoryMessages);
      return chatSessionId;
    }),
    agentEvidence: vi.fn(async (query: string): Promise<AgentEvidence> => {
      const q = query.trim().toLowerCase();
      const matchedChunks = chunks.filter(
        (c) => !q || c.body.toLowerCase().includes(q) || c.section.toLowerCase().includes(q),
      );
      const matchedObjs: SearchHit[] = documents
        .filter(
          (d) => !q || d.title.toLowerCase().includes(q) || d.markdown.toLowerCase().includes(q),
        )
        .map((d) => ({
          ref: { ...d.ref },
          title: d.title,
          snippet: d.markdown.slice(0, 140),
        }));
      return {
        mode: mockControls.evidenceMode,
        citations: structuredClone(matchedChunks.slice(0, 10)),
        objects: matchedObjs.slice(0, 10),
      };
    }),
    readDocumentImage: vi.fn(async () => { throw new Error("object_not_found"); }),
    archive: vi.fn(async (file: ImportFile): Promise<Receipt> => {
      const [outcome] = await client.archiveBatch([file]);
      if (outcome.error || !outcome.result) {
        throw new Error(outcome.error || "archive_failed");
      }
      return outcome.result;
    }),
    archiveBatch: vi.fn(async (files: ImportFile[]): Promise<FileOutcome[]> => {
      const outcomes: FileOutcome[] = [];
      for (const f of files) {
        const nameLower = f.name.toLowerCase();
        if (nameLower.includes("encrypted") || nameLower.includes("加密")) {
          outcomes.push({
            operationId: f.operationId,
            error: "file_encrypted: 文件已加密，解锁后重试",
          });
          continue;
        }
        const rawBytes = f.data ? Math.floor((f.data.length * 3) / 4) : 0;
        if (rawBytes > 100 * 1024 * 1024) {
          outcomes.push({
            operationId: f.operationId,
            error: "file_too_large: 超过单文件 100 MiB 上限",
          });
          continue;
        }
        const docId = `doc_arch_${++nextSeq}`;
        const entryId = `entry_${nextSeq}`;
        const isImage = /\.(png|jpe?g|webp)$/i.test(f.name);
        const isLowConf = nameLower.includes("scan") || nameLower.includes("lowconf");
        const state = isImage ? "pending_vision" : isLowConf ? "low_confidence" : "ready";
        let decoded = "";
        try {
          decoded = f.data ? atob(f.data) : "";
        } catch {
          decoded = f.data ?? "";
        }
        const title = f.name.replace(/\.[^.]+$/, "");
        const doc: Document = {
          ref: { kind: "document", id: docId, revision: 1 },
          title,
          markdown: decoded || `# ${title}\n\n已归档原件：${f.name}`,
          recordedAt: new Date().toISOString(),
        };
        documents.push(doc);
        entries.push({
          id: entryId,
          folder: f.folder || "root",
          alias: f.name,
          rev: 1,
          doc: docId,
        });
        if (state !== "pending_vision") {
          chunks.push({
            chunkId: `chk_${docId}_1`,
            doc: docId,
            rev: 1,
            section: `${f.name} · 第 1 节`,
            start: 0,
            end: Math.min(200, doc.markdown.length),
            quoteHash: `qh_${docId}_1`,
            body: doc.markdown.slice(0, 200),
            score: 0.92,
          });
        }
        outcomes.push({
          operationId: f.operationId,
          result: {
            ref: { ...doc.ref },
            hash: `sha_${docId}`,
            state,
            entry: entryId,
            watermark: nextSeq,
          },
        });
      }
      return outcomes;
    }),
    listChunks: vi.fn(async (doc: string, offset: number): Promise<Citation[]> => {
      const list = chunks.filter((c) => c.doc === doc);
      return structuredClone(list.slice(offset, offset + 32));
    }),
    embed: vi.fn(async (req: EmbedRequest): Promise<Retrieval> => {
      if (!req.confirmed) throw new Error("consent_required");
      if (mockControls.enforceEmbedRateLimitMs > 0) {
        const now = Date.now();
        if (lastEmbedCallAt > 0 && now - lastEmbedCallAt < mockControls.enforceEmbedRateLimitMs) {
          throw new Error("OWNER_BUSY: embedding rate limit exceeded");
        }
        lastEmbedCallAt = now;
      }
      const hits = chunks.filter((c) => !req.chunks || req.chunks.includes(c.chunkId));
      return {
        mode: mockControls.embedMode,
        space: "local",
        hits: structuredClone(hits),
      };
    }),
    window: vi.fn(async (id: string): Promise<EvidenceWindow> => {
      const found = chunks.find((c) => c.chunkId === id);
      if (!found) throw new Error("not_found");
      return {
        watermark: 1,
        new: structuredClone(found),
        history: structuredClone(chunks.filter((c) => c.chunkId !== id).slice(0, 4)),
        facts: [],
        coverage: "100%",
        truncated: false,
      };
    }),
    source: vi.fn(async (id: string): Promise<Citation> => {
      const found = chunks.find((c) => c.chunkId === id);
      if (!found) throw new Error("source_not_found");
      return structuredClone(found);
    }),
    listBatches: vi.fn(async (state: string, offset: number): Promise<BatchSummary[]> => {
      const filtered = state ? batches.filter((b) => b.state === state) : batches;
      return filtered.slice(offset, offset + 50).map(toBatchSummary);
    }),
    batchesByTask: vi.fn(async (task: string): Promise<BatchSummary[]> => {
      return batches
        .filter((b) => b.task === task || b.task === `revert:${task}`)
        .map(toBatchSummary);
    }),
    showBatch: vi.fn(async (id: string): Promise<Batch> => {
      const found = batches.find((b) => b.batchId === id);
      if (!found) throw new Error("batch_not_found");
      const out = structuredClone(found);
      if (out.restores && mockControls.staleCompensationIds.has(out.batchId)) {
        for (const k of Object.keys(out.restores)) {
          if (out.restores[k]) out.restores[k]!.stale = true;
        }
      }
      return out;
    }),
    stage: vi.fn(async (action: string, q: StageRequest): Promise<Batch> => {
      const found = batches.find((b) => b.batchId === q.batchId);
      if (!found) throw new Error("batch_not_found");
      if (found.rev !== q.rev || found.state !== "draft") {
        throw new Error("revision_conflict");
      }
      if (action === "proposal submit") {
        found.state = "pending";
        found.rev += 1;
        found.digest = computeBatchDigest(found.items);
        return structuredClone(found);
      }
      throw new Error("command denied");
    }),
    editBatch: vi.fn(async (q: BatchEdit): Promise<Batch> => {
      const found = batches.find((b) => b.batchId === q.batchId);
      if (!found) throw new Error("batch_not_found");
      if (found.rev !== q.rev || found.digest !== q.digest || found.state !== "pending") {
        throw new Error("revision_conflict");
      }
      const item = (found.items ?? []).find((it) => it.id === q.itemId);
      if (!item) throw new Error("item_not_found");
      if (!q.operationId || !q.title.trim() || item.kind === "compensation" ||
          (item.kind === "entity" && item.title !== q.title) ||
          (q.carrier && (!item.source || !["exchange", "document"].includes(q.carrier))) ||
          ((item.source || item.value) && !q.body.trim()) ||
          Object.entries(q.text ?? {}).some(([k, v]) => !item.values?.[k] || item.values[k]?.ref || !v?.trim()))
        throw new Error("revision_conflict");
      if (q.carrier) item.kind = q.carrier;
      if (item.source) item.markdown = item.kind === "document" ? q.body : "";
      if (item.profile) item.profile.bio = q.body;
      if (item.kind === "claim" && item.value) item.value = q.body;
      item.title = q.title;
      item.body = q.body;
      if (q.text) {
        item.values = item.values ?? {};
        for (const [k, v] of Object.entries(q.text)) {
          if (v !== undefined) {
            const prev = item.values[k];
            item.values[k] = {
              text: v,
              layer: prev?.layer ?? "fact",
              chunkId: prev?.chunkId ?? "",
              quoteHash: prev?.quoteHash ?? "",
              ...(prev?.ref ? { ref: prev.ref } : {}),
            };
          }
        }
      }
      found.rev += 1;
      found.digest = computeBatchDigest(found.items);
      return structuredClone(found);
    }),
    reviewBatch: vi.fn(async (q: Review): Promise<Batch> => {
      const found = batches.find((b) => b.batchId === q.batchId);
      if (!found) throw new Error("batch_not_found");
      if (found.rev !== q.rev || found.digest !== q.digest) {
        throw new Error("revision_conflict");
      }
      if (!q.operationId || (q.action !== "apply" && q.skip?.length)) throw Error("invalid_review");
      if (q.action === "revert" && found.state === "applied") {
        if (found.blockedBy?.length) return structuredClone(found);
        if (q.resolutions && Object.keys(q.resolutions).length > 0) {
          throw new Error("resolutions_not_allowed");
        }
        const skippedSet = new Set(found.skipped ?? []);
        const appliedItems = (found.items ?? []).filter((it) => !skippedSet.has(it.id));
        const touchedEdited = appliedItems.some(
          (it) => it.kind === "knowledge_record" && manuallyEditedRecordIds.has(it.id),
        );
        if (touchedEdited) {
          const compId = `comp_${++nextSeq}`;
          const compItems: BatchItem[] = [
            {
              id: `comp_item_${nextSeq}`,
              kind: "compensation",
              title: `补偿撤销 · ${found.batchId}`,
              body: "检测到对象在批次生效后存在手动修改，请核对现值与拟恢复值后再确认。",
              current: found.batchId,
            },
          ];
          const restores: NonNullable<Batch["restores"]> = {};
          for (const it of appliedItems) {
            if (it.kind === "knowledge_record") {
              const isMod = manuallyEditedRecordIds.has(it.id);
              const curRec = records.find((r) => r.id === (it.before?.id ?? it.id));
              restores[it.id] = {
                current: JSON.stringify({
                  title: curRec?.title ?? it.title,
                  body: curRec?.body ?? it.body,
                  modifiedByUser: isMod,
                }),
                proposed: it.before
                  ? JSON.stringify({ title: it.before.title, body: it.before.body })
                  : JSON.stringify({ deleted: true }),
                modified: isMod,
                stale: mockControls.staleCompensationIds.has(compId),
              };
            }
          }
          const compBatch: Batch = {
            batchId: compId,
            rev: 1,
            task: found.task,
            state: "draft",
            digest: computeBatchDigest(compItems),
            items: compItems,
            skipped: [],
            restores,
          };
          batches.unshift(compBatch);
          found.compensation = compId;
          found.rev += 1;
          return structuredClone(found);
        }
        found.state = "reverted";
        found.rev += 1;
        const appliedIds = new Set((found.items ?? []).map((it) => it.id));
        for (let i = records.length - 1; i >= 0; i -= 1) {
          if (appliedIds.has(records[i].id)) records.splice(i, 1);
        }
        return structuredClone(found);
      }
      if (found.state !== "pending") {
        throw new Error("revision_conflict");
      }
      if (q.action === "reject") {
        if (q.resolutions && Object.keys(q.resolutions).length > 0) {
          throw new Error("resolutions_not_allowed");
        }
        found.state = "rejected";
        found.rev += 1;
        return structuredClone(found);
      }
      if (q.action === "apply") {
        const items = found.items ?? [];
        if (items.length > 0 && items[0].kind === "compensation") {
          const hasStale = Object.values(found.restores ?? {}).some((r) => r?.stale);
          if (hasStale || mockControls.staleCompensationIds.has(found.batchId)) {
            throw new Error("revision_conflict");
          }
          const originId = items[0].current;
          const origin = batches.find((b) => b.batchId === originId);
          if (origin && origin.state === "applied") {
            origin.state = "reverted";
            origin.rev += 1;
          }
          found.state = "applied";
          found.rev += 1;
          return structuredClone(found);
        }
        const skipSet = new Set<string>(q.skip ?? []);
        const resolutions = q.resolutions ?? {};
        if (skipSet.size !== (q.skip ?? []).length || [...skipSet].some(id=>!items.some(i=>i.id===id)) ||
            Object.keys(resolutions).some(id=>skipSet.has(id)||!items.some(i=>i.id===id&&(i.before||i.priorClaim))))
          throw Error("invalid_review");
        // Propagate manual skips AND keep_existing cascades BEFORE checking required resolutions
        let changed = true;
        while (changed) {
          changed = false;
          for (const it of items) {
            if (skipSet.has(it.id)) continue;
            if ((it.before || it.priorClaim) && resolutions[it.id] === "keep_existing") {
              skipSet.add(it.id);
              changed = true;
              continue;
            }
            for (const dep of it.depends ?? []) {
              if (skipSet.has(dep)) {
                skipSet.add(it.id);
                changed = true;
                break;
              }
            }
          }
        }
        for (const [id, choice] of Object.entries(resolutions)) {
          if (choice !== "keep_both" && choice !== "keep_existing" && choice !== "use_new") {
            throw new Error("invalid_resolution");
          }
          if (skipSet.has(id) && choice !== "keep_existing") {
            throw new Error("resolution_for_skipped_item");
          }
        }
        for (const it of items) {
          if (skipSet.has(it.id)) continue;
          if ((it.before || it.priorClaim) && !resolutions[it.id]) {
            throw new Error("resolution_required");
          }
        }
        if (items.some(i=>i.source && skipSet.has(i.id))) throw Error("source_required");
        // Concurrent conflict simulation (TestBatch/conflict)
        if (mockControls.conflictBatchIds.has(found.batchId)) {
          found.state = "conflicted";
          found.rev += 1;
          found.latest = found.latest ?? {};
          for (const it of items) {
            if (it.before) {
              found.latest[it.id] = {
                ...it.before,
                rev: it.before.rev + 1,
                body: `${it.before.body}（并发修改后的最新值）`,
              };
            }
          }
          return structuredClone(found);
        }
        for (const it of items) {
          if (skipSet.has(it.id)) continue;
          if (it.kind === "knowledge_type") {
            const existingIdx = types.findIndex((t) => t.id === it.id);
            if (existingIdx >= 0) types[existingIdx] = structuredClone(it);
            else types.push(structuredClone(it));
          } else if (it.kind === "knowledge_record") {
            const resolvedType = it.type?.startsWith("@") ? it.type.slice(1) : it.type;
            const choice = it.before ? resolutions[it.id] : undefined;
            const targetId =
              choice === "use_new" && it.before
                ? it.before.id
                : choice === "keep_both"
                  ? `${it.id}_counter_${++nextSeq}`
                  : it.id;
            const rec: BatchItem = {
              ...structuredClone(it),
              id: targetId,
              type: resolvedType,
              baseRev: (it.before?.rev ?? it.baseRev ?? 0) + 1,
            };
            const existingIdx = records.findIndex((r) => r.id === rec.id);
            if (existingIdx >= 0) records[existingIdx] = rec;
            else records.push(rec);
            recordHistories[rec.id] = [
              ...(recordHistories[rec.id] ?? []),
              JSON.stringify({ rev: rec.baseRev, title: rec.title, body: rec.body }),
            ];
          } else if (it.kind === "entry" && it.entry && it.folder) {
            const ent = entries.find((e) => e.id === it.entry || e.doc === it.entry);
            if (ent) {
              ent.folder = it.folder;
              ent.rev += 1;
            }
          }
        }
        found.skipped = [...skipSet];
        found.resolutions = { ...resolutions };
        found.state = "applied";
        found.rev += 1;
        return structuredClone(found);
      }
      throw new Error("revision_conflict");
    }),
    listFolders: vi.fn(async (): Promise<FolderRow[]> => structuredClone(folders)),
    folder: vi.fn(async (id: string, parent: string, name: string, rev: number): Promise<string> => {
      const nextId = id || `folder_${++nextSeq}`;
      const idx = folders.findIndex((f) => f.id === nextId);
      if (idx >= 0) {
        if (folders[idx].rev !== rev) throw new Error("revision_conflict");
        folders[idx] = { id: nextId, parent, name, rev: rev + 1 };
      } else {
        folders.push({ id: nextId, parent: parent || "root", name, rev: 1 });
      }
      return nextId;
    }),
    listEntries: vi.fn(async (folder: string): Promise<EntryRow[]> => {
      const filtered = folder ? entries.filter((e) => e.folder === folder) : entries;
      return structuredClone(filtered);
    }),
    moveEntry: vi.fn(async (id: string, folder: string, alias: string, rev: number): Promise<void> => {
      const ent = entries.find((e) => e.id === id);
      if (!ent) throw new Error("not_found");
      if (ent.rev !== rev) throw new Error("revision_conflict");
      ent.folder = folder;
      if (alias) ent.alias = alias;
      ent.rev += 1;
    }),
    listTypes: vi.fn(async (): Promise<BatchItem[]> => structuredClone(types)),
    listRecords: vi.fn(async (filter: RecordFilter): Promise<BatchItem[]> => {
      const q = (filter.query ?? "").trim().toLowerCase();
      const filtered = records.filter((r) => {
        if (filter.type && r.type !== filter.type) return false;
        if (q && !r.title.toLowerCase().includes(q) && !r.body.toLowerCase().includes(q)) {
          return false;
        }
        if (filter.key && filter.value) {
          const val = r.values?.[filter.key]?.text ?? "";
          if (val !== filter.value) return false;
        }
        return true;
      });
      return structuredClone(filtered.slice(filter.offset || 0, (filter.offset || 0) + 50));
    }),
    recordHistory: vi.fn(async (id: string): Promise<string[]> =>
      structuredClone(recordHistories[id] ?? []),
    ),
    suggestType: vi.fn(async (name: string): Promise<TypeMatch[]> =>
      types
        .filter((t) => t.title.toLowerCase().includes(name.toLowerCase()))
        .map((t) => ({ id: t.id, name: t.title, match: "exact" })),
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
    batches,
    folders,
    entries,
    types,
    records,
    chunks,
    mockControls,
  };
}
