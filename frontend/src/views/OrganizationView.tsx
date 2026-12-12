import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  Alias,
  Commitment,
  DocumentSummary,
  Entity,
  Evidence,
  ExchangeDraft,
  ObjectLink,
  Ref,
  SearchHit,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { CopyButton } from "../components/CopyButton";
import { SendToCanvasPopover } from "../components/SendToCanvasPopover";
import { wailsCanvasClient, type CanvasClient } from "../services/canvasClient";
import {
  CloseIcon,
  EditIcon,
  MergeIcon,
  MoreIcon,
  PlusIcon,
  ProjectIcon,
  SparklesIcon,
  TeamIcon,
  TopicIcon,
  TrashIcon,
  WorkItemsIcon,
} from "../components/Icons";
import {
  labelWorkItemStatus,
  workItemStatusBadgeClass,
} from "../services/workItemContract";
import {
  emptyRef,
  errorMessage,
  formatShortDate,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type { EventClient } from "../services/eventClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";
import {
  CommitmentsPanel,
  type CommitmentHighlight,
} from "./organization/CommitmentsPanel";
import { DualTimelinePanel } from "./organization/DualTimelinePanel";
import {
  ExchangesPanel,
  type ExchangeAnchorHighlight,
} from "./organization/ExchangesPanel";
import { labelEntityKind } from "./organization/orgLabels";

export type OrgTab = "timeline" | "exchanges" | "commitments" | "documents";

interface OrganizationViewProps {
  workspace: WorkspaceClient;
  canvasClient?: CanvasClient;
  eventClient?: EventClient;
  params: URLSearchParams;
  refreshTick: number;
  eventsTick?: number;
  canRunAgent: boolean;
  externalAnchor?: ExchangeAnchorHighlight | null;
  onContextChange: (ref: Ref) => void;
  onTriggerBriefing: (entity: Entity) => void;
  onTriggerExtract: (exchange: ExchangeDraft) => void;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onMutated: () => void;
  onEventsMutated?: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

const ENTITY_KINDS = [
  { id: "", label: "全部" },
  { id: "person", label: "人物" },
  { id: "team", label: "团队" },
  { id: "project", label: "项目" },
  { id: "topic", label: "主题" },
] as const;

function renderEntityAvatar(entity: Entity, size: "sm" | "lg" = "sm") {
  const cls = `cd-avatar ${size === "lg" ? "cd-avatar--lg" : ""}`;
  if (entity.kind === "team") {
    return (
      <span className={cls} aria-hidden="true">
        <TeamIcon size={size === "lg" ? 20 : 15} />
      </span>
    );
  }
  if (entity.kind === "project") {
    return (
      <span className={cls} aria-hidden="true">
        <ProjectIcon size={size === "lg" ? 20 : 15} />
      </span>
    );
  }
  if (entity.kind === "topic") {
    return (
      <span className={cls} aria-hidden="true">
        <TopicIcon size={size === "lg" ? 20 : 15} />
      </span>
    );
  }
  const initial = (entity.name || "?").trim().slice(0, 1);
  return (
    <span className={cls} aria-hidden="true">
      {initial}
    </span>
  );
}

export function OrganizationView({
  workspace,
  canvasClient = wailsCanvasClient,
  eventClient,
  params,
  refreshTick,
  eventsTick = 0,
  canRunAgent,
  externalAnchor,
  onContextChange,
  onTriggerBriefing,
  onTriggerExtract,
  onNavigate,
  onMutated,
  onEventsMutated,
  onToast,
}: OrganizationViewProps) {
  const [entities, setEntities] = useState<Entity[]>([]);
  const [openCommitments, setOpenCommitments] = useState<Commitment[]>([]);
  const [allDocuments, setAllDocuments] = useState<DocumentSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);

  const [kindFilter, setKindFilter] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [selectedId, setSelectedId] = useState<string>(
    () => params.get("entity") ?? "",
  );
  const [resolvedEntity, setResolvedEntity] = useState<Entity | null>(null);
  const [redirectBanner, setRedirectBanner] = useState<string>("");
  const [tab, setTab] = useState<OrgTab>(() => {
    const t = params.get("tab");
    if (
      t === "exchanges" ||
      t === "commitments" ||
      t === "documents" ||
      t === "timeline"
    ) {
      return t;
    }
    if (params.get("compose") === "exchange") return "exchanges";
    return "timeline";
  });

  const [exchanges, setExchanges] = useState<ExchangeDraft[]>([]);
  const [links, setLinks] = useState<ObjectLink[]>([]);
  const [allWorkItems, setAllWorkItems] = useState<WorkItem[]>([]);
  const [anchorHighlight, setAnchorHighlight] =
    useState<ExchangeAnchorHighlight | null>(null);
  const [commitmentHighlight, setCommitmentHighlight] =
    useState<CommitmentHighlight | null>(null);

  // Create entity inline card
  const [creatingEntity, setCreatingEntity] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState("person");
  const [newAlias, setNewAlias] = useState("");
  const [savingEntity, setSavingEntity] = useState(false);

  // Inline rename & add alias
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [addingAlias, setAddingAlias] = useState(false);
  const [aliasDraft, setAliasDraft] = useState("");

  // Overflow menu & modals
  const [menuOpen, setMenuOpen] = useState(false);
  const [mergeModalOpen, setMergeModalOpen] = useState(false);
  const [mergeTargetId, setMergeTargetId] = useState("");
  const [mergeError, setMergeError] = useState("");
  const [mergeShaking, setMergeShaking] = useState(false);
  const [merging, setMerging] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const focusedExchangeRef = useRef<ExchangeDraft | null>(null);

  // Sync URL params into local selection/tab (only when URL params change)
  const paramsKey = params.toString();
  useEffect(() => {
    const parsed = new URLSearchParams(paramsKey);
    const paramEntity = parsed.get("entity");
    if (paramEntity) {
      setSelectedId(paramEntity);
    }
    const paramTab = parsed.get("tab");
    if (
      paramTab === "timeline" ||
      paramTab === "exchanges" ||
      paramTab === "commitments" ||
      paramTab === "documents"
    ) {
      setTab(paramTab);
    } else if (parsed.get("compose") === "exchange") {
      setTab("exchanges");
    }
    const paramEx = parsed.get("exchange");
    if (paramEx) {
      setTab("exchanges");
      setAnchorHighlight({
        exchangeId: paramEx,
        startByte: 0,
        endByte: 0,
        nonce: Date.now(),
      });
    }
    const paramCommitment = parsed.get("commitment");
    if (paramCommitment) {
      setTab("commitments");
      setCommitmentHighlight({
        commitmentId: paramCommitment,
        nonce: Date.now(),
      });
    }
  }, [paramsKey]);

  useEffect(() => {
    if (externalAnchor) {
      setTab("exchanges");
      setAnchorHighlight(externalAnchor);
    }
  }, [externalAnchor]);

  // Load entity list, open commitments, documents
  useEffect(() => {
    let active = true;
    setLoadingList(true);
    Promise.all([
      workspace.listEntities("").catch(() => []),
      workspace
        .listCommitments({
          personId: "",
          direction: "",
          openOnly: true,
          overdueAt: "",
        })
        .catch(() => []),
      workspace.listDocuments().catch(() => []),
    ]).then(([ents, comms, docs]) => {
      if (!active) return;
      setEntities(ents);
      setOpenCommitments(comms);
      setAllDocuments(docs);
      setLoadingList(false);
      if (!selectedId && ents.length > 0) {
        setSelectedId(ents[0].ref.id);
      }
    });
    return () => {
      active = false;
    };
  }, [workspace, refreshTick, selectedId]);

  // Debounced offline FTS5 + alias search (180ms)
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
          setSearchHits(hits.filter((h) => h.ref.kind === "entity")),
        )
        .catch(() => setSearchHits([]));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [workspace, searchQuery]);

  // Resolve selected entity (handles redirect_to transparently!)
  useEffect(() => {
    if (!selectedId) {
      setResolvedEntity(null);
      setExchanges([]);
      setLinks([]);
      onContextChange(emptyRef());
      return;
    }
    let active = true;
    workspace
      .resolveEntity(selectedId)
      .then((resolved) => {
        if (!active) return;
        setResolvedEntity(resolved);
        if (resolved.ref.id !== selectedId) {
          setRedirectBanner(
            `已从历史引用「${selectedId}」自动解析至当前档案「${resolved.name}」，既有文档与交流链接均保持有效。`,
          );
          setSelectedId(resolved.ref.id);
        }
        if (tab !== "exchanges" || !focusedExchangeRef.current) {
          onContextChange(resolved.ref);
        }
        return Promise.all([
          workspace
            .listExchanges(resolved.kind === "person" ? resolved.ref.id : "")
            .catch(() => []),
          workspace.listLinks("entity", resolved.ref.id).catch(() => []),
          workspace.listWorkItems().catch(() => []),
        ]);
      })
      .then((res) => {
        if (!active || !res) return;
        setExchanges(res[0]);
        setLinks(res[1]);
        setAllWorkItems(res[2]);
      })
      .catch(() => {
        if (active) setResolvedEntity(null);
      });

    return () => {
      active = false;
    };
  }, [workspace, selectedId, refreshTick, onContextChange, tab]);

  // Escape closes modals / menus / drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (menuOpen) setMenuOpen(false);
        else if (mergeModalOpen) setMergeModalOpen(false);
        else if (deleteModalOpen) setDeleteModalOpen(false);
        else if (drawerOpen) setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen, mergeModalOpen, deleteModalOpen, drawerOpen]);

  const agreedCountByEntity = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of openCommitments) {
      if (c.status !== "agreed") continue;
      counts.set(c.promisorId, (counts.get(c.promisorId) ?? 0) + 1);
      counts.set(c.promiseeId, (counts.get(c.promiseeId) ?? 0) + 1);
    }
    return counts;
  }, [openCommitments]);

  const filteredEntities = useMemo(() => {
    const base = kindFilter
      ? entities.filter((e) => e.kind === kindFilter)
      : entities;
    if (!searchQuery.trim()) return base;
    if (searchHits === null) return base;
    const hitIds = new Set(searchHits.map((h) => h.ref.id));
    const lower = searchQuery.trim().toLowerCase();
    return base.filter(
      (e) =>
        hitIds.has(e.ref.id) ||
        e.name.toLowerCase().includes(lower) ||
        e.aliases?.some((a) => a.text.toLowerCase().includes(lower)),
    );
  }, [entities, kindFilter, searchQuery, searchHits]);

  const linkedDocuments = useMemo(() => {
    const docIds = new Set<string>();
    for (const l of links) {
      if (l.source.kind === "document") docIds.add(l.source.id);
      if (l.target.kind === "document") docIds.add(l.target.id);
    }
    return allDocuments.filter((d) => docIds.has(d.ref.id));
  }, [links, allDocuments]);

  const linkedWorkItems = useMemo(() => {
    const wiIds = new Set<string>();
    for (const l of links) {
      if (l.source.kind === "work_item") wiIds.add(l.source.id);
      if (l.target.kind === "work_item") wiIds.add(l.target.id);
    }
    return allWorkItems.filter(
      (w) => wiIds.has(w.ref.id) || w.ownerId === resolvedEntity?.ref.id,
    );
  }, [links, allWorkItems, resolvedEntity?.ref.id]);

  const handleSelectEntity = useCallback(
    (id: string) => {
      focusedExchangeRef.current = null;
      setRedirectBanner("");
      setEditingName(false);
      setAddingAlias(false);
      setMenuOpen(false);
      setDrawerOpen(false);
      setSelectedId(id);
    },
    [],
  );

  const handleCreateEntity = async () => {
    if (!newName.trim()) return;
    setSavingEntity(true);
    try {
      const aliases: Alias[] | null = newAlias.trim()
        ? [
            {
              text: newAlias.trim(),
              scope: "日常称谓",
              source: "user",
              validFrom: "",
              validTo: "",
            },
          ]
        : null;
      const saved = await workspace.saveEntity({
        ref: emptyRef(),
        kind: newKind,
        name: newName.trim(),
        aliases,
      });
      setNewName("");
      setNewAlias("");
      setCreatingEntity(false);
      setSelectedId(saved.ref.id);
      onToast?.({ title: `已创建${labelEntityKind(saved.kind)}「${saved.name}」`, tone: "ok" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "创建实体失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setSavingEntity(false);
    }
  };

  const handleSaveRename = async () => {
    if (!resolvedEntity || !nameDraft.trim()) return;
    try {
      const updated = await workspace.saveEntity({
        ref: resolvedEntity.ref,
        kind: resolvedEntity.kind,
        name: nameDraft.trim(),
        aliases: null, // preserve user aliases; Go automatically records former_name
      });
      setResolvedEntity(updated);
      setEditingName(false);
      onToast?.({
        title: "已更新展示名（稳定 ID 与旧引用保持不变）",
        tone: "ok",
      });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "修改名称失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  const handleAddAlias = async () => {
    if (!resolvedEntity || !aliasDraft.trim()) return;
    const existing = (resolvedEntity.aliases ?? []).filter(
      (a) => a.scope !== "former_name",
    );
    const nextAliases: Alias[] = [
      ...existing,
      {
        text: aliasDraft.trim(),
        scope: "日常称谓",
        source: "user",
        validFrom: "",
        validTo: "",
      },
    ];
    try {
      const updated = await workspace.saveEntity({
        ref: resolvedEntity.ref,
        kind: resolvedEntity.kind,
        name: resolvedEntity.name,
        aliases: nextAliases,
      });
      setResolvedEntity(updated);
      setAliasDraft("");
      setAddingAlias(false);
      onToast?.({ title: "已添加别名", tone: "ok" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "添加别名失败",
        detail: errorMessage(err),
        tone: "error",
      });
    }
  };

  const handleConfirmMerge = async () => {
    if (!resolvedEntity || !mergeTargetId) {
      setMergeError("请选择目标主实体。");
      return;
    }
    const target = entities.find((e) => e.ref.id === mergeTargetId);
    if (!target) {
      setMergeError("未找到目标实体。");
      return;
    }
    setMerging(true);
    setMergeError("");
    try {
      const merged = await workspace.mergeEntities(
        resolvedEntity.ref,
        target.ref,
      );
      setMergeModalOpen(false);
      setMergeTargetId("");
      setRedirectBanner(
        `已将「${resolvedEntity.name}」合并重定向至「${merged.name}」，原别名与历史引用均自动解析。`,
      );
      setSelectedId(merged.ref.id);
      onToast?.({ title: "实体合并重定向已完成", tone: "ok" });
      onMutated();
    } catch (err) {
      const msg = errorMessage(err);
      setMergeError(
        /cycle|redirect/i.test(msg)
          ? "无法合并：目标实体已存在反向重定向，会导致循环引用。"
          : msg,
      );
      setMergeShaking(false);
      window.requestAnimationFrame(() => {
        setMergeShaking(true);
        window.setTimeout(() => setMergeShaking(false), 300);
      });
    } finally {
      setMerging(false);
    }
  };

  const handleDeleteEntity = async () => {
    if (!resolvedEntity) return;
    setDeleting(true);
    try {
      await workspace.deleteObject(resolvedEntity.ref);
      setDeleteModalOpen(false);
      setSelectedId("");
      setResolvedEntity(null);
      onToast?.({ title: `已删除实体「${resolvedEntity.name}」`, tone: "neutral" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "删除实体失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleLocateEvidence = useCallback(
    (ev: Evidence) => {
      if (ev.source.kind === "exchange") {
        setTab("exchanges");
        setAnchorHighlight({
          exchangeId: ev.source.id,
          startByte: ev.startByte,
          endByte: ev.endByte,
          nonce: Date.now(),
        });
      } else if (ev.source.kind === "document") {
        onNavigate("documents", { params: { doc: ev.source.id } });
      }
    },
    [onNavigate],
  );

  const sameKindTargets = useMemo(() => {
    if (!resolvedEntity) return [];
    return entities.filter(
      (e) =>
        e.kind === resolvedEntity.kind && e.ref.id !== resolvedEntity.ref.id,
    );
  }, [entities, resolvedEntity]);

  const entityCommitmentCount = useMemo(() => {
    if (!resolvedEntity) return 0;
    return openCommitments.filter(
      (c) =>
        c.promisorId === resolvedEntity.ref.id ||
        c.promiseeId === resolvedEntity.ref.id,
    ).length;
  }, [openCommitments, resolvedEntity]);

  return (
    <div className="cd-org-layout">
      {/* Compact viewport drawer trigger (<1080px) */}
      <div className="cd-mobile-rail-bar">
        <button
          type="button"
          className="cd-btn cd-btn--sm"
          onClick={() => setDrawerOpen((prev) => !prev)}
        >
          {resolvedEntity ? `当前：${resolvedEntity.name}` : "选择人物/实体"}
        </button>
        <button
          type="button"
          className="cd-btn cd-btn--sm cd-btn--has-icon"
          onClick={() => {
            setDrawerOpen(true);
            setCreatingEntity(true);
          }}
        >
          <PlusIcon size={13} />
          <span>新建实体</span>
        </button>
      </div>

      {/* Left Entity Directory Rail */}
      <aside
        className={`cd-org-rail ${drawerOpen ? "is-drawer-open" : ""}`}
        aria-label="实体目录"
      >
        <input
          type="search"
          aria-label="搜索实体姓名、别名或关键词"
          className="cd-recessed-input"
          style={{ height: 36, fontSize: 13.5 }}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="搜索姓名、别名或关键词…"
        />

        <div className="cd-kind-chips" role="group" aria-label="按类型筛选实体">
          {ENTITY_KINDS.map((k) => (
            <button
              key={k.id || "all"}
              type="button"
              className={`cd-kind-chip ${kindFilter === k.id ? "is-active" : ""}`}
              onClick={() => setKindFilter(k.id)}
            >
              {k.label}
            </button>
          ))}
        </div>

        <div className="cd-rail-meta">
          <span className="cd-tabular">共 {filteredEntities.length} 个实体</span>
          <button
            type="button"
            className="cd-btn cd-btn--sm cd-btn--ghost"
            onClick={() => setCreatingEntity((prev) => !prev)}
          >
            + 新建实体
          </button>
        </div>

        <div className={`cd-expand ${creatingEntity ? "cd-expand--open" : ""}`}>
          <div className="cd-expand-inner">
            {creatingEntity && (
              <div className="cd-expand-content">
                <div className="cd-inline-card" style={{ padding: 10 }}>
                  <div className="cd-field">
                    <label htmlFor="new-entity-name">名称</label>
                    <input
                      id="new-entity-name"
                      type="text"
                      className="cd-recessed-input"
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder="例如：张伟 / 工业定位预研"
                    />
                  </div>
                  <div className="cd-field">
                    <label htmlFor="new-entity-kind">类型</label>
                    <select
                      id="new-entity-kind"
                      className="cd-select"
                      value={newKind}
                      onChange={(e) => setNewKind(e.target.value)}
                    >
                      <option value="person">人物</option>
                      <option value="team">团队</option>
                      <option value="project">项目</option>
                      <option value="topic">主题</option>
                    </select>
                  </div>
                  <div className="cd-field">
                    <label htmlFor="new-entity-alias">常用别名（可选）</label>
                    <input
                      id="new-entity-alias"
                      type="text"
                      className="cd-recessed-input"
                      value={newAlias}
                      onChange={(e) => setNewAlias(e.target.value)}
                      placeholder="例如：张工"
                    />
                  </div>
                  <div className="cd-actions">
                    <button
                      type="button"
                      className="cd-btn cd-btn--primary cd-btn--sm"
                      disabled={savingEntity || !newName.trim()}
                      onClick={() => void handleCreateEntity()}
                    >
                      {savingEntity ? "创建中…" : "创建"}
                    </button>
                    <button
                      type="button"
                      className="cd-btn cd-btn--ghost cd-btn--sm"
                      onClick={() => setCreatingEntity(false)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="cd-org-rail-list">
          {loadingList ? (
            <>
              <div className="cd-skeleton" style={{ height: 48 }} />
              <div className="cd-skeleton" style={{ height: 48 }} />
            </>
          ) : filteredEntities.length === 0 ? (
            <div style={{ padding: "12px 8px" }}>
              <p className="cd-hint">
                {searchQuery.trim()
                  ? `未找到与「${searchQuery.trim()}」匹配的记录`
                  : "暂无实体，点击上方「+ 新建实体」开始。"}
              </p>
              {searchQuery.trim() && (
                <button
                  type="button"
                  className="cd-btn cd-btn--sm cd-btn--ghost"
                  onClick={() => {
                    setSearchQuery("");
                    setKindFilter("");
                  }}
                >
                  清空筛选
                </button>
              )}
            </div>
          ) : (
            filteredEntities.map((ent) => {
              const isSelected = resolvedEntity?.ref.id === ent.ref.id;
              const openCount = agreedCountByEntity.get(ent.ref.id) ?? 0;
              const matchedAlias = searchQuery.trim()
                ? ent.aliases?.find((a) =>
                    a.text
                      .toLowerCase()
                      .includes(searchQuery.trim().toLowerCase()),
                  )
                : null;
              return (
                <button
                  key={ent.ref.id}
                  type="button"
                  className={`cd-entity-row ${isSelected ? "is-selected" : ""} ${
                    ent.redirectTo ? "is-redirected" : ""
                  }`}
                  onClick={() => handleSelectEntity(ent.ref.id)}
                >
                  {renderEntityAvatar(ent, "sm")}
                  <span className="cd-ws-row-main">
                    <span className="cd-ws-row-title">{ent.name}</span>
                    <span className="cd-ws-row-sub">
                      {matchedAlias
                        ? `别名命中：${matchedAlias.text}`
                        : labelEntityKind(ent.kind)}
                    </span>
                  </span>
                  {openCount > 0 && (
                    <span
                      className="cd-count-pill"
                      title={`${openCount} 条未完成正式约定`}
                    >
                      {openCount}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Stage */}
      <div className="cd-org-stage">
        {!resolvedEntity ? (
          <section className="cd-island">
            <div className="cd-empty-state">
              <h2 className="cd-empty-title">还没有组织与人物档案</h2>
              <p className="cd-empty-desc">
                从记录一次工作交流开始，或先创建一位常联系的同事。
              </p>
              <div className="cd-actions">
                <button
                  type="button"
                  className="cd-btn cd-btn--primary cd-btn--sm"
                  onClick={() => {
                    setDrawerOpen(true);
                    setCreatingEntity(true);
                  }}
                >
                  创建人物档案
                </button>
                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  onClick={() => setTab("exchanges")}
                >
                  记录交流
                </button>
              </div>
            </div>
          </section>
        ) : (
          <>
            {/* Profile Header Island */}
            <section className="cd-island cd-profile-head">
              {redirectBanner && (
                <div className="cd-notice cd-notice--ok" role="status">
                  <span>{redirectBanner}</span>
                  <button
                    type="button"
                    className="cd-icon-btn"
                    aria-label="关闭重定向提示"
                    onClick={() => setRedirectBanner("")}
                  >
                    <CloseIcon size={14} />
                  </button>
                </div>
              )}

              <div className="cd-profile-top">
                <div className="cd-profile-id">
                  {renderEntityAvatar(resolvedEntity, "lg")}
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      {editingName ? (
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            flexWrap: "wrap",
                          }}
                        >
                          <input
                            type="text"
                            aria-label="编辑实体展示名"
                            className="cd-recessed-input"
                            style={{ width: 200, height: 34 }}
                            value={nameDraft}
                            onChange={(e) => setNameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void handleSaveRename();
                              if (e.key === "Escape") setEditingName(false);
                            }}
                            autoFocus
                          />
                          <button
                            type="button"
                            className="cd-btn cd-btn--primary cd-btn--sm"
                            onClick={() => void handleSaveRename()}
                          >
                            保存名称
                          </button>
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            onClick={() => setEditingName(false)}
                          >
                            取消
                          </button>
                          <span className="cd-hint">修改展示名不改变稳定 ID</span>
                        </div>
                      ) : (
                        <>
                          <h2 className="cd-profile-name">
                            {resolvedEntity.name}
                          </h2>
                          <button
                            type="button"
                            className="cd-icon-btn"
                            aria-label="修改展示名"
                            title="修改展示名（不改变稳定 ID）"
                            onClick={() => {
                              setNameDraft(resolvedEntity.name);
                              setEditingName(true);
                            }}
                          >
                            <EditIcon size={14} />
                          </button>
                        </>
                      )}

                      <span className="cd-badge cd-badge--neutral">
                        {labelEntityKind(resolvedEntity.kind)}
                      </span>
                      <span
                        className="cd-alias-chip cd-mono"
                        title="稳定实体 ID"
                      >
                        {resolvedEntity.ref.id}
                      </span>
                      <CopyButton
                        value={resolvedEntity.ref.id}
                        label="复制实体稳定 ID"
                      />
                    </div>
                  </div>
                </div>

                <div className="cd-actions" style={{ gap: 8 }}>
                  <SendToCanvasPopover
                    canvasClient={canvasClient}
                    getPayload={() => ({
                      kind: "entity",
                      entity: resolvedEntity,
                      relatedCommitments: openCommitments,
                    })}
                    onNavigate={onNavigate}
                    onToast={onToast}
                  />
                  {resolvedEntity.kind === "person" && (
                    <button
                      type="button"
                      className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
                      title={
                        canRunAgent
                          ? "汇总近期交流、双向承诺与关联文档生成会前简报"
                          : "当前离线或未配置模型 API，点击将打开离线引导"
                      }
                      onClick={() => onTriggerBriefing(resolvedEntity)}
                    >
                      <SparklesIcon size={14} />
                      <span>会前准备简报</span>
                    </button>
                  )}

                  <div className="cd-popover-wrap">
                    <button
                      type="button"
                      className="cd-icon-btn"
                      aria-label="更多实体操作"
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
                          onClick={() => {
                            setMenuOpen(false);
                            setAddingAlias(true);
                          }}
                        >
                          <PlusIcon size={14} />
                          <span>管理别名</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="cd-menu-item"
                          onClick={() => {
                            setMenuOpen(false);
                            setMergeError("");
                            setMergeTargetId(sameKindTargets[0]?.ref.id ?? "");
                            setMergeModalOpen(true);
                          }}
                        >
                          <MergeIcon size={14} />
                          <span>合并至其他实体</span>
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
                          <span>删除实体</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Alias strip */}
              <div className="cd-alias-bar">
                {(resolvedEntity.aliases ?? []).map((a, idx) => (
                  <span key={`${a.text}-${idx}`} className="cd-alias-chip">
                    <span>{a.text}</span>
                    {a.scope && (
                      <span style={{ opacity: 0.65 }}>
                        · {a.scope === "former_name" ? "曾用名" : a.scope}
                      </span>
                    )}
                  </span>
                ))}

                {addingAlias ? (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <input
                      type="text"
                      aria-label="输入新别名"
                      className="cd-recessed-input"
                      style={{ width: 140, height: 28, fontSize: 12.5 }}
                      value={aliasDraft}
                      onChange={(e) => setAliasDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleAddAlias();
                        if (e.key === "Escape") setAddingAlias(false);
                      }}
                      placeholder="回车添加别名…"
                      autoFocus
                    />
                    <button
                      type="button"
                      className="cd-btn cd-btn--sm"
                      onClick={() => void handleAddAlias()}
                    >
                      添加
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="cd-alias-chip cd-alias-chip--dashed"
                    onClick={() => setAddingAlias(true)}
                  >
                    + 添加别名
                  </button>
                )}
              </div>

              {/* 4-Tab Segmented Control (#4) */}
              <div className="cd-segmented" role="tablist" aria-label="档案视图切换">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "timeline"}
                  className="cd-segmented-btn"
                  onClick={() => {
                    focusedExchangeRef.current = null;
                    setTab("timeline");
                    onContextChange(resolvedEntity.ref);
                  }}
                >
                  双时间线关系
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "exchanges"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() => setTab("exchanges")}
                >
                  交流与证据 ({exchanges.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "commitments"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() => {
                    focusedExchangeRef.current = null;
                    setTab("commitments");
                    onContextChange(resolvedEntity.ref);
                  }}
                >
                  双向承诺 ({entityCommitmentCount})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "documents"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() => {
                    focusedExchangeRef.current = null;
                    setTab("documents");
                    onContextChange(resolvedEntity.ref);
                  }}
                >
                  关联文档 ({linkedDocuments.length})
                </button>
              </div>
            </section>

            {/* Tab Content Island */}
            <section className="cd-island">
              {tab === "timeline" && (
                <DualTimelinePanel
                  entity={resolvedEntity}
                  entities={entities}
                  exchanges={exchanges}
                  workspace={workspace}
                  refreshTick={refreshTick}
                  onSelectEntity={handleSelectEntity}
                  onLocateEvidence={handleLocateEvidence}
                  onMutated={onMutated}
                  onToast={onToast}
                />
              )}

              {tab === "exchanges" && (
                <ExchangesPanel
                  entity={resolvedEntity}
                  entities={entities}
                  exchanges={exchanges}
                  workspace={workspace}
                  eventClient={eventClient}
                  eventsTick={eventsTick}
                  initialCompose={params.get("compose") === "exchange"}
                  highlightAnchor={anchorHighlight}
                  canRunAgent={canRunAgent}
                  onSelectEntity={handleSelectEntity}
                  onFocusExchange={(ex) => {
                    focusedExchangeRef.current = ex;
                    onContextChange(ex.ref);
                  }}
                  onExtractProposals={onTriggerExtract}
                  onOpenTimeline={(exchangeId) =>
                    onNavigate("inbox", {
                      params: {
                        tab: "timeline",
                        subjectType: "exchange",
                        subjectId: exchangeId,
                      },
                    })
                  }
                  onMutated={onMutated}
                  onEventsMutated={onEventsMutated}
                  onToast={onToast}
                />
              )}

              {tab === "commitments" && (
                <CommitmentsPanel
                  entity={resolvedEntity}
                  entities={entities}
                  exchanges={exchanges}
                  workspace={workspace}
                  canvasClient={canvasClient}
                  refreshTick={refreshTick}
                  highlightCommitment={commitmentHighlight}
                  onLocateEvidence={handleLocateEvidence}
                  onNavigate={onNavigate}
                  onOpenTimeline={(commitmentId) =>
                    onNavigate("inbox", {
                      params: {
                        tab: "timeline",
                        subjectType: "commitment",
                        subjectId: commitmentId,
                      },
                    })
                  }
                  onMutated={onMutated}
                  onToast={onToast}
                />
              )}

              {tab === "documents" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div className="cd-island-header">
                    <span className="cd-hint cd-tabular">
                      已关联 {linkedDocuments.length} 篇 Markdown 文档
                    </span>
                    <button
                      type="button"
                      className="cd-btn cd-btn--sm"
                      onClick={() =>
                        onNavigate("documents", { params: { new: "1" } })
                      }
                    >
                      新建文档
                    </button>
                  </div>
                  {linkedDocuments.length === 0 ? (
                    <p className="cd-hint">
                      尚无关联文档。在文档中通过 @ 引用该实体，或保存会前准备简报后将自动建立双向链接。
                    </p>
                  ) : (
                    linkedDocuments.map((doc) => (
                      <button
                        key={doc.ref.id}
                        type="button"
                        className="cd-ws-row"
                        onClick={() =>
                          onNavigate("documents", {
                            params: { doc: doc.ref.id },
                          })
                        }
                      >
                        <span className="cd-ws-row-main">
                          <span className="cd-ws-row-title">
                            {doc.title || "未命名文档"}
                          </span>
                          <span className="cd-ws-row-sub cd-tabular">
                            v{doc.ref.revision} ·{" "}
                            {formatShortDate(doc.recordedAt)}
                          </span>
                        </span>
                      </button>
                    ))
                  )}

                  {linkedWorkItems.length > 0 && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                        marginTop: 8,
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
                            onNavigate("workitems", {
                              params: { item: wi.ref.id },
                            })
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
                </div>
              )}
            </section>
          </>
        )}
      </div>

      {/* Merge Entity Modal */}
      {mergeModalOpen && resolvedEntity && (
        <div
          className="cd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="merge-modal-title"
        >
          <div className="cd-modal-card">
            <h3 id="merge-modal-title" className="cd-island-title">
              合并实体并建立重定向
            </h3>
            <div className="cd-tint-box">
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                源实体：{resolvedEntity.name}
              </div>
              <div className="cd-hint cd-mono">{resolvedEntity.ref.id}</div>
            </div>

            <div className="cd-field">
              <label htmlFor="merge-target-select">合并至目标主实体</label>
              <select
                id="merge-target-select"
                className={`cd-select ${mergeShaking ? "is-shaking" : ""}`}
                value={mergeTargetId}
                onChange={(e) => {
                  setMergeTargetId(e.target.value);
                  setMergeError("");
                }}
              >
                <option value="">请选择同类型目标实体…</option>
                {sameKindTargets.map((t) => (
                  <option key={t.ref.id} value={t.ref.id}>
                    {t.name} ({t.ref.id})
                  </option>
                ))}
              </select>
              {mergeError && (
                <p className="cd-field-error" role="alert">
                  {mergeError}
                </p>
              )}
            </div>

            <div className="cd-tint-box" style={{ fontSize: 13 }}>
              保留旧 ID 指向目标实体、原别名自动合并、既有文档与交流引用自动解析至目标档案。
            </div>

            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                disabled={merging || !mergeTargetId}
                onClick={() => void handleConfirmMerge()}
              >
                {merging ? "正在合并…" : "确认合并实体"}
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--ghost"
                onClick={() => setMergeModalOpen(false)}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Entity Modal */}
      {deleteModalOpen && resolvedEntity && (
        <div
          className="cd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="del-entity-title"
        >
          <div className="cd-modal-card">
            <h3 id="del-entity-title" className="cd-island-title">
              删除实体「{resolvedEntity.name}」？
            </h3>
            <p style={{ margin: 0, fontSize: 13.5, color: "var(--cd-text-secondary)" }}>
              将逻辑删除该实体并同步清理本地全文检索索引与对象链接，已删内容不会在检索中泄露。
            </p>
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--danger"
                disabled={deleting}
                onClick={() => void handleDeleteEntity()}
              >
                {deleting ? "正在删除…" : "删除实体"}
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
