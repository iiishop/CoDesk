import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  Document,
  DocumentSummary,
  Entity,
  ObjectLink,
  Ref,
  SearchHit,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  DownloadIcon,
  HistoryIcon,
  MoreIcon,
  PlusIcon,
  SparklesIcon,
  TrashIcon,
  UploadIcon,
  WorkItemsIcon,
} from "../components/Icons";
import { MarkdownCodeMirror } from "../components/MarkdownCodeMirror";
import { SendToCanvasPopover } from "../components/SendToCanvasPopover";
import { wailsCanvasClient, type CanvasClient } from "../services/canvasClient";
import {
  labelWorkItemStatus,
  workItemStatusBadgeClass,
} from "../services/workItemContract";
import {
  emptyRef,
  errorMessage,
  formatDateTime,
  formatShortDate,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";

interface DocumentsViewProps {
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
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Menus & dialogs
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [insertTrigger, setInsertTrigger] = useState(0);
  const [docLinks, setDocLinks] = useState<ObjectLink[]>([]);
  const [allWorkItems, setAllWorkItems] = useState<WorkItem[]>([]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const autoSaveTimerRef = useRef<number | undefined>(undefined);
  const createdNewRef = useRef(false);

  // Keyboard shortcuts: Cmd+\ toggle rail, Escape close menu/modal/preview
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setRailVisible((prev) => !prev);
      } else if (e.key === "Escape") {
        if (menuOpen) setMenuOpen(false);
        else if (deleteModalOpen) setDeleteModalOpen(false);
        else if (previewDoc) setPreviewDoc(null);
        else if (drawerOpen) setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen, deleteModalOpen, previewDoc, drawerOpen]);

  // Sync URL params (only when URL params change)
  const docParam = params.get("doc");
  useEffect(() => {
    if (docParam) {
      setSelectedId(docParam);
    }
  }, [docParam]);

  const handleCreateDoc = useCallback(async () => {
    try {
      const created = await workspace.saveDocument({
        ref: emptyRef(),
        title: "未命名文档",
        markdown: "# 未命名文档\n\n",
      });
      setSelectedId(created.ref.id);
      setCurrentDoc(created);
      setTitleDraft(created.title);
      setMarkdownDraft(created.markdown);
      setPreviewDoc(null);
      setSaveState("saved");
      onContextChange(created.ref);
      onMutated();
    } catch (err) {
      onToast?.({
        title: "新建文档失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  }, [workspace, onContextChange, onMutated, onToast]);

  // Auto-create when ?new=1
  useEffect(() => {
    if (params.get("new") === "1" && !createdNewRef.current) {
      createdNewRef.current = true;
      void handleCreateDoc();
    } else if (params.get("new") !== "1") {
      createdNewRef.current = false;
    }
  }, [params, handleCreateDoc]);

  // Load documents & entities
  useEffect(() => {
    let active = true;
    setLoadingList(true);
    Promise.all([
      workspace.listDocuments().catch(() => []),
      workspace.listEntities("").catch(() => []),
    ]).then(([docList, entList]) => {
      if (!active) return;
      setDocs(docList);
      setEntities(entList);
      setLoadingList(false);
      if (!selectedId && docList.length > 0 && params.get("new") !== "1") {
        setSelectedId(docList[0].ref.id);
      }
    });
    return () => {
      active = false;
    };
  }, [workspace, refreshTick, selectedId, params]);

  // Load selected document
  useEffect(() => {
    if (!selectedId) {
      setCurrentDoc(null);
      setTitleDraft("");
      setMarkdownDraft("");
      onContextChange(emptyRef());
      return;
    }
    let active = true;
    workspace
      .getDocument(selectedId, 0)
      .then((doc) => {
        if (!active) return;
        setCurrentDoc(doc);
        setTitleDraft(doc.title);
        setMarkdownDraft(doc.markdown);
        setPreviewDoc(null);
        setSaveState("saved");
        onContextChange(doc.ref);
      })
      .catch(() => {
        if (active) setCurrentDoc(null);
      });
    return () => {
      active = false;
    };
  }, [workspace, selectedId, refreshTick, onContextChange]);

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
  }, [workspace, searchQuery]);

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

  const handleSaveNow = useCallback(async () => {
    if (!currentDoc || previewDoc) return;
    if (autoSaveTimerRef.current !== undefined) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = undefined;
    }
    setSaveState("saving");
    try {
      const saved = await workspace.saveDocument({
        ref: currentDoc.ref,
        title: titleDraft.trim() || "未命名文档",
        markdown: markdownDraft,
      });
      setCurrentDoc(saved);
      setSaveState("saved");
      onContextChange(saved.ref);
      onMutated();
    } catch (err) {
      setSaveState("dirty");
      onToast?.({
        title: "保存文档失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  }, [
    currentDoc,
    previewDoc,
    workspace,
    titleDraft,
    markdownDraft,
    onContextChange,
    onMutated,
    onToast,
  ]);

  // Auto-save 1200ms after edits
  const scheduleAutoSave = useCallback(() => {
    setSaveState("dirty");
    if (autoSaveTimerRef.current !== undefined) {
      window.clearTimeout(autoSaveTimerRef.current);
    }
    autoSaveTimerRef.current = window.setTimeout(() => {
      void handleSaveNow();
    }, 1200);
  }, [handleSaveNow]);

  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current !== undefined) {
        window.clearTimeout(autoSaveTimerRef.current);
      }
    };
  }, []);

  const handleRestoreRevision = async (revDoc: Document) => {
    if (!currentDoc) return;
    try {
      const restored = await workspace.saveDocument({
        ref: currentDoc.ref,
        title: revDoc.title,
        markdown: revDoc.markdown,
      });
      setCurrentDoc(restored);
      setTitleDraft(restored.title);
      setMarkdownDraft(restored.markdown);
      setPreviewDoc(null);
      setSaveState("saved");
      onContextChange(restored.ref);
      onToast?.({
        title: `已恢复为 v${revDoc.ref.revision} 的内容（写入新版本 v${restored.ref.revision}）`,
        tone: "ok",
      });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "恢复历史版本失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  const handleImportFile = async (file: File) => {
    try {
      const text = await file.text();
      const imported = await workspace.importMarkdown({
        filename: file.name,
        markdown: text,
      });
      setSelectedId(imported.ref.id);
      setCurrentDoc(imported);
      setTitleDraft(imported.title);
      setMarkdownDraft(imported.markdown);
      setPreviewDoc(null);
      onContextChange(imported.ref);
      onToast?.({ title: `已导入 Markdown 文档「${imported.title}」`, tone: "ok" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "导入 .md 文件失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  const handleExportMarkdown = async () => {
    if (!currentDoc) return;
    setMenuOpen(false);
    try {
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
      await workspace.deleteObject(currentDoc.ref);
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
      <div className="cd-mobile-rail-bar">
        <button
          type="button"
          className="cd-btn cd-btn--sm"
          onClick={() => setDrawerOpen((prev) => !prev)}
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
      {railVisible && (
        <aside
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
            const file = e.dataTransfer.files?.[0];
            if (file) void handleImportFile(file);
          }}
        >
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
              style={{ flex: 1, height: 36 }}
              onClick={() => void handleCreateDoc()}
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
              aria-label="导入本地 Markdown 文件"
              title="导入本地 Markdown 文件 (.md)"
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadIcon size={15} />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".md,.markdown,text/markdown"
              style={{ display: "none" }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleImportFile(file);
                e.target.value = "";
              }}
            />
          </div>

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
            ) : visibleDocs.length === 0 ? (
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
              visibleDocs.map((doc) => {
                const isSelected = currentDoc?.ref.id === doc.ref.id;
                const snippet = hitSnippetMap.get(doc.ref.id);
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
                      setSelectedId(doc.ref.id);
                      setDrawerOpen(false);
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
                        : formatShortDate(doc.recordedAt)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </aside>
      )}

      {/* Center Paper-White CodeMirror 6 Island */}
      <section className="cd-doc-editor-island" aria-label="Markdown 文档编辑区">
        {!currentDoc ? (
          <div style={{ padding: 28 }}>
            <div className="cd-empty-state">
              <h2 className="cd-empty-title">文档库还是空的</h2>
              <p className="cd-empty-desc">
                用 Markdown 记录会议结论、方案草稿或会前简报，所有内容都保存在本地。
              </p>
              <div className="cd-actions">
                <button
                  type="button"
                  className="cd-btn cd-btn--primary cd-btn--sm"
                  onClick={() => void handleCreateDoc()}
                >
                  新建文档
                </button>
                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  导入 .md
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
                  aria-label="文档标题"
                  className="cd-doc-title-input"
                  value={previewDoc ? previewDoc.title : titleDraft}
                  readOnly={Boolean(previewDoc)}
                  onChange={(e) => {
                    setTitleDraft(e.target.value);
                    scheduleAutoSave();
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
                    if (saveState === "dirty") {
                      await handleSaveNow();
                      const fresh = await workspace.getDocument(
                        currentDoc.ref.id,
                        0,
                      );
                      return { kind: "document", document: fresh };
                    }
                    return { kind: "document", document: currentDoc };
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
                    if (saveState === "dirty") {
                      void handleSaveNow().then(() =>
                        onTriggerExtract(currentDoc),
                      );
                    } else {
                      onTriggerExtract(currentDoc);
                    }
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
                    <div className="cd-popover-menu" role="menu">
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
                        onClick={() => {
                          setMenuOpen(false);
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
                    onClick={() => setPreviewDoc(null)}
                  >
                    返回当前编辑
                  </button>
                </div>
              </div>
            )}

            <div className="cd-doc-cm-scroll">
              <div className="cd-doc-cm-inner">
                <MarkdownCodeMirror
                  value={previewDoc ? previewDoc.markdown : markdownDraft}
                  readOnly={Boolean(previewDoc)}
                  entities={entities}
                  resolvedNames={resolvedNames}
                  insertTrigger={insertTrigger}
                  onChange={(next) => {
                    if (previewDoc) return;
                    setMarkdownDraft(next);
                    scheduleAutoSave();
                  }}
                  onSaveShortcut={() => void handleSaveNow()}
                  onClickEntityRef={(id) => void handleEntityChipClick(id)}
                  onInsertEntityRef={handleInsertEntityLink}
                />
              </div>
            </div>
          </>
        )}
      </section>

      {/* Right Version History & Linked Work Items Drawer */}
      {historyOpen && currentDoc && (
        <aside className="cd-doc-drawer" aria-label="文档版本历史">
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
                    onClick={() => setPreviewDoc(isCurrent ? null : rev)}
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
          className="cd-modal-backdrop"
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
