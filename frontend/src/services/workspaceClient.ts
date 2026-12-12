import * as CoDesk from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/service";
import type {
  Config as ConnectorConfig,
  Dispatch as ConnectorDispatch,
  Execution as ConnectorExecution,
  Metadata as ConnectorMetadata,
} from "../../bindings/github.com/iiishop/CoDesk/internal/connector/models";
import type {
  Draft as WorkItemDraft,
  Item as WorkItem,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import * as AgentApi from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/agent";
import * as ServiceApi from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/service";
import type {
  AgentEvidence,
  AgentRun,
  Batch,
  BatchEdit,
  BatchItem,
  ChatAnswer,
  ChatRequest,
  Citation,
  Claim,
  ClaimDraft,
  ClaimQuery,
  Commitment,
  CommitmentDraft,
  CommitmentQuery,
  ContextSnapshot,
  ConversationMessage,
  Document,
  DocumentDraft,
  DocumentSummary,
  EmbedRequest,
  Entity,
  EntityDraft,
  EntryRow,
  Evidence,
  EvidenceWindow,
  ExchangeDraft,
  FileOutcome,
  FolderRow,
  ImportFile,
  LinkDraft,
  MarkdownFile,
  ModelSettings,
  ModelStatus,
  ObjectLink,
  PageContext,
  Proposal,
  ProposalDecision,
  Receipt,
  RecordFilter,
  Ref,
  Retrieval,
  Review,
  SearchHit,
  StageRequest,
  TypeMatch,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

export interface WorkspaceClient {
  // Entities & aliases
  listEntities(kind: string): Promise<Entity[]>;
  resolveEntity(id: string): Promise<Entity>;
  saveEntity(draft: EntityDraft): Promise<Entity>;
  mergeEntities(source: Ref, target: Ref): Promise<Entity>;

  // Exchanges & evidence
  listExchanges(personId: string): Promise<ExchangeDraft[]>;
  getExchange(id: string): Promise<ExchangeDraft>;
  saveExchange(draft: ExchangeDraft): Promise<ExchangeDraft>;
  recordConversationMessage(message: ConversationMessage): Promise<Ref>;
  getEvidence(id: string): Promise<Evidence>;

  // Dual-timeline claims
  claimTimeline(query: ClaimQuery): Promise<Claim[]>;
  saveClaim(draft: ClaimDraft): Promise<Claim>;

  // Bidirectional commitments
  listCommitments(query: CommitmentQuery): Promise<Commitment[]>;
  getCommitment(id: string): Promise<Commitment>;
  saveCommitment(draft: CommitmentDraft): Promise<Commitment>;

  // Documents & Markdown
  listDocuments(): Promise<DocumentSummary[]>;
  getDocument(id: string, revision: number): Promise<Document>;
  saveDocument(draft: DocumentDraft): Promise<Document>;
  documentHistory(id: string): Promise<Document[]>;
  importMarkdown(file: MarkdownFile): Promise<Document>;
  exportMarkdown(id: string, revision: number): Promise<MarkdownFile>;

  // Links, search, delete
  linkObjects(link: LinkDraft): Promise<ObjectLink>;
  listLinks(kind: string, id: string): Promise<ObjectLink[]>;
  search(query: string): Promise<SearchHit[]>;
  deleteObject(ref: Ref): Promise<void>;
  rebuildSearch(): Promise<void>;

  // UI Context Bridge & Personal Agent
  syncContext(page: PageContext): Promise<ContextSnapshot>;
  getContext(): Promise<ContextSnapshot>;
  generate(generation: number, kind: string): Promise<AgentRun>;
  listActiveProposals(): Promise<Proposal[]>;
  decide(decision: ProposalDecision): Promise<Proposal>;
  chat(request: ChatRequest): Promise<ChatAnswer>;
  cancelChat(task: string): Promise<boolean>;
  agentEvidence(query: string): Promise<AgentEvidence>;

  // v0.1.2 Archive, chunks, embeddings, batches, folders & open knowledge
  archive(file: ImportFile): Promise<Receipt>;
  archiveBatch(files: ImportFile[]): Promise<FileOutcome[]>;
  listChunks(doc: string, offset: number): Promise<Citation[]>;
  embed(req: EmbedRequest): Promise<Retrieval>;
  window(id: string): Promise<EvidenceWindow>;
  source(id: string): Promise<Citation>;
  listBatches(state: string, offset: number): Promise<Batch[]>;
  showBatch(id: string): Promise<Batch>;
  stage(action: string, q: StageRequest): Promise<Batch>;
  editBatch(q: BatchEdit): Promise<Batch>;
  reviewBatch(q: Review): Promise<Batch>;
  listFolders(): Promise<FolderRow[]>;
  folder(id: string, parent: string, name: string, rev: number): Promise<string>;
  listEntries(folder: string): Promise<EntryRow[]>;
  moveEntry(id: string, folder: string, alias: string, rev: number): Promise<void>;
  listTypes(): Promise<BatchItem[]>;
  listRecords(filter: RecordFilter): Promise<BatchItem[]>;
  recordHistory(id: string): Promise<string[]>;
  suggestType(name: string): Promise<TypeMatch[]>;

  // Model API settings
  getModelConfig(): Promise<ModelStatus>;
  setModelConfig(input: ModelSettings): Promise<ModelStatus>;
  testModelConfig(input: ModelSettings): Promise<void>;

  // M3: Work Items & generic external connectors
  listWorkItems(): Promise<WorkItem[]>;
  getWorkItem(id: string): Promise<WorkItem>;
  saveWorkItem(draft: WorkItemDraft): Promise<WorkItem>;
  listConnectors(): Promise<ConnectorMetadata[]>;
  getConnectorConfig(providerId: string): Promise<ConnectorConfig>;
  saveConnectorConfig(
    providerId: string,
    config: ConnectorConfig,
  ): Promise<void>;
  checkConnector(providerId: string, config: ConnectorConfig): Promise<void>;
  prepareExternalDispatch(
    providerId: string,
    dispatch: ConnectorDispatch,
  ): Promise<ConnectorExecution>;
  confirmExternalDispatch(
    providerId: string,
    operationId: string,
    confirmed: boolean,
  ): Promise<ConnectorExecution>;
  getExternalExecution(
    providerId: string,
    workItemId: string,
  ): Promise<ConnectorExecution>;
  syncExternalExecution(
    providerId: string,
    workItemId: string,
  ): Promise<ConnectorExecution>;
}

export function emptyRef(): Ref {
  return { kind: "", id: "", revision: 0 };
}

export function isRevisionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /revision_conflict/i.test(msg);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "未知错误");
}

/**
 * Convert a character quote within UTF-8 text into half-open UTF-8 byte coordinates
 * as required by Go workspace.EvidenceAnchor.
 */
export function utf8ByteRange(
  text: string,
  quote: string,
): { startByte: number; endByte: number } {
  const encoder = new TextEncoder();
  const idx = quote ? text.indexOf(quote) : -1;
  if (idx < 0) {
    const total = encoder.encode(text).length;
    return { startByte: 0, endByte: Math.min(total, 120) };
  }
  const startByte = encoder.encode(text.slice(0, idx)).length;
  const endByte = startByte + encoder.encode(quote).length;
  return { startByte, endByte };
}

/**
 * Convert UTF-8 half-open byte offsets back to JS UTF-16 character offsets for highlighting.
 */
export function byteRangeToCharRange(
  text: string,
  startByte: number,
  endByte: number,
): { start: number; end: number } {
  const encoder = new TextEncoder();
  let bytePos = 0;
  let charStart = 0;
  let charEnd = text.length;
  let foundStart = false;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const chBytes = encoder.encode(ch).length;
    if (!foundStart && bytePos >= startByte) {
      charStart = i;
      foundStart = true;
    }
    bytePos += chBytes;
    i += ch.length;
    if (bytePos >= endByte) {
      charEnd = i;
      break;
    }
  }
  if (!foundStart) {
    return { start: 0, end: Math.min(text.length, 80) };
  }
  return { start: charStart, end: Math.max(charStart, charEnd) };
}

export function toRfc3339Date(dateInput: string, endOfDay = false): string {
  const trimmed = dateInput.trim();
  if (!trimmed) return "";
  if (/T\d{2}:\d{2}/.test(trimmed)) return trimmed;
  return `${trimmed}T${endOfDay ? "23:59:59Z" : "00:00:00Z"}`;
}

export function formatShortDate(iso: string): string {
  if (!iso) return "";
  const match = iso.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : iso;
}

export function formatDateTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const h = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${h}:${min}`;
}

export function daysOverdue(dueAt: string, now = new Date()): number {
  if (!dueAt) return 0;
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return 0;
  const diffMs = now.getTime() - due.getTime();
  if (diffMs <= 0) return 0;
  return Math.max(1, Math.ceil(diffMs / (24 * 60 * 60 * 1000)));
}

export function normalizeSupportsVision(
  value: boolean | null | undefined,
): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  throw new Error("supportsVision must be boolean, null, or undefined");
}

const modelUtf8Encoder = new TextEncoder();

function modelUtf8ByteLength(value: string): number {
  return modelUtf8Encoder.encode(value).length;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  return octets.every((n) => n >= 0 && n <= 255) && octets[0] === 127;
}

/**
 * Mirrors Go internal/modelconfig/config.go normalize() so frontend & mocks
 * enforce the exact same provider, endpoint URL, model ID and supportsVision rules.
 */
export function normalizeModelSettings(input: ModelSettings): ModelSettings {
  const provider = (input.provider ?? "").trim();
  const model = (input.model ?? "").trim();
  let baseUrl = (input.baseUrl ?? "").trim();
  if (provider === "openai" && baseUrl === "") {
    baseUrl = "https://api.openai.com/v1";
  }
  if (provider !== "openai" && provider !== "openai-compatible") {
    throw new Error("choose OpenAI or OpenAI-compatible");
  }
  baseUrl = baseUrl.replace(/\/+$/, "");
  if (
    !baseUrl ||
    modelUtf8ByteLength(baseUrl) > 1024 ||
    baseUrl.includes("#")
  ) {
    throw new Error("enter a base URL without credentials, query or fragment");
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("enter a base URL without credentials, query or fragment");
  }
  if (
    parsed.username ||
    parsed.password ||
    !parsed.hostname ||
    parsed.search ||
    baseUrl.includes("?")
  ) {
    throw new Error("enter a base URL without credentials, query or fragment");
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
  ) {
    throw new Error("model URL requires HTTPS or local loopback HTTP");
  }
  if (!model || modelUtf8ByteLength(model) > 256 || /[\r\n\0]/.test(model)) {
    throw new Error("enter a model ID");
  }
  const supportsVision = normalizeSupportsVision(input.supportsVision);
  const apiKey = (input.apiKey ?? "").trim();
  const clearKey = Boolean(input.clearKey);
  return {
    provider,
    baseUrl,
    model,
    ...(supportsVision !== undefined ? { supportsVision } : {}),
    apiKey,
    clearKey,
  };
}

export function validateModelApiKey(raw: string): string {
  const key = (raw ?? "").trim();
  if (!key || key.length > 4096) {
    throw new Error("enter a valid API key");
  }
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if (code < 33 || code > 126) {
      throw new Error("enter a valid API key");
    }
  }
  return key;
}

export function normalizeModelStatus(status: ModelStatus): ModelStatus {
  const supportsVision = normalizeSupportsVision(status.supportsVision);
  const next: ModelStatus = {
    provider: status.provider,
    baseUrl: status.baseUrl,
    model: status.model,
    hasKey: Boolean(status.hasKey),
    state: status.state,
  };
  if (supportsVision !== undefined) {
    next.supportsVision = supportsVision;
  }
  return next;
}

export function createOperationId(prefix = "op"): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export const wailsWorkspaceClient: WorkspaceClient = {
  listEntities: async (kind) => (await ServiceApi.ListEntities(kind)) ?? [],
  resolveEntity: (id) => ServiceApi.ResolveEntity(id),
  saveEntity: (draft) => ServiceApi.SaveEntity(draft),
  mergeEntities: (source, target) => ServiceApi.MergeEntities(source, target),

  listExchanges: async (personId) =>
    (await ServiceApi.ListExchanges(personId)) ?? [],
  getExchange: (id) => ServiceApi.GetExchange(id),
  saveExchange: (draft) => ServiceApi.SaveExchange(draft),
  recordConversationMessage: (msg) => ServiceApi.RecordConversationMessage(msg),
  getEvidence: (id) => ServiceApi.GetEvidence(id),

  claimTimeline: async (query) => (await ServiceApi.ClaimTimeline(query)) ?? [],
  saveClaim: (draft) => ServiceApi.SaveClaim(draft),

  listCommitments: async (query) =>
    (await ServiceApi.ListCommitments(query)) ?? [],
  getCommitment: (id) => ServiceApi.GetCommitment(id),
  saveCommitment: (draft) => ServiceApi.SaveCommitment(draft),

  listDocuments: async () => (await ServiceApi.ListDocuments()) ?? [],
  getDocument: (id, revision) => ServiceApi.GetDocument(id, revision),
  saveDocument: (draft) => ServiceApi.SaveDocument(draft),
  documentHistory: async (id) => (await ServiceApi.DocumentHistory(id)) ?? [],
  importMarkdown: (file) => ServiceApi.ImportMarkdown(file),
  exportMarkdown: (id, revision) => ServiceApi.ExportMarkdown(id, revision),

  linkObjects: (link) => ServiceApi.LinkObjects(link),
  listLinks: async (kind, id) => (await ServiceApi.ListLinks(kind, id)) ?? [],
  search: async (query) => (await ServiceApi.Search(query)) ?? [],
  deleteObject: (ref) => ServiceApi.DeleteObject(ref),
  rebuildSearch: () => ServiceApi.RebuildSearch(),

  syncContext: (page) => AgentApi.SyncContext(page),
  getContext: () => AgentApi.GetContext(),
  generate: (generation, kind) => AgentApi.Generate(generation, kind),
  listActiveProposals: async () => (await AgentApi.ListActiveProposals()) ?? [],
  decide: (decision) => AgentApi.Decide(decision),
  chat: async (request) => {
    const ans = await AgentApi.Chat(request);
    return {
      ...ans,
      evidence: {
        mode: ans.evidence?.mode ?? "keyword",
        citations: ans.evidence?.citations ?? [],
        objects: ans.evidence?.objects ?? [],
      },
      batch: ans.batch
        ? {
            ...ans.batch,
            items: ans.batch.items ?? [],
            skipped: ans.batch.skipped ?? [],
          }
        : null,
    };
  },
  cancelChat: (task) => AgentApi.CancelChat(task),
  agentEvidence: async (query) => {
    const ev = await ServiceApi.AgentEvidence(query);
    return {
      mode: ev?.mode ?? "keyword",
      citations: ev?.citations ?? [],
      objects: ev?.objects ?? [],
    };
  },

  archive: (file) => ServiceApi.Archive(file),
  archiveBatch: async (files) => (await ServiceApi.ArchiveBatch(files)) ?? [],
  listChunks: async (doc, offset) => (await ServiceApi.ListChunks(doc, offset)) ?? [],
  embed: async (req) => {
    const res = await AgentApi.Embed(req);
    return { ...res, hits: res?.hits ?? [] };
  },
  window: async (id) => {
    const w = await ServiceApi.Window(id);
    return {
      ...w,
      history: w?.history ?? [],
      facts: w?.facts ?? [],
    };
  },
  source: (id) => ServiceApi.Source(id),
  listBatches: async (state, offset) =>
    ((await ServiceApi.ListBatches(state, offset)) ?? []).map((b) => ({
      ...b,
      items: b.items ?? [],
      skipped: b.skipped ?? [],
    })),
  showBatch: async (id) => {
    const b = await ServiceApi.ShowBatch(id);
    return { ...b, items: b.items ?? [], skipped: b.skipped ?? [] };
  },
  stage: async (action, q) => {
    const b = await ServiceApi.Stage(action, q);
    return { ...b, items: b.items ?? [], skipped: b.skipped ?? [] };
  },
  editBatch: async (q) => {
    const b = await ServiceApi.EditBatch(q);
    return { ...b, items: b.items ?? [], skipped: b.skipped ?? [] };
  },
  reviewBatch: async (q) => {
    const b = await ServiceApi.ReviewBatch(q);
    return { ...b, items: b.items ?? [], skipped: b.skipped ?? [] };
  },
  listFolders: async () => (await ServiceApi.ListFolders()) ?? [],
  folder: (id, parent, name, rev) => ServiceApi.Folder(id, parent, name, rev),
  listEntries: async (folder) => (await ServiceApi.ListEntries(folder)) ?? [],
  moveEntry: (id, folder, alias, rev) => ServiceApi.MoveEntry(id, folder, alias, rev),
  listTypes: async () => (await ServiceApi.ListTypes()) ?? [],
  listRecords: async (filter) => (await ServiceApi.ListRecords(filter)) ?? [],
  recordHistory: async (id) => (await ServiceApi.RecordHistory(id)) ?? [],
  suggestType: async (name) => (await ServiceApi.SuggestType(name)) ?? [],

  getModelConfig: async () =>
    normalizeModelStatus(await AgentApi.GetModelConfig()),
  setModelConfig: async (input) =>
    normalizeModelStatus(
      await AgentApi.SetModelConfig(normalizeModelSettings(input)),
    ),
  testModelConfig: async (input) => {
    if (input.clearKey) {
      throw new Error("enter an API key to test the connection");
    }
    return AgentApi.TestModelConfig(normalizeModelSettings(input));
  },

  listWorkItems: async () => (await CoDesk.ListWorkItems()) ?? [],
  getWorkItem: (id) => CoDesk.GetWorkItem(id),
  saveWorkItem: (draft) => CoDesk.SaveWorkItem(draft),
  listConnectors: async () =>
    ((await CoDesk.ListConnectors()) ?? []).map((item) => ({
      ...item,
      capabilities: item.capabilities ?? [],
    })),
  getConnectorConfig: (providerId) => CoDesk.GetConnectorConfig(providerId),
  saveConnectorConfig: (providerId, config) =>
    CoDesk.SaveConnectorConfig(providerId, config),
  checkConnector: (providerId, config) =>
    CoDesk.CheckConnector(providerId, config),
  prepareExternalDispatch: (providerId, dispatch) =>
    CoDesk.PrepareExternalDispatch(providerId, dispatch),
  confirmExternalDispatch: (providerId, operationId, confirmed) =>
    CoDesk.ConfirmExternalDispatch(providerId, operationId, confirmed),
  getExternalExecution: (providerId, workItemId) =>
    CoDesk.GetExternalExecution(providerId, workItemId),
  syncExternalExecution: (providerId, workItemId) =>
    CoDesk.SyncExternalExecution(providerId, workItemId),
};
