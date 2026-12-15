import { ChatFlowPanel, useChatStream, summary } from "./ChatFlowPanel";
import {nextLookup,verifyPlan,currentPermission,sameAudience} from "./chatLookup";
import {ChatSourcesUsed,usedSources,type Trace} from "./ChatSourcesUsed";
import {ChatSearch,type SearchPosition,type SearchKeys} from "./ChatSearch";
import {conceal} from "./useChatReferences";
import { ChatMemory, ChatTools } from "./ChatTools";
import { ChatReview, reviewFromAnswer, type ReviewState } from "./ChatReview";
import { ChatDrawing, type DrawingState } from "./ChatDrawing";
import { openLayer, modalLayer, dismissOnEscape } from "./overlay";
import { AssignmentQuery } from "../assignment/AssignmentQuery";
import { AccessEntry } from "../access/AccessEntry";
import type { CanvasClient } from "../services/canvasClient";
import { emptySources, invalidateLinks, manualSources, removeSource } from "./chatSources";
import { ChatConsent } from "./ChatConsent";
import { CaptureCard } from "./CaptureCard";
import { ChatCapture } from "./ChatCapture";
import {
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type {
  AgentRun,
  Batch,
  BatchSummary,
  ChatAnswer,
  ChatPlan,
  ChatRequest,
  ChatMessage as PersistedChatMessage,
  Citation,
  ContextSnapshot,
  Entity,
  ModelStatus,
  Proposal,
  ProposalContent,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { FrameSelectionItem } from "../canvas/SelectionComposer";
import {
  classifyAgentError,
  createOperationId,
  errorMessage,
  isRevisionConflictError,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";
import {
  labelClaimLayer,
  labelCommitmentStatus,
  labelPredicate,
} from "../views/organization/orgLabels";
import { CloseIcon, SearchIcon, SendIcon } from "./Icons";
import { scopeFor, useChatReferences } from "./useChatReferences";
import { ThinkingPixelPill } from "./ThinkingPixelPill";

export interface AgentTriggerRequest {
  kind: "extract" | "meeting_brief";
  label?: string;
  nonce: number;
}

interface CanvasFailure {
  error?: string;
  askUnavailable?: boolean;
}

function canvasFailure({ error, askUnavailable }: CanvasFailure) {
  if (askUnavailable && error) return { message: error, showSettings: false, canRetry: false };
  return { ...classifyAgentError(error ?? "画布提问失败"), canRetry: true };
}

export interface CanvasDockOutcome extends CanvasFailure {
  nonce: number;
  status: "ok" | "error" | "cancelled";
  scopeLabel?: string;
  summary?: string;
  retryQuestion?: string;
}

export interface CanvasDockBridge {
  canvasId: string;
  canvasTitle: string;
  revision?: number;
  selectionItems: FrameSelectionItem[];
  selectionNonce: number;
  includeMargin: boolean;
  includeOverview: boolean;
  submitting: boolean;
  offline: boolean;
  errorText: string | null;
  lastOutcome?: CanvasDockOutcome | null;
  onToggleMargin: () => void;
  onToggleOverview: () => void;
  onToggleCandidate: (frameId: string, elementKey: string) => void;
  onRemoveFrame: (frameId: string) => void;
  onClearSelection: () => void;
  onAbort: () => void;
  onOpenWidgetPrompt: (intentText: string) => void;
  onSubmitPrompt: (
    question: string,
    intent?: "annotate" | "widget",
  ) => Promise<CanvasFailure & {
    status: "ok" | "pending_confirm" | "cancelled" | "error";
    summary?: string;
  }>;
}

// Object identity is the session generation. Never reuse its queue for a new ID.
interface ChatSession {
  id: string;
  pending: PersistedChatMessage[];
  paused: boolean;
  draining: boolean;
}

function createChatSession(id = ""): ChatSession {
  return { id, pending: [], paused: false, draining: false };
}

interface QueuedCommand {
  id: string;
  text: string;
  kind: "extract" | "meeting_brief";
  generation?: number;
}

import { ChatAssignment } from "../assignment/ChatAssignment";

interface ChatMessage {
  id: string;
  sender: "user" | "assistant";
  text: string;
  task?: string;
  scopeLabel?: string;
  answer?: ChatAnswer;
  trace?: Trace[];
  hiddenTemporary?: boolean;
  audience?:string[];
  requestSources?: Pick<ChatRequest, "sources" | "excluded" | "manualOnly">;
  review?: ReviewState;
  drawing?: DrawingState;
  statusNote?: string;
  canRetry?: boolean;
  retryQuestion?: string;
  retryMode?: "global" | "canvas";
  retryCanvasId?: string;
  retrySelectionFingerprint?: string;
  retryIntent?: "annotate" | "widget";
  showSettings?: boolean;
  reconcileTaskId?: string;
  reconciledBatches?: BatchSummary[] | null;
}

function computeCanvasSelectionFingerprint(
  bridge: CanvasDockBridge | null | undefined,
): string {
  if (!bridge || bridge.selectionItems.length === 0) return "";
  const items = bridge.selectionItems.map((it) => ({
    frameId: it.frameId,
    frameKind: it.frameKind,
    frameLabel: it.frameLabel,
    selectedKeys: [...it.selectedKeys].sort(),
    crop: it.preview.crop ?? null,
    region: it.preview.region ?? null,
  }));
  return JSON.stringify({
    nonce: bridge.selectionNonce,
    includeMargin: bridge.includeMargin,
    includeOverview: bridge.includeOverview,
    items,
  });
}

// History is append-only. Each attempt has its own receipt, but only the
// latest outcome belongs beside the original question.
const turnId = (task: string) => task.split("_retry_")[0];
function latestOutcomes(messages: ChatMessage[]) {
  const latest = new Map<string, ChatMessage>();
  for (const m of messages) {
    if (m.sender === "assistant" && m.task?.startsWith("chat_"))
      latest.set(turnId(m.task), m);
  }
  return messages.filter(m => m.sender !== "assistant" || !m.task?.startsWith("chat_") ||
    latest.get(turnId(m.task)) === m);
}

function mapPersistedMessages(
  messages: PersistedChatMessage[] | null | undefined,
): ChatMessage[] {
  const outcomes = new Set((messages ?? []).filter(m => m.sender === "assistant" && m.task).map(m => turnId(m.task!)));
  return (messages ?? [])
    .filter((m) => m.sender === "user" || m.sender === "assistant")
    .map<ChatMessage>((m) => ({
      id: m.id,
      sender: m.sender === "user" ? "user" : "assistant",
      text: m.text ?? "",
      ...(m.task ? { task: m.task } : {}),
      ...(m.scopeLabel ? { scopeLabel: m.scopeLabel } : {}),
      ...(m.statusNote ? { statusNote: m.statusNote } : {}),
      ...(m.task?.startsWith("chat_") && m.sender === "assistant" && !m.text
        ? {reconcileTaskId:m.task} : {}),
    }))
    .flatMap(m => {
      if (m.sender !== "user" || !m.task?.startsWith("chat_") || outcomes.has(m.task)) return [m];
      return [m, {id:"pending-" + m.id, sender:"assistant" as const, text:"", task:m.task,
        statusNote:"本轮结果待核查。", reconcileTaskId:m.task}];
    });
}

function summarizeBatchCounts(batch: Batch): string {
  const items = batch.items ?? [];
  let mounts = 0;
  let creates = 0;
  let updates = 0;
  for (const it of items) {
    if (it.kind === "entry") mounts += 1;
    else if (it.current) updates += 1;
    else creates += 1;
  }
  const parts: string[] = [];
  if (mounts > 0) parts.push(`归档 ${mounts}`);
  if (creates > 0) parts.push(`新建 ${creates}`);
  if (updates > 0) parts.push(`更新 ${updates}`);
  return parts.length > 0 ? parts.join(" · ") : `${items.length} 项变更`;
}

function renderSafeChatText(
  text: string,
  citations: Citation[],
  onClickCitation: (citation: Citation) => void,
): ReactNode {
  const byId = new Map<string, { idx: number; citation: Citation }>();
  citations.forEach((c, i) => byId.set(c.chunkId, { idx: i + 1, citation: c }));
  const lines = text.split("\n");
  return lines.map((line, lineIdx) => {
    const tokens: ReactNode[] = [];
    const re = /\[([A-Za-z0-9_.:-]+)\]/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) {
        tokens.push(line.slice(last, m.index));
      }
      const hit = byId.get(m[1]);
      if (hit) {
        tokens.push(
          <button
            key={`cite-${lineIdx}-${m.index}`}
            type="button"
            className="cd-dock-cite-pill cd-tabular"
            title={`定位原文：${hit.citation.section || hit.citation.doc}`}
            onClick={() => onClickCitation(hit.citation)}
          >
            [{hit.idx}]
          </button>,
        );
      } else {
        tokens.push(m[0]);
      }
      last = m.index + m[0].length;
    }
    if (last < line.length) tokens.push(line.slice(last));
    return (
      <p key={`line-${lineIdx}`} className="cd-dock-chat-para">
        {tokens.length > 0 ? tokens : "\u00A0"}
      </p>
    );
  });
}

interface PersonalAgentDockProps {
  canvasClient?: CanvasClient;
  refreshTick?: number;
  workspace: WorkspaceClient;
  status: Status;
  modelStatus: ModelStatus | null;
  contextSnapshot: ContextSnapshot | null;
  entities: Entity[];
  externalTrigger?: AgentTriggerRequest | null;
  canvasBridge?: CanvasDockBridge | null;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onLocateSource: (
    sourceKind: string,
    sourceId: string,
    startByte?: number,
    endByte?: number,
    revision?: number,
  ) => void;
  onMutated: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

const ENTITY_LINK_RE = /\[([^\]]+)\]\(codesk:\/\/entity\/([A-Za-z0-9_-]+)\)/g;

/** P0-4: Parse briefing sections & strip redundant top H1 if it duplicates sheet title */
function parseBriefing(
  markdown: string,
  sheetTitle: string,
): { overview: string; sections: { title: string; body: string }[] } {
  const lines = markdown.split("\n");
  const rawSections: { level: number; title: string; body: string }[] = [];
  let currentLevel = 0;
  let currentTitle = "";
  let buf: string[] = [];

  for (const line of lines) {
    const h = line.match(/^(#{1,3})\s+(.+)$/);
    if (h) {
      if (buf.join("\n").trim() || currentTitle) {
        rawSections.push({
          level: currentLevel,
          title: currentTitle,
          body: buf.join("\n").trim(),
        });
      }
      currentLevel = h[1].length;
      currentTitle = h[2].trim();
      buf = [];
    } else {
      buf.push(line);
    }
  }
  if (buf.join("\n").trim() || currentTitle) {
    rawSections.push({
      level: currentLevel,
      title: currentTitle,
      body: buf.join("\n").trim(),
    });
  }

  let overview = "";
  const sections: { title: string; body: string }[] = [];
  const normSheet = sheetTitle.trim();

  for (let i = 0; i < rawSections.length; i++) {
    const sec = rawSections[i];
    if (
      i === 0 &&
      (sec.level === 0 ||
        (sec.level === 1 && (!normSheet || sec.title === normSheet)))
    ) {
      overview = sec.body;
      continue;
    }
    if (sec.body) {
      sections.push({ title: sec.title || "简报要点", body: sec.body });
    }
  }

  if (sections.length === 0 && !overview && markdown.trim()) {
    sections.push({ title: "会前准备简报", body: markdown.trim() });
  }
  return { overview, sections };
}

/** P0-4: Render inline text with clickable codesk://entity/<id> chips */
function renderInlineWithChips(
  text: string,
  entityMap: Map<string, Entity>,
  onOpenEntity: (id: string) => void,
): ReactNode {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  ENTITY_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = ENTITY_LINK_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const label = match[1];
    const entityId = match[2];
    const resolvedName = entityMap.get(entityId)?.name ?? label;
    parts.push(
      <button
        key={`chip-${key++}`}
        type="button"
        className="cd-cm-entity-chip"
        onClick={() => onOpenEntity(entityId)}
      >
        @{resolvedName}
      </button>,
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts.length > 0 ? parts : text;
}

/** P0-4: Render briefing body lines as clean lists and paragraphs without raw markdown tokens */
function renderBriefingBody(
  body: string,
  entityMap: Map<string, Entity>,
  onOpenEntity: (id: string) => void,
): ReactNode {
  const lines = body
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const blocks: ReactNode[] = [];
  let bulletItems: string[] = [];
  let orderedItems: string[] = [];
  let key = 0;

  const flushLists = () => {
    if (bulletItems.length > 0) {
      blocks.push(
        <ul key={`ul-${key++}`} className="cd-brief-list">
          {bulletItems.map((item, idx) => (
            <li key={idx}>
              {renderInlineWithChips(item, entityMap, onOpenEntity)}
            </li>
          ))}
        </ul>,
      );
      bulletItems = [];
    }
    if (orderedItems.length > 0) {
      blocks.push(
        <ol key={`ol-${key++}`} className="cd-brief-list">
          {orderedItems.map((item, idx) => (
            <li key={idx}>
              {renderInlineWithChips(item, entityMap, onOpenEntity)}
            </li>
          ))}
        </ol>,
      );
      orderedItems = [];
    }
  };

  for (const line of lines) {
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      if (orderedItems.length > 0) flushLists();
      bulletItems.push(bullet[1]);
      continue;
    }
    const ordered = line.match(/^\d+\.\s+(.+)$/);
    if (ordered) {
      if (bulletItems.length > 0) flushLists();
      orderedItems.push(ordered[1]);
      continue;
    }
    flushLists();
    blocks.push(
      <p
        key={`p-${key++}`}
        style={{
          margin: "6px 0 0",
          fontSize: 13.5,
          lineHeight: 1.6,
          color: "var(--cd-text-secondary)",
        }}
      >
        {renderInlineWithChips(line, entityMap, onOpenEntity)}
      </p>,
    );
  }
  flushLists();
  return blocks;
}

export function PersonalAgentDock({
  canvasClient,
  refreshTick,
  workspace,
  status,
  modelStatus,
  contextSnapshot,
  entities,
  externalTrigger,
  canvasBridge,
  onNavigate,
  onLocateSource,
  onMutated,
  onToast,
}: PersonalAgentDockProps) {
  const [mode, setMode] = useState<"agent" | "search">("agent");
  const [draft, setDraft] = useState("");
  const unavailableQuestion = useRef<string | undefined>(undefined);
  const [canvasText, setCanvasText] = useState("");
  const [wholeCanvas, setWholeCanvas] = useState("");
  const hasCanvasSelection = Boolean(canvasBridge?.selectionItems.length);
  const hasCanvasContext = Boolean(canvasBridge?.canvasId);
  const canvasAction = hasCanvasSelection || Boolean(wholeCanvas && canvasBridge?.canvasId === wholeCanvas);
  const inputText = canvasAction ? canvasText : draft;
  const setInputText = canvasAction ? setCanvasText : setDraft;
  const [searchQuery, setSearchQuery] = useState("");
  const searchKeys=useRef<SearchKeys>(null);
  const [position,setPosition]=useState<SearchPosition>();
  const [returnSearch,setReturnSearch]=useState<SearchPosition>();
  const resumeSearch=useCallback((saved:SearchPosition)=>{
    setPosition(saved);
    setSearchQuery(saved.query);
    setReturnSearch(undefined);
    setMode("search");
    setChatSheetOpen(false);
  },[]);
  useEffect(()=>{
    if(!returnSearch)return;
    const back=()=>{if(window.location.hash===returnSearch.origin)resumeSearch(returnSearch)};
    window.addEventListener("hashchange",back);
    return ()=>window.removeEventListener("hashchange",back);
  },[returnSearch,resumeSearch]);

  const [thinking, setThinking] = useState(false);
  const [thinkingLabel, setThinkingLabel] = useState("");
  const [queue, setQueue] = useState<QueuedCommand[]>([]);

  const [activeRun, setActiveRun] = useState<AgentRun | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [editedMap, setEditedMap] = useState<Record<string, ProposalContent>>(
    {},
  );
  const [conflictMap, setConflictMap] = useState<Record<string, string>>({});
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [expandedBriefSec, setExpandedBriefSec] = useState<
    Record<number, boolean>
  >({});
  const [offlineGuideOpen, setOfflineGuideOpen] = useState(false);
  const [networkError, setNetworkError] = useState("");
  const [retryId, setRetryId] = useState("");
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatSheetOpen, setChatSheetOpen] = useState(false);
  const chatBody = useRef<HTMLDivElement>(null);
  const [expandedCiteMsgIds, setExpandedCiteMsgIds] = useState<Record<string, boolean>>({});
  const [staleChunkIds, setStaleChunkIds] = useState<Record<string, boolean>>({});
  const [retryRoot, setRetryRoot] = useState("");
  const [retryWarning, setRetryWarning] = useState("");
  const [audience,setAudience]=useState<string[]>([]);
  const [lookup, setLookup] = useState<{task:string; question:string; message:string}>();
  const [lookupDraft,setLookupDraft] = useState(emptySources);
  const [pendingConsentQuestion, setPendingConsentQuestion] = useState<string>("");
  useEffect(() => {
    const body = chatBody.current;
    if (!body || body.closest(".cd-flow-panel")) return;
    body.scrollTop = body.scrollHeight;
    const frame = requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
    return () => cancelAnimationFrame(frame);
  }, [chatMessages, chatSheetOpen, mode, thinking]);
  useEffect(() => {
    function locate(event: Event) {
      const id = (event as CustomEvent<string>).detail;
      if (pendingConsentQuestion || !chatMessages.some(m => m.id === id && m.task?.startsWith("assignment_"))) return;
      event.preventDefault();
      setMode("agent");
      setChatSheetOpen(true);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const row = document.getElementById("assignment-" + id);
        row?.focus({ preventScroll: true });
        row?.scrollIntoView({ block: "nearest" });
      }));
    }
    window.addEventListener("codesk:locate-assignment", locate);
    return () => window.removeEventListener("codesk:locate-assignment", locate);
  }, [chatMessages, pendingConsentQuestion]);
  const [reconcilingMsgId, setReconcilingMsgId] = useState<string | null>(null);
  const [clearingChat, setClearingChat] = useState(false);
  const [historySyncError, setHistorySyncError] = useState("");
  const [retryingHistorySync, setRetryingHistorySync] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const references = useChatReferences(workspace, inputRef, inputText, setInputText,
    mode === "agent" && !canvasAction, thinking || !!reconcilingMsgId);
  const { chosen, setChosen, sourceDraft, setSourceDraft } = references;
  const abortFlagRef = useRef(false);
  const activeTaskRef = useRef<{
    taskId: string;
    owner: ChatSession;
    question: string;
    restoreDraft: () => void;
    lookupOf?: string;
    requestSources: ChatMessage["requestSources"];
  } | null>(null);
  const pendingCanvasRef = useRef<{owner:ChatSession; intent:"annotate"|"widget"} | null>(null);
  const [canvasConsent,setCanvasConsent] = useState<{question:string; intent:"annotate"|"widget"; fingerprint:string; id:string; revision?:number}>();
  function previewCanvas(question:string, intent:"annotate"|"widget"="annotate") {
    if (audience.length) {
      setNetworkError("专用画布提问只支持私人处理。请用普通对话核对共同版受众。");
      return;
    }
    if(!canvasBridge || !nodeReady || !hasModelKey || canvasBridge.offline) {
      setOfflineGuideOpen(true);
      return;
    }
    setCanvasConsent({question,intent,fingerprint:computeCanvasSelectionFingerprint(canvasBridge),
      id:canvasBridge.canvasId,revision:canvasBridge.revision});
  }
  const lastTriggerNonceRef = useRef<number>(0);
  const lastSelectionNonceRef = useRef<number>(0);
  const lastCanvasOutcomeNonceRef = useRef<number>(0);
  const [flowSession, setFlowSession] = useState("");
  const sessionRef = useRef(createChatSession());
  const savedDrafts = useRef(new Map<string, {draft:string; chosen:typeof chosen; sources:typeof sourceDraft}>());
  const hasFiles = !canvasAction && !!sourceDraft.files?.some(f=>f.selected!==false);
  const preparation = useRef(0);
  const historyLoadPromiseRef = useRef<Promise<void> | null>(null);
  const pendingOpRef = useRef<
    Record<string, { fingerprint: string; operationId: string }>
  >({});

  const [savingAssignment, setSavingAssignment] = useState("");
  const drainPersistQueue = useCallback(async (owner: ChatSession) => {
    if (owner.draining || owner.paused || !owner.id || owner !== sessionRef.current) return;
    owner.draining = true;
    try {
      while (owner === sessionRef.current && !owner.paused && owner.pending.length) {
        const head = owner.pending[0];
        try {
          await workspace.appendChatMessage(owner.id, head);
        } catch {
          if (owner !== sessionRef.current || owner.paused) return;
          if (owner.pending[0] !== head) continue;
          owner.paused = true;
          setHistorySyncError(
            "部分对话未能保存，后续记录已暂停写入以保持顺序，请重试同步。",
          );
          return;
        }
        if (owner !== sessionRef.current) return;
        if (owner.pending[0] === head) owner.pending.shift();
        if (head.task?.startsWith("assignment_")) setSavingAssignment("");
      }
      if (!owner.paused && owner === sessionRef.current) setHistorySyncError("");
    } finally {
      owner.draining = false;
    }
  }, [workspace]);

  const persistDisplayMessage = useCallback(
    (owner: ChatSession, msg: PersistedChatMessage) => {
      if (owner !== sessionRef.current) return;
      owner.pending.push(msg);
      void drainPersistQueue(owner);
    },
    [drainPersistQueue],
  );

  const reconcileHistory = useCallback(
    (owner: ChatSession, id: string, messages: PersistedChatMessage[] | null | undefined) => {
      if (owner !== sessionRef.current) return;
      if (!id) throw new Error("本地会话标识为空");
      setFlowSession(id);
      const restored = mapPersistedMessages(messages?.filter(m => !m.id.startsWith("flow_"))).filter(m => !m.id.startsWith("pending-") ||
        (activeTaskRef.current?.taskId !== m.task && !owner.pending.some(p => p.sender === "assistant" && p.task === m.task)));
      setSavingAssignment(current => restored.some(m => m.id === current) || owner.id !== id ? "" : current);
      if (owner.id && owner.id !== id) {
        sessionRef.current = createChatSession(id);
        pendingCanvasRef.current = null;
        setLookup(undefined);
        setLookupDraft(emptySources);
        setAudience([]);
        setCanvasConsent(undefined);
        owner.pending = [];
        if (activeTaskRef.current) {
          activeTaskRef.current = null;
          setThinking(false);
        }
        setQueue([]);
        setSearchQuery("");
        setReturnSearch(undefined);
        setPosition(undefined);
        setPendingConsentQuestion("");
        const saved = savedDrafts.current.get(id);
        savedDrafts.current.delete(id);
        setDraft(saved?.draft ?? "");
        setChosen(saved?.chosen ?? []);
        setSourceDraft(saved?.sources ?? emptySources);
        setRetryId("");
        setReconcilingMsgId(null);
        setHistorySyncError("");
        setChatMessages(latestOutcomes(restored));
        setChatSheetOpen(restored.length > 0);
        return;
      }

      // Startup can enqueue messages before the first ID is known. Bind only once.
      if (!owner.id) owner.id = id;
      const storedIds = new Set(restored.map((m) => m.id));
      owner.pending = owner.pending.filter((m) => !storedIds.has(m.id));
      setChatMessages((prev) => {
        // Keep live-only actions (cancel reconciliation, citations) on matching rows.
        const local = new Map(prev.map((m) => [m.id, m]));
        return latestOutcomes([
          ...restored.map((m) => local.get(m.id) ?? m),
          ...prev.filter((m) => !storedIds.has(m.id)),
        ]);
      });
      if (!owner.pending.length) {
        owner.paused = false;
        setHistorySyncError("");
      }
    },
    [],
  );

  const readHistory = useCallback(async (owner: ChatSession) => {
    const history = await workspace.getChatHistory();
    reconcileHistory(owner, history.sessionId, history.messages);
  }, [workspace, reconcileHistory]);

  useEffect(() => {
    const owner = sessionRef.current;
    let disposed = false;
    const load = workspace.getChatHistory().then((history) => {
      if (disposed) return;
      reconcileHistory(owner, history.sessionId, history.messages);
      void drainPersistQueue(owner);
    }).catch(() => {
      if (!disposed && owner === sessionRef.current) {
        setHistorySyncError("无法读取本地对话历史，请重试同步。");
      }
    });
    historyLoadPromiseRef.current = load;
    return () => { disposed = true; };
  }, [workspace, reconcileHistory, drainPersistQueue]);

  const handleRetryHistorySync = useCallback(async () => {
    if (retryingHistorySync || clearingChat) return;
    const owner = sessionRef.current;
    setRetryingHistorySync(true);
    owner.paused = true;
    try {
      // A failed clear may have committed even when we still have a cached ID.
      await readHistory(owner);
      if (owner !== sessionRef.current) return;
      owner.paused = false;
      await drainPersistQueue(owner);
    } catch {
      if (owner === sessionRef.current) {
        setHistorySyncError("无法读取本地对话历史，请重试同步。");
      }
    } finally {
      setRetryingHistorySync(false);
    }
  }, [clearingChat, drainPersistQueue, readHistory, retryingHistorySync]);

  async function switchSession(target:string) {
    const owner=sessionRef.current;
    await historyLoadPromiseRef.current;
    if (owner!==sessionRef.current || owner.draining || owner.paused || owner.pending.length ||
        activeTaskRef.current || !owner.id || pendingConsentQuestion || clearingChat) throw Error();
    preparation.current++;
    setClearingChat(true);
    savedDrafts.current.set(owner.id,{draft,chosen,sources:invalidateLinks(sourceDraft)});
    try {
      const id=await workspace.switchChatSession(owner.id,target);
      const history=await workspace.getChatHistory();
      if(history.sessionId!==id)throw Error();
      reconcileHistory(owner,id,history.messages);
    } catch {
      try { await readHistory(owner); }
      catch { owner.paused=true; setHistorySyncError("无法读取本地对话历史，请重试同步。"); }
      throw Error();
    } finally {setClearingChat(false)}
  }

  const handleClearChatHistory = useCallback(async () => {
    if (clearingChat || retryingHistorySync) return;
    preparation.current++;
    setClearingChat(true);
    const owner = sessionRef.current;
    const wasPaused = owner.paused;
    owner.paused = true;
    try {
      await historyLoadPromiseRef.current;
      if (!owner.id) await readHistory(owner);
      if (owner !== sessionRef.current) return;
      owner.paused = true;
      const next = await workspace.clearChatHistory(owner.id);
      savedDrafts.current.delete(owner.id);
      reconcileHistory(owner, next, []);
    } catch {
      try {
        await readHistory(owner);
        if (owner !== sessionRef.current) return;
        if (!wasPaused) {
          owner.paused = false;
          void drainPersistQueue(owner);
        }
        onToast?.({
          title: "清空对话未完成，已重新同步本地记录",
          tone: "warn",
        });
      } catch {
        setHistorySyncError("暂时无法确认对话是否已清空，请重试同步");
      }
    } finally {
      setClearingChat(false);
    }
  }, [clearingChat, retryingHistorySync, readHistory, workspace, reconcileHistory, drainPersistQueue, onToast]);

  useEffect(() => {
    unavailableQuestion.current = undefined;
    setWholeCanvas("");
    setCanvasText("");
  }, [canvasBridge?.canvasId, canvasBridge?.selectionNonce]);

  // When canvas lasso selection updates, auto-attach and focus unified bottom input
  useEffect(() => {
    const nonce = canvasBridge?.selectionNonce ?? 0;
    if (!nonce || nonce === lastSelectionNonceRef.current) return;
    lastSelectionNonceRef.current = nonce;
    if ((canvasBridge?.selectionItems.length ?? 0) > 0) {
      setWholeCanvas("");
      setMode("agent");
      setOfflineGuideOpen(false);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [canvasBridge?.selectionNonce, canvasBridge?.selectionItems.length]);

  // Record async canvas outcomes (e.g. after CropConfirmModal confirm) in unified chat history
  useEffect(() => {
    const outcome = canvasBridge?.lastOutcome;
    if (!outcome || outcome.nonce === lastCanvasOutcomeNonceRef.current) return;
    lastCanvasOutcomeNonceRef.current = outcome.nonce;
    const pending = pendingCanvasRef.current;
    if (!pending) return;
    const owner = pending.owner;
    pendingCanvasRef.current = null;
    if (owner !== sessionRef.current) return;
    const msgId = createOperationId("a");
    if (outcome.status === "ok" && outcome.summary) {
      setCanvasText("");
      const nextMsg: ChatMessage = {
        id: msgId,
        sender: "assistant",
        text: outcome.summary,
        scopeLabel: outcome.scopeLabel ?? "参考：画布选区",
      };
      setChatMessages((prev) => [...prev, nextMsg]);
      persistDisplayMessage(owner, {
        id: msgId,
        sender: "assistant",
        text: nextMsg.text,
        scopeLabel: nextMsg.scopeLabel,
      });
    } else if (outcome.status === "error" && outcome.error) {
      if (outcome.askUnavailable) unavailableQuestion.current = outcome.retryQuestion;
      const classified = canvasFailure(outcome);
      const nextMsg: ChatMessage = {
        id: msgId,
        sender: "assistant",
        text: "",
        scopeLabel: outcome.scopeLabel ?? "参考：画布选区",
        statusNote: classified.message,
        canRetry: classified.canRetry && Boolean(outcome.retryQuestion),
        retryQuestion: outcome.retryQuestion,
        retryMode: "canvas",
        retryCanvasId: canvasBridge?.canvasId,
        retrySelectionFingerprint: computeCanvasSelectionFingerprint(canvasBridge),
        retryIntent: pending.intent,
        showSettings: classified.showSettings,
      };
      setChatMessages((prev) => [...prev, nextMsg]);
      persistDisplayMessage(owner, {
        id: msgId,
        sender: "assistant",
        text: "",
        scopeLabel: nextMsg.scopeLabel,
        statusNote: nextMsg.statusNote,
      });
      setChatSheetOpen(true);
    }
  }, [canvasBridge?.canvasId, canvasBridge?.lastOutcome, persistDisplayMessage]);

  const nodeReady = status.node.state === "ready";
  const hasModelKey = Boolean(modelStatus?.hasKey);
  const isAgentReady =
    nodeReady && hasModelKey && modelStatus?.state === "ready";

  // Focus can precede the initial model configuration response.
  useLayoutEffect(() => {
    if (isAgentReady) setOfflineGuideOpen(false);
  }, [isAgentReady]);

  const entityMap = useMemo(() => {
    const m = new Map<string, Entity>();
    for (const e of entities) m.set(e.ref.id, e);
    return m;
  }, [entities]);

  const mentioning = Boolean(references.popup);
  const restoringDraft = useRef(false);
  const collapseChat = useCallback(() => {
    restoringDraft.current = true;
    setChatSheetOpen(false);
  }, []);

  function activateInput() {
    // While choosing a reference, caret clicks belong to the composer.
    // Opening the parent sheet here would put its veil above the choices.
    if (restoringDraft.current || mentioning) return;
    if (!isAgentReady && !inputText) {
      setOfflineGuideOpen(true);
    } else if (chatMessages.length > 0 && !flowLabel && !chatSheetOpen && !hasCanvasSelection) {
      setChatSheetOpen(true);
    }
  }

  // Global Cmd+K / Ctrl+K shortcut for instant #21 search morph
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || document.querySelector("dialog[open]")) return;
      if (inputRef.current?.closest("[inert]")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setMode("search");
        setOfflineGuideOpen(false);
        window.requestAnimationFrame(() => inputRef.current?.focus());
      } else if (e.key === "Escape") {
        if (e.defaultPrevented || document.querySelector(".capture-dialog[open]")) return;
        if (pendingConsentQuestion) { setPendingConsentQuestion(""); inputRef.current?.focus(); }
        else if (mode === "search") {
          setMode("agent");
          setSearchQuery("");
        } else if (offlineGuideOpen) {
          setOfflineGuideOpen(false);
        } else if (networkError) {
          setNetworkError("");
        } else if (chatSheetOpen) {
          collapseChat();
        } else if (proposals.length > 0) {
          setProposals([]);
          setActiveRun(null);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, offlineGuideOpen, chatSheetOpen, proposals.length, pendingConsentQuestion, networkError, collapseChat]);

  const scopeLabel = scopeFor(chosen);
  const currentConsentKey = JSON.stringify([
    modelStatus?.provider,
    modelStatus?.baseUrl,
    modelStatus?.model,
    modelStatus?.supportsVision,
  ]);
  useLayoutEffect(()=>{
    setSourceDraft(d=>{
      const next=invalidateLinks(d);
      return next.files?.some(f=>f.state==="reading")
        ? {...next,files:next.files.map(f=>f.state==="reading"?{...f,state:"invalid"}:f)} : next;
    });
  },[currentConsentKey]);
  const {stream, view: flow} = useChatStream(workspace, flowSession, currentConsentKey, onMutated);
  const flowLabel = flow && summary(flow);
  const hasConversation = !!flowLabel || chatMessages.length > 0;
  const flowSources = {...sourceDraft, checked: manualSources(chosen, sourceDraft.checked)};
  const plain = !!workspace.flow && !canvasAction && !hasFiles && !audience.length &&
    ((!chosen.length && !sourceDraft.checked.length && !sourceDraft.manualOnly) ||
      (!!flow?.snapshot?.seq && chosen.every(c => c.ref.kind !== "document")));
  const priorModel = useRef(currentConsentKey);
  useLayoutEffect(()=>{
    if(priorModel.current===currentConsentKey)return;
    priorModel.current=currentConsentKey;
    const task=activeTaskRef.current;
    if(task){
      activeTaskRef.current=null;
      setThinking(false);
      void workspace.cancelChat(task.taskId).catch(()=>{});
    }
    setChatMessages(rows=>rows.filter(m=>!m.trace));
  },[workspace,currentConsentKey]);
  const historyRows = useRef(chatMessages);
  useLayoutEffect(() => {
    historyRows.current = chatMessages;
  }, [chatMessages]);
  useLayoutEffect(() => {
    function invalidate() {
      preparation.current++;
      setPendingConsentQuestion("");
      setLookup(undefined);
      setCanvasConsent(undefined);
    }
    invalidate();
    function revoke(){
      invalidate();
      const task=activeTaskRef.current;
      if(task) {
        task.restoreDraft();
        activeTaskRef.current=null;
        setThinking(false);
        void workspace.cancelChat(task.taskId).catch(()=>{});
      }
      setChatMessages(rows=>rows.filter(row=>row.sender==="user"));
      setSourceDraft(invalidateLinks);
      for(const saved of savedDrafts.current.values())saved.chosen=saved.chosen.map(conceal);
      setReturnSearch(undefined);
      setPosition(undefined);
    }
    window.addEventListener("codesk:access-changed", revoke);
    return () => window.removeEventListener("codesk:access-changed", revoke);
  }, [draft, currentConsentKey, canvasAction, mode, hasModelKey, nodeReady,workspace]);

  const sourceKey = JSON.stringify([chosen.map(c=>c.ref), sourceDraft.checked, sourceDraft.excluded,
    sourceDraft.manualOnly, sourceDraft.files?.filter(f=>f.selected !== false).map(f=>f.key), audience]);
  const priorSource = useRef({stream, sourceKey});
  useLayoutEffect(() => {
    if (stream && stream === priorSource.current.stream && sourceKey !== priorSource.current.sourceKey &&
      (stream.view.preview || stream.view.checking || stream.view.running)) stream.edit();
    priorSource.current = {stream, sourceKey};
  }, [stream, sourceKey]);
  const editVersion = useRef(0);
  // React's synthetic beforeInput can miss text insertion without key events.
  // Native compositionstart also precedes the first candidate mutation.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || mode !== "agent") return;
    function editing() {
      if (!canvasAction) {
        stream?.edit();
        if (stream && activeTaskRef.current) {
          const previous = activeTaskRef.current;
          activeTaskRef.current = null;
          setThinking(false);
          void workspace.cancelChat(previous.taskId).catch(() => {});
        }
      }
      editVersion.current++;
      preparation.current++;
      setPendingConsentQuestion("");
      setLookup(undefined);
      setCanvasConsent(undefined);
    }
    input.addEventListener("paste", editing);
    input.addEventListener("compositionstart", editing);
    input.addEventListener("beforeinput", editing);
    input.addEventListener("input", editing);
    return () => {
      input.removeEventListener("paste", editing);
      input.removeEventListener("compositionstart", editing);
      input.removeEventListener("beforeinput", editing);
      input.removeEventListener("input", editing);
    };
  }, [mode, canvasAction, stream, workspace]);

  const handleReconcileTask = useCallback(
    async (msgId: string, taskId: string) => {
      const owner = sessionRef.current;
      setReconcilingMsgId(msgId);
      function update(patch: Partial<ChatMessage>) {
        if (owner === sessionRef.current)
          setChatMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, ...patch } : m)));
      }
      try {
        const [state, rows] = await Promise.all([
          workspace.chatStatus(taskId),
          workspace.batchesByTask(taskId),
        ]);
        if (owner !== sessionRef.current) return;
        if (rows.length) {
          const list = rows.filter((b) => b.task === taskId);
          if (!list.length) throw Error();
          for (const row of list) {
            const batch = await workspace.showBatch(row.batchId);
            if (batch.task !== taskId || batch.batchId !== row.batchId) throw Error();
          }
          update({
            statusNote: "已查到 " + list.length + " 个关联批次，请核对原提案。",
            canRetry: false,
            reconciledBatches: list,
            reconcileTaskId: undefined,
          });
          return;
        }
        if (state === "completed" || historyRows.current.some((m) => m.id === msgId && m.text)) {
          update({
            statusNote: "本轮已完成，请查看对话记录。",
            canRetry: false,
            reconcileTaskId: undefined,
            review: {task:taskId, pending:true},
          });
          return;
        }
        if (state === "running") {
          update({
            statusNote: "本轮仍在处理中，请稍后核查。",
            reconcileTaskId: taskId,
            canRetry: false,
          });
          return;
        }
        if (!["failed", "missing", "unknown"].includes(state)) throw Error();
        const warning =
          state === "unknown" ? "上次请求可能已发送，本地未提交。确认后将再次发送。" : "";
        const prior = historyRows.current.find(m=>m.id===msgId);
        update({ statusNote: warning || "未查到关联批次，可重新核对并授权。",
          canRetry: !prior?.review,
          reconcileTaskId: undefined,
        });
        return { warning };
      } catch {
        update({
          statusNote: "按任务核查批次失败，请重试核查。已阻止重发。",
          reconcileTaskId: taskId,
        });
      } finally {
        if (owner === sessionRef.current) setReconcilingMsgId(null);
      }
    },
    [workspace],
  );

  const handleCancelActive = useCallback(async () => {
    const task = activeTaskRef.current;
    if (!task) {
      abortFlagRef.current = true;
      setThinking(false);
      setQueue([]);
      return;
    }
    abortFlagRef.current = true;
    setQueue([]);
    const { taskId, owner } = task;
    let confirmedCancelled = false;
    try {
      confirmedCancelled = await workspace.cancelChat(taskId);
    } catch {
      confirmedCancelled = false;
    }
    if (sessionRef.current !== owner || activeTaskRef.current !== task) return;
    activeTaskRef.current = null;
    setThinking(false);
    task.restoreDraft();
    const cancelMsgId = createOperationId("msg");
    setRetryId(cancelMsgId);
    const cancelNote = confirmedCancelled
      ? "已停止本次回答"
      : "取消未确认（后台任务可能仍在运行），请先按任务核查批次状态后再重试";
    setChatMessages((prev) => [
      ...prev,
      {
        id: cancelMsgId,
        sender: "assistant",
        text: "",
        task: taskId,
        statusNote: cancelNote,
        canRetry: !task.lookupOf,
        retryQuestion: task.question,
        requestSources: task.requestSources,
        review: task.lookupOf ? {task:task.lookupOf, pending:true} : undefined,
        retryMode: "global",
        ...(confirmedCancelled ? {} : { reconcileTaskId: taskId }),
      },
    ]);
    persistDisplayMessage(owner, {
      id: cancelMsgId,
      sender: "assistant",
      text: "",
      task: taskId,
      statusNote: cancelNote,
    });
    setChatSheetOpen(true);
  }, [workspace, persistDisplayMessage]);

  async function prepareChat(question: string) {
    const trimmed = question.trim();
    if (
      (!trimmed && !hasFiles) ||
      activeTaskRef.current ||
      thinking ||
      reconcilingMsgId ||
      clearingChat ||
      pendingConsentQuestion
    )
      return;
    if (!nodeReady || !hasModelKey) {
      setOfflineGuideOpen(true);
      return;
    }
    setOfflineGuideOpen(false);
    const owner = sessionRef.current;
    setChatSheetOpen(true);
    const attempt = ++preparation.current;
    await historyLoadPromiseRef.current;
    if (attempt !== preparation.current) return;
    if (owner !== sessionRef.current || !owner.id || (owner.paused && !owner.pending.length))
      return;
    const user = hasFiles ? undefined : [...historyRows.current]
      .reverse()
      .find((m) => m.sender === "user" && m.task?.startsWith("chat_") && m.text === trimmed);
    const root = user?.task ?? "";
    const prior = [...historyRows.current]
      .reverse()
      .find((m) => m.sender === "assistant" && m.task && root && turnId(m.task) === root);
    let warning = "";
    if (prior?.task && (prior.answer?.batch || prior.reconciledBatches?.length)) {
      setChatMessages((prev) =>
        prev.map((m) =>
          m.id === prior.id ? { ...m, statusNote: "已有关联批次，请核对原提案。" } : m,
        ),
      );
      return;
    }
    // A completed answer is not an unresolved delivery. The same wording
    // can start a fresh turn for another audience and must reach the picker.
    if (prior?.task && !prior.text) {
      const result = await handleReconcileTask(prior.id, prior.task);
      if (!result || owner !== sessionRef.current || attempt !== preparation.current) return;
      warning = result.warning;
    }
    setRetryWarning(warning);
    setRetryRoot(prior && !prior.text ? root : "");
    // A file-only turn opens the panel with an empty model question.
    setPendingConsentQuestion(trimmed || " ");
  }

  const runGlobalChat = useCallback(
    async (request: ChatRequest,firstPlan:ChatPlan) => {
      let taskId=request.task;
      const trimmed=request.question;
      const recovery=!!request.lookupOf;
      const trace:Trace[]=[usedSources(firstPlan)];
      const owner = sessionRef.current;
      if (
        activeTaskRef.current ||
        thinking ||
        owner.id !== request.sessionId ||
        !sameAudience(request.audience,audience) ||
        (request.lookupOf ? request.lookupOf !== lookup?.task || trimmed !== lookup.question : trimmed !== draft.trim()) ||
        !nodeReady ||
        !hasModelKey ||
        clearingChat
      )
        return;
      setRetryId("");
      const userMsgId = createOperationId("u");
      const root = request.lookupOf ? turnId(request.lookupOf) : retryRoot;
      const selected = request.lookupOf ? lookupDraft.checked : manualSources(chosen,sourceDraft.checked);
      const scopeLabel = request.lookupOf
        ? `已确认取材 · ${request.sources?.length ?? 0} 项资料 · ${request.memory?.length ?? 0} 条原话`
        : scopeFor(chosen);
      setLookup(undefined);

      abortFlagRef.current = false;
      const version = editVersion.current;
      const task = {
        restoreDraft() {
          if (!recovery && version === editVersion.current && sessionRef.current === owner)
            setDraft(current => current || draft);
        },
        taskId, owner, question: trimmed, lookupOf: request.lookupOf,
        requestSources: {sources:selected, excluded:request.excluded, manualOnly:request.manualOnly},
      };
      activeTaskRef.current = task;
      if (!recovery) setDraft("");
      inputRef.current?.focus({ preventScroll: true });
      setPendingConsentQuestion("");
      setOfflineGuideOpen(false);
      setNetworkError("");
      setChatSheetOpen(true);
      setThinking(true);
      setThinkingLabel("正在处理本次提问…");

      try {
        if (!root) {
          const userMessage = {
            id: userMsgId,
            sender: "user" as const,
            text: trimmed || "仅临时文件",
            task: taskId,
            scopeLabel,
          };
          setChatMessages((prev) => [...prev, userMessage]);
          persistDisplayMessage(owner, userMessage);
        } else {
          const pending = {
            id: createOperationId("a"),
            sender: "assistant" as const,
            task: taskId,
            text: "",
            statusNote: "本轮结果待核查。",
          };
          persistDisplayMessage(owner, pending);
          setChatMessages((prev) =>
            prev.filter(
              (m) => !(m.sender === "assistant" && m.task && turnId(m.task) === root),
            ),
          );
        }
        const active=()=>!abortFlagRef.current && activeTaskRef.current===task && sessionRef.current===owner;
        let answer = await workspace.chat(request);
        while (active() && answer.lookup===true) {
          // A lookup is not permission to execute a second, conflicting action.
          if(answer.batch || answer.assignment || answer.canvas || answer.temporary || request.manualOnly || request.inputIds?.length)
            throw Error("invalid_reference");
          setThinkingLabel("正在按模型申请核对资料…");
          const next=nextLookup(request,selected);
          let plan:ChatPlan;
          try {
            await currentPermission(workspace,next);
            if(!active())return;
            plan=await workspace.planChat(next);
            if(!active())return;
            verifyPlan(next,plan);
            if(plan.parts?.some(part=>!part.trim()))throw Error();
            await currentPermission(workspace,next);
          } catch {
            // An expired ticket, a missing pin or a changed permission requires
            // explicit recovery. Never fall through to a question-only replay.
            answer={...answer,reviewNote:"自动取材已停止。请核对许可与来源。"};
            break;
          }
          if(!active())return;
          request={...plan.request,confirmed:true};
          trace.push(usedSources(plan));
          taskId=task.taskId=request.task;
          task.lookupOf=request.lookupOf;
          task.requestSources.excluded=request.excluded;
          answer=await workspace.chat(request);
        }
        if(!active())return;
        if(answer.temporary && (audience.length || answer.batch || answer.assignment || answer.retryReview ||
          !(answer.temporary==="draft" && !answer.canvas || answer.temporary==="canvas" && answer.canvas===true)))
          throw Error("invalid_reference");
        if(audience.length || request.lookupOf || answer.temporary || answer.lookup || request.sources?.length)
          await currentPermission(workspace,request);
        // Strict taskId & clear-epoch isolation: drop stale responses after cancel, clear, or newer request B
        if (!active()) {
          return;
        }
        const assistantMsgId = createOperationId(answer.temporary?"temporary":"a");
        if (!recovery) {
          void stream?.resume();
          setChosen([]);
          setSourceDraft(d => d.files?.length
            ? {...emptySources, files:d.files.map(f=>({...f,selected:false}))}
            : emptySources);
        }
        const truncatedNote = answer.truncated
          ? "已达到单次检索上限，以上结论基于已查到的部分资料"
          : undefined;
        setChatMessages((prev) => [
          ...prev,
          {
            id: assistantMsgId,
            sender: "assistant",
            text: answer.text,
            task: taskId,
            scopeLabel,
            answer,trace,audience,
            requestSources: task.requestSources,
            statusNote: truncatedNote,
            canRetry: false,
            retryQuestion: trimmed,
            retryMode: "global",
          },
        ]);
        persistDisplayMessage(owner, {
          id: assistantMsgId,
          sender: "assistant",
          text: answer.temporary ? "私人临时内容未保存。" : answer.text,
          task: taskId,
          scopeLabel,
          statusNote: truncatedNote,
        });
        if (answer.batch) {
          onMutated();
        }
      } catch (err) {
        // Strict taskId & clear-epoch isolation: never leak late rejection from task A into task B or post-clear session
        if (abortFlagRef.current || activeTaskRef.current !== task || sessionRef.current !== owner) {
          return;
        }
        const classified = classifyAgentError(err);
        task.restoreDraft();
        const groupError = errorMessage(err).includes("invalid_reference");
        const statusNote = groupError
          ? "请重新核对引用，移除不可用的对象或重新选择。"
          : classified.message;
        const assistantMsgId = createOperationId("a");
        if (!groupError) setRetryId(assistantMsgId);
        setChatMessages((prev) => [
          ...prev,
          {
            id: assistantMsgId,
            sender: "assistant",
            text: "",
            task: taskId,
            scopeLabel,
            statusNote,
            canRetry: !groupError && !request.lookupOf,
            requestSources: task.requestSources,
            review: request.lookupOf ? {task:request.lookupOf, pending:true} : undefined,
            retryQuestion: trimmed,
            retryMode: "global",
            showSettings: classified.showSettings,
            ...(classified.needsReconcile ? { reconcileTaskId: taskId } : {}),
          },
        ]);
        persistDisplayMessage(owner, {
          id: assistantMsgId,
          sender: "assistant",
          text: "",
          task: taskId,
          scopeLabel,
          statusNote,
        });
      } finally {
        if (activeTaskRef.current === task && !abortFlagRef.current) {
          activeTaskRef.current = null;
          setThinking(false);
        }
      }
    },
    [
      nodeReady,
      hasModelKey,
      stream,
      thinking,
      draft,
      retryRoot,
      audience,
      lookup,
      lookupDraft.checked,
      sourceDraft.checked,
      chosen,
      clearingChat,
      setSourceDraft,
      scopeLabel,
      setChosen,
      workspace,
      onMutated,
      persistDisplayMessage,
    ],
  );

  const runAgentGeneration = useCallback(
    async (kind: "extract" | "meeting_brief") => {
      if (!nodeReady || !hasModelKey) {
        setOfflineGuideOpen(true);
        setNetworkError("");
        return;
      }
      const generation = contextSnapshot?.generation ?? 0;
      if (!generation || !contextSnapshot?.ref.kind) {
        setNetworkError("当前对象不可用，请重新打开后再试。");
        return;
      }

      abortFlagRef.current = false;
      setOfflineGuideOpen(false);
      setNetworkError("");
      setThinking(true);
      setThinkingLabel(
        kind === "meeting_brief"
          ? `正在结合「${contextSnapshot.label || "当前人物"}」的档案整理会前简报…`
          : "正在提取关系与双向承诺提案…",
      );

      try {
        const run = await workspace.generate(generation, kind);
        if (abortFlagRef.current) return;
        setActiveRun(run);
        setProposals(run.proposals ?? []);
        setEditedMap({});
        setConflictMap({});
        pendingOpRef.current = {};
        if (!run.proposals || run.proposals.length === 0) {
          onToast?.({
            title: "未提取到新的候选变更",
            tone: "neutral",
          });
        }
      } catch (err) {
        if (abortFlagRef.current) return;
        const classified = classifyAgentError(err);
        setNetworkError(`${classified.message}（本次输入已保留）`);
      } finally {
        setThinking(false);
      }
    },
    [nodeReady, hasModelKey, contextSnapshot, workspace, onToast],
  );

  // Process queued commands sequentially (#19)
  useEffect(() => {
    if (thinking || queue.length === 0) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    if (!next.generation || next.generation !== contextSnapshot?.generation) {
      setNetworkError("原对象已变化，请返回原页面重新发起。");
    } else {
      void runAgentGeneration(next.kind);
    }
  }, [thinking, queue, runAgentGeneration, contextSnapshot?.generation]);

  // Handle external triggers
  useEffect(() => {
    if (
      !externalTrigger ||
      externalTrigger.nonce === lastTriggerNonceRef.current
    ) {
      return;
    }
    lastTriggerNonceRef.current = externalTrigger.nonce;
    setMode("agent");
    if (thinking) {
      setQueue((prev) => [
        ...prev,
        {
          id: createOperationId("q"),
          text:
            externalTrigger.kind === "meeting_brief"
              ? `会前简报：${externalTrigger.label ?? ""}`
              : `提取提案：${externalTrigger.label ?? ""}`,
          kind: externalTrigger.kind,
          generation: contextSnapshot?.generation,
        },
      ]);
    } else {
      void runAgentGeneration(externalTrigger.kind);
    }
  }, [externalTrigger, thinking, runAgentGeneration, contextSnapshot?.generation]);

  const runCanvasPrompt = useCallback(
    async (question: string, intent: "annotate" | "widget") => {
      if (!canvasBridge) return;
      const trimmed = question.trim();
      if (!trimmed) return;
      unavailableQuestion.current = undefined;
      setCanvasConsent(undefined);
      const owner = sessionRef.current;
      const targetCanvasId = canvasBridge.canvasId;
      const selectionFingerprint = computeCanvasSelectionFingerprint(canvasBridge);
      const scopeLabel = selectionFingerprint
        ? "参考：画布选区"
        : `参考：当前画布（${canvasBridge.canvasTitle || "未命名画布"}）`;
      const userMsgId = createOperationId("u");
      setOfflineGuideOpen(false);
      setNetworkError("");
      setChatMessages((prev) => [
        ...prev,
        { id: userMsgId, sender: "user", text: trimmed, scopeLabel },
      ]);
      persistDisplayMessage(owner, {
        id: userMsgId,
        sender: "user",
        text: trimmed,
        scopeLabel,
      });

      const res = await canvasBridge.onSubmitPrompt(trimmed, intent).catch(
        (reason):Awaited<ReturnType<CanvasDockBridge["onSubmitPrompt"]>>=>({status:"error",error:errorMessage(reason)}),
      );
      if (owner !== sessionRef.current) return;
      if (res.status === "pending_confirm") {
        pendingCanvasRef.current = {owner,intent};
        return;
      }
      if (res.status === "cancelled") return;
      const assistantMsgId = createOperationId("a");
      if (res.status === "ok" && res.summary) {
        setCanvasText(value=>value.trim()===trimmed?"":value);
        setWholeCanvas("");
        setChatMessages((prev) => [
          ...prev,
          {
            id: assistantMsgId,
            sender: "assistant",
            text: res.summary!,
            scopeLabel,
          },
        ]);
        persistDisplayMessage(owner, {
          id: assistantMsgId,
          sender: "assistant",
          text: res.summary,
          scopeLabel,
        });
      } else if (res.status === "error") {
        if (res.askUnavailable) unavailableQuestion.current = trimmed;
        const classified = canvasFailure(res);
        setChatMessages((prev) => [
          ...prev,
          {
            id: assistantMsgId,
            sender: "assistant",
            text: "",
            scopeLabel,
            statusNote: classified.message,
            canRetry: classified.canRetry,
            retryQuestion: trimmed,
            retryMode: "canvas",
            retryCanvasId: targetCanvasId,
            retrySelectionFingerprint: selectionFingerprint,
            retryIntent: intent,
            showSettings: classified.showSettings,
          },
        ]);
        setChatSheetOpen(true);
        persistDisplayMessage(owner, {
          id: assistantMsgId,
          sender: "assistant",
          text: "",
          scopeLabel,
          statusNote: classified.message,
        });
      }
    },
    [canvasBridge, persistDisplayMessage],
  );

  function prepareAssignment(text: string) {
    // SuggestAssignment currently accepts only a private, single-message
    // source. Never silently strip a shared audience to satisfy that API.
    if (audience.length) return;
    const owner = sessionRef.current;
    if (!text.trim() || savingAssignment || references.composing.current || chosen.length || clearingChat || historySyncError) return;
    const message = {
      id: createOperationId("u"), task: createOperationId("assignment"),
      sender: "user" as const, text: text.trim(),
      scopeLabel: [new Date().toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone].join(" "),
    };
    setSavingAssignment(message.id);
    setChatMessages(prev => [...prev, message]);
    persistDisplayMessage(owner, message);
    setChatSheetOpen(true);
    setPendingConsentQuestion("");
    setDraft("");
    references.close();
  }

  const draftBytes = plain ? new TextEncoder().encode(draft.trim()).byteLength : 0;
  const oversized = draftBytes > 4096;
  const submittedEdit = useRef(-1);
  const handleSubmitAgent = () => {
    if (references.composing.current || clearingChat) return;
    if (plain) {
      if (oversized || !draft.trim() || !stream || !flow?.snapshot || submittedEdit.current === editVersion.current) return;
      if (!hasModelKey) { setOfflineGuideOpen(true); return; }
      submittedEdit.current = editVersion.current;
      references.close();
      stream.submit(draft.trim(), isAgentReady ? modelStatus ?? undefined : undefined, flowSources);
      setDraft("");
      inputRef.current?.focus({preventScroll:true});
      return;
    }
    const trimmed = inputText.trim();
    if (!nodeReady || !hasModelKey) {
      setOfflineGuideOpen(true);
      return;
    }
    if ((!trimmed && !hasFiles) || thinking || references.composing.current || reconcilingMsgId) return;
    references.close();
    if (canvasBridge && canvasAction) {
      const missingSelection = canvasBridge.selectionItems.some(
        (it) =>
          it.frameKind === "frame" &&
          (it.preview.candidates?.length ?? 0) > 0 &&
          it.selectedKeys.length === 0,
      );
      if (missingSelection || canvasBridge.submitting || canvasBridge.offline) {
        return;
      }
      previewCanvas(trimmed);
      return;
    }
    void prepareChat(trimmed);
  };

  const handleLocateCitation = useCallback(
    async (citation: Citation) => {
      try {
        const verified = await workspace.source(citation.chunkId);
        if (!verified || verified.quoteHash !== citation.quoteHash) {
          setStaleChunkIds((prev) => ({ ...prev, [citation.chunkId]: true }));
          return;
        }
        onLocateSource("document", verified.doc, verified.start, verified.end, verified.rev);
      } catch {
        setStaleChunkIds((prev) => ({ ...prev, [citation.chunkId]: true }));
      }
    },
    [workspace, onLocateSource],
  );

  const getDraftContent = (p: Proposal): ProposalContent => {
    return (
      editedMap[p.id] ?? {
        claim: p.claim ? { ...p.claim } : null,
        commitment: p.commitment ? { ...p.commitment } : null,
        document: p.document ? { ...p.document } : null,
      }
    );
  };

  const updateProposalDraft = (
    p: Proposal,
    updater: (cur: ProposalContent) => ProposalContent,
  ) => {
    setEditedMap((prev) => ({
      ...prev,
      [p.id]: updater(getDraftContent(p)),
    }));
  };

  const handleDecide = async (p: Proposal, decision: "accept" | "reject") => {
    setDecidingId(p.id);
    setConflictMap((prev) => {
      const next = { ...prev };
      delete next[p.id];
      return next;
    });
    try {
      const edited = editedMap[p.id] ?? null;
      const editPayload = decision === "accept" ? edited : null;
      const fingerprint = JSON.stringify({
        revision: p.revision,
        decision,
        edit: editPayload,
      });
      const cached = pendingOpRef.current[p.id];
      const operationId =
        cached && cached.fingerprint === fingerprint
          ? cached.operationId
          : createOperationId(`decide_${p.id}`);
      pendingOpRef.current[p.id] = { fingerprint, operationId };

      const updated = await workspace.decide({
        id: p.id,
        revision: p.revision,
        decision,
        operationId,
        edit: editPayload,
      });
      delete pendingOpRef.current[p.id];
      setProposals((prev) =>
        prev.map((item) => (item.id === p.id ? updated : item)),
      );
      if (decision === "accept") {
        if (
          updated.kind === "document" &&
          updated.result.id &&
          contextSnapshot?.ref.kind === "entity"
        ) {
          void workspace
            .linkObjects({
              source: updated.result,
              target: contextSnapshot.ref,
              role: "related",
            })
            .catch(() => undefined);
        }
        onToast?.({
          title:
            updated.kind === "document"
              ? "会前简报已存为本地文档"
              : "已接受并写入本地数据库",
          tone: "ok",
        });
        onMutated();
      } else {
        onToast?.({ title: "已拒绝该提案（未写入数据库）", tone: "neutral" });
      }
    } catch (err) {
      const msg = errorMessage(err);
      if (isRevisionConflictError(err)) {
        setConflictMap((prev) => ({
          ...prev,
          [p.id]: `底层记录已更新（提案基于旧版本），为避免覆盖已拦截写入。`,
        }));
      } else {
        onToast?.({
          title: "提交提案决策失败",
          detail: msg,
          tone: "error",
        });
      }
    } finally {
      setDecidingId(null);
    }
  };

  const handleRejectAll = async () => {
    for (const p of proposals) {
      if (p.state === "pending") {
        await handleDecide(p, "reject");
      }
    }
  };

  const handleAcceptAll = async () => {
    for (const p of proposals) {
      if (p.state === "pending") {
        await handleDecide(p, "accept");
      }
    }
  };

  const handleOpenEntityChip = useCallback(
    async (entityId: string) => {
      try {
        const resolved = await workspace.resolveEntity(entityId);
        onNavigate("organization", { params: { entity: resolved.ref.id } });
      } catch {
        onNavigate("organization", { params: { entity: entityId } });
      }
    },
    [workspace, onNavigate],
  );

  const pendingCount = proposals.filter((p) => p.state === "pending").length;
  const acceptedCount = proposals.filter((p) => p.state === "accepted").length;
  const isBriefingSheet =
    activeRun?.kind === "meeting_brief" ||
    (proposals.length === 1 && proposals[0].kind === "document");

  const canvasSelectionSummary = useMemo(() => {
    const items = canvasBridge?.selectionItems ?? [];
    if (items.length === 0) return "";
    if (items.length > 1) return `画布选区 · ${items.length} 处`;
    const only = items[0];
    if (only.frameKind === "image") return "画布选区 · 外部截图";
    if (only.frameKind === "drawing") {
      const count = only.preview.drawing?.length ?? 0;
      return count > 1 ? `画布选区 · ${count} 个元素` : "画布选区 · 自绘元素";
    }
    const cands = only.preview.candidates ?? [];
    if (cands.length > 1) return `画布选区 · ${only.selectedKeys.length}/${cands.length} 项`;
    return `画布选区 · ${only.frameLabel || "页面帧"}`;
  }, [canvasBridge?.selectionItems]);

  const attachedLabel = hasCanvasSelection ? canvasSelectionSummary : "整张画布";

  const quickChip =
    !hasCanvasContext && contextSnapshot?.ref.kind === "entity"
      ? { label: "会前准备", kind: "meeting_brief" as const }
      : !hasCanvasContext &&
          (contextSnapshot?.ref.kind === "exchange" ||
            contextSnapshot?.ref.kind === "document")
        ? { label: "提取提案", kind: "extract" as const }
        : null;

  const latestAssistant = [...chatMessages].reverse().find((m) => m.sender === "assistant");
  const latestMode = latestAssistant?.answer?.evidence?.mode;

  const effectiveThinking = thinking || Boolean(canvasBridge?.submitting);
  const effectiveThinkingLabel = canvasBridge?.submitting
    ? "正在分析画布内容…"
    : thinkingLabel;

  const anchor = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const covering = mode === "search" || (chatSheetOpen && hasConversation) ||
    proposals.length > 0 || offlineGuideOpen || Boolean(networkError);
  useLayoutEffect(() => {
    if (covering && anchor.current) return openLayer(anchor.current);
  }, [covering]);
  // Restore after the layer releases focus. Only an explicit collapse should
  // return to the draft, never navigation or switching conversations.
  useLayoutEffect(() => {
    if (chatSheetOpen || !restoringDraft.current) return;
    inputRef.current?.focus({ preventScroll: true });
    restoringDraft.current = false;
  }, [chatSheetOpen]);
  useLayoutEffect(() => {
    if (mentioning && composer.current) return openLayer(composer.current);
  }, [mentioning]);

  // Only the resting controls reserve page space. Transient sheets overlay it.
  useLayoutEffect(() => {
    const dock = anchor.current;
    const column = dock?.closest<HTMLElement>(".cd-main-column");
    if (!dock || !column || covering || mentioning || pendingConsentQuestion) return;
    const measure = () => {
      const space = column.getBoundingClientRect().bottom - dock.getBoundingClientRect().top;
      if (space > 0) column.style.setProperty("--cd-rest-dock", Math.ceil(space + 8) + "px");
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(dock);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [covering, mentioning, pendingConsentQuestion]);
  const isExpanded = covering || Boolean(pendingConsentQuestion) || hasCanvasSelection;

  return (
    <div
      ref={anchor}
      className={`cd-dock-anchor ${isExpanded ? "cd-dock-anchor--expanded" : ""}`}
      aria-label="Personal Agent 融合底座"
    >
      {/* KitesMotion #20 5x5 Thinking Indicator */}
      {effectiveThinking && (
        <ThinkingPixelPill
          label={effectiveThinkingLabel}
          onAbort={() => {
            if (canvasBridge?.submitting) {
              canvasBridge.onAbort();
            } else {
              void handleCancelActive();
            }
          }}
        />
      )}

      {/* KitesMotion #19 Command Queue */}
      {queue.length > 0 && (
        <div className="cd-queue-stack" aria-label="排队指令">
          {queue.map((item, idx) => (
            <div key={item.id} className="cd-queue-item">
              <span
                className="cd-tabular"
                style={{ color: "var(--cd-accent)", fontWeight: 600 }}
              >
                排队中 {idx + 1}/{queue.length}
              </span>
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {item.text}
              </span>
              <button
                type="button"
                className="cd-icon-btn"
                style={{ width: 24, height: 24 }}
                aria-label="移除排队指令"
                onClick={() =>
                  setQueue((prev) => prev.filter((q) => q.id !== item.id))
                }
              >
                <CloseIcon size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Mode 2: Local FTS5 Search Dropdown (P0-3 + P1-8) */}
      {mode === "search" && (
        <div
          className="cd-dock-sheet"
          role="region"
          aria-label="本地搜索结果"
        >
          <div className="cd-dock-sheet-body">
            {searchQuery.trim() ? <ChatSearch key={searchQuery} ref={searchKeys} workspace={workspace}
              canvas={canvasClient} session={sessionRef.current.id} query={searchQuery.trim()}
              initial={position} excluded={sourceDraft.excluded} refresh={refreshTick}
              visit={(target,saved)=>{
                setReturnSearch(saved);
                setPosition(undefined);
                setMode("agent");
                setSearchQuery("");
                setChatSheetOpen("message" in target);
                if("route" in target)onNavigate(target.route,{params:target.params});
                else window.requestAnimationFrame(()=>{
                  const row=document.getElementById("chat-source-"+target.message);
                  row?.focus({preventScroll:true});
                  row?.scrollIntoView?.({block:"center"});
                });
              }}/> : <p className="cd-hint">输入关键词搜索本地资料。多个词用空格隔开。</p>}
          </div>
        </div>
      )}

      {/* Offline / Missing Node / Missing Key Graceful Guide (P0-3) */}
      {mode === "agent" && offlineGuideOpen && !pendingConsentQuestion && (
        <div className="cd-dock-sheet" role="status">
          <div className="cd-dock-sheet-head">
            <div className="cd-island-header">
              <strong style={{ fontSize: 15 }}>
                {!nodeReady
                  ? "启用 Agent 需要先安装本地运行环境"
                  : "连接个人模型后即可使用 Agent"}
              </strong>
              <button
                type="button"
                className="cd-icon-btn"
                aria-label="关闭引导"
                onClick={() => setOfflineGuideOpen(false)}
              >
                <CloseIcon size={14} />
              </button>
            </div>
          </div>
          <div className="cd-dock-sheet-body">
            <p
              style={{
                margin: 0,
                fontSize: 13.5,
                color: "var(--cd-text-secondary)",
              }}
            >
              {!nodeReady
                ? "本地组织档案、文档与搜索均可继续离线使用。"
                : "密钥仅加密存于本机安全存储，本地读写与搜索不受影响。"}
            </p>
          </div>
          <div className="cd-dock-sheet-foot">
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--primary cd-btn--sm"
                onClick={() => {
                  setOfflineGuideOpen(false);
                  onNavigate(
                    "system",
                    !nodeReady ? "system-node" : "system-model",
                  );
                }}
              >
                {!nodeReady ? "安装 Agent 运行环境" : "配置模型"}
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--sm"
                onClick={() => {
                  setOfflineGuideOpen(false);
                  setMode("search");
                  window.requestAnimationFrame(() => inputRef.current?.focus());
                }}
              >
                切换到本地搜索 (⌘K)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Network error inline card (P0-3) */}
      {mode === "agent" && networkError && (
        <div className="cd-dock-sheet" role="alert">
          <div className="cd-dock-sheet-body">
            <div className="cd-notice cd-notice--error">
              <span>{networkError}</span>
            </div>
          </div>
          <div className="cd-dock-sheet-foot">
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--primary cd-btn--sm"
                onClick={() => {
                  setNetworkError("");
                  void runAgentGeneration(
                    contextSnapshot?.ref.kind === "entity"
                      ? "meeting_brief"
                      : "extract",
                  );
                }}
              >
                重试
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--sm"
                onClick={() => {
                  setNetworkError("");
                  onNavigate("system", "system-model");
                }}
              >
                检查模型配置
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => setNetworkError("")}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Scene E: Meeting Briefing Card (P0-3 fixed head/body/foot + P0-4 rich chips & clean lists) */}
      {mode === "agent" &&
        proposals.length > 0 &&
        isBriefingSheet &&
        proposals.map((p) => {
          const docDraft = getDraftContent(p).document;
          const sheetTitle =
            docDraft?.title || `会前准备简报 · ${contextSnapshot?.label ?? ""}`;
          const { overview, sections } = parseBriefing(
            docDraft?.markdown ?? "",
            sheetTitle,
          );
          const conflictMsg = conflictMap[p.id];
          const accepted = p.state === "accepted";

          return (
            <div
              key={p.id}
              className="cd-dock-sheet"
              role="region"
              aria-label="会前准备简报"
            >
              <div className="cd-dock-sheet-head">
                <div className="cd-island-header">
                  <div>
                    <strong style={{ fontSize: 15 }}>{sheetTitle}</strong>
                    <div className="cd-hint">
                      综合近期交流、双向承诺与关联文档生成
                    </div>
                  </div>
                  <button
                    type="button"
                    className="cd-icon-btn"
                    aria-label="关闭简报"
                    onClick={() => {
                      setProposals([]);
                      setActiveRun(null);
                    }}
                  >
                    <CloseIcon size={14} />
                  </button>
                </div>
              </div>

              <div className="cd-dock-sheet-body">
                {overview && (
                  <div
                    style={{
                      fontSize: 13.5,
                      color: "var(--cd-text-secondary)",
                      display: "flex",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 6,
                      padding: "2px 2px 4px",
                    }}
                  >
                    {renderInlineWithChips(
                      overview,
                      entityMap,
                      (id) => void handleOpenEntityChip(id),
                    )}
                  </div>
                )}

                {sections.map((sec, idx) => {
                  const isOpen = expandedBriefSec[idx] ?? idx < 2;
                  return (
                    <div
                      key={`${sec.title}-${idx}`}
                      className="cd-tint-box cd-stagger-item"
                    >
                      <button
                        type="button"
                        style={{
                          width: "100%",
                          border: 0,
                          background: "transparent",
                          padding: 0,
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          cursor: "pointer",
                          textAlign: "left",
                        }}
                        onClick={() =>
                          setExpandedBriefSec((prev) => ({
                            ...prev,
                            [idx]: !isOpen,
                          }))
                        }
                      >
                        <strong style={{ fontSize: 13.5 }}>{sec.title}</strong>
                        <span className="cd-hint">
                          {isOpen ? "收起" : "展开详情"}
                        </span>
                      </button>
                      <div
                        className={`cd-expand ${isOpen ? "cd-expand--open" : ""}`}
                      >
                        <div className="cd-expand-inner">
                          <div className="cd-expand-content">
                            {renderBriefingBody(
                              sec.body,
                              entityMap,
                              (id) => void handleOpenEntityChip(id),
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {conflictMsg && (
                  <div
                    className="cd-notice cd-notice--warn is-shaking"
                    role="alert"
                  >
                    <span>{conflictMsg}</span>
                    <button
                      type="button"
                      className="cd-btn cd-btn--sm"
                      onClick={() => void runAgentGeneration("meeting_brief")}
                    >
                      基于最新版重新提取
                    </button>
                  </div>
                )}
              </div>

              <div className="cd-dock-sheet-foot">
                <div className="cd-actions">
                  {accepted ? (
                    <>
                      <span className="cd-badge cd-badge--ok">已存为文档</span>
                      {p.result.id && (
                        <button
                          type="button"
                          className="cd-btn cd-btn--primary cd-btn--sm"
                          onClick={() => {
                            setProposals([]);
                            onNavigate("documents", {
                              params: { doc: p.result.id },
                            });
                          }}
                        >
                          打开文档
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        disabled={decidingId === p.id}
                        onClick={() => void handleDecide(p, "accept")}
                      >
                        {decidingId === p.id
                          ? "正在保存…"
                          : "保存为本地文档"}
                      </button>
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        disabled={decidingId === p.id}
                        onClick={() => void handleDecide(p, "reject")}
                      >
                        放弃简报
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          );
        })}

      {/* Scene A: Editable / Accept / Reject Proposals (P0-3 + P1-7) */}
      {mode === "agent" && proposals.length > 0 && !isBriefingSheet && (
        <div
          className="cd-dock-sheet"
          role="region"
          aria-label="待确认变更提案"
        >
          <div className="cd-dock-sheet-head">
            <div className="cd-island-header">
              <div>
                <strong style={{ fontSize: 15 }}>
                  待确认变更提案（待处理 {pendingCount} 条
                  {acceptedCount > 0
                    ? ` · 已写入 ${acceptedCount} 条`
                    : " · 尚未写入数据库"}
                  ）
                </strong>
                {contextSnapshot?.label && (
                  <div className="cd-hint">
                    来源：{contextSnapshot.label} · rev{" "}
                    {contextSnapshot.ref.revision}
                  </div>
                )}
              </div>
              <div className="cd-actions" style={{ gap: 6 }}>
                {pendingCount > 0 && (
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => void handleRejectAll()}
                  >
                    全部拒绝
                  </button>
                )}
                <button
                  type="button"
                  className="cd-icon-btn"
                  aria-label="关闭提案面板"
                  onClick={() => {
                    setProposals([]);
                    setActiveRun(null);
                  }}
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            </div>
          </div>

          <div className="cd-dock-sheet-body">
            {proposals.map((p) => {
              const content = getDraftContent(p);
              const conflictMsg = conflictMap[p.id];
              const isAccepted = p.state === "accepted";
              const isRejected = p.state === "rejected";
              const isPending = p.state === "pending";

              const claim = content.claim;
              const comm = content.commitment;
              const quote =
                claim?.evidence?.[0]?.quote || comm?.evidence?.quote || "";
              const evSource =
                claim?.evidence?.[0]?.source || comm?.evidence?.source;
              const evStart =
                claim?.evidence?.[0]?.startByte ??
                comm?.evidence?.startByte ??
                0;
              const evEnd =
                claim?.evidence?.[0]?.endByte ?? comm?.evidence?.endByte ?? 0;

              return (
                <article
                  key={p.id}
                  className={`cd-proposal-card cd-stagger-item ${
                    conflictMsg
                      ? "cd-proposal-card--conflict is-shaking"
                      : isAccepted
                        ? "cd-proposal-card--accepted"
                        : isRejected
                          ? "cd-proposal-card--rejected"
                          : ""
                  }`}
                >
                  <div className="cd-claim-row-top">
                    <div className="cd-claim-semantic">
                      <span className="cd-badge cd-badge--accent">
                        {claim
                          ? labelPredicate(claim.predicate)
                          : comm
                            ? `${entityMap.get(comm.promisorId)?.name ?? comm.promisorId} → ${entityMap.get(comm.promiseeId)?.name ?? comm.promiseeId}`
                            : p.kind}
                      </span>

                      {claim && (
                        <button
                          type="button"
                          className="cd-feedforward-chip"
                          disabled={!isPending}
                          title="点击切换信息层级"
                          onClick={() => {
                            const order = [
                              "fact",
                              "observation",
                              "inference",
                              "hypothesis",
                            ];
                            const next =
                              order[
                                (order.indexOf(claim.layer) + 1) % order.length
                              ];
                            updateProposalDraft(p, (cur) => ({
                              ...cur,
                              claim: cur.claim
                                ? { ...cur.claim, layer: next }
                                : null,
                            }));
                          }}
                        >
                          层级：{labelClaimLayer(claim.layer)}
                        </button>
                      )}

                      {comm && (
                        <button
                          type="button"
                          className="cd-feedforward-chip"
                          disabled={!isPending}
                          title="点击切换正式约定 / 口头待定"
                          onClick={() => {
                            const next =
                              comm.status === "agreed" ? "tentative" : "agreed";
                            updateProposalDraft(p, (cur) => ({
                              ...cur,
                              commitment: cur.commitment
                                ? { ...cur.commitment, status: next }
                                : null,
                            }));
                          }}
                        >
                          确定性：{labelCommitmentStatus(comm.status)}
                        </button>
                      )}
                    </div>

                    {isAccepted && (
                      <span className="cd-badge cd-badge--ok">已写入</span>
                    )}
                    {isRejected && (
                      <span className="cd-badge cd-badge--strike">已拒绝</span>
                    )}
                  </div>

                  {comm && (
                    <input
                      type="text"
                      aria-label="编辑提案承诺内容"
                      className="cd-recessed-input"
                      value={comm.body}
                      disabled={!isPending}
                      onChange={(e) =>
                        updateProposalDraft(p, (cur) => ({
                          ...cur,
                          commitment: cur.commitment
                            ? { ...cur.commitment, body: e.target.value }
                            : null,
                        }))
                      }
                    />
                  )}

                  {claim && claim.value && (
                    <input
                      type="text"
                      aria-label="编辑提案声明内容"
                      className="cd-recessed-input"
                      value={claim.value}
                      disabled={!isPending}
                      onChange={(e) =>
                        updateProposalDraft(p, (cur) => ({
                          ...cur,
                          claim: cur.claim
                            ? { ...cur.claim, value: e.target.value }
                            : null,
                        }))
                      }
                    />
                  )}

                  {quote && (
                    <div className="cd-evidence-quote">
                      <span className="cd-evidence-quote-text">
                        原文证据：「{quote}」
                      </span>
                      {evSource?.id && (
                        <button
                          type="button"
                          className="cd-btn cd-btn--ghost cd-btn--sm"
                          style={{ flexShrink: 0 }}
                          onClick={() =>
                            onLocateSource(
                              evSource.kind,
                              evSource.id,
                              evStart,
                              evEnd,
                              evSource.revision,
                            )
                          }
                        >
                          定位原文
                        </button>
                      )}
                    </div>
                  )}

                  {conflictMsg && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                      role="alert"
                    >
                      <span
                        style={{
                          fontSize: 13,
                          color: "var(--cd-warn-text)",
                          fontWeight: 560,
                        }}
                      >
                        {conflictMsg}
                      </span>
                      <div className="cd-actions" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="cd-btn cd-btn--sm"
                          onClick={() => void runAgentGeneration("extract")}
                        >
                          基于最新版重新提取
                        </button>
                        {evSource?.id && (
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            onClick={() =>
                              onLocateSource(evSource.kind, evSource.id)
                            }
                          >
                            查看最新记录
                          </button>
                        )}
                        <button
                          type="button"
                          className="cd-btn cd-btn--ghost cd-btn--sm"
                          onClick={() => void handleDecide(p, "reject")}
                        >
                          放弃该条
                        </button>
                      </div>
                    </div>
                  )}

                  {isPending && !conflictMsg && (
                    <div className="cd-actions" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        disabled={decidingId === p.id}
                        onClick={() => void handleDecide(p, "accept")}
                      >
                        {decidingId === p.id ? "写入中…" : "接受并写入"}
                      </button>
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        disabled={decidingId === p.id}
                        onClick={() => void handleDecide(p, "reject")}
                      >
                        拒绝
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {pendingCount > 1 && (
            <div className="cd-dock-sheet-foot">
              <div className="cd-actions">
                <button
                  type="button"
                  className="cd-btn cd-btn--primary cd-btn--sm"
                  onClick={() => void handleAcceptAll()}
                >
                  确认全部未处理 ({pendingCount})
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {canvasConsent && canvasBridge && modelStatus && mode === "agent" && (
        <div ref={modalLayer} role="dialog" aria-label="确认画布提问" aria-modal="true"
          className="cd-dock-sheet cd-chat-consent cd-plan cd-send-plan"
          onKeyDown={dismissOnEscape(() => setCanvasConsent(undefined))}>
          <div className="cd-dock-sheet-head"><strong tabIndex={-1}>确认画布提问</strong></div>
          <div className="cd-dock-sheet-body">
            <div>{modelStatus.model} · {modelStatus.baseUrl}</div>
            <p className="cd-plan-question">{canvasConsent.question}</p>
            <p>{canvasBridge.canvasTitle} · {canvasConsent.intent === "widget" ? "联动控件" : "标注建议"}</p>
            {canvasBridge.selectionItems.map(it=><div key={it.frameId || it.frameLabel}>
              {it.frameLabel}
              {it.preview.candidates?.filter(c=>it.selectedKeys.includes(c.elementKey)).map(c=><p key={c.elementKey}>{c.excerpt}</p>)}
              {it.frameKind==="image" && " · 裁片另行确认"}
            </div>)}
            {!hasCanvasSelection && canvasConsent.intent==="annotate" &&
              <button className="cd-chat-action" onClick={()=>setCanvasConsent({...canvasConsent,intent:"widget"})}>改为生成联动控件</button>}
          </div>
          <div className="cd-dock-sheet-foot">
            <button className="cd-btn" onClick={()=>setCanvasConsent(undefined)}>取消</button>
            <button className="cd-btn cd-btn--primary"
              disabled={!nodeReady || !hasModelKey || canvasBridge.submitting || canvasBridge.offline ||
                canvasConsent.id!==canvasBridge.canvasId || canvasConsent.revision!==canvasBridge.revision ||
                canvasConsent.fingerprint!==computeCanvasSelectionFingerprint(canvasBridge)}
              onClick={()=>void runCanvasPrompt(canvasConsent.question,canvasConsent.intent)}>确认画布授权</button>
          </div>
        </div>
      )}
      {mode === "agent" && lookup && modelStatus && (
        <ChatConsent key={lookup.task} workspace={workspace} model={modelStatus}
          sessionId={sessionRef.current.id} question={lookup.question}
          chosen={[]} setChosen={() => {}} draft={lookupDraft} update={setLookupDraft}
          audience={audience} retryRoot={turnId(lookup.task)} lookupOf={lookup.task}
          cancel={() => {
            setChatMessages(rows=>rows.map(row=>row.id === lookup.message
              ? {...row,requestSources:{sources:lookupDraft.checked,excluded:lookupDraft.excluded,manualOnly:lookupDraft.manualOnly}}
              : row));
            setLookup(undefined);
          }} send={runGlobalChat} />
      )}
      {mode === "agent" && pendingConsentQuestion && modelStatus && (
        <ChatConsent key={currentConsentKey} workspace={workspace} model={modelStatus}
          sessionId={sessionRef.current.id} question={pendingConsentQuestion.trim()}
          chosen={chosen} setChosen={setChosen} draft={sourceDraft} update={setSourceDraft}
          audience={audience} changeAudience={ids=>{
            setAudience(ids);
            setChatMessages([]);
            setChosen([]);
            setSourceDraft(d=>({...emptySources,excluded:d.excluded,manualOnly:d.manualOnly, files:d.files?.map(f=>({...f,selected:false}))}));
            setRetryId("");setRetryRoot("");setRetryWarning("");
            setPosition(undefined);setReturnSearch(undefined);
          }}
          retryRoot={retryRoot} warning={retryWarning}
          cancel={() => { setPendingConsentQuestion(""); inputRef.current?.focus(); }}
          save={!hasFiles && !chosen.length && !savingAssignment && !clearingChat && !historySyncError
            ? () => prepareAssignment(pendingConsentQuestion) : undefined}
          send={runGlobalChat} />
      )}

      {/* Global Free-Chat Sheet (v0.1.2) */}
      {mode === "agent" && chatSheetOpen && hasConversation && (
        <div
          className={flowLabel ? "cd-dock-sheet cd-flow-panel" : "cd-dock-sheet"}
          role="region"
          aria-label="Personal Agent 对话面板"
        >
          <div className="cd-dock-sheet-head">
            <div className="cd-island-header" style={{ width: "100%" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <strong style={{ fontSize: 14.5, fontWeight: 640 }}>
                  Personal Agent
                </strong>
                <span className="cd-badge cd-badge--neutral">
                  {canvasAction ? `参考：${attachedLabel}` : scopeLabel}
                </span>
                {latestMode === "keyword" && (
                  <span className="cd-badge cd-badge--warn">仅关键词检索</span>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  disabled={clearingChat || retryingHistorySync || !!flow?.queued.length || !!flow?.checking}
                  onClick={() => void handleClearChatHistory()}
                >
                  {clearingChat ? "清空中…" : "清空对话"}
                </button>
                <button
                  type="button"
                  className="cd-icon-btn"
                  style={{ width: 28, height: 28 }}
                  aria-label="收起对话面板"
                  title="收起对话面板 (Esc)"
                  onClick={collapseChat}
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            </div>
          </div>

          <div ref={chatBody} className="cd-dock-sheet-body cd-dock-chat-body">
            {historySyncError && (
              <div className="cd-notice cd-notice--warn" role="alert" style={{ flexWrap: "wrap" }}>
                <span>{historySyncError}</span>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  disabled={retryingHistorySync || clearingChat}
                  onClick={() => void handleRetryHistorySync()}
                >
                  {retryingHistorySync ? "同步中…" : "重试同步"}
                </button>
              </div>
            )}
            {stream && flow && flowLabel && <ChatFlowPanel explain={()=>inputRef.current?.focus()} key={flowSession} stream={stream} view={flow}
              workspace={workspace} model={isAgentReady ? modelStatus ?? undefined : undefined} sources={flowSources}
              batch={batch => {setChatSheetOpen(false);onNavigate("workspace",{params:{tab:"batches",batch}});}}
              open={item => {setChatSheetOpen(false);onNavigate("workitems",{params:{item}});}}
              exclude={ref=>setSourceDraft(d=>removeSource(d,ref))} />}
            {chatMessages.map((msg) => {
              if (flow?.snapshot?.inputs?.some(i=>i.id===msg.id)) return null;
              if (msg.sender === "user" && msg.task?.startsWith("assignment_")) {
                return savingAssignment === msg.id
                  ? <div key={msg.id} role="status">{msg.text} · 等待本地保存</div>
                  : <div key={msg.id} tabIndex={-1} id={"assignment-" + msg.id} style={{flexShrink:0}}><ChatAssignment workspace={workspace} task={msg.task} messageId={msg.id}
                    stamp={msg.scopeLabel ?? ""} body={msg.text} session={sessionRef.current.id}
                    refreshTick={refreshTick} onMutated={onMutated}
                    onNavigate={(route, options) => { setChatSheetOpen(false); onNavigate(route, options); }} /></div>;
              }
              if (msg.sender === "user") {
                return (
                  <div key={msg.id} className="cd-chat-turn" tabIndex={-1} id={"chat-source-"+msg.id}>
                    <div className="cd-dock-chat-user">
                      {msg.scopeLabel?.startsWith("参考：") && <small>{msg.scopeLabel}<br /></small>}
                      {msg.text}
                    </div>
                    {msg.task?.startsWith("chat_") && <ChatMemory workspace={workspace} id={msg.id}
                      correct={!draft && !canvasAction && !thinking && !hasFiles && !chosen.length ? ()=>{
                        setDraft(msg.text);
                        inputRef.current?.focus();
                        inputRef.current?.select();
                      }:undefined}/>}
                  </div>
                );
              }
              const citations = msg.answer?.evidence?.citations ?? [];
              const expanded = Boolean(expandedCiteMsgIds[msg.id]);
              const visibleCites = expanded ? citations : citations.slice(0, 3);
              const batch = msg.answer?.batch ?? null;
              const review = msg.review ?? (msg.task && msg.answer
                ? reviewFromAnswer(msg.task, msg.answer)
                : !msg.id.startsWith("temporary_") && msg.task?.startsWith("chat_") && msg.text
                  ? { task: msg.task, pending: true } : undefined);
              // This service placeholder describes the proposal, never the current commit.
              const canvasPlaceholder = msg.text === "画布尚未更改。" && (review?.canvas || review?.pending);
              const patch = (next: Partial<ChatMessage>) => setChatMessages(rows =>
                rows.map(row => row.id === msg.id ? {...row,...next} : row));
              const original = msg.retryQuestion ?? chatMessages.find(row =>
                row.sender === "user" && msg.task && row.task === turnId(msg.task))?.text;
              return (
                <article key={msg.id} className="cd-dock-chat-card">
                  {!!msg.audience?.length && <small>共同版 · {msg.audience.length} 人 · 未对外发送</small>}
                  {msg.answer?.temporary && !msg.drawing?.receipt && !msg.drawing?.unknown && <div>
                    <strong>私人临时{msg.answer.temporary==="draft"?"草稿":"画布"} · 未写入正式记录</strong>
                    <button className="cd-chat-action" onClick={()=>patch({hiddenTemporary:!msg.hiddenTemporary})}>
                      {msg.hiddenTemporary?"恢复临时内容":"撤销临时内容"}</button>
                    <button className="cd-chat-action" onClick={()=>patch({hiddenTemporary:false,text:"已丢弃临时内容。",answer:undefined,review:{task:msg.task!},drawing:undefined,trace:undefined})}>丢弃临时内容</button>
                  </div>}
                  {!msg.hiddenTemporary && !canvasPlaceholder && msg.text && (
                    <div className="cd-dock-chat-text">
                      {renderSafeChatText(msg.text, citations, (c) => {
                        void handleLocateCitation(c);
                      })}
                    </div>
                  )}

                  {!msg.hiddenTemporary && msg.trace && <ChatSourcesUsed workspace={workspace} trace={msg.trace}
                    exclude={ref=>setSourceDraft(d=>removeSource(d,ref))} />}
                  {!msg.hiddenTemporary && citations.length > 0 && (
                    <div className="cd-dock-cite-list" aria-label="原文引文锚点">
                      {visibleCites.map((c, idx) => {
                        const isStale = Boolean(staleChunkIds[c.chunkId]);
                        return (
                          <div key={c.chunkId} className="cd-evidence-quote cd-dock-cite-item">
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div className="cd-dock-cite-meta">
                                <span className="cd-dock-cite-idx cd-tabular">[{idx + 1}]</span>
                                <span className="cd-dock-cite-source">
                                  {c.section || c.doc}
                                </span>
                              </div>
                              <p className="cd-dock-cite-excerpt">{c.body}</p>
                            </div>
                            {isStale ? (
                              <span className="cd-badge cd-badge--warn" style={{ flexShrink: 0 }}>
                                原文已变更
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="cd-btn cd-btn--ghost cd-btn--sm"
                                style={{ flexShrink: 0 }}
                                onClick={() => void handleLocateCitation(c)}
                              >
                                定位原文
                              </button>
                            )}
                          </div>
                        );
                      })}
                      {citations.length > 3 && !expanded && (
                        <button
                          type="button"
                          className="cd-btn cd-btn--ghost cd-btn--sm"
                          style={{ alignSelf: "flex-start" }}
                          onClick={() =>
                            setExpandedCiteMsgIds((prev) => ({
                              ...prev,
                              [msg.id]: true,
                            }))
                          }
                        >
                          展开其余 {citations.length - 3} 条引文
                        </button>
                      )}
                    </div>
                  )}

                  {review?.lookup && (!nodeReady || !hasModelKey) && <p role="status">模型不可用，原问题已保留。</p>}
                  {review?.lookup && original && <button className="cd-chat-action"
                    disabled={thinking || clearingChat || !nodeReady || !hasModelKey || !!pendingConsentQuestion}
                    onClick={() => {
                      setLookupDraft({...emptySources, checked:msg.requestSources?.sources ?? [],
                        excluded:msg.requestSources?.excluded ?? [], manualOnly:!!msg.requestSources?.manualOnly});
                      setLookup({task:review.task,question:original,message:msg.id});
                    }}>预览模型申请的资料</button>}
                  {review?.assignment && !!audience.length && <p role="status">交办整理仅支持私人原话，共同版未转交。</p>}
                  {review?.assignment && !audience.length && original && <button className="cd-chat-action"
                    disabled={thinking || clearingChat || !!savingAssignment || !!historySyncError || !!draft || !!chosen.length || hasFiles}
                    onClick={() => prepareAssignment(original)}>按原话整理交办</button>}
                  {!msg.hiddenTemporary && review && !(review.canvas && canvasClient) && <ChatReview audience={audience} workspace={workspace} model={modelStatus} sessionId={sessionRef.current.id}
                    state={review} question={original} disabled={thinking || clearingChat || !!pendingConsentQuestion}
                    update={next=>patch({review:next})} onMutated={onMutated} />}
                  {!msg.hiddenTemporary && review?.canvas && canvasClient && <ChatDrawing key={review.task} restored={!msg.answer} temporary={msg.answer?.temporary==="canvas"} client={canvasClient}
                    workspace={workspace} task={review.task} proposalNote={review.note} state={msg.drawing} update={drawing=>patch({drawing})}
                    open={(id, focus, revision) => {
                      setChatSheetOpen(false);
                      onNavigate("canvas", { params: { id, focus, chatTask: review.task, chatRevision: String(revision) } });
                    }} />}
                  {!msg.id.startsWith("temporary_") && msg.task && (batch?.items?.some(it=>it.source) || (msg.review?.batchId && !batch) || (!msg.answer && msg.text && !msg.reconcileTaskId && !msg.reconciledBatches?.length)) && (
                    <ChatCapture task={review?.task ?? msg.task} knownId={review?.batchId ?? batch?.batchId} workspace={workspace}
                      dock refreshTick={refreshTick} onMutated={onMutated}
                      onNavigate={(route, options) => {
                        setChatSheetOpen(false);
                        onNavigate(route,options);
                      }} />
                  )}
                  {batch && !batch.items?.some(it=>it.source) && (
                    <div className="cd-dock-batch-widget">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 600, color: "var(--cd-text)" }}>
                          已暂存批次提案 · {summarizeBatchCounts(batch)}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--cd-text-muted)" }}>
                          尚未写入本地库，确认后生效
                        </div>
                      </div>
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        onClick={() => {
                          setChatSheetOpen(false);
                          onNavigate("workspace", {
                            params: { tab: "batches", batch: batch.batchId },
                          });
                        }}
                      >
                        前往审批
                      </button>
                    </div>
                  )}

                  {msg.statusNote && !(pendingConsentQuestion && msg.statusNote === retryWarning) && (
                    <div className="cd-notice cd-notice--warn" role="status" style={{ flexWrap: "wrap" }}>
                      <span>{msg.statusNote}</span>
                      <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                        {msg.reconcileTaskId && (
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            disabled={!!reconcilingMsgId || thinking}
                            onClick={() => void handleReconcileTask(msg.id, msg.reconcileTaskId!)}
                          >
                            {reconcilingMsgId === msg.id ? "核查中…" : "核查批次状态"}
                          </button>
                        )}
                        {msg.showSettings && (
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            onClick={() => {
                              setChatSheetOpen(false);
                              onNavigate("system", "system-model");
                            }}
                          >
                            检查模型设置
                          </button>
                        )}
                        {msg.canRetry && msg.retryQuestion && (msg.retryMode === "canvas" || (msg.id === retryId && msg.retryQuestion === draft.trim() && !canvasAction)) && (
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            disabled={
                              effectiveThinking || !!reconcilingMsgId ||
                              (msg.reconciledBatches != null && msg.reconciledBatches.length > 0)
                            }
                            onClick={async () => {
                              if (msg.retryMode === "canvas") {
                                if (!canvasBridge || canvasBridge.canvasId !== msg.retryCanvasId) {
                                  const expiredMsg = "已离开原画布，请切回原画布后重新提问。";
                                  setChatMessages((prev) =>
                                    prev.map((m) =>
                                      m.id === msg.id ? { ...m, statusNote: expiredMsg, canRetry: false } : m,
                                    ),
                                  );
                                  onToast?.({ title: expiredMsg, tone: "warn" });
                                  return;
                                }
                                const expectedFp = msg.retrySelectionFingerprint ?? "";
                                const currentFp = computeCanvasSelectionFingerprint(canvasBridge);
                                if (currentFp !== expectedFp) {
                                  const expiredMsg =
                                    expectedFp === ""
                                      ? "当前已选中画布局部区域，与原全画布范围不一致，请取消选区后重试或重新发起。"
                                      : currentFp === ""
                                        ? "原画布选区已失效，请重新圈选后再试。"
                                        : "原画布选区已变更，请重新选择后再试。";
                                  setChatMessages((prev) =>
                                    prev.map((m) =>
                                      m.id === msg.id ? { ...m, statusNote: expiredMsg, canRetry: false } : m,
                                    ),
                                  );
                                  onToast?.({ title: expiredMsg, tone: "warn" });
                                  return;
                                }
                                if (msg.retryIntent) previewCanvas(msg.retryQuestion!, msg.retryIntent);
                                return;
                              }
                              void prepareChat(draft);
                            }}
                          >
                            {reconcilingMsgId === msg.id ? "核查中…" : "重试"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {msg.reconciledBatches?.map(row => (
                    <CaptureCard key={row.batchId} id={row.batchId} workspace={workspace} dock
                      refreshTick={refreshTick} onMutated={onMutated}
                      onNavigate={(route, options) => {setChatSheetOpen(false); onNavigate(route, options);}} />
                  ))}
                  {msg.reconciledBatches && msg.reconciledBatches.length > 0 && (
                    <div className="cd-dock-batch-widget">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>
                          已查到关联批次（{msg.reconciledBatches.length} 个）
                        </div>
                        <div style={{ fontSize: 12, color: "var(--cd-text-muted)" }}>
                          请以批次明细中的最新状态为准
                        </div>
                      </div>
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        onClick={() => {
                          setChatSheetOpen(false);
                          onNavigate("workspace", {
                            params: { tab: "batches", batch: msg.reconciledBatches![0].batchId },
                          });
                        }}
                      >
                        前往审批
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </div>
      )}

      {/* Canvas Selection Scope Strip (unified above bottom dock bar, zero duplicate input) */}
      {mode === "agent" && hasCanvasSelection && canvasBridge && !chatSheetOpen && (
        <div
          className="cd-dock-canvas-scope"
          role="region"
          aria-label="画布选区上下文"
        >
          <div className="cd-dock-canvas-scope-head">
            <span className="cd-dock-canvas-scope-title">
              {canvasSelectionSummary}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {canvasBridge.selectionItems.some((it) => it.frameKind === "image") && (
                <>
                  <button
                    type="button"
                    className="cd-dock-quick-chip"
                    aria-pressed={canvasBridge.includeMargin}
                    disabled={canvasBridge.submitting}
                    onClick={canvasBridge.onToggleMargin}
                  >
                    附带周边留白
                  </button>
                  <button
                    type="button"
                    className="cd-dock-quick-chip"
                    aria-pressed={canvasBridge.includeOverview}
                    disabled={canvasBridge.submitting}
                    onClick={canvasBridge.onToggleOverview}
                  >
                    附带低清全景
                  </button>
                </>
              )}
              <button
                type="button"
                className="cd-icon-btn"
                style={{ width: 24, height: 24 }}
                aria-label="清除画布选区"
                title="清除画布选区"
                onClick={canvasBridge.onClearSelection}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          </div>

          {canvasBridge.selectionItems.map((it) => {
            const cands = it.preview.candidates ?? [];
            const isAmbiguous = it.frameKind === "frame" && cands.length > 1;
            const isCross = canvasBridge.selectionItems.length > 1;
            if (!isAmbiguous && !isCross && it.frameKind !== "image") {
              return cands[0]?.excerpt ? (
                <p key={it.frameId || "single"} className="cd-dock-canvas-excerpt">
                  {cands[0].excerpt}
                </p>
              ) : null;
            }
            return (
              <div key={it.frameId || it.frameLabel} className="cd-dock-canvas-item">
                {isCross && (
                  <div className="cd-dock-canvas-item-row">
                    <span className="cd-dock-canvas-item-label">{it.frameLabel}</span>
                    <button
                      type="button"
                      className="cd-icon-btn"
                      style={{ width: 20, height: 20 }}
                      aria-label="移出本次提问范围"
                      disabled={canvasBridge.submitting}
                      onClick={() => canvasBridge.onRemoveFrame(it.frameId)}
                    >
                      <CloseIcon size={11} />
                    </button>
                  </div>
                )}
                {it.frameKind === "image" && it.preview.png && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <img
                      src={it.preview.png}
                      alt={`${it.frameLabel} 裁片缩略图`}
                      width={48}
                      height={36}
                      style={{ borderRadius: 8, objectFit: "cover" }}
                    />
                    <span className="cd-hint" style={{ margin: 0 }}>
                      外部截图局部，发送前会弹出外发确认
                    </span>
                  </div>
                )}
                {isAmbiguous && (
                  <div className="cd-dock-canvas-cands" role="group" aria-label="多义候选内容">
                    {cands.map((cand) => {
                      const checked = it.selectedKeys.includes(cand.elementKey);
                      return (
                        <label key={cand.elementKey} className="cd-dock-canvas-cand">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={canvasBridge.submitting}
                            onChange={() =>
                              canvasBridge.onToggleCandidate(it.frameId, cand.elementKey)
                            }
                          />
                          <span title={cand.excerpt}>{cand.excerpt}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}

          {canvasBridge.errorText && (
            <div className="cd-notice cd-notice--error" role="alert">
              <span>{canvasBridge.errorText}</span>
            </div>
          )}

          <div className="cd-dock-quick-row" style={{ marginBottom: 0 }}>
            <button
              type="button"
              className="cd-dock-quick-chip"
              onClick={() => setInputText("请标出这段内容中的风险或阻塞点")}
            >
              标出风险或阻塞
            </button>
            <button
              type="button"
              className="cd-dock-quick-chip"
              onClick={() => setInputText("请将这部分重点整理为清晰便签")}
            >
              整理要点便签
            </button>
            <button
              type="button"
              className="cd-dock-quick-chip"
              onClick={() =>
                canvasBridge.onOpenWidgetPrompt("根据这部分内容生成一张实时联动控件")
              }
            >
              生成联动控件
            </button>
          </div>
        </div>
      )}

      {/* History Sync Recovery Banner when chat sheet is collapsed */}
      {mode === "agent" && !chatSheetOpen && historySyncError && (
        <div className="cd-notice cd-notice--warn cd-dock-sync-warning" role="alert">
          <span>{historySyncError}</span>
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            disabled={retryingHistorySync || clearingChat}
            onClick={() => void handleRetryHistorySync()}
          >
            {retryingHistorySync ? "同步中…" : "重试同步"}
          </button>
        </div>
      )}

      {mode === "agent" && !canvasAction && !effectiveThinking && !pendingConsentQuestion && (
        <div className="cd-dock-quick-row access-launch">
          {returnSearch && <button className="cd-dock-quick-chip cd-search-return" onClick={()=>resumeSearch(returnSearch)}>返回搜索结果</button>}
          <ChatTools key={currentConsentKey} model={modelStatus} archived={onMutated} workspace={workspace} session={sessionRef.current.id} draft={sourceDraft}
            update={setSourceDraft} change={switchSession}
            disabled={!!historySyncError || !!flow?.queued.length || clearingChat || retryingHistorySync || !!savingAssignment || !!reconcilingMsgId} />
          {!inputText && !chatSheetOpen && proposals.length === 0 && (
            <>
              {hasCanvasContext && !hasCanvasSelection && isAgentReady && (
                <button
                  type="button"
                  className="cd-dock-quick-chip"
                  onClick={() => previewCanvas("生成实时联动控件", "widget")}
                >
                  生成联动控件
                </button>
              )}
              {quickChip && (
                <button
                  type="button"
                  className="cd-dock-quick-chip"
                  onClick={() => void runAgentGeneration(quickChip.kind)}
                >
                  {quickChip.label}
                </button>
              )}
            </>
          )}
          {plain && inputText.trim() && !references.composing.current && <button type="button"
            className="cd-dock-quick-chip" disabled={clearingChat || !flow?.snapshot}
            onClick={() => void prepareChat(inputText)}>选择来源与受众</button>}
          {!audience.length && inputText.trim() && !hasFiles && !chosen.length && <button type="button" className="cd-dock-quick-chip assignment-start"
            disabled={!!savingAssignment || clearingChat || !!historySyncError}
            onClick={() => prepareAssignment(inputText)}>整理交办</button>}
          {inputText.trim() && !hasFiles && !chosen.length && <AssignmentQuery workspace={workspace} query={inputText.trim()} tick={refreshTick}
            onNavigate={(route, options) => { setChatSheetOpen(false); onNavigate(route, options); }} />}
          <AccessEntry api={workspace.disclosure} />
          <AccessEntry key={refreshTick} api={workspace.disclosure} report />
        </div>
      )}
      {mode === "agent" && !chatSheetOpen && flowLabel && <div className="cd-flow-summary" role="status">
        <button className="cd-chat-action" onClick={()=>setChatSheetOpen(true)}>{flowLabel} · 查看</button>
      </div>}
      {mode === "agent" && oversized && (
        <div id="cd-input-limit" className="cd-flow-line" role="status">
          这句有 {draftBytes} 字节，最多 4096 字节。请缩短或分开发送。
        </div>
      )}
      {references.chips}
      <div ref={composer} className="cd-composer">
      {references.popup}
      {/* Floating Bottom Bar (#21 Agent <-> FTS5 Search In-Place Morph) */}
      <div className="cd-dock-bar">
        {mode === "agent" ? (
          <>
            {canvasAction ? (
              <span className="cd-dock-context-pill cd-dock-context-pill--attached" title={attachedLabel}>
                <span className="cd-canvas-compact-label">{hasCanvasSelection ? "画布选区" : "整张画布"}</span>
                <span className="cd-dock-context-pill-text">{attachedLabel}</span>
                <button type="button" className="cd-dock-context-detach"
                  aria-label={hasCanvasSelection ? "取消画布选区" : "取消整张画布操作"}
                  onClick={() => {
                    if (!draft && unavailableQuestion.current === canvasText.trim()) {
                      setDraft(canvasText);
                    }
                    unavailableQuestion.current = undefined;
                    setWholeCanvas("");
                    if (hasCanvasSelection) canvasBridge?.onClearSelection();
                    inputRef.current?.focus();
                  }}>
                  <CloseIcon size={11} />
                </button>
              </span>
            ) : hasCanvasContext ? (
              <button className="cd-dock-context-pill" onClick={()=>{
                setWholeCanvas(canvasBridge!.canvasId);
                inputRef.current?.focus();
              }}>询问画布</button>
            ) : null}

            <input
              ref={inputRef}
              type="text"
              aria-label="Personal Agent 指令输入"
              aria-invalid={oversized}
              aria-describedby={oversized ? "cd-input-limit" : undefined}
              className="cd-dock-input"
              value={inputText}
              readOnly={clearingChat}
              {...references.bindings}
              onInput={event => {
                if (!canvasAction && !event.currentTarget.value && !references.composing.current) void stream?.resume();
              }}
              onCompositionEnd={event => {
                references.bindings.onCompositionEnd(event);
                if (!canvasAction && !event.currentTarget.value) void stream?.resume();
              }}
              onFocus={activateInput}
              onClick={(event) => {
                references.bindings.onClick(event);
                activateInput();
              }}
              onKeyDown={(e) => {
                if (references.handleKey(e) || e.repeat) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSubmitAgent();
                }
              }}
              placeholder={
                isAgentReady
                  ? hasCanvasSelection
                    ? "针对已选画布内容提问，或让 Agent 标出风险与要点…"
                    : canvasAction ? "向整张画布提问…" : "向 Agent 提问，输入 @ 引用"
                  : "离线模式 · 按 ⌘K 快捷搜索本地记录，或配置 Agent"
              }
            />

            <button
              type="button"
              className="cd-dock-search-btn"
              aria-label="快捷搜索 (⌘K)"
              title="快捷搜索 (⌘K)"
              onClick={() => {
                setMode("search");
                setOfflineGuideOpen(false);
                window.requestAnimationFrame(() => inputRef.current?.focus());
              }}
            >
              <SearchIcon size={15} />
            </button>

            {effectiveThinking && !plain ? (
              <button
                type="button"
                className="cd-dock-send-btn cd-dock-stop-btn"
                aria-label="停止本次回答"
                title="停止本次回答"
                onClick={() => {
                  if (canvasBridge?.submitting) {
                    canvasBridge.onAbort();
                  } else {
                    void handleCancelActive();
                  }
                }}
              >
                <span className="cd-dock-stop-square" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                className="cd-dock-send-btn"
                aria-label="发送对话"
                title="发送对话 (Enter)"
                disabled={oversized || (!inputText.trim() && !hasFiles) || !!pendingConsentQuestion || clearingChat || (plain && !flow?.snapshot)}
                onClick={handleSubmitAgent}
              >
                <SendIcon size={15} />
              </button>
            )}
          </>
        ) : (
          <>
            <SearchIcon
              size={16}
              style={{ marginLeft: 6, color: "var(--cd-accent)" }}
            />
            <input
              ref={inputRef}
              type="search"
              aria-label="本地全文搜索"
              className="cd-dock-input"
              value={searchQuery}
              onChange={(e) => {setPosition(undefined);setReturnSearch(undefined);setSearchQuery(e.target.value)}}
              onKeyDown={(e) => {
                if(e.nativeEvent.isComposing)return;
                if(searchKeys.current?.handle(e.key))e.preventDefault();
                else if(e.key==="Escape"){
                  e.preventDefault();
                  setMode("agent");
                  setSearchQuery("");
                }
              }}
              placeholder="搜索人物、别名、交流、承诺与文档…"
              autoFocus
            />
            <button
              type="button"
              className="cd-dock-search-btn"
              aria-label="关闭本地检索 (Esc)"
              title="关闭本地检索 (Esc)"
              onClick={() => {
                setMode("agent");
                setSearchQuery("");
              }}
            >
              <CloseIcon size={15} />
            </button>
          </>
        )}
      </div>
      </div>
    </div>
  );
}
