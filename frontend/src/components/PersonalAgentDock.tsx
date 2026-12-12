import {
  useCallback,
  useEffect,
  useMemo,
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
  ChatMessage as PersistedChatMessage,
  Citation,
  ContextSnapshot,
  Entity,
  ModelStatus,
  Proposal,
  ProposalContent,
  SearchHit,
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
  labelEntityKind,
  labelPredicate,
} from "../views/organization/orgLabels";
import { CloseIcon, SearchIcon, SendIcon } from "./Icons";
import { ThinkingPixelPill } from "./ThinkingPixelPill";

export interface AgentTriggerRequest {
  kind: "extract" | "meeting_brief";
  label?: string;
  nonce: number;
}

export interface CanvasDockOutcome {
  nonce: number;
  status: "ok" | "error" | "cancelled";
  scopeLabel?: string;
  summary?: string;
  error?: string;
  retryQuestion?: string;
}

export interface CanvasDockBridge {
  canvasId: string;
  canvasTitle: string;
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
  ) => Promise<{
    status: "ok" | "pending_confirm" | "cancelled" | "error";
    summary?: string;
    error?: string;
  }>;
}

interface QueuedCommand {
  id: string;
  text: string;
  kind: "extract" | "meeting_brief" | "chat";
}

interface ChatMessage {
  id: string;
  sender: "user" | "assistant";
  text: string;
  task?: string;
  scopeLabel?: string;
  answer?: ChatAnswer;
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

function mapPersistedMessages(
  messages: PersistedChatMessage[] | null | undefined,
): ChatMessage[] {
  return (messages ?? [])
    .filter((m) => m.sender === "user" || m.sender === "assistant")
    .map<ChatMessage>((m) => ({
      id: m.id,
      sender: m.sender === "user" ? "user" : "assistant",
      text: m.text ?? "",
      ...(m.task ? { task: m.task } : {}),
      ...(m.scopeLabel ? { scopeLabel: m.scopeLabel } : {}),
      ...(m.statusNote ? { statusNote: m.statusNote } : {}),
    }));
}

function detectCanvasIntent(question: string): "annotate" | "widget" {
  return /(联动控件|实时控件|widget)/i.test(question) ? "widget" : "annotate";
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
  ) => void;
  onMutated: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

const ENTITY_LINK_RE = /\[([^\]]+)\]\(codesk:\/\/entity\/([A-Za-z0-9_-]+)\)/g;

function groupSearchHits(hits: SearchHit[]) {
  return {
    work_item: hits.filter((h) => h.ref.kind === "work_item").slice(0, 5),
    entity: hits.filter((h) => h.ref.kind === "entity").slice(0, 5),
    document: hits.filter((h) => h.ref.kind === "document").slice(0, 5),
    exchange: hits.filter((h) => h.ref.kind === "exchange").slice(0, 5),
    commitment: hits.filter((h) => h.ref.kind === "commitment").slice(0, 5),
  };
}

/** P1-8: Safe keyword highlight without dangerouslySetInnerHTML */
function highlightMatches(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q || !text) return text;
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchIdx = lowerText.indexOf(lowerQ, cursor);
  let key = 0;
  while (matchIdx !== -1) {
    if (matchIdx > cursor) {
      parts.push(text.slice(cursor, matchIdx));
    }
    parts.push(
      <mark key={key++} className="cd-search-mark">
        {text.slice(matchIdx, matchIdx + q.length)}
      </mark>,
    );
    cursor = matchIdx + q.length;
    matchIdx = lowerText.indexOf(lowerQ, cursor);
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.length > 0 ? parts : text;
}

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
  const [inputText, setInputText] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchActiveIdx, setSearchActiveIdx] = useState(0);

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
  const [contextDetached, setContextDetached] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatSheetOpen, setChatSheetOpen] = useState(false);
  const [expandedCiteMsgIds, setExpandedCiteMsgIds] = useState<Record<string, boolean>>({});
  const [staleChunkIds, setStaleChunkIds] = useState<Record<string, boolean>>({});
  const [grantedConsentKey, setGrantedConsentKey] = useState<string>("");
  const [pendingConsentQuestion, setPendingConsentQuestion] = useState<string>("");
  const [reconcilingMsgId, setReconcilingMsgId] = useState<string | null>(null);
  const [clearingChat, setClearingChat] = useState(false);
  const [historySyncError, setHistorySyncError] = useState("");
  const [retryingHistorySync, setRetryingHistorySync] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortFlagRef = useRef(false);
  const activeTaskRef = useRef<string | null>(null);
  const activeTaskEpochRef = useRef<number | null>(null);
  const lastTriggerNonceRef = useRef<number>(0);
  const lastSelectionNonceRef = useRef<number>(0);
  const lastCanvasOutcomeNonceRef = useRef<number>(0);
  const chatSessionIdRef = useRef<string>("");
  const chatSessionEpochRef = useRef<number>(0);
  const historyLoadPromiseRef = useRef<Promise<string> | null>(null);
  const persistQueueRef = useRef<Array<{ epoch: number; msg: PersistedChatMessage }>>([]);
  const persistBlockedRef = useRef<boolean>(false);
  const persistDrainingRef = useRef<boolean>(false);
  const pendingOpRef = useRef<
    Record<string, { fingerprint: string; operationId: string }>
  >({});

  const loadChatHistory = useCallback(
    (mergeExisting: boolean): Promise<string> => {
      const loadEpoch = chatSessionEpochRef.current;
      const promise = workspace
        .getChatHistory()
        .then((history) => {
          if (chatSessionEpochRef.current !== loadEpoch) {
            return chatSessionIdRef.current;
          }
          const sid = history?.sessionId ?? "";
          chatSessionIdRef.current = sid;
          if (!persistBlockedRef.current) {
            setHistorySyncError("");
          }
          const restored = mapPersistedMessages(history?.messages);
          if (restored.length > 0 || !mergeExisting) {
            setChatMessages((prev) => {
              if (!mergeExisting) return restored;
              const restoredIds = new Set(restored.map((m) => m.id));
              const localOnly = prev.filter((m) => !restoredIds.has(m.id));
              return [...restored, ...localOnly];
            });
          }
          return sid;
        })
        .catch((err) => {
          if (chatSessionEpochRef.current === loadEpoch) {
            setHistorySyncError(
              `无法读取本地对话历史，可点击重试同步。（${errorMessage(err)}）`,
            );
          }
          return chatSessionIdRef.current;
        });
      historyLoadPromiseRef.current = promise;
      return promise;
    },
    [workspace],
  );

  // Restore persisted display-only chat history from SQLite on mount
  useEffect(() => {
    void loadChatHistory(true);
  }, [loadChatHistory]);

  const drainPersistQueue = useCallback(
    async (allowUnblock = false): Promise<boolean> => {
      if (persistDrainingRef.current) return false;
      if (persistBlockedRef.current && !allowUnblock) return false;
      persistDrainingRef.current = true;
      if (allowUnblock) {
        persistBlockedRef.current = false;
      }
      try {
        while (persistQueueRef.current.length > 0) {
          const head = persistQueueRef.current[0];
          if (head.epoch !== chatSessionEpochRef.current) {
            persistQueueRef.current.shift();
            continue;
          }
          let sid = chatSessionIdRef.current;
          if (!sid && historyLoadPromiseRef.current) {
            sid = await historyLoadPromiseRef.current;
          }
          if (head.epoch !== chatSessionEpochRef.current) {
            if (persistQueueRef.current[0] === head) {
              persistQueueRef.current.shift();
            }
            continue;
          }
          if (!sid) {
            persistBlockedRef.current = true;
            setHistorySyncError(
              "对话历史尚未连接本地存储，当前记录未保存，请点击重试同步。",
            );
            return false;
          }
          try {
            await workspace.appendChatMessage(sid, head.msg);
            if (persistQueueRef.current[0] === head) {
              persistQueueRef.current.shift();
            }
          } catch (err) {
            if (head.epoch !== chatSessionEpochRef.current) {
              if (persistQueueRef.current[0] === head) {
                persistQueueRef.current.shift();
              }
              continue;
            }
            persistBlockedRef.current = true;
            setHistorySyncError(
              `部分对话未能保存到本地存储，后续记录已暂停写入以保持顺序，请点击重试同步。（${errorMessage(err)}）`,
            );
            return false;
          }
        }
        setHistorySyncError("");
        return true;
      } finally {
        persistDrainingRef.current = false;
      }
    },
    [workspace],
  );

  const persistDisplayMessage = useCallback(
    (targetEpoch: number, msg: PersistedChatMessage) => {
      if (chatSessionEpochRef.current !== targetEpoch) return;
      const payload: PersistedChatMessage = {
        id: msg.id,
        sender: msg.sender,
        text: msg.text,
        ...(msg.task ? { task: msg.task } : {}),
        ...(msg.scopeLabel ? { scopeLabel: msg.scopeLabel } : {}),
        ...(msg.statusNote ? { statusNote: msg.statusNote } : {}),
      };
      persistQueueRef.current.push({ epoch: targetEpoch, msg: payload });
      if (!persistBlockedRef.current) {
        void drainPersistQueue(false);
      }
    },
    [drainPersistQueue],
  );

  const handleRetryHistorySync = useCallback(async () => {
    if (retryingHistorySync) return;
    setRetryingHistorySync(true);
    try {
      if (!chatSessionIdRef.current) {
        const sid = await loadChatHistory(true);
        if (!sid) return;
      }
      await drainPersistQueue(true);
    } finally {
      setRetryingHistorySync(false);
    }
  }, [drainPersistQueue, loadChatHistory, retryingHistorySync]);

  const handleClearChatHistory = useCallback(async () => {
    if (clearingChat) return;
    setClearingChat(true);
    try {
      if (historyLoadPromiseRef.current) {
        await historyLoadPromiseRef.current;
      }
      if (!persistBlockedRef.current && persistQueueRef.current.length > 0) {
        await drainPersistQueue(false);
      }
      if (!chatSessionIdRef.current) {
        const latest = await workspace.getChatHistory();
        chatSessionIdRef.current = latest?.sessionId ?? "";
      }
      const nextSession = await workspace.clearChatHistory(chatSessionIdRef.current);
      chatSessionEpochRef.current += 1;
      chatSessionIdRef.current = nextSession;
      persistQueueRef.current = [];
      persistBlockedRef.current = false;
      setHistorySyncError("");
      setChatMessages([]);
      setChatSheetOpen(false);
    } catch (err) {
      let reconciledOk = false;
      try {
        const reconciled = await workspace.getChatHistory();
        chatSessionIdRef.current = reconciled?.sessionId ?? "";
        const restored = mapPersistedMessages(reconciled?.messages);
        setChatMessages(restored);
        if (restored.length === 0) setChatSheetOpen(false);
        reconciledOk = true;
        if (!persistBlockedRef.current) {
          setHistorySyncError("");
        }
      } catch (reconcileErr) {
        setHistorySyncError(
          `清空对话失败且未能重新同步本地记录，请点击重试同步。（${errorMessage(reconcileErr)}）`,
        );
      }
      onToast?.({
        title: reconciledOk
          ? "清空对话未完成，已重新同步本地记录"
          : "清空对话失败，且未能重新同步本地记录",
        detail: errorMessage(err),
        tone: reconciledOk ? "warn" : "error",
      });
    } finally {
      setClearingChat(false);
    }
  }, [clearingChat, drainPersistQueue, workspace, onToast]);

  // Reset manual context detach when user navigates to a different page object or canvas
  const contextRefKey = `${contextSnapshot?.ref.kind ?? ""}:${contextSnapshot?.ref.id ?? ""}:${canvasBridge?.canvasId ?? ""}`;
  useEffect(() => {
    setContextDetached(false);
  }, [contextRefKey]);

  // When canvas lasso selection updates, auto-attach and focus unified bottom input
  useEffect(() => {
    const nonce = canvasBridge?.selectionNonce ?? 0;
    if (!nonce || nonce === lastSelectionNonceRef.current) return;
    lastSelectionNonceRef.current = nonce;
    if ((canvasBridge?.selectionItems.length ?? 0) > 0) {
      setContextDetached(false);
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
    const targetEpoch = chatSessionEpochRef.current;
    const msgId = createOperationId("a");
    if (outcome.status === "ok" && outcome.summary) {
      const nextMsg: ChatMessage = {
        id: msgId,
        sender: "assistant",
        text: outcome.summary,
        scopeLabel: outcome.scopeLabel ?? "参考：画布选区",
      };
      setChatMessages((prev) => [...prev, nextMsg]);
      persistDisplayMessage(targetEpoch, {
        id: msgId,
        sender: "assistant",
        text: nextMsg.text,
        scopeLabel: nextMsg.scopeLabel,
      });
    } else if (outcome.status === "error" && outcome.error) {
      const classified = classifyAgentError(outcome.error);
      const nextMsg: ChatMessage = {
        id: msgId,
        sender: "assistant",
        text: "",
        scopeLabel: outcome.scopeLabel ?? "参考：画布选区",
        statusNote: classified.message,
        canRetry: Boolean(outcome.retryQuestion),
        retryQuestion: outcome.retryQuestion,
        retryMode: "canvas",
        retryCanvasId: canvasBridge?.canvasId,
        retrySelectionFingerprint: computeCanvasSelectionFingerprint(canvasBridge),
        retryIntent: detectCanvasIntent(outcome.retryQuestion ?? ""),
        showSettings: classified.showSettings,
      };
      setChatMessages((prev) => [...prev, nextMsg]);
      persistDisplayMessage(targetEpoch, {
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

  const entityMap = useMemo(() => {
    const m = new Map<string, Entity>();
    for (const e of entities) m.set(e.ref.id, e);
    return m;
  }, [entities]);

  // Global Cmd+K / Ctrl+K shortcut for instant #21 search morph
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setMode("search");
        setOfflineGuideOpen(false);
        window.requestAnimationFrame(() => inputRef.current?.focus());
      } else if (e.key === "Escape") {
        if (mode === "search") {
          setMode("agent");
          setSearchQuery("");
        } else if (offlineGuideOpen) {
          setOfflineGuideOpen(false);
        } else if (chatSheetOpen) {
          setChatSheetOpen(false);
        } else if (proposals.length > 0) {
          setProposals([]);
          setActiveRun(null);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, offlineGuideOpen, chatSheetOpen, proposals.length]);

  // Offline FTS5 search in search mode (150ms debounce)
  useEffect(() => {
    if (mode !== "search") return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits([]);
      setSearchActiveIdx(0);
      return;
    }
    const timer = window.setTimeout(() => {
      workspace
        .search(q)
        .then((hits) => {
          setSearchHits(hits);
          setSearchActiveIdx(0);
        })
        .catch(() => setSearchHits([]));
    }, 150);
    return () => window.clearTimeout(timer);
  }, [workspace, mode, searchQuery]);

  const hasCanvasSelection = Boolean(
    canvasBridge && canvasBridge.selectionItems.length > 0,
  );
  const hasCanvasContext = Boolean(canvasBridge?.canvasId);
  const hasPageObject = Boolean(contextSnapshot?.ref.kind) || hasCanvasContext;
  const attachPageContext = hasCanvasSelection || (hasPageObject && !contextDetached);

  const currentConsentKey = useMemo(() => {
    const scopePart = attachPageContext
      ? `page:${contextSnapshot?.ref.kind ?? ""}:${contextSnapshot?.ref.id ?? ""}`
      : "workspace";
    return `${modelStatus?.provider ?? ""}|${modelStatus?.baseUrl ?? ""}|${modelStatus?.model ?? ""}|${scopePart}`;
  }, [modelStatus, attachPageContext, contextSnapshot]);

  // Invalidate prior consent automatically whenever model target or scope changes
  useEffect(() => {
    if (grantedConsentKey && grantedConsentKey !== currentConsentKey) {
      setGrantedConsentKey("");
    }
  }, [currentConsentKey, grantedConsentKey]);

  const handleReconcileTask = useCallback(
    async (msgId: string, taskId: string): Promise<{ ok: boolean; count: number }> => {
      setReconcilingMsgId(msgId);
      try {
        const list = await workspace.batchesByTask(taskId);
        setChatMessages((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? {
                  ...m,
                  reconciledBatches: list,
                  statusNote:
                    list.length > 0
                      ? `已查到 ${list.length} 个关联批次，请先查看后再决定是否重试`
                      : "未查到关联批次（取消状态仍未确认，无法据此判定后台已停止，请确认后再重试）",
                }
              : m,
          ),
        );
        return { ok: true, count: list.length };
      } catch (err) {
        setChatMessages((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? {
                  ...m,
                  statusNote: `按任务核查批次失败：${errorMessage(err)}（已阻止盲目重发）`,
                }
              : m,
          ),
        );
        return { ok: false, count: -1 };
      } finally {
        setReconcilingMsgId(null);
      }
    },
    [workspace],
  );

  const handleCancelActive = useCallback(async () => {
    const taskId = activeTaskRef.current;
    const taskEpoch = activeTaskEpochRef.current ?? chatSessionEpochRef.current;
    if (!taskId) {
      abortFlagRef.current = true;
      setThinking(false);
      setQueue([]);
      return;
    }
    abortFlagRef.current = true;
    setQueue([]);
    let confirmedCancelled = false;
    try {
      confirmedCancelled = await workspace.cancelChat(taskId);
    } catch {
      confirmedCancelled = false;
    }
    // Only update active state if user has not already started a newer task B
    if (activeTaskRef.current === taskId) {
      activeTaskRef.current = null;
      activeTaskEpochRef.current = null;
      setThinking(false);
    }
    // Strict session-epoch isolation: drop late CancelChat result if session was cleared/switched
    if (chatSessionEpochRef.current !== taskEpoch) {
      return;
    }
    const cancelMsgId = createOperationId("msg");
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
        canRetry: true,
        retryQuestion:
          [...prev].reverse().find((m) => m.sender === "user" && m.task === taskId)?.text ??
          [...prev].reverse().find((m) => m.sender === "user")?.text ??
          "",
        retryMode: "global",
        ...(confirmedCancelled ? {} : { reconcileTaskId: taskId }),
      },
    ]);
    persistDisplayMessage(taskEpoch, {
      id: cancelMsgId,
      sender: "assistant",
      text: "",
      task: taskId,
      statusNote: cancelNote,
    });
    setChatSheetOpen(true);
  }, [workspace, persistDisplayMessage]);

  const runGlobalChat = useCallback(
    async (question: string, explicitConsent = false) => {
      if (!nodeReady || !hasModelKey) {
        setOfflineGuideOpen(true);
        setNetworkError("");
        return;
      }
      const trimmed = question.trim();
      if (!trimmed) return;

      if (!explicitConsent && grantedConsentKey !== currentConsentKey) {
        setPendingConsentQuestion(trimmed);
        setChatSheetOpen(true);
        return;
      }

      const taskId = createOperationId("chat");
      const targetEpoch = chatSessionEpochRef.current;
      const scopeLabel = attachPageContext
        ? `参考：${contextSnapshot?.label || contextSnapshot?.ref.kind || "当前对象"}`
        : "全局对话";
      const userMsgId = createOperationId("u");

      abortFlagRef.current = false;
      activeTaskRef.current = taskId;
      activeTaskEpochRef.current = targetEpoch;
      setPendingConsentQuestion("");
      setOfflineGuideOpen(false);
      setNetworkError("");
      setChatSheetOpen(true);
      setChatMessages((prev) => [
        ...prev,
        { id: userMsgId, sender: "user", text: trimmed, task: taskId, scopeLabel },
      ]);
      persistDisplayMessage(targetEpoch, {
        id: userMsgId,
        sender: "user",
        text: trimmed,
        task: taskId,
        scopeLabel,
      });
      setThinking(true);
      setThinkingLabel("正在检索相关资料…");

      try {
        const answer = await workspace.chat({
          task: taskId,
          question: trimmed,
          ...(attachPageContext && contextSnapshot?.ref.kind
            ? { page: contextSnapshot.ref }
            : {}),
          confirmed: true,
          scope: "workspace",
          baseUrl: modelStatus?.baseUrl ?? "",
          model: modelStatus?.model ?? "",
        });
        // Strict taskId & clear-epoch isolation: drop stale responses after cancel, clear, or newer request B
        if (activeTaskRef.current !== taskId || chatSessionEpochRef.current !== targetEpoch) {
          return;
        }
        const assistantMsgId = createOperationId("a");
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
            answer,
            statusNote: truncatedNote,
            canRetry: Boolean(answer.truncated),
            retryQuestion: trimmed,
            retryMode: "global",
          },
        ]);
        persistDisplayMessage(targetEpoch, {
          id: assistantMsgId,
          sender: "assistant",
          text: answer.text,
          task: taskId,
          scopeLabel,
          statusNote: truncatedNote,
        });
        if (answer.batch) {
          onMutated();
        }
      } catch (err) {
        // Strict taskId & clear-epoch isolation: never leak late rejection from task A into task B or post-clear session
        if (activeTaskRef.current !== taskId || chatSessionEpochRef.current !== targetEpoch) {
          return;
        }
        const classified = classifyAgentError(err);
        const assistantMsgId = createOperationId("a");
        setChatMessages((prev) => [
          ...prev,
          {
            id: assistantMsgId,
            sender: "assistant",
            text: "",
            task: taskId,
            scopeLabel,
            statusNote: classified.message,
            canRetry: true,
            retryQuestion: trimmed,
            retryMode: "global",
            showSettings: classified.showSettings,
            ...(classified.needsReconcile ? { reconcileTaskId: taskId } : {}),
          },
        ]);
        persistDisplayMessage(targetEpoch, {
          id: assistantMsgId,
          sender: "assistant",
          text: "",
          task: taskId,
          scopeLabel,
          statusNote: classified.message,
        });
      } finally {
        if (activeTaskRef.current === taskId) {
          activeTaskRef.current = null;
          activeTaskEpochRef.current = null;
          setThinking(false);
        }
      }
    },
    [
      nodeReady,
      hasModelKey,
      grantedConsentKey,
      currentConsentKey,
      attachPageContext,
      contextSnapshot,
      workspace,
      modelStatus,
      onMutated,
      persistDisplayMessage,
    ],
  );

  const runAgentGeneration = useCallback(
    async (kind: "extract" | "meeting_brief", labelHint?: string) => {
      if (!nodeReady || !hasModelKey) {
        setOfflineGuideOpen(true);
        setNetworkError("");
        return;
      }
      const generation = contextSnapshot?.generation ?? 0;
      if (!generation || !contextSnapshot?.ref.kind) {
        await runGlobalChat(
          labelHint ||
            (kind === "meeting_brief"
              ? "整理最近沟通要点与会前准备"
              : "整理工作空间中的关键事实与待办提案"),
        );
        return;
      }

      abortFlagRef.current = false;
      setOfflineGuideOpen(false);
      setNetworkError("");
      setThinking(true);
      setThinkingLabel(
        kind === "meeting_brief"
          ? `正在结合「${labelHint || contextSnapshot.label || "当前人物"}」的档案整理会前简报…`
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
    [nodeReady, hasModelKey, contextSnapshot, workspace, onToast, runGlobalChat],
  );

  // Process queued commands sequentially (#19)
  useEffect(() => {
    if (thinking || queue.length === 0) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    if (next.kind === "chat") {
      void runGlobalChat(next.text);
    } else {
      void runAgentGeneration(next.kind, next.text);
    }
  }, [thinking, queue, runAgentGeneration, runGlobalChat]);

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
        },
      ]);
    } else {
      void runAgentGeneration(externalTrigger.kind, externalTrigger.label);
    }
  }, [externalTrigger, thinking, runAgentGeneration]);

  const runCanvasPrompt = useCallback(
    async (question: string, explicitIntent?: "annotate" | "widget") => {
      if (!canvasBridge) return;
      const trimmed = question.trim();
      if (!trimmed) return;
      const intent = explicitIntent ?? detectCanvasIntent(trimmed);
      const targetEpoch = chatSessionEpochRef.current;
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
      persistDisplayMessage(targetEpoch, {
        id: userMsgId,
        sender: "user",
        text: trimmed,
        scopeLabel,
      });

      const res = await canvasBridge.onSubmitPrompt(trimmed, intent);
      if (
        res.status === "pending_confirm" ||
        res.status === "cancelled" ||
        chatSessionEpochRef.current !== targetEpoch
      ) {
        return;
      }
      const assistantMsgId = createOperationId("a");
      if (res.status === "ok" && res.summary) {
        setChatMessages((prev) => [
          ...prev,
          {
            id: assistantMsgId,
            sender: "assistant",
            text: res.summary!,
            scopeLabel,
          },
        ]);
        persistDisplayMessage(targetEpoch, {
          id: assistantMsgId,
          sender: "assistant",
          text: res.summary,
          scopeLabel,
        });
      } else if (res.status === "error") {
        const classified = classifyAgentError(res.error ?? "画布提问失败");
        setChatMessages((prev) => [
          ...prev,
          {
            id: assistantMsgId,
            sender: "assistant",
            text: "",
            scopeLabel,
            statusNote: classified.message,
            canRetry: true,
            retryQuestion: trimmed,
            retryMode: "canvas",
            retryCanvasId: targetCanvasId,
            retrySelectionFingerprint: selectionFingerprint,
            retryIntent: intent,
            showSettings: classified.showSettings,
          },
        ]);
        setChatSheetOpen(true);
        persistDisplayMessage(targetEpoch, {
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

  const handleSubmitAgent = () => {
    const trimmed = inputText.trim();
    if (!nodeReady || !hasModelKey) {
      setOfflineGuideOpen(true);
      return;
    }
    if (!trimmed) return;
    if (canvasBridge && attachPageContext) {
      const missingSelection = canvasBridge.selectionItems.some(
        (it) =>
          it.frameKind === "frame" &&
          (it.preview.candidates?.length ?? 0) > 0 &&
          it.selectedKeys.length === 0,
      );
      if (missingSelection || canvasBridge.submitting || canvasBridge.offline) {
        return;
      }
      setInputText("");
      void runCanvasPrompt(trimmed);
      return;
    }
    setInputText("");
    if (thinking) {
      setQueue((prev) => [
        ...prev,
        { id: createOperationId("q"), text: trimmed, kind: "chat" },
      ]);
      return;
    }
    void runGlobalChat(trimmed);
  };

  const handleLocateCitation = useCallback(
    async (citation: Citation) => {
      try {
        const verified = await workspace.source(citation.chunkId);
        if (!verified || verified.quoteHash !== citation.quoteHash) {
          setStaleChunkIds((prev) => ({ ...prev, [citation.chunkId]: true }));
          return;
        }
        onLocateSource("document", verified.doc, verified.start, verified.end);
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

  const handleNavigateHit = async (hit: SearchHit) => {
    setMode("agent");
    setSearchQuery("");
    if (hit.ref.kind === "work_item") {
      onNavigate("workitems", { params: { item: hit.ref.id } });
    } else if (hit.ref.kind === "entity") {
      await handleOpenEntityChip(hit.ref.id);
    } else if (hit.ref.kind === "document") {
      onNavigate("documents", { params: { doc: hit.ref.id } });
    } else if (hit.ref.kind === "exchange") {
      onNavigate("organization", {
        params: { tab: "exchanges", exchange: hit.ref.id },
      });
    } else if (hit.ref.kind === "commitment") {
      onNavigate("organization", { params: { tab: "commitments" } });
    }
  };

  const groupedHits = useMemo(() => groupSearchHits(searchHits), [searchHits]);
  const flatVisibleHits = useMemo(
    () => [
      ...groupedHits.work_item,
      ...groupedHits.entity,
      ...groupedHits.document,
      ...groupedHits.exchange,
      ...groupedHits.commitment,
    ],
    [groupedHits],
  );

  const pendingCount = proposals.filter((p) => p.state === "pending").length;
  const acceptedCount = proposals.filter((p) => p.state === "accepted").length;
  const isBriefingSheet =
    activeRun?.kind === "meeting_brief" ||
    (proposals.length === 1 && proposals[0].kind === "document");

  const fallbackContextLabel = (kind: string): string => {
    switch (kind) {
      case "work_item":
        return "当前工作事项";
      case "entity":
        return "当前档案";
      case "document":
        return "当前文档";
      case "exchange":
        return "当前交流";
      default:
        return "当前对象";
    }
  };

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

  const attachedLabel = hasCanvasSelection
    ? canvasSelectionSummary
    : hasCanvasContext
      ? `当前画布${canvasBridge?.canvasTitle ? ` · ${canvasBridge.canvasTitle}` : ""}`
      : contextSnapshot?.label
        ? contextSnapshot.label
        : contextSnapshot?.ref.kind
          ? fallbackContextLabel(contextSnapshot.ref.kind)
          : "";

  const quickChip =
    !hasCanvasContext && attachPageContext && contextSnapshot?.ref.kind === "entity"
      ? { label: "会前准备", kind: "meeting_brief" as const }
      : !hasCanvasContext &&
          attachPageContext &&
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

  const isExpanded =
    mode === "search" ||
    chatSheetOpen ||
    Boolean(pendingConsentQuestion) ||
    proposals.length > 0 ||
    offlineGuideOpen ||
    Boolean(networkError) ||
    hasCanvasSelection;

  return (
    <div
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
            {!searchQuery.trim() ? (
              <p className="cd-hint" style={{ margin: 0 }}>
                支持离线全文搜索人物、别名、交流、双向承诺与本地文档。
              </p>
            ) : flatVisibleHits.length === 0 ? (
              <div style={{ padding: "6px 4px" }}>
                <p style={{ margin: 0, fontWeight: 580, fontSize: 13.5 }}>
                  未找到与「{searchQuery.trim()}」相关的本地记录
                </p>
                <p className="cd-hint" style={{ margin: "4px 0 0" }}>
                  试试人物别名、项目名称或更短的关键词
                </p>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {(
                  [
                    ["work_item", "工作事项", groupedHits.work_item],
                    ["entity", "人物与别名", groupedHits.entity],
                    ["document", "文档", groupedHits.document],
                    ["exchange", "交流记录", groupedHits.exchange],
                    ["commitment", "双向承诺", groupedHits.commitment],
                  ] as const
                ).map(([groupKey, groupTitle, items]) =>
                  items.length === 0 ? null : (
                    <div key={groupKey}>
                      <div className="cd-search-group-title">{groupTitle}</div>
                      {items.map((hit) => {
                        const flatIdx = flatVisibleHits.indexOf(hit);
                        const ent =
                          hit.ref.kind === "entity"
                            ? entityMap.get(hit.ref.id)
                            : undefined;
                        // P1-8: Avoid repeating entity name in alias snippet
                        const cleanTitle = hit.title || hit.ref.id;
                        const isRedundantAlias =
                          ent &&
                          hit.snippet &&
                          (hit.snippet.trim() === cleanTitle ||
                            hit.snippet.trim() === `别名命中：${cleanTitle}` ||
                            hit.snippet.trim() === `别名/名称命中：${cleanTitle}`);

                        return (
                          <button
                            key={`${hit.ref.kind}-${hit.ref.id}`}
                            type="button"
                            className={`cd-search-hit ${
                              flatIdx === searchActiveIdx ? "is-active" : ""
                            }`}
                            onMouseEnter={() => setSearchActiveIdx(flatIdx)}
                            onClick={() => void handleNavigateHit(hit)}
                          >
                            <span
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 8,
                                fontSize: 13.5,
                                fontWeight: 580,
                                color: "var(--cd-text)",
                              }}
                            >
                              <span>
                                {highlightMatches(cleanTitle, searchQuery)}
                              </span>
                              {ent && (
                                <span className="cd-badge cd-badge--neutral">
                                  {labelEntityKind(ent.kind)}
                                </span>
                              )}
                            </span>
                            {hit.snippet && !isRedundantAlias && (
                              <span
                                style={{
                                  fontSize: 12,
                                  color: "var(--cd-text-muted)",
                                }}
                              >
                                {highlightMatches(hit.snippet, searchQuery)}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ),
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Offline / Missing Node / Missing Key Graceful Guide (P0-3) */}
      {mode === "agent" && offlineGuideOpen && (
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

      {/* Explicit Remote Model & Workspace Scope Consent Card (DEA-726 Decision 3) */}
      {mode === "agent" && pendingConsentQuestion && (
        <div className="cd-dock-sheet" role="dialog" aria-label="确认远端模型与检索范围授权">
          <div className="cd-dock-sheet-head">
            <div className="cd-island-header" style={{ width: "100%" }}>
              <strong style={{ fontSize: 14.5, fontWeight: 640 }}>
                确认向远端模型发送工作空间检索请求
              </strong>
              <button
                type="button"
                className="cd-icon-btn"
                style={{ width: 28, height: 28 }}
                aria-label="取消授权"
                onClick={() => setPendingConsentQuestion("")}
              >
                <CloseIcon size={14} />
              </button>
            </div>
          </div>
          <div className="cd-dock-sheet-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="cd-tint-box" style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
              <div>
                <strong>目标模型：</strong>
                {modelStatus?.model || "未命名模型"}（{modelStatus?.provider || "未知提供方"}）
              </div>
              <div style={{ fontFamily: "var(--cd-font-mono)", fontSize: 12, color: "var(--cd-text-secondary)", overflowWrap: "anywhere" }}>
                API Base URL：{modelStatus?.baseUrl || "未配置"}
              </div>
              <div>
                <strong>授权范围：</strong>
                {attachPageContext ? `参考「${attachedLabel}」+ 全库工作空间检索` : "全库工作空间检索"}
              </div>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--cd-text-secondary)" }}>
              本次提问：{pendingConsentQuestion}（模型或范围变更时将重新要求授权）
            </div>
          </div>
          <div className="cd-dock-sheet-foot">
            <div className="cd-actions" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => setPendingConsentQuestion("")}
              >
                取消
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--primary cd-btn--sm"
                onClick={() => {
                  const q = pendingConsentQuestion;
                  setGrantedConsentKey(currentConsentKey);
                  void runGlobalChat(q, true);
                }}
              >
                确认授权并发送
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global Free-Chat Sheet (v0.1.2) */}
      {mode === "agent" && !pendingConsentQuestion && chatSheetOpen && chatMessages.length > 0 && (
        <div
          className="cd-dock-sheet"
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
                  {attachPageContext ? `参考：${attachedLabel}` : "全局对话"}
                </span>
                {latestMode === "keyword" && (
                  <span className="cd-badge cd-badge--warn">仅关键词检索</span>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  disabled={clearingChat}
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
                  onClick={() => setChatSheetOpen(false)}
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            </div>
          </div>

          <div className="cd-dock-sheet-body cd-dock-chat-body">
            {historySyncError && (
              <div className="cd-notice cd-notice--warn" role="alert" style={{ flexWrap: "wrap" }}>
                <span>{historySyncError}</span>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  disabled={retryingHistorySync}
                  onClick={() => void handleRetryHistorySync()}
                >
                  {retryingHistorySync ? "同步中…" : "重试同步"}
                </button>
              </div>
            )}
            {chatMessages.map((msg) => {
              if (msg.sender === "user") {
                return (
                  <div key={msg.id} className="cd-dock-chat-user">
                    {msg.text}
                  </div>
                );
              }
              const citations = msg.answer?.evidence?.citations ?? [];
              const expanded = Boolean(expandedCiteMsgIds[msg.id]);
              const visibleCites = expanded ? citations : citations.slice(0, 3);
              const batch = msg.answer?.batch ?? null;
              return (
                <article key={msg.id} className="cd-dock-chat-card">
                  {msg.text && (
                    <div className="cd-dock-chat-text">
                      {renderSafeChatText(msg.text, citations, (c) => {
                        void handleLocateCitation(c);
                      })}
                    </div>
                  )}

                  {citations.length > 0 && (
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

                  {batch && (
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
                          onNavigate("inbox", {
                            params: { tab: "batches", batch: batch.batchId },
                          });
                        }}
                      >
                        前往审批
                      </button>
                    </div>
                  )}

                  {msg.statusNote && (
                    <div className="cd-notice cd-notice--warn" role="status" style={{ flexWrap: "wrap" }}>
                      <span>{msg.statusNote}</span>
                      <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                        {msg.reconcileTaskId && (
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            disabled={reconcilingMsgId === msg.id}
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
                        {msg.canRetry && msg.retryQuestion && (
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            disabled={
                              reconcilingMsgId === msg.id ||
                              (msg.reconciledBatches != null && msg.reconciledBatches.length > 0)
                            }
                            onClick={async () => {
                              if (msg.reconcileTaskId) {
                                const check = await handleReconcileTask(msg.id, msg.reconcileTaskId);
                                if (!check.ok || check.count > 0) return;
                              }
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
                                void runCanvasPrompt(
                                  msg.retryQuestion!,
                                  msg.retryIntent ?? detectCanvasIntent(msg.retryQuestion!),
                                );
                                return;
                              }
                              void runGlobalChat(msg.retryQuestion!);
                            }}
                          >
                            {reconcilingMsgId === msg.id ? "核查中…" : "重试"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {msg.reconciledBatches && msg.reconciledBatches.length > 0 && (
                    <div className="cd-dock-batch-widget">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>
                          已查到关联批次（{msg.reconciledBatches.length} 个）
                        </div>
                        <div style={{ fontSize: 12, color: "var(--cd-text-muted)" }}>
                          状态：{msg.reconciledBatches.map((b) => b.state).join(" / ")}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        onClick={() => {
                          setChatSheetOpen(false);
                          onNavigate("inbox", {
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
        <div className="cd-notice cd-notice--warn" role="alert" style={{ flexWrap: "wrap" }}>
          <span>{historySyncError}</span>
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            disabled={retryingHistorySync}
            onClick={() => void handleRetryHistorySync()}
          >
            {retryingHistorySync ? "同步中…" : "重试同步"}
          </button>
        </div>
      )}

      {/* Unselected Canvas Quick Widget Chip (unified dock path for live widget generation) */}
      {mode === "agent" &&
        !inputText &&
        !chatSheetOpen &&
        proposals.length === 0 &&
        hasCanvasContext &&
        !hasCanvasSelection &&
        attachPageContext &&
        isAgentReady && (
          <div className="cd-dock-quick-row">
            <button
              type="button"
              className="cd-dock-quick-chip"
              onClick={() => void runCanvasPrompt("根据工作空间资料生成实时联动控件", "widget")}
            >
              生成联动控件
            </button>
          </div>
        )}

      {/* Demoted Single-Page Quick Prompt Chip (above dock bar, never compresses input) */}
      {mode === "agent" && !inputText && !chatSheetOpen && proposals.length === 0 && quickChip && (
        <div className="cd-dock-quick-row">
          <button
            type="button"
            className="cd-dock-quick-chip"
            onClick={() => void runAgentGeneration(quickChip.kind)}
          >
            {quickChip.label}
          </button>
        </div>
      )}

      {/* Floating Bottom Bar (#21 Agent <-> FTS5 Search In-Place Morph) */}
      <div className="cd-dock-bar">
        {mode === "agent" ? (
          <>
            {attachPageContext ? (
              <span
                className="cd-dock-context-pill cd-dock-context-pill--attached"
                title={`已附带当前上下文：${attachedLabel}`}
              >
                <span className="cd-dock-context-pill-text">
                  {hasCanvasSelection ? attachedLabel : `附带：${attachedLabel}`}
                </span>
                <button
                  type="button"
                  className="cd-dock-context-detach"
                  aria-label={
                    hasCanvasSelection
                      ? "取消画布选区"
                      : "解除当前页面限定，改为全局对话"
                  }
                  title={hasCanvasSelection ? "取消画布选区" : "解除限定，改为全局对话"}
                  onClick={() => {
                    if (hasCanvasSelection && canvasBridge) {
                      canvasBridge.onClearSelection();
                    } else {
                      setContextDetached(true);
                    }
                  }}
                >
                  <CloseIcon size={11} />
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="cd-dock-context-pill cd-dock-context-pill--global"
                title={
                  hasPageObject
                    ? "点击重新附带当前页面作为参考"
                    : "全局对话模式"
                }
                onClick={() => {
                  if (hasPageObject) setContextDetached(false);
                }}
              >
                全局对话
              </button>
            )}

            <input
              ref={inputRef}
              type="text"
              aria-label="Personal Agent 指令输入"
              className="cd-dock-input"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onFocus={() => {
                if (!isAgentReady && !inputText) {
                  setOfflineGuideOpen(true);
                } else if (chatMessages.length > 0 && !chatSheetOpen && !hasCanvasSelection) {
                  setChatSheetOpen(true);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSubmitAgent();
                }
              }}
              placeholder={
                isAgentReady
                  ? hasCanvasSelection
                    ? "针对已选画布内容提问，或让 Agent 标出风险与要点…"
                    : hasCanvasContext && attachPageContext
                      ? "在当前画布直接提问、绘制流程或生成联动控件…"
                      : attachPageContext
                        ? "向 Agent 提问（参考当前对象，可全局对话）…"
                        : "随时向 Agent 提问，或输入整理需求…"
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

            {effectiveThinking ? (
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
                disabled={!inputText.trim()}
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
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" && flatVisibleHits.length > 0) {
                  e.preventDefault();
                  setSearchActiveIdx((i) => (i + 1) % flatVisibleHits.length);
                } else if (e.key === "ArrowUp" && flatVisibleHits.length > 0) {
                  e.preventDefault();
                  setSearchActiveIdx(
                    (i) =>
                      (i - 1 + flatVisibleHits.length) % flatVisibleHits.length,
                  );
                } else if (e.key === "Enter" && flatVisibleHits.length > 0) {
                  e.preventDefault();
                  void handleNavigateHit(
                    flatVisibleHits[searchActiveIdx] ?? flatVisibleHits[0],
                  );
                } else if (e.key === "Escape") {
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
  );
}
