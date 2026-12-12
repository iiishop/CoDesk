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
  AgentRun,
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
  Entity,
  EntityDraft,
  Evidence,
  ExchangeDraft,
  LinkDraft,
  MarkdownFile,
  ModelSettings,
  ModelStatus,
  ObjectLink,
  PageContext,
  Proposal,
  ProposalDecision,
  Ref,
  SearchHit,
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

  getModelConfig: () => AgentApi.GetModelConfig(),
  setModelConfig: (input) => AgentApi.SetModelConfig(input),
  testModelConfig: (input) => AgentApi.TestModelConfig(input),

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
