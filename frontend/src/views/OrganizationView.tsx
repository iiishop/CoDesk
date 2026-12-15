import { dockOrDialogActive, modalLayer, menuLayer } from "../components/overlay";
import { useDrawerTrigger } from "../components/useRailDrawer";
import { AccessEntry } from "../access/AccessEntry";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  EntityDraft,
  Commitment,
  DocumentSummary,
  Entity,
  Evidence,
  ExchangeDraft,
  ObjectLink,
  Ref,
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
  SparklesIcon,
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
  NavigationGuard,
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

import { OrganizationRelations } from "./organization/OrganizationRelations";
import { ProfileDetails } from "./organization/ProfileDetails";
import { ProfileEditor, type Mode } from "./organization/ProfileEditor";
import { useProfileEdit } from "./organization/useProfileEdit";
import { categoryOf } from "./organization/directoryModel";
import { Directory, renderEntityAvatar } from "./organization/Directory";
export type OrgTab =
  "profile" | "timeline" | "exchanges" | "commitments" | "documents";

interface OrganizationViewProps {
  guard?: NavigationGuard;
  onCategory?: (category: string) => void;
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

async function linkedExchanges(workspace: WorkspaceClient, entity: Ref, links: ObjectLink[]) {
  const targets = new Map<string, Set<number>>();
  for (const {source, target} of links) {
    const [owner, other] = source.kind === "entity" ? [source, target] : [target, source];
    if (owner.kind !== "entity" || owner.id !== entity.id || owner.revision !== entity.revision ||
        other.kind !== "exchange") continue;
    if (!targets.has(other.id)) targets.set(other.id, new Set());
    targets.get(other.id)!.add(other.revision);
  }
  const records = await Promise.all([...targets].map(async ([id, versions]) => {
    const record = await workspace.getExchange(id);
    return record.ref.id === id && versions.has(record.ref.revision) ? record : null;
  }));
  return records.filter((ex): ex is ExchangeDraft => !!ex);
}

export function OrganizationView({
  guard,
  onCategory,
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

  const [category, setCategory] = useState(() =>
    categoryOf(params.get("category")),
  );
  const recent = useRef(new Map<string, string>());
  const [source, setSource] = useState<Entity | null>(null);
  const [directoryKey, resetDirectory] = useState(0);
  const [reload, refresh] = useState(0);
  const [resolveError, setResolveError] = useState("");
  const [listError, setListError] = useState("");
  const { drawerOpen, setDrawerOpen, drawerButton, dismissDrawer } = useDrawerTrigger();
  useEffect(() => onCategory?.(category), [category, onCategory]);

  const [selectedId, setSelectedId] = useState<string>(
    () => params.get("entity") ?? "",
  );
  const [resolvedEntity, setResolvedEntity] = useState<Entity | null>(null);
  useEffect(()=>{
    if(!resolvedEntity || params.get("entity")!==resolvedEntity.ref.id ||
       Number(params.get("revision"))!==resolvedEntity.ref.revision)return;
    const key=params.get("field");
    const fields:Record<string,string>={bio:"bio",alias:"aliases",contact:"contacts",affiliation:"affiliations",attribute:"attributes"};
    const target=key&&Object.hasOwn(fields,key)?document.querySelector<HTMLElement>('[data-source-field="'+fields[key]+'"]'):
      document.querySelector<HTMLElement>(".cd-profile-name");
    target?.focus({preventScroll:true});
    target?.scrollIntoView?.({block:"nearest"});
  },[params,resolvedEntity?.ref.id,resolvedEntity?.ref.revision]);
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
    return "profile";
  });

  const [exchangeError, setExchangeError] = useState(false);
  const [exchanges, setExchanges] = useState<ExchangeDraft[]>([]);
  const [links, setLinks] = useState<ObjectLink[]>([]);
  const [allWorkItems, setAllWorkItems] = useState<WorkItem[]>([]);
  const [anchorHighlight, setAnchorHighlight] =
    useState<ExchangeAnchorHighlight | null>(null);
  const [commitmentHighlight, setCommitmentHighlight] =
    useState<CommitmentHighlight | null>(null);

  const {
    mode,
    generation,
    setMode,
    session,
    leave,
    cancel,
    dialog,
    pending,
    setPending,
  } = useProfileEdit(guard);
  const [defaults, setDefaults] = useState<Partial<EntityDraft>>({});
  const creatingEntity = mode === "new";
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
    if (parsed.has("category")) resetDirectory((n) => n + 1);
    const paramEntity = parsed.get("entity");
    const nextCategory = categoryOf(parsed.get("category"));
    setSource(null);
    if (!paramEntity) setCategory(nextCategory);
    setCommitmentHighlight(null);
    setAnchorHighlight(null);
    setMenuOpen(false);
    setMergeModalOpen(false);
    setDeleteModalOpen(false);

    setDrawerOpen(
      parsed.has("category") && !paramEntity && window.innerWidth <= 1080,
    );
    setRedirectBanner("");
    setTab("profile");
    focusedExchangeRef.current = null;
    if (!paramEntity) {
      setSelectedId("");
      setResolvedEntity(null);
    }
    if (paramEntity) {
      setResolvedEntity((prev) => (prev?.ref.id === paramEntity ? prev : null));
      setSelectedId(paramEntity);
    }
    if (paramEntity !== selectedId) setExchanges([]);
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
  }, [paramsKey, params]);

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
      workspace.listEntities(""),
      workspace
        .listCommitments({
          personId: "",
          direction: "",
          openOnly: true,
          overdueAt: "",
        })
        .catch(() => []),
      workspace.listDocuments().catch(() => []),
    ])
      .then(([ents, comms, docs]) => {
        if (!active) return;
        setListError("");
        setEntities([...ents]);
        setOpenCommitments(comms);
        setAllDocuments(docs);
        setLoadingList(false);
        const candidates = ents.filter((e) => categoryOf(e.kind) === category);
        const first =
          candidates.find((e) => e.ref.id === recent.current.get(category)) ??
          candidates.find((e) => e.kind === category) ??
          candidates[0];
        if (!selectedId && first) setSelectedId(first.ref.id);
      })
      .catch((err) => {
        if (active) {
          setLoadingList(false);
          setListError(errorMessage(err));
        }
      });
    return () => {
      active = false;
    };
  }, [workspace, refreshTick, selectedId, category, reload]);

  // Resolve selected entity (handles redirect_to transparently!)
  useEffect(() => {
    setResolveError("");
    if (creatingEntity) {
      onContextChange(emptyRef());
      return;
    }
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
        setCategory(categoryOf(resolved.kind));
        recent.current.set(categoryOf(resolved.kind), resolved.ref.id);
        if (resolved.ref.id !== selectedId) {
          setRedirectBanner(
            `已从历史引用「${selectedId}」自动解析至当前档案「${resolved.name}」，既有文档与交流链接均保持有效。`,
          );
          setSelectedId(resolved.ref.id);
        }
        if (tab !== "exchanges" || !focusedExchangeRef.current) {
          onContextChange(resolved.ref);
        }
        const links = workspace.listLinks("entity", resolved.ref.id);
        const records = resolved.kind === "person"
          ? workspace.listExchanges(resolved.ref.id)
          : links.then(items => linkedExchanges(workspace, resolved.ref, items));
        return Promise.all([
          records.catch(() => null),
          links.catch(() => []),
          workspace.listWorkItems().catch(() => []),
        ]);
      })
      .then((res) => {
        if (!active || !res) return;
        setExchangeError(res[0] === null);
        setExchanges(res[0] ?? []);
        setLinks(res[1]);
        setAllWorkItems(res[2]);
      })
      .catch((err) => {
        if (active) {
          if (errorMessage(err).includes("object_not_found")) {
            // An open profile may have been removed by an atomic batch rollback.
            setSelectedId("");
            setResolvedEntity(null);
            setAnchorHighlight(null);
            focusedExchangeRef.current = null;
            setTab("profile");
          } else {
            setResolveError(errorMessage(err));
          }
          onContextChange(emptyRef());
        }
      });

    return () => {
      active = false;
    };
  }, [
    workspace,
    selectedId,
    refreshTick,
    onContextChange,
    tab,
    creatingEntity,
    reload,
  ]);

  useEffect(() => {
    const stage = document.querySelector(".cd-org-stage");
    if (stage) stage.scrollTop = 0;
  }, [selectedId, creatingEntity, tab]);
  // Escape closes modals / menus / drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (dockOrDialogActive()) return;
      if (e.key === "Escape" && !e.isComposing) {
        if (pending) {
          setPending(undefined);
          return;
        }
        if (menuOpen) setMenuOpen(false);
        else if (mergeModalOpen) setMergeModalOpen(false);
        else if (deleteModalOpen) setDeleteModalOpen(false);
        else if (drawerOpen) dismissDrawer();
        else if (mode) leave(cancel);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    menuOpen,
    mergeModalOpen,
    deleteModalOpen,
    drawerOpen,
    dismissDrawer,
    pending,
    setPending,
    mode,
    leave,
    cancel,
  ]);

  const agreedCountByEntity = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of openCommitments) {
      if (c.status !== "agreed") continue;
      counts.set(c.promisorId, (counts.get(c.promisorId) ?? 0) + 1);
      counts.set(c.promiseeId, (counts.get(c.promiseeId) ?? 0) + 1);
    }
    return counts;
  }, [openCommitments]);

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

  const selectedFromDrawer = useRef("");
  useLayoutEffect(() => {
    if (drawerOpen || !resolvedEntity || selectedFromDrawer.current !== resolvedEntity.ref.id) return;
    selectedFromDrawer.current = "";
    document.querySelector<HTMLElement>(".cd-profile-name")?.focus();
  }, [drawerOpen, resolvedEntity]);
  const handleSelectEntity = useCallback(
    (id: string, origin?: Entity, reset = false) =>
      leave(() => {
        setSource(origin ?? null);
        if (
          reset ||
          origin ||
          categoryOf(entities.find((e) => e.ref.id === id)?.kind) !== category
        )
          resetDirectory((n) => n + 1);
        focusedExchangeRef.current = null;
        setRedirectBanner("");
        setMenuOpen(false);
        if (drawerOpen) { selectedFromDrawer.current = id; dismissDrawer(); }
        if (id !== selectedId) {
          setResolvedEntity(null);
          setLinks([]);
          setExchanges([]);
        }
        setSelectedId(id);
        setTab("profile");
        setAnchorHighlight(null);
        setCommitmentHighlight(null);
      }),
    [leave, selectedId, entities, category, drawerOpen, dismissDrawer],
  );
  function edit(next: Mode) {
    leave(() => {
      setTab("profile");
      setMode(next);
    });
  }
  useEffect(() => {
    if (!mode || mode === "new") return;
    const form = document.querySelector(".pf-editor");
    const field = form?.querySelector<HTMLElement>("input,textarea,select");
    field?.focus();
  }, [mode]);
  function create(kind: string, org?: Entity) {
    leave(() => {
      setDefaults({
        kind,
        organizationId: org?.ref.id ?? "",
        organizationName: org?.name ?? "",
      });
      setDrawerOpen(false);
      setMenuOpen(false);
      setMode("new");
      focusedExchangeRef.current = null;
    });
  }
  const editor = mode && (
    <ProfileEditor
      key={generation}
      defaults={defaults}
      mode={mode}
      session={session}
      entities={entities}
      entity={resolvedEntity}
      workspace={workspace}
      onCancel={cancel}
      onConflict={() => refresh((n) => n + 1)}
      onSaved={(saved) => {
        if (creatingEntity) {
          setLinks([]);
          setExchanges([]);
          setSource(null);
          resetDirectory((n) => n + 1);
          setTab("profile");
          setRedirectBanner("");
        }
        setSelectedId(saved.ref.id);
        setResolvedEntity(saved);
        setCategory(categoryOf(saved.kind));
        cancel();
        refresh((n) => n + 1);
        onMutated();
        onToast?.({
          title: creatingEntity ? "已创建" + saved.name : "已保存档案",
          tone: "ok",
        });
      }}
    />
  );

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
      setResolvedEntity(merged);
      setLinks([]);
      setSource(null);
      resetDirectory((n) => n + 1);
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
      setSource(null);
      setSelectedId("");
      setResolvedEntity(null);
      onToast?.({
        title: `已删除实体「${resolvedEntity.name}」`,
        tone: "neutral",
      });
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
        onNavigate("documents", { params: {
          doc: ev.source.id, revision: String(ev.source.revision),
          startByte: String(ev.startByte), endByte: String(ev.endByte),
        } });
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
      {dialog}
      <Directory
        key={paramsKey + directoryKey}
        {...{
          entities,
          category,
          drawerButton,
          drawerOpen,
          setDrawerOpen,
          dismissDrawer,
          create,
          workspace,
          loadingList,
          listError,
          agreedCountByEntity,
        }}
        selected={creatingEntity ? null : resolvedEntity}
        select={handleSelectEntity}
        retry={() => refresh((n) => n + 1)}
      />
      {/* Right Stage */}
      <div className="cd-org-stage" inert={drawerOpen || !!pending}>
        {resolveError && (
          <div role="alert" className="cd-notice">
            {resolveError}
            <button className="pf-action" onClick={() => refresh((n) => n + 1)}>
              重新加载档案
            </button>
          </div>
        )}
        {creatingEntity ? (
          <section className="cd-island">{editor}</section>
        ) : !resolvedEntity ? (
          <section className="cd-island">
            <div className="cd-empty-state">
              <h2 className="cd-empty-title">档案库暂无档案</h2>
              <p className="cd-empty-desc">
                从记录一次工作交流开始，或先创建一位常联系的同事。
              </p>
              <div className="cd-actions">
                <button
                  type="button"
                  className="cd-btn cd-btn--primary cd-btn--sm"
                  onClick={() => create(category)}
                >
                  创建{labelEntityKind(category)}档案
                </button>
                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  onClick={() => leave(() => setTab("exchanges"))}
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
              {source && (
                <button
                  className="pf-action"
                  onClick={() => handleSelectEntity(source.ref.id)}
                >
                  ← 返回
                  {[source.organizationName, source.name]
                    .filter(Boolean)
                    .join(" / ")}
                </button>
              )}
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

              {mode === "name" ? (
                editor
              ) : (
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
                        <h2 tabIndex={-1} className="cd-profile-name">
                          {resolvedEntity.name}
                        </h2>
                        <button
                          type="button"
                          className="cd-icon-btn"
                          aria-label="修改展示名"
                          title="修改展示名（不改变稳定 ID）"
                          data-edit="name"
                          onClick={() => edit("name")}
                        >
                          <EditIcon size={14} />
                        </button>

                        <span className="cd-badge cd-badge--neutral">
                          {labelEntityKind(resolvedEntity.kind)}
                        </span>
                      </div>
                      <div className="pf-flex">
                        <span className="pf-id cd-mono" title="稳定实体 ID">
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
                        <div ref={menuLayer} className="cd-popover-menu" role="menu">
                      <AccessEntry api={workspace.disclosure} focusId={selectedId} />
                          <button
                            type="button"
                            role="menuitem"
                            className="cd-menu-item"
                            onClick={() => {
                              setMenuOpen(false);
                              edit("aliases");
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
                              setMergeTargetId(
                                sameKindTargets[0]?.ref.id ?? "",
                              );
                              leave(() => setMergeModalOpen(true));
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
                              leave(() => setDeleteModalOpen(true));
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
              )}
              <div
                className="cd-segmented"
                role="tablist"
                aria-label="档案视图切换"
              >
                <button
                  type="button"
                  role="tab"
                  className="cd-segmented-btn"
                  aria-selected={tab === "profile"}
                  onClick={() =>
                    leave(() => {
                      focusedExchangeRef.current = null;
                      setTab("profile");
                      onContextChange(resolvedEntity.ref);
                    })
                  }
                >
                  档案资料
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "timeline"}
                  className="cd-segmented-btn"
                  onClick={() =>
                    leave(() => {
                      focusedExchangeRef.current = null;
                      setTab("timeline");
                      onContextChange(resolvedEntity.ref);
                    })
                  }
                >
                  双时间线关系
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "exchanges"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() => leave(() => setTab("exchanges"))}
                >
                  交流与证据 ({exchangeError ? "未核实" : exchanges.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "commitments"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() =>
                    leave(() => {
                      focusedExchangeRef.current = null;
                      setTab("commitments");
                      onContextChange(resolvedEntity.ref);
                    })
                  }
                >
                  双向承诺 ({entityCommitmentCount})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "documents"}
                  className="cd-segmented-btn cd-tabular"
                  onClick={() =>
                    leave(() => {
                      focusedExchangeRef.current = null;
                      setTab("documents");
                      onContextChange(resolvedEntity.ref);
                    })
                  }
                >
                  关联文档 ({linkedDocuments.length})
                </button>
              </div>
              {tab === "profile" && (
                <ProfileDetails
                  relations={resolvedEntity.kind === "organization" && (
                    <OrganizationRelations key={resolvedEntity.ref.id} current={resolvedEntity}
                      entities={entities} workspace={workspace} refresh={refreshTick}
                      navigate={(id) => handleSelectEntity(id, undefined, true)} />
                  )}
                  entities={entities}
                  links={links}
                  selectPerson={(id) => handleSelectEntity(id, resolvedEntity)}
                  createTeam={() => create("team", resolvedEntity)}
                  documents={() => leave(() => setTab("documents"))}
                  entity={resolvedEntity}
                  mode={mode}
                  edit={edit}
                  editor={editor}
                />
              )}
            </section>

            {/* Tab Content Island */}
            {tab !== "profile" && tab !== "exchanges" && (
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
                      onNavigate("workspace", {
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
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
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
                        尚无关联文档。在文档中通过 @
                        引用该实体，或保存会前准备简报后将自动建立双向链接。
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
                            <span className="cd-wi-backlink-title">
                              {wi.title}
                            </span>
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
            )}
          </>
        )}
        {!creatingEntity && tab === "exchanges" && (
          <section className="cd-island">
            <ExchangesPanel
              key={resolvedEntity?.ref.id}
              readError={exchangeError}
              entity={resolvedEntity}
              entities={entities}
              exchanges={exchanges}
              workspace={workspace}
              eventClient={eventClient}
              eventsTick={eventsTick}
              initialCompose={
                !resolvedEntity || params.get("compose") === "exchange"
              }
              highlightAnchor={anchorHighlight}
              canRunAgent={canRunAgent}
              onSelectEntity={handleSelectEntity}
              onFocusExchange={(ex) => {
                focusedExchangeRef.current = ex;
                onContextChange(ex.ref);
              }}
              onExtractProposals={onTriggerExtract}
              onOpenTimeline={(exchangeId) =>
                onNavigate("workspace", {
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
          </section>
        )}
      </div>

      {/* Merge Entity Modal */}
      {mergeModalOpen && resolvedEntity && (
        <div
          ref={modalLayer} className="cd-modal-backdrop"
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
              保留旧 ID
              指向目标实体、原别名自动合并、既有文档与交流引用自动解析至目标档案。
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
          ref={modalLayer} className="cd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="del-entity-title"
        >
          <div className="cd-modal-card">
            <h3 id="del-entity-title" className="cd-island-title">
              删除实体「{resolvedEntity.name}」？
            </h3>
            <p
              style={{
                margin: 0,
                fontSize: 13.5,
                color: "var(--cd-text-secondary)",
              }}
            >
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
