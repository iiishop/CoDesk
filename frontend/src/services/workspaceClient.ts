import type { ChatFlowClient } from "./chatFlow";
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
  BatchSummary,
  ChatAnswer,
  ChatHistory,
  ChatMessage as PersistedChatMessage,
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
  OrganizationRelation, OrganizationRelationDraft,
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
  flow?: ChatFlowClient;
  insights: {
    [K in "GetInsightRule" | "SaveInsightRule" | "InsightBoard" | "OpenInsightSource"]:
      (...args: Parameters<(typeof AgentApi)[K]>) => Promise<Awaited<ReturnType<(typeof AgentApi)[K]>>>;
  };
  disclosure: {
    [K in "AccessCatalog" | "PreviewAccess" | "ConfirmAccess" | "SuggestScope"
      | "SuggestScopeFrom" | "GenerateBriefReport" | "GenerateReport" | "ViewReport" | "ExportReport"]:
      (...args: Parameters<(typeof AgentApi)[K]>) =>
        Promise<Awaited<ReturnType<(typeof AgentApi)[K]>>>;
  };
  recordAssignment(...args: Parameters<typeof AgentApi.RecordAssignment>): Promise<Ref>;
  suggestAssignment(...args: Parameters<typeof AgentApi.SuggestAssignment>): Promise<Batch>;
  assignmentDetails(): Promise<import("../../bindings/github.com/iiishop/CoDesk/internal/workspace/models").AssignmentDetail[]>;
  checkAssignment(...args: Parameters<typeof ServiceApi.CheckAssignment>): Promise<void>;
  proposeChange(...args: Parameters<typeof ServiceApi.ProposeChange>): Promise<Batch>;
  recheckAssignment(...args: Parameters<typeof ServiceApi.RecheckAssignment>): Promise<Batch>;
  queryAssignments(...args: Parameters<typeof ServiceApi.QueryAssignments>): ReturnType<WorkspaceClient["assignmentDetails"]>;
  editAssignment(...args: Parameters<typeof ServiceApi.EditAssignment>): Promise<Batch>;
  // Entities & aliases
  queryEntities(kind: string, query: string): Promise<Entity[]>;
  listEntities(kind: string): Promise<Entity[]>;
  resolveEntity(id: string): Promise<Entity>;
  saveEntity(draft: EntityDraft): Promise<Entity>;
  listOrganizationRelations(id: string): Promise<OrganizationRelation[]>;
  organizationRelationHistory(id: string): Promise<OrganizationRelation[]>;
  saveOrganizationRelation(draft: OrganizationRelationDraft): Promise<OrganizationRelation>;
  endOrganizationRelation(id: string, revision: number): Promise<OrganizationRelation>;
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
  chatSessions(...args: Parameters<typeof AgentApi.ChatSessions>): Promise<Awaited<ReturnType<typeof AgentApi.ChatSessions>>>;
  switchChatSession(...args: Parameters<typeof AgentApi.SwitchChatSession>): Promise<Awaited<ReturnType<typeof AgentApi.SwitchChatSession>>>;
  setChatMemory(...args: Parameters<typeof AgentApi.SetChatMemory>): Promise<Awaited<ReturnType<typeof AgentApi.SetChatMemory>>>;
  searchChat(...args: Parameters<typeof AgentApi.SearchChat>): Promise<Awaited<ReturnType<typeof AgentApi.SearchChat>>>;
  openChatHit(...args: Parameters<typeof AgentApi.OpenChatHit>): Promise<Awaited<ReturnType<typeof AgentApi.OpenChatHit>>>;
  prepareChatInput(...args: Parameters<typeof AgentApi.PrepareChatInput>): Promise<Awaited<ReturnType<typeof AgentApi.PrepareChatInput>>>;
  describeChatInput(...args: Parameters<typeof AgentApi.DescribeChatInput>): Promise<Awaited<ReturnType<typeof AgentApi.DescribeChatInput>>>;
  readChatLink(...args: Parameters<typeof AgentApi.ReadChatLink>): Promise<Awaited<ReturnType<typeof AgentApi.ReadChatLink>>>;
  archiveChatInput(...args: Parameters<typeof AgentApi.ArchiveChatInput>): Promise<Awaited<ReturnType<typeof AgentApi.ArchiveChatInput>>>;
  discardChatInput(...args: Parameters<typeof AgentApi.DiscardChatInput>): Promise<Awaited<ReturnType<typeof AgentApi.DiscardChatInput>>>;
  planChat(request: ChatRequest): Promise<Awaited<ReturnType<typeof AgentApi.PlanChat>>>;
  chatReviewStatus(task: string): Promise<Awaited<ReturnType<typeof AgentApi.ChatReviewStatus>>>;
  previewChat(request: ChatRequest): Promise<string>;
  chatStatus(task: string): Promise<string>;
  chat(request: ChatRequest): Promise<ChatAnswer>;
  cancelChat(task: string): Promise<boolean>;
  getChatHistory(): Promise<ChatHistory>;
  appendChatMessage(sessionId: string, message: PersistedChatMessage): Promise<void>;
  clearChatHistory(sessionId: string): Promise<string>;
  agentEvidence(query: string): Promise<AgentEvidence>;

  // v0.1.2 Archive, chunks, embeddings, batches, folders & open knowledge
  readDocumentImage(path: string): Promise<string>;
  archive(file: ImportFile): Promise<Receipt>;
  archiveBatch(files: ImportFile[]): Promise<FileOutcome[]>;
  listChunks(doc: string, offset: number): Promise<Citation[]>;
  embed(req: EmbedRequest): Promise<Retrieval>;
  window(id: string): Promise<EvidenceWindow>;
  source(id: string): Promise<Citation>;
  listBatches(state: string, offset: number): Promise<BatchSummary[]>;
  batchesByTask(task: string): Promise<BatchSummary[]>;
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

export interface ClassifiedAgentError {
  message: string;
  showSettings: boolean;
  needsReconcile: boolean;
  isCancelled: boolean;
}

export function classifyAgentError(err: unknown): ClassifiedAgentError {
  const raw = errorMessage(err).trim();
  const lower = raw.toLowerCase();
  if (lower.includes("invalid_proposal") || lower.includes("clarification_required")) {
    return {
      message: lower.includes("invalid_proposal")
        ? "建议格式有误，请修改原话或重试整理。"
        : "请补充本人身份、所属组织或具体日期后再发送。",
      showSettings: false, needsReconcile: false, isCancelled: false,
    };
  }
  if (lower.includes("restricted")) {
    return {
      message: "授权不可用或已过期，请在知悉范围中核对授权后重新预览。",
      showSettings: false,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("invalid_reference:")) return { message: "引用已失效。请移除后重新选择。", showSettings: false, needsReconcile: false, isCancelled: false };

  if (/cancel|abort/i.test(raw)) {
    return {
      message: "已停止本次回答",
      showSettings: false,
      needsReconcile: false,
      isCancelled: true,
    };
  }
  if (lower.includes("capability_denied")) {
    return {
      message: "当前操作超出 Agent 授权能力范围，已被本地安全策略拦截。",
      showSettings: false,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  const httpMatch = raw.match(/model_http_error:\s*HTTP\s*(\d{3})/i);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    if (code === 401 || code === 403) {
      return {
        message: `模型接口鉴权失败（HTTP ${code}），请检查 API Key 或权限配置。`,
        showSettings: true,
        needsReconcile: false,
        isCancelled: false,
      };
    }
    if (code === 404) {
      return {
        message: "模型接口地址或模型 ID 不存在（HTTP 404），请检查 Base URL 与模型名称。",
        showSettings: true,
        needsReconcile: false,
        isCancelled: false,
      };
    }
    if (code === 429) {
      return {
        message: "模型服务请求过于频繁或额度受限（HTTP 429），请稍后重试。",
        showSettings: false,
        needsReconcile: false,
        isCancelled: false,
      };
    }
    if (code >= 500) {
      return {
        message: `模型服务端暂时异常（HTTP ${code}），请稍后重试。`,
        showSettings: false,
        needsReconcile: false,
        isCancelled: false,
      };
    }
    return {
      message: `模型接口拒绝了本次请求（HTTP ${code}），请检查模型配置或稍后重试。`,
      showSettings: true,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("model_output_limit")) {
    return {
      message: "模型单次输出超出安全上限，已中止展示，请缩小问题范围后重试。",
      showSettings: false,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("sse_parse_error")) {
    return {
      message: "模型流式响应格式异常，无法完整解析，请重试或检查模型兼容接口配置。",
      showSettings: true,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("evidence_budget_exceeded")) {
    return {
      message: "已达到单次检索上限，以上结论基于已查到的部分资料。",
      showSettings: false,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("budget_exceeded")) {
    return {
      message: "已达到单次模型调用预算上限，请缩小问题范围后重试。",
      showSettings: false,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("stale_revision") || lower.includes("revision_conflict")) {
    return {
      message: "来源或记录已发生变更，请重新预览并核对。",
      showSettings: false,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("model_response_blocked")) {
    return {
      message: "模型返回内容触发本地敏感信息保护拦截，已中止展示。",
      showSettings: false,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("model_delivery_unknown")) {
    return {
      message: "模型请求传输结果未知，请先核查再确认是否重试。",
      showSettings: false,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("model_config_error")) {
    return {
      message: "模型配置不完整或无效，请先检查模型设置。",
      showSettings: true,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (lower.includes("invalid_model_request")) {
    return {
      message: "模型请求参数无效，请检查模型设置或调整问题后重试。",
      showSettings: true,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  if (/timeout|deadline/i.test(raw)) {
    return {
      message: "模型请求超时，请检查网络连接或稍后重试。",
      showSettings: true,
      needsReconcile: false,
      isCancelled: false,
    };
  }
  return {
    message: "请求结果未知，请核查批次后再重试。",
    showSettings: false,
    needsReconcile: true,
    isCancelled: false,
  };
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

export function normalizeBatch(b: Batch): Batch {
  return {
    ...b,
    items: b.items ?? [],
    skipped: b.skipped ?? [],
    citations: b.citations ?? {},
    restores: b.restores ?? {},
    resolutions: b.resolutions ?? {},
    latest: b.latest ?? {},
  };
}

export function createOperationId(prefix = "op"): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export const wailsWorkspaceClient: WorkspaceClient = {
  flow: AgentApi,
  insights: AgentApi,
  disclosure: AgentApi,
  recordAssignment: AgentApi.RecordAssignment,
  suggestAssignment: async q => normalizeBatch(await AgentApi.SuggestAssignment(q)),
  assignmentDetails: async () => (await ServiceApi.AssignmentDetails()) ?? [],
  checkAssignment: ServiceApi.CheckAssignment,
  proposeChange: async (...args) => normalizeBatch(await ServiceApi.ProposeChange(...args)),
  recheckAssignment: async (...args) => normalizeBatch(await ServiceApi.RecheckAssignment(...args)),
  queryAssignments: async (...args) => (await ServiceApi.QueryAssignments(...args)) ?? [],
  editAssignment: async q => normalizeBatch(await ServiceApi.EditAssignment(q)),
  queryEntities: async (kind, query) => (await ServiceApi.QueryEntities(kind, query)) ?? [],
  listEntities: async (kind) => (await ServiceApi.ListEntities(kind)) ?? [],
  resolveEntity: (id) => ServiceApi.ResolveEntity(id),
  saveEntity: (draft) => ServiceApi.SaveEntity(draft),
  listOrganizationRelations: async (id) => (await ServiceApi.ListOrganizationRelations(id)) ?? [],
  organizationRelationHistory: async (id) => (await ServiceApi.OrganizationRelationHistory(id)) ?? [],
  saveOrganizationRelation: (draft) => ServiceApi.SaveOrganizationRelation(draft),
  endOrganizationRelation: (id, revision) => ServiceApi.EndOrganizationRelation(id, revision),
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
  readDocumentImage: (path) => ServiceApi.ReadDocumentImage(path),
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
  chatSessions: AgentApi.ChatSessions,
  switchChatSession: AgentApi.SwitchChatSession,
  setChatMemory: AgentApi.SetChatMemory,
  searchChat: AgentApi.SearchChat,
  openChatHit: AgentApi.OpenChatHit,
  prepareChatInput: AgentApi.PrepareChatInput,
  describeChatInput: AgentApi.DescribeChatInput,
  readChatLink: AgentApi.ReadChatLink,
  archiveChatInput: AgentApi.ArchiveChatInput,
  discardChatInput: AgentApi.DiscardChatInput,
  planChat: AgentApi.PlanChat,
  chatReviewStatus: AgentApi.ChatReviewStatus,
  previewChat: AgentApi.PreviewChat,
  chatStatus: AgentApi.ChatStatus,
  chat: async (request) => {
    const ans = await AgentApi.Chat(request);
    return {
      ...ans,
      evidence: {
        mode: ans.evidence?.mode ?? "keyword",
        citations: ans.evidence?.citations ?? [],
        objects: ans.evidence?.objects ?? [],
      },
      batch: ans.batch ? normalizeBatch(ans.batch) : null,
    };
  },
  cancelChat: (task) => AgentApi.CancelChat(task),
  getChatHistory: async () => {
    const history = await AgentApi.GetChatHistory();
    return {
      sessionId: history?.sessionId ?? "",
      messages: history?.messages ?? [],
    };
  },
  appendChatMessage: (sessionId, message) =>
    AgentApi.AppendChatMessage(sessionId, message),
  clearChatHistory: (sessionId) => AgentApi.ClearChatHistory(sessionId),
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
    (await ServiceApi.ListBatches(state, offset)) ?? [],
  batchesByTask: async (task) => (await ServiceApi.BatchesByTask(task)) ?? [],
  showBatch: async (id) => normalizeBatch(await ServiceApi.ShowBatch(id)),
  stage: async (action, q) => normalizeBatch(await ServiceApi.Stage(action, q)),
  editBatch: async (q) => normalizeBatch(await ServiceApi.EditBatch(q)),
  reviewBatch: async (q) => normalizeBatch(await ServiceApi.ReviewBatch(q)),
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
