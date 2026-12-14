import { dismissOnEscape, dockOrDialogActive, modalLayer, menuLayer, historyLayer } from "../components/overlay";
import { useDrawerTrigger, useRailDrawer } from "../components/useRailDrawer";
import { AccessEntry } from "../access/AccessEntry";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  BatchItem,
  Document,
  DocumentSummary,
  Entity,
  EntryRow,
  FolderRow,
  ObjectLink,
  Ref,
  SearchHit,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  CloseIcon,
  DownloadIcon,
  HistoryIcon,
  MoreIcon,
  PlusIcon,
  SparklesIcon,
  TrashIcon,
  UploadIcon,
  WorkItemsIcon,
} from "../components/Icons";
import { sourceRange } from "../editor/anchor";
import { documentSave } from "../editor/documentSave";
import { MarkdownEditor } from "../editor/MarkdownEditor";
import { archiveImage } from "../editor/archive";
import { MarkdownCodeMirror } from "../components/MarkdownCodeMirror";
import { SendToCanvasPopover } from "../components/SendToCanvasPopover";
import { applyReceipt, planArchive, prepareArchive, type ArchiveItem } from "./documentArchive";
import { wailsCanvasClient, type CanvasClient } from "../services/canvasClient";
import {
  labelWorkItemStatus,
  workItemStatusBadgeClass,
} from "../services/workItemContract";
import {
  createOperationId,
  emptyRef,
  errorMessage,
  formatDateTime,
  formatShortDate,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  NavigationGuard,
  SystemSectionId,
} from "../state/router";

interface DocumentsViewProps {
  guard?: NavigationGuard;
  workspace: WorkspaceClient;
  canvasClient?: CanvasClient;
  params: URLSearchParams;
  refreshTick: number;
  canRunAgent: boolean;
  onContextChange: (ref: Ref) => void;
  onTriggerExtract: (doc: Document) => void;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onMutated: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

const ENTITY_ID_SCAN_RE = /codesk:\/\/entity\/([A-Za-z0-9_-]+)/g;

function highlightQuerySnippet(snippet: string, query: string) {
  const q = query.trim();
  if (!q) return snippet;
  const idx = snippet.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return snippet;
  return (
    <>
      {snippet.slice(0, idx)}
      <mark className="cd-fts-highlight">
        {snippet.slice(idx, idx + q.length)}
      </mark>
      {snippet.slice(idx + q.length)}
    </>
  );
}

export function DocumentsView({
  guard,
  workspace,
  canvasClient = wailsCanvasClient,
  params,
  refreshTick,
  canRunAgent,
  onContextChange,
  onTriggerExtract,
  onNavigate,
  onMutated,
  onToast,
}: DocumentsViewProps) {
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [resolvedNames, setResolvedNames] = useState<
    Record<string, { name: string; canonicalId: string } | null>
  >({});
  const [loadingList, setLoadingList] = useState(true);

  const [selectedId, setSelectedId] = useState<string>(
    () => params.get("doc") ?? "",
  );
  const [currentDoc, setCurrentDoc] = useState<Document | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [markdownDraft, setMarkdownDraft] = useState("");
  const [saveState, setSaveState] = useState<"saved" | "dirty" | "saving">(
    "saved",
  );

  // Version history
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyList, setHistoryList] = useState<Document[]>([]);
  const [previewDoc, setPreviewDoc] = useState<Document | null>(null);

  // Search & #22 Liquid Glass Lens
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const [lensStyle, setLensStyle] = useState<{
    top: number;
    height: number;
    visible: boolean;
  }>({ top: 0, height: 54, visible: false });
  const [dragOver, setDragOver] = useState(false);
  const [railVisible, setRailVisible] = useState(true);
  const { drawerOpen, setDrawerOpen, drawerButton, dismissDrawer } = useDrawerTrigger();
  const rail = useRailDrawer(drawerOpen, setDrawerOpen, drawerButton);

  // Menus & dialogs
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [insertTrigger, setInsertTrigger] = useState(0);
  const [docLinks, setDocLinks] = useState<ObjectLink[]>([]);
  const [allWorkItems, setAllWorkItems] = useState<WorkItem[]>([]);

  // v0.1.2: Batch archive, logical folders & open knowledge browser
  const [railTab, setRailTab] = useState<"docs" | "knowledge">(() =>
    params.get("tab") === "knowledge" ? "knowledge" : "docs",
  );
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [entries, setEntries] = useState<EntryRow[]>([]);
  const [activeFolderId, setActiveFolderId] = useState<string>("");
  const [knowledgeTypes, setKnowledgeTypes] = useState<BatchItem[]>([]);
  const [knowledgeRecords, setKnowledgeRecords] = useState<BatchItem[]>([]);
  const [selectedTypeId, setSelectedTypeId] = useState<string>("");
  const [attrFilterKey, setAttrFilterKey] = useState<string>("");
  const [attrFilterVal, setAttrFilterVal] = useState<string>("");
  const [selectedRecordId, setSelectedRecordId] = useState<string>("");
  const [recordHistoryList, setRecordHistoryList] = useState<string[]>([]);
  const [recordHistoryOpen, setRecordHistoryOpen] = useState(false);

  const [archiveItems, setArchiveItems] = useState<ArchiveItem[]>([]);
  const archivedCount = archiveItems.filter(item => item.docId).length;
  const attentionCount = archiveItems.filter(item => item.status !== "ready").length;
  const [archiveRunning, setArchiveRunning] = useState(false);
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [synthBatchId, setSynthBatchId] = useState<string>("");
  const [synthCoverageNote, setSynthCoverageNote] = useState<string>("");
  const [synthConsentOpen, setSynthConsentOpen] = useState(false);
  const [synthConsentModel, setSynthConsentModel] = useState<{
    provider: string;
    baseUrl: string;
    model: string;
  } | null>(null);
  const [embedAuthorized, setEmbedAuthorized] = useState(false);
  const [embedStatus, setEmbedStatus] = useState<"" | "hybrid" | "keyword_only" | "budget_paused">("");
  const [activeArchiveBatchToken, setActiveArchiveBatchToken] = useState<number>(0);
  const [pausedWindows, setPausedWindows] = useState<{
    batchToken: number;
    windows: Array<Array<{ chunkId: string; docId: string }>>;
    totalChunks: number;
    totalDocs: number;
    coveredChunks: number;
    coveredDocIds: string[];
    uncoveredChunks: number;
    embeddedChunkIds: string[];
    consent: { provider: string; baseUrl: string; model: string; embedAuthorized: boolean };
  } | null>(null);

  const archiveBatchTokenRef = useRef<number>(0);
  const lastEmbedAtRef = useRef<number>(0);

  const resetArchiveSynthesisState = (nextToken: number) => {
    archiveBatchTokenRef.current = nextToken;
    setActiveArchiveBatchToken(nextToken);
    setSynthesizing(false);
    setSynthBatchId("");
    setSynthCoverageNote("");
    setSynthConsentOpen(false);
    setSynthConsentModel(null);
    setEmbedAuthorized(false);
    setEmbedStatus("");
    setPausedWindows(null);
  };

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const composing = useRef(false);
  const session = useRef<ReturnType<typeof documentSave> | null>(null);
  const [mode, setMode] = useState<"rich" | "source">("rich");
  const images = useMemo(() => ({
    archive: archiveImage(workspace),
    read: (path: string) => workspace.readDocumentImage(path),
  }), [workspace]);

  const handleSaveNow = useCallback(async () => {
    const active = session.current;
    if (composing.current || !active || !(await active.flush())) return null;
    if (composing.current || session.current !== active || active.dirty) return null;
    return active.saved;
  }, []);

  // The same guard covers sidebar clicks, hash links, and browser Back.
  useLayoutEffect(() => {
    if (!guard) return;
    let request = 0;
    guard.current = (proceed) => {
      const token = ++request;
      if (composing.current) return;
      if (!session.current?.dirty) return proceed();
      void handleSaveNow().then(saved => {
        if (saved && request === token && !session.current?.dirty) proceed();
      });
    };
    return () => {
      request++;
      guard.current = null;
    };
  }, [guard, handleSaveNow]);

  useLayoutEffect(() => () => {
    const active = session.current;
    session.current = null;
    // Non-router teardown (e.g. shell shutdown) still submits the last draft.
    if (active?.dirty) void active.flush().finally(() => active.dispose());
    else active?.dispose();
  }, []);
  const createdNewRef = useRef(false);
  const importPromptedRef = useRef(false);

  // Keyboard shortcuts: Cmd+\ toggle rail, Escape close menu/modal/preview
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (dockOrDialogActive()) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        if (window.innerWidth > 1080) setRailVisible(prev => !prev);
        else if (drawerOpen) dismissDrawer();
        else { setRailVisible(true); setDrawerOpen(true); }
      } else if (e.key === "Escape") {
        if (menuOpen) setMenuOpen(false);
        else if (deleteModalOpen) setDeleteModalOpen(false);
        else if (historyOpen && window.innerWidth <= 1160) setHistoryOpen(false);
        else if (previewDoc) { setHighlight(undefined); setPreviewDoc(null); }
        else if (drawerOpen) dismissDrawer();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen, deleteModalOpen, previewDoc, drawerOpen, historyOpen]);

  // Sync URL params (only when URL params change)
  const docParam = params.get("doc");
  useEffect(() => {
    if (!docParam) return;
    let active = true;
    const select = () => {
      if (!active) return;
      setRailTab("docs");
      setSelectedId(docParam);
    };
    // Also protect direct params changes when embedded without the shell router.
    if (session.current?.dirty && session.current.saved.ref.id !== docParam) {
      void handleSaveNow().then(saved => { if (saved) select(); });
    } else select();
    return () => { active = false; };
  }, [params, docParam, handleSaveNow]);

  // A source offset can fall inside Markdown syntax or a repeated paragraph.
  // Select in CM against the cited revision rather than guessing a DOM offset.
  const [highlight, setHighlight] = useState<ReturnType<typeof sourceRange>>();
  const loadedId = currentDoc?.ref.id;
  const newDocId = useRef("");
  const titleInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (loadedId && loadedId === newDocId.current && titleInput.current) {
      newDocId.current = "";
      titleInput.current.focus();
      titleInput.current.select();
    }
  }, [loadedId]);
  useEffect(() => {
    setHighlight(undefined);
    if (!loadedId || loadedId !== docParam || !params.has("endByte")) return;
    let active = true;
    const saved = session.current?.saved;
    if (!saved) return;
    const revision = Number(params.get("revision")) || saved.ref.revision;
    const historical = revision !== saved.ref.revision;
    const load = historical ? workspace.getDocument(loadedId, revision) : Promise.resolve(saved);
    load.then(doc => {
      if (!active || session.current?.dirty) return;
      const range = sourceRange(doc.markdown, Number(params.get("startByte")), Number(params.get("endByte")));
      setPreviewDoc(historical ? doc : null);
      if (!historical) setMode("source");
      setHighlight(range);
    }).catch(() => {
      if (active) onToast?.({ title: "无法定位原文版本", tone: "warn" });
    });
    return () => { active = false; };
  }, [params, docParam, loadedId, workspace, onToast]);

  useEffect(() => {
    if (insertTrigger) setInsertTrigger(0);
  }, [insertTrigger]);

  const recordParam = params.get("record");
  const typeParam = params.get("type");
  const recordOffset = Number(params.get("offset"));
  useEffect(() => {
    if (!recordParam && !typeParam) return;
    setRailTab("knowledge");
    setSelectedTypeId(typeParam ?? "");
    setSelectedRecordId(recordParam ?? "");
    setAttrFilterKey("");
    setAttrFilterVal("");
  }, [recordParam, typeParam]);

  const handleCreateDoc = useCallback(async () => {
    if (session.current?.dirty && !(await handleSaveNow())) return;
    try {
      const created = await workspace.saveDocument({
        ref: emptyRef(),
        title: "未命名文档",
        markdown: "# 未命名文档\n\n",
      });
      newDocId.current = created.ref.id;
      setDrawerOpen(false);
      setRailTab("docs");
      onNavigate("documents", { params: { doc: created.ref.id } });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "新建文档失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  }, [workspace, onNavigate, onMutated, onToast, handleSaveNow]);

  // Auto-create when ?new=1
  useEffect(() => {
    if (params.get("new") === "1" && !createdNewRef.current) {
      createdNewRef.current = true;
      void handleCreateDoc();
    } else if (params.get("new") !== "1") {
      createdNewRef.current = false;
    }
    if (params.get("import") === "1" && !importPromptedRef.current) {
      importPromptedRef.current = true;
      window.setTimeout(() => fileInputRef.current?.click(), 50);
    } else if (params.get("import") !== "1") {
      importPromptedRef.current = false;
    }
  }, [params, handleCreateDoc]);

  // Load documents, entities, folders, entries & open knowledge
  useEffect(() => {
    let active = true;
    setLoadingList(true);
    Promise.all([
      workspace.listDocuments().catch(() => []),
      workspace.listEntities("").catch(() => []),
      workspace.listFolders().catch(() => []),
      workspace.listEntries("").catch(() => []),
      workspace.listTypes().catch(() => []),
      workspace
        .listRecords({
          type: selectedTypeId,
          query: "",
          key: attrFilterKey,
          value: attrFilterVal,
          offset: recordParam && !selectedTypeId && !attrFilterKey && !attrFilterVal &&
            Number.isSafeInteger(recordOffset) && recordOffset>0 && recordOffset%50===0 ? recordOffset : 0,
        })
        .catch(() => []),
    ]).then(([docList, entList, folderList, entryList, typeList, recList]) => {
      if (!active) return;
      setDocs(docList);
      setEntities(entList);
      setFolders(folderList);
      setEntries(entryList);
      setKnowledgeTypes(typeList);
      setKnowledgeRecords(recList);
      setLoadingList(false);
      if (!selectedId && docList.length > 0 && params.get("new") !== "1") {
        setSelectedId(docList[0].ref.id);
      }
      if (!selectedRecordId && recList.length > 0) {
        setSelectedRecordId(recList[0].id);
      }
    });
    return () => {
      active = false;
    };
  }, [
    workspace,
    refreshTick,
    selectedId,
    selectedRecordId,
    selectedTypeId,
    attrFilterKey,
    attrFilterVal,
    params,
  ]);

  // Never replace a live draft with a stale list/capture refresh.
  useLayoutEffect(() => {
    session.current?.dispose();
    session.current = null;
    setCurrentDoc(null);
    setPreviewDoc(null);
    setHistoryList([]);
    setInsertTrigger(0);
    setSaveState("saved");
    setMode("rich");
    composing.current = false;
  }, [selectedId, workspace]);

  useEffect(() => {
    if (!selectedId) {
      onContextChange(emptyRef());
      return;
    }
    if (composing.current || session.current?.dirty) return;
    let active = true;
    workspace.getDocument(selectedId, 0).then(doc => {
      const previous = session.current;
      if (!active || composing.current || previous?.dirty || (previous && previous.saved.ref.revision >= doc.ref.revision)) return;
      previous?.dispose();
      const next = documentSave(workspace, doc, (state, receipt, error) => {
        if (session.current !== next) return;
        setSaveState(state);
        if (receipt) {
          setCurrentDoc(receipt);
          onContextChange(receipt.ref);
          if (state === "saved" && !composing.current) setTitleDraft(receipt.title);
          onMutated();
        }
        if (error) onToast?.({ title: "保存文档失败", detail: errorMessage(error), tone: "error" });
      });
      session.current = next;
      setCurrentDoc(doc);
      setTitleDraft(doc.title);
      setMarkdownDraft(doc.markdown);
      onContextChange(doc.ref);
    }).catch(err => {
      if (active) onToast?.({ title: "打开文档失败", detail: errorMessage(err), tone: "error" });
    });
    return () => { active = false; };
  }, [workspace, selectedId, refreshTick, onContextChange, onMutated, onToast]);

  // Resolve any codesk://entity/<id> references inside current markdown (handles renames & redirects!)
  useEffect(() => {
    const text = previewDoc ? previewDoc.markdown : markdownDraft;
    ENTITY_ID_SCAN_RE.lastIndex = 0;
    const ids = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = ENTITY_ID_SCAN_RE.exec(text)) !== null) {
      ids.add(match[1]);
    }
    const missingIds = Array.from(ids).filter((id) => !(id in resolvedNames));
    if (missingIds.length === 0) return;

    let active = true;
    Promise.all(
      missingIds.map(async (id) => {
        try {
          const ent = await workspace.resolveEntity(id);
          return [id, { name: ent.name, canonicalId: ent.ref.id }] as const;
        } catch {
          return [id, null] as const;
        }
      }),
    ).then((entries) => {
      if (!active) return;
      setResolvedNames((prev) => {
        const next = { ...prev };
        for (const [id, val] of entries) {
          next[id] = val;
        }
        return next;
      });
    });
    return () => {
      active = false;
    };
  }, [markdownDraft, previewDoc, workspace, resolvedNames]);

  // Debounced offline FTS5 search (180ms)
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    const timer = window.setTimeout(() => {
      workspace
        .search(q)
        .then((hits) =>
          setSearchHits(hits.filter((h) => h.ref.kind === "document")),
        )
        .catch(() => setSearchHits([]));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [workspace, searchQuery, refreshTick]);

  // Load linked work items for current document
  useEffect(() => {
    if (!currentDoc) {
      setDocLinks([]);
      return;
    }
    let active = true;
    Promise.all([
      workspace.listLinks("document", currentDoc.ref.id).catch(() => []),
      workspace.listWorkItems().catch(() => []),
    ]).then(([lnks, wis]) => {
      if (!active) return;
      setDocLinks(lnks);
      setAllWorkItems(wis);
    });
    return () => {
      active = false;
    };
  }, [workspace, currentDoc, refreshTick]);

  const linkedWorkItems = useMemo(() => {
    const wiIds = new Set<string>();
    for (const l of docLinks) {
      if (l.source.kind === "work_item") wiIds.add(l.source.id);
      if (l.target.kind === "work_item") wiIds.add(l.target.id);
    }
    return allWorkItems.filter((w) => wiIds.has(w.ref.id));
  }, [docLinks, allWorkItems]);

  // Load version history when drawer opens
  useEffect(() => {
    if (!historyOpen || !currentDoc) return;
    let active = true;
    workspace
      .documentHistory(currentDoc.ref.id)
      .then((list) => {
        if (active) setHistoryList(list);
      })
      .catch(() => {
        if (active) setHistoryList([]);
      });
    return () => {
      active = false;
    };
  }, [workspace, historyOpen, currentDoc]);

  const handleRestoreRevision = async (revDoc: Document) => {
    if (!(await handleSaveNow())) return;
    setHighlight(undefined);
    session.current?.edit({ title: revDoc.title, markdown: revDoc.markdown });
    setTitleDraft(revDoc.title);
    setMarkdownDraft(revDoc.markdown);
    setPreviewDoc(null);
    const restored = await handleSaveNow();
    if (restored) onToast?.({
      title: `已恢复为 v${revDoc.ref.revision} 的内容（当前版本 v${restored.ref.revision}）`,
      tone: "ok",
    });
  };

  const runArchive = async (items: ArchiveItem[], files?: File[]) => {
    const token = archiveBatchTokenRef.current + 1;
    resetArchiveSynthesisState(token);
    setArchiveItems(items);
    setArchiveRunning(true);
    setArchiveExpanded(items.length > 1 || !files);

    try {
      const prepared = files
        ? await Promise.all(items.map((item, i) => prepareArchive(item, files[i], activeFolderId || "root")))
        : items;
      if (archiveBatchTokenRef.current !== token) return;
      const requests = prepared.flatMap(item => item.status === "pending" && item.retry ? [item.retry] : []);
      // A rejected call may already have committed. Reconcile with the same bytes and operation ID.
      const outcomes = requests.length ? await workspace.archiveBatch(requests).catch(() => []) : [];
      if (archiveBatchTokenRef.current !== token) return;
      const updated = prepared.map(item => applyReceipt(item, outcomes));
      setArchiveItems(updated);
      if (updated.some(item => item.status !== "ready")) setArchiveExpanded(true);
      const firstReady = updated.find((item, i) => item.docId && items[i].status === "pending");
      if (firstReady?.docId) {
        onNavigate("documents", { params: { doc: firstReady.docId } });
        setRailTab("docs");
        onMutated();
      }
    } finally {
      if (archiveBatchTokenRef.current === token) setArchiveRunning(false);
    }
  };

  const handleImportFiles = (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (!files.length) return;
    if (drawerOpen) dismissDrawer();
    return runArchive(planArchive(files), files);
  };

  const retryArchive = (target: ArchiveItem) => runArchive(archiveItems.map(item =>
    item === target ? { ...item, status: "pending", error: undefined } : item,
  ));

  const collectDroppedFiles = async (dt: DataTransfer): Promise<File[]> => {
    const out: File[] = [];
    const items = dt.items ? Array.from(dt.items) : [];
    const readEntry = async (entry: FileSystemEntry): Promise<void> => {
      if (entry.isFile) {
        const file = await new Promise<File | null>((resolve) => {
          (entry as FileSystemFileEntry).file(
            (f) => resolve(f),
            () => resolve(null),
          );
        });
        if (file) out.push(file);
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        const readBatch = async (): Promise<FileSystemEntry[]> =>
          new Promise((resolve) => {
            reader.readEntries(
              (entries) => resolve(entries),
              () => resolve([]),
            );
          });
        let batch = await readBatch();
        while (batch.length > 0) {
          for (const child of batch) {
            await readEntry(child);
          }
          batch = await readBatch();
        }
      }
    };
    let usedEntries = false;
    for (const item of items) {
      const webkitEntry = (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null }).webkitGetAsEntry?.();
      if (webkitEntry) {
        usedEntries = true;
        await readEntry(webkitEntry);
      }
    }
    if (!usedEntries && dt.files) {
      return Array.from(dt.files);
    }
    return out;
  };

  const openSynthConsent = async () => {
    const myBatchToken = archiveBatchTokenRef.current;
    const cfg = await workspace.getModelConfig().catch(() => null);
    if (archiveBatchTokenRef.current !== myBatchToken) return;
    setSynthConsentModel({
      provider: cfg?.provider || "未配置",
      baseUrl: cfg?.baseUrl || "未配置",
      model: cfg?.model || "未配置",
    });
    setSynthConsentOpen(true);
  };

  const verifyConsentSnapshot = async (
    batchToken: number,
    expected: { provider: string; baseUrl: string; model: string; embedAuthorized: boolean },
  ): Promise<boolean> => {
    if (archiveBatchTokenRef.current !== batchToken) return false;
    const latest = await workspace.getModelConfig().catch(() => null);
    if (archiveBatchTokenRef.current !== batchToken) return false;
    const curProvider = latest?.provider || "未配置";
    const curBaseUrl = latest?.baseUrl || "未配置";
    const curModel = latest?.model || "未配置";
    if (
      curProvider !== expected.provider ||
      curBaseUrl !== expected.baseUrl ||
      curModel !== expected.model
    ) {
      setSynthConsentModel({
        provider: curProvider,
        baseUrl: curBaseUrl,
        model: curModel,
      });
      setSynthConsentOpen(true);
      onToast?.({
        title: "模型配置已变更，已中止整理并失效旧授权",
        detail: `目标已由 ${expected.model}（${expected.baseUrl}）变更为 ${curModel}（${curBaseUrl}），请重新确认授权。`,
        tone: "warn",
      });
      return false;
    }
    return true;
  };

  const runSynthesisWindows = async (
    batchToken: number,
    initialWindows: Array<Array<{ chunkId: string; docId: string }>>,
    totalChunks: number,
    totalDocs: number,
    initialCoveredChunks: number,
    initialCoveredDocs: string[],
    initialUncoveredChunks: number,
    initialEmbeddedChunkIds: string[],
    consent: { provider: string; baseUrl: string; model: string; embedAuthorized: boolean },
    allowEmbed: boolean,
  ) => {
    if (archiveBatchTokenRef.current !== batchToken) return;
    setSynthesizing(true);
    setPausedWindows(null);
    const queue = initialWindows.map((w) => w.map((c) => ({ ...c })));
    let coveredChunks = initialCoveredChunks;
    let uncoveredChunks = initialUncoveredChunks;
    const coveredDocSet = new Set<string>(initialCoveredDocs);
    const embeddedChunkIds = new Set<string>(initialEmbeddedChunkIds);
    let lastBatchId = synthBatchId;
    let useEmbed = allowEmbed && consent.embedAuthorized;
    let stepNum = 0;

    // Explicitly transition status when starting/resuming in keyword-only mode (clears budget_paused)
    if (!useEmbed) {
      setEmbedStatus("keyword_only");
    }

    try {
      while (queue.length > 0) {
        if (archiveBatchTokenRef.current !== batchToken) return;
        const win = queue.shift()!;
        const winChunkIds = win.map((c) => c.chunkId);
        stepNum += 1;

        // Re-verify live model config against bound consent snapshot before EVERY Embed/Chat call
        if (!(await verifyConsentSnapshot(batchToken, consent))) {
          return;
        }

        if (useEmbed) {
          const pendingEmbedIds = winChunkIds.filter((id) => !embeddedChunkIds.has(id));
          if (pendingEmbedIds.length > 0) {
            // Respect backend 1s Embed rate-limit (embed.go:161-164) for subsequent unembedded windows
            const elapsed = lastEmbedAtRef.current > 0 ? Date.now() - lastEmbedAtRef.current : 1050;
            if (elapsed < 1050) {
              await new Promise((resolve) => window.setTimeout(resolve, 1050 - elapsed));
              // Re-verify batch ownership & consent snapshot immediately after cooldown before dispatching Embed
              if (!(await verifyConsentSnapshot(batchToken, consent))) {
                return;
              }
            }
            const ret = await workspace.embed({
              confirmed: true,
              baseUrl: consent.baseUrl,
              model: consent.model,
              version: "1",
              budget: 20000,
              chunks: pendingEmbedIds,
              query: "",
            });
            lastEmbedAtRef.current = Date.now();
            if (archiveBatchTokenRef.current !== batchToken) return;
            if (ret.mode === "keyword_budget_exceeded") {
              setEmbedStatus("budget_paused");
              setPausedWindows({
                batchToken,
                windows: [win, ...queue],
                totalChunks,
                totalDocs,
                coveredChunks,
                coveredDocIds: [...coveredDocSet],
                uncoveredChunks,
                embeddedChunkIds: [...embeddedChunkIds],
                consent: { ...consent, embedAuthorized: false },
              });
              setSynthCoverageNote(
                `已覆盖 ${coveredDocSet.size}/${totalDocs} 份文档 · ${coveredChunks}/${totalChunks} 片段，剩余 ${Math.max(0, totalChunks - coveredChunks - uncoveredChunks)} 片段（向量化达预算上限已暂停）`,
              );
              return;
            }
            if (ret.mode === "keyword_provider_unavailable" || ret.mode === "keyword") {
              setEmbedStatus("keyword_only");
              useEmbed = false;
            } else {
              for (const id of pendingEmbedIds) embeddedChunkIds.add(id);
              setEmbedStatus("hybrid");
            }
          }
        }

        // Re-verify batch ownership & consent snapshot right before Chat dispatch
        if (!(await verifyConsentSnapshot(batchToken, consent))) {
          return;
        }

        try {
          const ans = await workspace.chat({
            task: createOperationId("synth"),
            question: `请对新归档资料第 ${stepNum} 组进行跨文档增量联合整理，识别冲突并暂存变更批次`,
            chunks: winChunkIds,
            confirmed: true,
            scope: "workspace",
            baseUrl: consent.baseUrl,
            model: consent.model,
          });
          if (archiveBatchTokenRef.current !== batchToken) return;
          coveredChunks += win.length;
          for (const c of win) coveredDocSet.add(c.docId);
          if (ans.batch?.batchId) {
            lastBatchId = ans.batch.batchId;
            setSynthBatchId(ans.batch.batchId);
          }
        } catch (err) {
          if (archiveBatchTokenRef.current !== batchToken) return;
          const msg = errorMessage(err);
          // ONLY split on deterministic pre-Pi rejection `evidence_budget_exceeded:` (never on unknown/network errors)
          if (msg.includes("evidence_budget_exceeded:")) {
            if (win.length > 1) {
              const mid = Math.floor(win.length / 2);
              const left = win.slice(0, mid);
              const right = win.slice(mid);
              queue.unshift(left, right);
              continue;
            }
            // Single chunk exceeds 20,000 byte limit: record uncovered and continue remaining docs/windows
            uncoveredChunks += win.length;
          } else {
            throw err;
          }
        }

        if (archiveBatchTokenRef.current !== batchToken) return;
        const remaining = Math.max(0, totalChunks - coveredChunks - uncoveredChunks);
        const uncoveredSuffix =
          uncoveredChunks > 0 ? ` · ${uncoveredChunks} 个单片超限未覆盖` : "";
        setSynthCoverageNote(
          remaining > 0
            ? `已覆盖 ${coveredDocSet.size}/${totalDocs} 份文档 · ${coveredChunks}/${totalChunks} 片段，剩余 ${remaining} 片段${uncoveredSuffix}`
            : `已覆盖 ${coveredDocSet.size}/${totalDocs} 份文档 · ${coveredChunks}/${totalChunks} 片段${uncoveredSuffix}`,
        );
      }

      if (archiveBatchTokenRef.current !== batchToken) return;
      if (coveredChunks === 0 && uncoveredChunks > 0) {
        onToast?.({
          title: "未能完成整理：全部片段均超出单次证据上限，未执行推理",
          detail: `共 ${uncoveredChunks}/${totalChunks} 个片段超出单次 20KB 证据上限，请拆分原文档后重试。`,
          tone: "error",
        });
      } else if (lastBatchId) {
        onToast?.({
          title: "已生成跨文档整理批次提案",
          detail:
            uncoveredChunks > 0
              ? `已覆盖 ${coveredChunks}/${totalChunks} 片段（另有 ${uncoveredChunks} 个单片超限未覆盖），请前往工作台核对。`
              : "请前往工作台核对并确认后生效。",
          tone: "ok",
        });
        onMutated();
      } else if (uncoveredChunks > 0) {
        onToast?.({
          title: `已整理 ${coveredChunks}/${totalChunks} 个片段，另有 ${uncoveredChunks} 个单片超限未覆盖，未生成新提案`,
          tone: "warn",
        });
      } else {
        onToast?.({
          title: "联合整理完成，未发现需要变更的新提案",
          tone: "neutral",
        });
      }
    } catch (err) {
      if (archiveBatchTokenRef.current !== batchToken) return;
      onToast?.({
        title: "跨文档整理失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      if (archiveBatchTokenRef.current === batchToken) {
        setSynthesizing(false);
      }
    }
  };

  const handleSynthesizeArchived = async (allowEmbed: boolean) => {
    const myBatchToken = archiveBatchTokenRef.current;
    const readyDocIds = archiveItems
      .filter((it) => (it.status === "ready" || it.status === "low_confidence") && it.docId)
      .map((it) => it.docId!);
    if (readyDocIds.length === 0) return;

    const boundConsent = {
      provider: synthConsentModel?.provider || "未配置",
      baseUrl: synthConsentModel?.baseUrl || "未配置",
      model: synthConsentModel?.model || "未配置",
      embedAuthorized: allowEmbed,
    };
    setSynthConsentOpen(false);
    // Verify batch ownership & config has not drifted between opening consent card and clicking confirm
    if (!(await verifyConsentSnapshot(myBatchToken, boundConsent))) {
      return;
    }

    setSynthesizing(true);
    setSynthCoverageNote("");
    try {
      // Paginate ListChunks(doc, offset) across ALL pages for EVERY ready document
      const allChunks: Array<{ chunkId: string; docId: string; bytes: number }> = [];
      const encoder = new TextEncoder();
      for (const docId of readyDocIds) {
        let offset = 0;
        while (true) {
          const page = await workspace.listChunks(docId, offset);
          if (archiveBatchTokenRef.current !== myBatchToken) return;
          for (const c of page) {
            allChunks.push({
              chunkId: c.chunkId,
              docId,
              bytes: encoder.encode(c.body).length + 320,
            });
          }
          if (page.length < 32) break;
          offset += page.length;
        }
      }

      // Partition into conservative bounded windows (<= 32 chunks AND <= 16000 estimated bytes)
      const windows: Array<Array<{ chunkId: string; docId: string }>> = [];
      let curChunks: Array<{ chunkId: string; docId: string }> = [];
      let curBytes = 0;
      for (const ch of allChunks) {
        if (
          curChunks.length > 0 &&
          (curChunks.length >= 32 || curBytes + ch.bytes > 16000)
        ) {
          windows.push(curChunks);
          curChunks = [];
          curBytes = 0;
        }
        curChunks.push({ chunkId: ch.chunkId, docId: ch.docId });
        curBytes += ch.bytes;
      }
      if (curChunks.length > 0) {
        windows.push(curChunks);
      }
      if (windows.length === 0) {
        if (archiveBatchTokenRef.current === myBatchToken) {
          setSynthesizing(false);
          onToast?.({ title: "无可整理的新片段", tone: "neutral" });
        }
        return;
      }
      await runSynthesisWindows(
        myBatchToken,
        windows,
        allChunks.length,
        readyDocIds.length,
        0,
        [],
        0,
        [],
        boundConsent,
        allowEmbed,
      );
    } catch (err) {
      if (archiveBatchTokenRef.current !== myBatchToken) return;
      setSynthesizing(false);
      onToast?.({
        title: "读取文档切片失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  const nonRootFolders = useMemo(
    () => folders.filter((f) => f.id !== "root"),
    [folders],
  );
  const folderNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of folders) m.set(f.id, f.name);
    return m;
  }, [folders]);
  const docFolderByDocId = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of entries) m.set(e.doc, e.folder);
    return m;
  }, [entries]);
  const selectedTypeObj = useMemo(
    () => knowledgeTypes.find((t) => t.id === selectedTypeId) ?? null,
    [knowledgeTypes, selectedTypeId],
  );
  const selectedRecord = useMemo(
    () => knowledgeRecords.find((r) => r.id === selectedRecordId) ?? null,
    [knowledgeRecords, selectedRecordId],
  );
  useEffect(() => {
    if (!selectedRecord || recordParam!==selectedRecord.id || Number(params.get("revision"))!==selectedRecord.baseRev) return;
    const field=params.get("field");
    const target=field ? Array.from(document.querySelectorAll<HTMLElement>("[data-record-field]")).find(el=>el.dataset.recordField===field)
      : document.querySelector<HTMLElement>(".cd-knowledge-detail");
    target?.focus({preventScroll:true});
    target?.scrollIntoView?.({block:"nearest"});
  },[recordParam, params, selectedRecord?.id, selectedRecord?.baseRev]);
  const typeTitleById = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of knowledgeTypes) m.set(t.id, t.title);
    return m;
  }, [knowledgeTypes]);

  const handleExportMarkdown = async () => {
    if (!currentDoc) return;
    setMenuOpen(false);
    try {
      if (!previewDoc && !(await handleSaveNow())) return;
      const file = await workspace.exportMarkdown(
        currentDoc.ref.id,
        previewDoc ? previewDoc.ref.revision : 0,
      );
      const blob = new Blob([file.markdown], {
        type: "text/markdown;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.filename || `${currentDoc.title || "document"}.md`;
      a.click();
      URL.revokeObjectURL(url);
      onToast?.({ title: `已导出 ${a.download}`, tone: "ok" });
    } catch (err) {
      onToast?.({
        title: "导出 .md 失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  const handleDeleteDoc = async () => {
    if (!currentDoc) return;
    setDeleting(true);
    try {
      const saved = await handleSaveNow();
      if (!saved) return;
      await workspace.deleteObject(saved.ref);
      setDeleteModalOpen(false);
      setSelectedId("");
      setCurrentDoc(null);
      setPreviewDoc(null);
      onContextChange(emptyRef());
      onToast?.({
        title: `已删除文档「${currentDoc.title}」并清理全文检索索引`,
        tone: "neutral",
      });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "删除文档失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleEntityChipClick = async (entityId: string) => {
    try {
      const resolved = await workspace.resolveEntity(entityId);
      onNavigate("organization", { params: { entity: resolved.ref.id } });
    } catch {
      onToast?.({
        title: "该实体已被删除，无法打开档案",
        tone: "neutral",
      });
    }
  };

  const handleInsertEntityLink = (entity: Entity) => {
    if (!currentDoc) return;
    void workspace
      .linkObjects({
        source: currentDoc.ref,
        target: entity.ref,
        role: "mentions",
      })
      .catch(() => undefined);
  };

  const visibleDocs = useMemo(() => {
    if (!searchQuery.trim() || searchHits === null) return docs;
    const hitMap = new Map(searchHits.map((h) => [h.ref.id, h]));
    return docs.filter((d) => hitMap.has(d.ref.id));
  }, [docs, searchQuery, searchHits]);

  const hitSnippetMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of searchHits ?? []) {
      map.set(h.ref.id, h.snippet);
    }
    return map;
  }, [searchHits]);

  return (
    <div className="cd-doc-layout">
      <div className="cd-mobile-rail-bar" inert={drawerOpen}>
        <button
          type="button"
          className="cd-btn cd-btn--sm"
          ref={drawerButton}
          aria-expanded={drawerOpen}
          onClick={() => { setRailVisible(true); setDrawerOpen(true); }}
        >
          {currentDoc ? `文档：${currentDoc.title}` : "文档目录"}
        </button>
        <button
          type="button"
          className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
          onClick={() => void handleCreateDoc()}
        >
          <PlusIcon size={13} />
          <span>新建文档</span>
        </button>
      </div>

      {/* Left Document Rail with #22 Liquid Glass Hover Lens */}
      {drawerOpen && <div className="cd-rail-veil" onClick={dismissDrawer} />}
      {railVisible && (
        <aside ref={rail}
          className={`cd-doc-rail ${dragOver ? "is-drag-over" : ""} ${
            drawerOpen ? "is-drawer-open" : ""
          }`}
          aria-label="文档列表"
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            void collectDroppedFiles(e.dataTransfer).then((dropped) => {
              if (dropped.length > 0) void handleImportFiles(dropped);
            });
          }}
        >
          {drawerOpen && <button className="pf-action" onClick={dismissDrawer}>关闭</button>}
          {dragOver && (
            <div className="cd-notice cd-notice--ok" style={{ fontSize: 12, padding: "8px 10px" }}>
              松开即可批量归档原件（支持 .md / .txt / .pdf / .docx / .pptx / .xlsx / 图片）
            </div>
          )}

          {/* Segmented Switch: 文档 | 知识记录 */}
          <div className="cd-segmented" role="tablist" aria-label="文档与知识记录切换" style={{ width: "100%" }}>
            <button
              type="button"
              role="tab"
              aria-selected={railTab === "docs"}
              className={`cd-segmented-btn ${railTab === "docs" ? "is-active" : ""}`}
              style={{ flex: 1, height: 30 }}
              onClick={() => setRailTab("docs")}
            >
              文档
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={railTab === "knowledge"}
              className={`cd-segmented-btn ${railTab === "knowledge" ? "is-active" : ""}`}
              style={{ flex: 1, height: 30 }}
              onClick={() => setRailTab("knowledge")}
            >
              知识记录{knowledgeRecords.length > 0 ? ` · ${knowledgeRecords.length}` : ""}
            </button>
          </div>

          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
              style={{ flex: 1, height: 36 }}
              onClick={() => {
                setRailTab("docs");
                void handleCreateDoc();
              }}
            >
              <PlusIcon size={14} />
              <span>新建文档</span>
            </button>
            <button
              type="button"
              className="cd-icon-btn"
              style={{
                width: 36,
                height: 36,
                background: "var(--cd-surface-solid)",
                boxShadow: "var(--cd-shadow-soft)",
              }}
              aria-label="批量导入多格式资料"
              title="批量导入资料（.md / .txt / .pdf / .docx / .pptx / .xlsx / 图片）"
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadIcon size={15} />
            </button>
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm"
              style={{ height: 36, padding: "0 8px", fontSize: 12 }}
              aria-label="导入文件夹"
              title="递归导入整个文件夹中的多格式资料"
              onClick={() => folderInputRef.current?.click()}
            >
              文件夹
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".md,.markdown,.txt,.pdf,.docx,.pptx,.xlsx,.png,.jpg,.jpeg,.webp"
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  void handleImportFiles(e.target.files);
                }
                e.target.value = "";
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  void handleImportFiles(e.target.files);
                }
                e.target.value = "";
              }}
            />
          </div>

          {railTab === "docs" && nonRootFolders.length > 0 && (
            <div className="cd-doc-folder-strip" role="group" aria-label="逻辑目录筛选">
              <button
                type="button"
                className={`cd-chip-btn ${activeFolderId === "" ? "is-active" : ""}`}
                onClick={() => setActiveFolderId("")}
              >
                全部
              </button>
              <button
                type="button"
                className={`cd-chip-btn ${activeFolderId === "root" ? "is-active" : ""}`}
                onClick={() => setActiveFolderId("root")}
              >
                根目录
              </button>
              {nonRootFolders.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className={`cd-chip-btn ${activeFolderId === f.id ? "is-active" : ""}`}
                  onClick={() => setActiveFolderId(f.id)}
                >
                  {f.name}
                </button>
              ))}
            </div>
          )}

          {railTab === "knowledge" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }} role="group" aria-label="知识类型筛选">
                <button
                  type="button"
                  className={`cd-chip-btn ${selectedTypeId === "" ? "is-active" : ""}`}
                  onClick={() => {
                    setSelectedTypeId("");
                    setAttrFilterKey("");
                    setAttrFilterVal("");
                  }}
                >
                  全部类型
                </button>
                {knowledgeTypes.map((t) => {
                  const count = knowledgeRecords.filter((r) => r.type === t.id).length;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`cd-chip-btn cd-tabular ${selectedTypeId === t.id ? "is-active" : ""}`}
                      onClick={() => {
                        setSelectedTypeId(t.id);
                        setAttrFilterKey("");
                        setAttrFilterVal("");
                      }}
                    >
                      {t.title}{count > 0 ? ` · ${count}` : ""}
                    </button>
                  );
                })}
              </div>

              {selectedTypeObj && (selectedTypeObj.fields ?? []).some((f) => (f.options?.length ?? 0) > 0) && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {(selectedTypeObj.fields ?? [])
                    .filter((f) => (f.options?.length ?? 0) > 0)
                    .slice(0, 1)
                    .map((f) => (
                      <select
                        key={f.key}
                        aria-label={`按${f.key}筛选`}
                        className="cd-recessed-input"
                        style={{ height: 28, fontSize: 12, flex: 1 }}
                        value={attrFilterKey === f.key ? attrFilterVal : ""}
                        onChange={(e) => {
                          if (!e.target.value) {
                            setAttrFilterKey("");
                            setAttrFilterVal("");
                          } else {
                            setAttrFilterKey(f.key);
                            setAttrFilterVal(e.target.value);
                          }
                        }}
                      >
                        <option value="">全部 {f.key}</option>
                        {(f.options ?? []).map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    ))}
                  {attrFilterVal && (
                    <button
                      type="button"
                      className="cd-btn cd-btn--ghost cd-btn--sm"
                      onClick={() => {
                        setAttrFilterKey("");
                        setAttrFilterVal("");
                      }}
                    >
                      清空筛选
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <input
            type="search"
            aria-label="搜索文档标题或正文"
            className="cd-recessed-input"
            style={{ height: 34, fontSize: 13 }}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索文档标题或正文…"
          />

          <div
            className="cd-doc-list-wrap"
            onMouseLeave={() =>
              setLensStyle((prev) => ({ ...prev, visible: false }))
            }
          >
            {/* KitesMotion #22 Liquid Glass Hover Lens */}
            <div
              className="cd-glass-lens"
              aria-hidden="true"
              style={{
                transform: `translateY(${lensStyle.top}px)`,
                height: `${lensStyle.height}px`,
                opacity: lensStyle.visible ? 1 : 0,
              }}
            />

            {loadingList ? (
              <>
                <div className="cd-skeleton" style={{ height: 50 }} />
                <div className="cd-skeleton" style={{ height: 50 }} />
              </>
            ) : railTab === "knowledge" ? (
              knowledgeRecords.length === 0 ? (
                <div style={{ padding: "12px 8px" }}>
                  <p className="cd-hint">暂无已批准的知识记录</p>
                </div>
              ) : (
                knowledgeRecords
                  .filter((rec) => {
                    const q = searchQuery.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      rec.title.toLowerCase().includes(q) ||
                      rec.body.toLowerCase().includes(q)
                    );
                  })
                  .map((rec) => {
                    const isSelected = selectedRecordId === rec.id;
                    const typeName = rec.type ? typeTitleById.get(rec.type) || rec.type : "";
                    const summaryAttrs = Object.entries(rec.values ?? {})
                      .filter(([, v]) => Boolean(v?.text))
                      .slice(0, 2)
                      .map(([k, v]) => `${k}: ${v!.text}`)
                      .join(" · ");
                    return (
                      <button
                        key={rec.id}
                        type="button"
                        className={`cd-doc-row ${isSelected ? "is-selected" : ""}`}
                        onMouseEnter={(e) => {
                          const target = e.currentTarget;
                          setLensStyle({
                            top: target.offsetTop,
                            height: target.offsetHeight,
                            visible: true,
                          });
                        }}
                        onClick={() => {
                          if (drawerOpen) dismissDrawer();
                          setSelectedRecordId(rec.id);
                          setRecordHistoryOpen(false);
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, width: "100%" }}>
                          <span className="cd-ws-row-title" style={{ fontSize: 13.5, fontWeight: 580 }}>
                            {rec.title}
                          </span>
                          {typeName && (
                            <span className="cd-badge cd-badge--neutral" style={{ flexShrink: 0 }}>
                              {typeName}
                            </span>
                          )}
                        </div>
                        <span className="cd-ws-row-sub">
                          {summaryAttrs ? `${summaryAttrs} · ` : ""}v{rec.baseRev || 1}
                        </span>
                      </button>
                    );
                  })
              )
            ) : visibleDocs.filter((d) => !activeFolderId || (docFolderByDocId.get(d.ref.id) || "root") === activeFolderId).length === 0 ? (
              <div style={{ padding: "12px 8px" }}>
                <p className="cd-hint">
                  {searchQuery.trim()
                    ? `未找到与「${searchQuery.trim()}」匹配的文档`
                    : "文档库还是空的"}
                </p>
                {searchQuery.trim() && (
                  <button
                    type="button"
                    className="cd-btn cd-btn--sm cd-btn--ghost"
                    onClick={() => setSearchQuery("")}
                  >
                    清空筛选
                  </button>
                )}
              </div>
            ) : (
              visibleDocs
                .filter((d) => !activeFolderId || (docFolderByDocId.get(d.ref.id) || "root") === activeFolderId)
                .map((doc) => {
                const isSelected = currentDoc?.ref.id === doc.ref.id;
                const snippet = hitSnippetMap.get(doc.ref.id);
                const folderId = docFolderByDocId.get(doc.ref.id);
                const folderLabel =
                  folderId && folderId !== "root"
                    ? folderNameById.get(folderId) || folderId
                    : "";
                return (
                  <button
                    key={doc.ref.id}
                    type="button"
                    className={`cd-doc-row ${isSelected ? "is-selected" : ""}`}
                    onMouseEnter={(e) => {
                      const target = e.currentTarget;
                      setLensStyle({
                        top: target.offsetTop,
                        height: target.offsetHeight,
                        visible: true,
                      });
                    }}
                    onClick={() => {
                      onNavigate("documents", { params: { doc: doc.ref.id } });
                      if (drawerOpen) dismissDrawer();
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        width: "100%",
                      }}
                    >
                      <span
                        className="cd-ws-row-title"
                        style={{ fontSize: 13.5 }}
                      >
                        {doc.title || "未命名文档"}
                      </span>
                      <span
                        className="cd-mono cd-tabular"
                        style={{
                          fontSize: 11,
                          color: "var(--cd-text-muted)",
                          flexShrink: 0,
                        }}
                      >
                        v{doc.ref.revision}
                      </span>
                    </div>
                    <span className="cd-ws-row-sub">
                      {snippet
                        ? highlightQuerySnippet(snippet, searchQuery)
                        : `${folderLabel ? `${folderLabel} · ` : ""}${formatShortDate(doc.recordedAt)}`}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </aside>
      )}

      {/* Center Paper-White CodeMirror 6 Island / Open Knowledge Reader */}
      <section inert={drawerOpen} className="cd-doc-editor-island" aria-label={railTab === "knowledge" ? "开放知识记录详情区" : "本地文档编辑区"}>
        {/* Non-blocking Batch Archive Progress Bar (v0.1.2) */}
        {archiveItems.length > 0 && (
          <div className="cd-archive-progress-bar" role="status" aria-label="批量归档进度">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <span
                  className={`cd-dot ${archiveRunning ? "cd-dot--warn cd-dot--pulse" : attentionCount ? "cd-dot--warn" : "cd-dot--ok"}`}
                  aria-hidden="true"
                />
                <strong className="cd-tabular" style={{ fontSize: 13.5 }}>
                  {archiveRunning
                    ? `正在归档与解析资料 · ${archiveItems.filter((i) => i.status !== "pending").length}/${archiveItems.length}`
                    : attentionCount
                      ? `已归档 ${archivedCount}/${archiveItems.length} 份 · ${attentionCount} 份需关注`
                      : `已归档 ${archiveItems.length} 份资料`}
                </strong>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                {!archiveRunning && synthBatchId ? (
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm"
                    onClick={() =>
                      onNavigate("workspace", {
                        params: { tab: "batches", batch: synthBatchId },
                      })
                    }
                  >
                    查看批次审批单
                  </button>
                ) : (
                  !archiveRunning &&
                  archiveItems.some((i) => i.status === "ready" || i.status === "low_confidence") && (
                    <button
                      type="button"
                      className="cd-btn cd-btn--primary cd-btn--sm"
                      disabled={synthesizing}
                      onClick={() => void openSynthConsent()}
                    >
                      {synthesizing ? "正在联合推理…" : "发起跨文档整理"}
                    </button>
                  )
                )}
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  onClick={() => setArchiveExpanded((v) => !v)}
                >
                  {archiveExpanded ? "收起" : "展开明细"}
                </button>
                <button
                  type="button"
                  className="cd-icon-btn"
                  style={{ width: 26, height: 26 }}
                  aria-label="关闭归档进度条"
                  onClick={() => {
                    if (archiveRunning) {
                      setArchiveExpanded(false);
                    } else {
                      resetArchiveSynthesisState(archiveBatchTokenRef.current + 1);
                      setArchiveItems([]);
                    }
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            </div>

            <div className="cd-archive-track" aria-hidden="true">
              <div
                className="cd-archive-fill"
                style={{
                  transform: `scaleX(${archivedCount / archiveItems.length})`,
                }}
              />
            </div>

            {synthConsentOpen && (
              <div ref={modalLayer} onKeyDown={dismissOnEscape(() => setSynthConsentOpen(false))} className="cd-tint-box" role="dialog" aria-label="确认跨文档整理与向量化授权" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  确认授权远端模型整理已归档资料
                </div>
                <div style={{ fontSize: 12.5, color: "var(--cd-text-secondary)" }}>
                  目标模型：{synthConsentModel?.model}（{synthConsentModel?.provider}） · API Base URL：{synthConsentModel?.baseUrl}
                </div>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={embedAuthorized}
                    onChange={(e) => setEmbedAuthorized(e.target.checked)}
                  />
                  <span>同时授权语义向量化（Agent.Embed，不勾选则仅使用本地关键词检索）</span>
                </label>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => setSynthConsentOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm"
                    onClick={() => void handleSynthesizeArchived(embedAuthorized)}
                  >
                    确认授权并开始整理
                  </button>
                </div>
              </div>
            )}

            {(synthCoverageNote || embedStatus) && (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 12, color: "var(--cd-text-secondary)" }}>
                <span>{synthCoverageNote}</span>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {embedStatus === "hybrid" && (
                    <span className="cd-badge cd-badge--ok">混合检索已就绪</span>
                  )}
                  {embedStatus === "keyword_only" && (
                    <span className="cd-badge cd-badge--neutral">仅关键词可搜</span>
                  )}
                  {embedStatus === "budget_paused" && (
                    <>
                      <span className="cd-badge cd-badge--warn">已暂停 · 达预算上限</span>
                      {pausedWindows && pausedWindows.batchToken === activeArchiveBatchToken && (
                        <button
                          type="button"
                          className="cd-btn cd-btn--ghost cd-btn--sm"
                          onClick={() =>
                            void runSynthesisWindows(
                              pausedWindows.batchToken,
                              pausedWindows.windows,
                              pausedWindows.totalChunks,
                              pausedWindows.totalDocs,
                              pausedWindows.coveredChunks,
                              pausedWindows.coveredDocIds,
                              pausedWindows.uncoveredChunks,
                              pausedWindows.embeddedChunkIds,
                              pausedWindows.consent,
                              false,
                            )
                          }
                        >
                          仅用关键词继续
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}

            {archiveExpanded && (
              <div className="cd-archive-detail-list">
                {archiveItems.map((it) => (
                  <div key={it.operationId} className="cd-archive-detail-row" style={{ flexShrink: 0, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: "1 1 180px" }}>
                      <span className="cd-badge cd-badge--neutral" style={{ fontFamily: "var(--cd-font-mono)", fontSize: 11 }}>
                        {it.ext}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{
                          fontSize: 13,
                          fontWeight: 540,
                          ...(it.error
                            ? { overflowWrap: "anywhere" }
                            : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }),
                        }}>
                          {it.name}
                        </div>
                        {it.status === "low_confidence" && (
                          <div style={{ fontSize: 11.5, color: "var(--cd-text-muted)" }}>
                            表格或分栏结构较复杂，建议核对原件
                          </div>
                        )}
                        {it.status === "pending_vision" && (
                          <div style={{ fontSize: 11.5, color: "var(--cd-text-muted)" }}>
                            原件已保存，启用支持看图的模型或本地 OCR 后可补解析
                          </div>
                        )}
                        {it.error && (
                          <div style={{ fontSize: 11.5, color: "var(--cd-error-text)" }}>
                            {it.error}
                          </div>
                        )}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {it.status === "ready" && (
                        <span className="cd-badge cd-badge--ok">已归档并索引</span>
                      )}
                      {it.status === "low_confidence" && (
                        <span className="cd-badge cd-badge--warn">已归档 · 版式低置信</span>
                      )}
                      {it.status === "pending_vision" && (
                        <>
                          <span className="cd-badge cd-badge--review">待识图</span>
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            onClick={() => onNavigate("system", "system-model")}
                          >
                            配置模型
                          </button>
                        </>
                      )}
                      {it.status === "error" && (
                        <span className="cd-badge cd-badge--error">未归档</span>
                      )}
                      {it.status === "unknown" && (
                        <span className="cd-badge cd-badge--warn">待核对</span>
                      )}
                      {it.retry && it.status !== "pending" && (
                        <button
                          type="button"
                          className="cd-btn cd-btn--ghost cd-btn--sm"
                          aria-label={`${it.status === "unknown" ? "重试核对" : "重试"} ${it.name}`}
                          disabled={archiveRunning || synthesizing || synthConsentOpen || !!pausedWindows}
                          onClick={() => void retryArchive(it)}
                        >
                          {it.status === "unknown" ? "重试核对" : "重试"}
                        </button>
                      )}
                      {it.status === "pending" && (
                        <span className="cd-badge cd-badge--neutral">解析中…</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {railTab === "knowledge" ? (
          !selectedRecord ? (
            <div style={{ padding: 28 }}>
              <div className="cd-empty-state">
                <h2 className="cd-empty-title">还没有结构化知识记录</h2>
                <p className="cd-empty-desc">
                  批量导入资料后，经 Agent 跨文档整理并在工作台确认，批准的知识类型与记录会显示在这里。
                </p>
                <div className="cd-actions">
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    批量导入资料
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="cd-knowledge-detail" tabIndex={-1}>
              <header className="cd-doc-topbar">
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                  <h2 style={{ margin: 0, fontSize: 17, fontWeight: 640, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {selectedRecord.title}
                  </h2>
                  {selectedRecord.type && (
                    <span className="cd-badge cd-badge--accent">
                      {typeTitleById.get(selectedRecord.type) || selectedRecord.type}
                    </span>
                  )}
                  <span className="cd-badge cd-badge--neutral cd-tabular">
                    v{selectedRecord.baseRev || 1}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={async () => {
                      const hist = await workspace.recordHistory(selectedRecord.id).catch(() => []);
                      setRecordHistoryList(hist);
                      setRecordHistoryOpen((v) => !v);
                    }}
                  >
                    版本历史
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() =>
                      onNavigate("workspace", {
                        params: {
                          tab: "timeline",
                          targetType: "knowledge_record",
                          targetId: selectedRecord.id,
                        },
                      })
                    }
                  >
                    查看来源脉络
                  </button>
                </div>
              </header>

              <div className="cd-knowledge-detail-body">
                {selectedRecord.values && Object.keys(selectedRecord.values).length > 0 && (
                  <div className="cd-tint-box">
                    <div className="cd-kv-grid">
                      {Object.entries(selectedRecord.values).map(([k, val]) => {
                        if (!val) return null;
                        const isInference = val.layer === "inference";
                        return (
                          <div key={k} tabIndex={-1} data-record-field={k} style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <span style={{ fontSize: 12, color: "var(--cd-text-muted)" }}>{k}</span>
                              <span className={`cd-badge ${isInference ? "cd-badge--review" : "cd-badge--ok"}`}>
                                {isInference ? "推理" : "事实"}
                              </span>
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <span style={{ fontSize: 13.5, fontWeight: 540, overflowWrap: "anywhere" }}>
                                {val.text}
                              </span>
                              {val.chunkId && (
                                <button
                                  type="button"
                                  className="cd-btn cd-btn--ghost cd-btn--sm"
                                  onClick={async () => {
                                    const src = await workspace.source(val.chunkId).catch(() => null);
                                    if (src) {
                                      setRailTab("docs");
                                      onNavigate("documents", { params: {
                                        doc: src.doc, revision: String(src.rev),
                                        startByte: String(src.start), endByte: String(src.end),
                                      } });
                                    }
                                  }}
                                >
                                  引文
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {selectedRecord.body && (
                  <div style={{ fontSize: 14, lineHeight: 1.65, color: "var(--cd-text)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {selectedRecord.body}
                  </div>
                )}

                {recordHistoryOpen && (
                  <div className="cd-tint-box">
                    <strong style={{ fontSize: 13 }}>版本历史（{recordHistoryList.length} 条快照）</strong>
                    {recordHistoryList.length === 0 ? (
                      <p className="cd-muted" style={{ margin: "6px 0 0", fontSize: 12.5 }}>
                        暂无历史版本快照。
                      </p>
                    ) : (
                      <ul style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 12.5, color: "var(--cd-text-secondary)" }}>
                        {recordHistoryList.map((snap, idx) => (
                          <li key={idx} style={{ overflowWrap: "anywhere" }}>{snap}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            </div>
          )
        ) : !currentDoc ? (
          <div style={{ padding: 28 }}>
            <div className="cd-empty-state">
              <h2 className="cd-empty-title">文档库还是空的</h2>
              <p className="cd-empty-desc">
                记录会议结论、方案草稿或会前简报，所有内容以 Markdown 保存在本地。
              </p>
              <div className="cd-actions">
                {!railVisible && (
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm cd-desktop-create"
                    onClick={() => void handleCreateDoc()}
                  >
                    新建文档
                  </button>
                )}
                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  批量导入资料
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <header className="cd-doc-topbar">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  flex: 1,
                  minWidth: 0,
                }}
              >
                <input
                  type="text"
                  ref={titleInput}
                  aria-label="文档标题"
                  className="cd-doc-title-input"
                  value={previewDoc ? previewDoc.title : titleDraft}
                  readOnly={Boolean(previewDoc)}
                  onCompositionStart={() => { composing.current = true; }}
                  onCompositionEnd={(e) => {
                    composing.current = false;
                    session.current?.edit({ title: e.currentTarget.value });
                  }}
                  onChange={(e) => {
                    setTitleDraft(e.target.value);
                    if (!composing.current) session.current?.edit({ title: e.target.value });
                  }}
                />
                <span
                  key={saveState}
                  className="cd-btn-text-morph cd-hint cd-tabular"
                  style={{ flexShrink: 0 }}
                >
                  {saveState === "saving"
                    ? "正在保存…"
                    : saveState === "dirty"
                      ? "未保存"
                      : `已保存 · v${currentDoc.ref.revision}`}
                </span>
              </div>

              <div className="cd-actions" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm cd-btn--has-icon"
                  onClick={() => setHistoryOpen((prev) => !prev)}
                >
                  <HistoryIcon size={14} />
                  <span>版本历史</span>
                </button>

                <SendToCanvasPopover
                  canvasClient={canvasClient}
                  defaultMode={previewDoc ? "snapshot" : "projection"}
                  snapshotNotice={
                    previewDoc
                      ? `将定格历史版本 v${previewDoc.ref.revision}，不随后续编辑变化`
                      : undefined
                  }
                  getPayload={async () => {
                    if (previewDoc) {
                      return { kind: "document", document: previewDoc };
                    }
                    const fresh = await handleSaveNow();
                    if (!fresh) throw new Error("请先保存文档");
                    return { kind: "document", document: fresh };
                  }}
                  onNavigate={onNavigate}
                  onToast={onToast}
                />

                <button
                  type="button"
                  className="cd-btn cd-btn--sm cd-btn--has-icon"
                  title={
                    canRunAgent
                      ? "由 Personal Agent 从当前文档提取关系与承诺提案"
                      : "当前离线或未配置模型 API，点击将打开离线引导"
                  }
                  onClick={() => {
                    void handleSaveNow().then(saved => {
                      if (saved) onTriggerExtract(saved);
                    });
                  }}
                >
                  <SparklesIcon size={14} />
                  <span>提取提案</span>
                </button>

                <div className="cd-popover-wrap">
                  <button
                    type="button"
                    className="cd-icon-btn"
                    aria-label="更多文档操作"
                    aria-expanded={menuOpen}
                    onClick={() => setMenuOpen((prev) => !prev)}
                  >
                    <MoreIcon size={16} />
                  </button>
                  {menuOpen && (
                    <div ref={menuLayer} className="cd-popover-menu" role="menu">
                      <AccessEntry api={workspace.disclosure} focusId={selectedId} />
                      <button
                        type="button"
                        role="menuitem"
                        className="cd-menu-item"
                        onClick={() => void handleExportMarkdown()}
                      >
                        <DownloadIcon size={14} />
                        <span>导出为 .md</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="cd-menu-item"
                        disabled={Boolean(previewDoc)}
                        onClick={() => {
                          setMenuOpen(false);
                          if (composing.current) return;
                          setMode("source");
                          setInsertTrigger((n) => n + 1);
                        }}
                      >
                        <PlusIcon size={14} />
                        <span>插入实体引用 (@)</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="cd-menu-item"
                        onClick={() => {
                          setMenuOpen(false);
                          void navigator.clipboard?.writeText(
                            currentDoc.ref.id,
                          );
                          onToast?.({
                            title: `已复制文档稳定 ID：${currentDoc.ref.id}`,
                            tone: "ok",
                          });
                        }}
                      >
                        <span>复制文档稳定 ID</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="cd-menu-item cd-menu-item--danger"
                        onClick={() => {
                          setMenuOpen(false);
                          setDeleteModalOpen(true);
                        }}
                      >
                        <TrashIcon size={14} />
                        <span>删除文档</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </header>

            {previewDoc && (
              <div
                className="cd-notice cd-notice--warn"
                style={{ borderRadius: 0 }}
                role="status"
              >
                <span>
                  正在只读预览历史版本 v{previewDoc.ref.revision}（保存于{" "}
                  {formatDateTime(previewDoc.recordedAt)}）
                </span>
                <div className="cd-actions" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm"
                    onClick={() => void handleRestoreRevision(previewDoc)}
                  >
                    恢复为此版本
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => { setHighlight(undefined); setPreviewDoc(null); }}
                  >
                    返回当前编辑
                  </button>
                </div>
              </div>
            )}

            {previewDoc ? (
              <div className="cd-doc-cm-scroll">
                <div className="cd-doc-cm-inner">
                  <MarkdownCodeMirror
                    highlight={highlight}
                    value={previewDoc.markdown}
                    readOnly
                    entities={entities}
                    resolvedNames={resolvedNames}
                    onChange={() => undefined}
                    onClickEntityRef={handleEntityChipClick}
                  />
                </div>
              </div>
            ) : (
              <MarkdownEditor
                key={currentDoc.ref.id}
                highlight={highlight}
                mode={mode}
                onModeChange={setMode}
                onComposing={(value) => { composing.current = value; }}
                value={markdownDraft}
                images={images}
                entities={entities}
                resolvedNames={resolvedNames}
                insertTrigger={insertTrigger}
                onChange={(markdown) => {
                  setHighlight(undefined);
                  setMarkdownDraft(markdown);
                  session.current?.edit({ markdown });
                }}
                onSaveShortcut={() => void handleSaveNow()}
                onClickEntityRef={handleEntityChipClick}
                onInsertEntityRef={handleInsertEntityLink}
              />
            )}
          </>
        )}
      </section>

      {/* Right Version History & Linked Work Items Drawer */}
      {historyOpen && currentDoc && (
        <aside ref={historyLayer} className="cd-doc-drawer" aria-label="文档版本历史">
          <div className="cd-island-header">
            <strong style={{ fontSize: 14 }}>版本历史</strong>
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm"
              onClick={() => setHistoryOpen(false)}
            >
              关闭
            </button>
          </div>
          {linkedWorkItems.length > 0 && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 6,
                marginBottom: 10,
              }}
            >
              <span className="cd-hint cd-tabular">
                关联工作事项（{linkedWorkItems.length}）
              </span>
              {linkedWorkItems.map((wi) => (
                <button
                  key={wi.ref.id}
                  type="button"
                  className="cd-wi-backlink-row"
                  onClick={() =>
                    onNavigate("workitems", { params: { item: wi.ref.id } })
                  }
                >
                  <WorkItemsIcon size={14} />
                  <span className="cd-wi-backlink-title">{wi.title}</span>
                  <span
                    className={`cd-wi-badge ${workItemStatusBadgeClass(wi.status)}`}
                  >
                    {labelWorkItemStatus(wi.status)}
                  </span>
                </button>
              ))}
            </div>
          )}
          {historyList.length === 0 ? (
            <p className="cd-hint">暂无历史修订。</p>
          ) : (
            historyList
              .filter(
                (rev, idx, arr) =>
                  arr.findIndex((x) => x.ref.revision === rev.ref.revision) ===
                  idx,
              )
              .map((rev) => {
                const isCurrent = rev.ref.revision === currentDoc.ref.revision;
                const isActive = previewDoc
                  ? previewDoc.ref.revision === rev.ref.revision
                  : isCurrent;
                return (
                  <button
                    key={rev.ref.revision}
                    type="button"
                    className={`cd-doc-row ${isActive ? "is-selected" : ""}`}
                    onClick={() => { setHighlight(undefined); setPreviewDoc(isCurrent ? null : rev); }}
                  >
                    <span className="cd-ws-row-main">
                      <span className="cd-ws-row-title cd-tabular">
                        v{rev.ref.revision}
                        {isCurrent ? " · 当前版本" : ""}
                      </span>
                      <span className="cd-ws-row-sub cd-tabular">
                        {formatDateTime(rev.recordedAt)}
                      </span>
                    </span>
                  </button>
                );
              })
          )}
        </aside>
      )}

      {/* Delete Document Modal (Zero-Leakage) */}
      {deleteModalOpen && currentDoc && (
        <div
          ref={modalLayer} className="cd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="del-doc-title"
        >
          <div className="cd-modal-card">
            <h3 id="del-doc-title" className="cd-island-title">
              删除文档「{currentDoc.title}」？
            </h3>
            <p
              style={{
                margin: 0,
                fontSize: 13.5,
                color: "var(--cd-text-secondary)",
              }}
            >
              将永久删除该文档、历史版本并同步清理本地全文检索索引，此操作不可撤销。
            </p>
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--danger"
                disabled={deleting}
                onClick={() => void handleDeleteDoc()}
              >
                {deleting ? "正在删除…" : "删除文档"}
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--ghost"
                onClick={() => setDeleteModalOpen(false)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
