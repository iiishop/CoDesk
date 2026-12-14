import { dockOrDialogActive, modalLayer, menuLayer } from "../components/overlay";
import { useDrawerTrigger, useRailDrawer } from "../components/useRailDrawer";
import { ReminderPanel } from "../reminders/ReminderPanel";
import { AssignmentFilter, useAssignments } from "../assignment/AssignmentQuery";
import { Assignments } from "../assignment/Assignments";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Config as ConnectorConfig,
  Execution as ConnectorExecution,
  Metadata as ConnectorMetadata,
} from "../../bindings/github.com/iiishop/CoDesk/internal/connector/models";
import type { Item as WorkItem } from "../../bindings/github.com/iiishop/CoDesk/internal/workitem/models";
import type {
  Commitment,
  DocumentSummary,
  Entity,
  ExchangeDraft,
  ObjectLink,
  Ref,
  SearchHit,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { CopyButton } from "../components/CopyButton";
import { SendToCanvasPopover } from "../components/SendToCanvasPopover";
import { wailsCanvasClient, type CanvasClient } from "../services/canvasClient";
import {
  BlockedIcon,
  ChevronDownIcon,
  CloseIcon,
  DocumentIcon,
  HistoryIcon,
  LinkIcon,
  MoreIcon,
  PlusIcon,
  TrashIcon,
} from "../components/Icons";
import {
  wailsEventClient,
  type Event,
  type EventClient,
} from "../services/eventClient";
import {
  formatFullDateTime,
  formatShortLocaleDate,
  isActiveRunStatus,
  isValidConnectorConfig,
  labelLinkRole,
  labelWorkItemPriority,
  labelWorkItemStatus,
  WORK_ITEM_LINK_ROLES,
  WORK_ITEM_PRIORITIES,
  WORK_ITEM_STATUSES,
  workItemStatusBadgeClass,
} from "../services/workItemContract";
import {
  daysOverdue,
  emptyRef,
  errorMessage,
  formatShortDate,
  isRevisionConflictError,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";
import { ExternalExecutionSlot } from "./workitems/ExternalExecutionSlot";
import { WorkItemEventsIsland } from "./workitems/WorkItemEventsIsland";

interface WorkItemsViewProps {
  workspace: WorkspaceClient;
  eventClient?: EventClient;
  canvasClient?: CanvasClient;
  params: URLSearchParams;
  refreshTick: number;
  eventsTick?: number;
  onContextChange: (ref: Ref) => void;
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

type StatusFilterValue = "active" | "all" | (typeof WORK_ITEM_STATUSES)[number];
type LinkTargetKind = "entity" | "exchange" | "commitment" | "document";

export function WorkItemsView({
  workspace,
  eventClient = wailsEventClient,
  canvasClient = wailsCanvasClient,
  params,
  refreshTick,
  eventsTick = 0,
  onContextChange,
  onNavigate,
  onMutated,
  onToast,
}: WorkItemsViewProps) {
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<WorkItem[]>([]);
  const [executions, setExecutions] = useState<
    Record<string, ConnectorExecution>
  >({});
  const [connectors, setConnectors] = useState<ConnectorMetadata[]>([]);
  const [connectorConfigs, setConnectorConfigs] = useState<
    Record<string, ConnectorConfig>
  >({});
  const [entities, setEntities] = useState<Entity[]>([]);
  const [exchanges, setExchanges] = useState<ExchangeDraft[]>([]);
  const [commitments, setCommitments] = useState<Commitment[]>([]);
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [links, setLinks] = useState<ObjectLink[]>([]);

  // Work-item reverse event trace (Island 5)
  const [itemEvents, setItemEvents] = useState<Event[]>([]);
  const [itemEventsLoading, setItemEventsLoading] = useState(false);
  const [itemEventsError, setItemEventsError] = useState("");
  const [eventsExpanded, setEventsExpanded] = useState(false);
  const [itemTechOpen, setItemTechOpen] = useState(false);

  // Selection & filter state
  const [selectedId, setSelectedId] = useState<string>(
    () => params.get("item") ?? "",
  );
  const [creating, setCreating] = useState<boolean>(
    () => params.get("new") === "1",
  );
  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>(() => {
    const raw = params.get("status");
    if (
      raw === "all" ||
      raw === "active" ||
      (raw && (WORK_ITEM_STATUSES as readonly string[]).includes(raw))
    ) {
      return raw as StatusFilterValue;
    }
    return "active";
  });
  const [onlyBlocked, setOnlyBlocked] = useState(
    () => params.get("blocked") === "1",
  );
  const [onlyLinkedExternal, setOnlyLinkedExternal] = useState(
    () => params.get("linked") === "1",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const { drawerOpen, setDrawerOpen, drawerButton, dismissDrawer } = useDrawerTrigger();
  const rail = useRailDrawer(drawerOpen, setDrawerOpen, drawerButton);

  // Create form state
  const [newTitle, setNewTitle] = useState("");
  const [newStatus, setNewStatus] = useState("todo");
  const [newPriority, setNewPriority] = useState("medium");
  const [newOwnerId, setNewOwnerId] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [newAcceptance, setNewAcceptance] = useState("");
  const [creatingSave, setCreatingSave] = useState(false);

  // Detail edit state
  const [titleDraft, setTitleDraft] = useState("");
  const [goalDraft, setGoalDraft] = useState("");
  const [acceptanceDraft, setAcceptanceDraft] = useState("");
  const [savingDetail, setSavingDetail] = useState(false);
  const [doneCommitmentNoticeCount, setDoneCommitmentNoticeCount] = useState(0);
  const [dimLowerIslands, setDimLowerIslands] = useState(false);

  // Menu & delete modal
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Island 3: Add blocker card
  const [addingBlocker, setAddingBlocker] = useState(false);
  const [blockerCandidateId, setBlockerCandidateId] = useState("");
  const [blockerError, setBlockerError] = useState("");
  const [blockerShaking, setBlockerShaking] = useState(false);
  const [savingBlocker, setSavingBlocker] = useState(false);

  // Island 4: Add object link card
  const [addingLink, setAddingLink] = useState(false);
  const [linkKind, setLinkKind] = useState<LinkTargetKind>("entity");
  const [linkTargetId, setLinkTargetId] = useState("");
  const [linkRole, setLinkRole] = useState("related");
  const [savingLink, setSavingLink] = useState(false);

  const commitmentsSectionRef = useRef<HTMLDivElement | null>(null);
  const eventsSectionRef = useRef<HTMLElement | null>(null);
  const itemEventsSeqRef = useRef(0);
  const activeItemIdRef = useRef("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      itemEventsSeqRef.current += 1;
    };
  }, []);

  // Sync URL params into local selection/filter
  const paramItem = params.get("item");
  const paramNew = params.get("new");
  const paramStatus = params.get("status");
  const paramBlocked = params.get("blocked");
  const paramLinked = params.get("linked");

  useEffect(() => {
    if (paramNew === "1") {
      setCreating(true);
    } else if (paramItem) {
      setCreating(false);
      setSelectedId(paramItem);
    }
    if (
      paramStatus &&
      (paramStatus === "all" ||
        paramStatus === "active" ||
        (WORK_ITEM_STATUSES as readonly string[]).includes(paramStatus))
    ) {
      setStatusFilter(paramStatus as StatusFilterValue);
    }
    if (paramBlocked === "1") setOnlyBlocked(true);
    if (paramLinked === "1") setOnlyLinkedExternal(true);
  }, [paramItem, paramNew, paramStatus, paramBlocked, paramLinked]);

  // Load all data (work items, M1 entities/exchanges/commitments/docs, generic connectors)
  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [wis, ents, exs, comms, docs, connList] = await Promise.all([
        workspace.listWorkItems().catch(() => []),
        workspace.listEntities("").catch(() => []),
        workspace.listExchanges("").catch(() => []),
        workspace
          .listCommitments({
            personId: "",
            direction: "",
            openOnly: false,
            overdueAt: "",
          })
          .catch(() => []),
        workspace.listDocuments().catch(() => []),
        workspace.listConnectors().catch(() => []),
      ]);
      setItems(wis);
      setEntities(ents);
      setExchanges(exs);
      setCommitments(comms);
      setDocuments(docs);
      setConnectors(connList);

      const configEntries = await Promise.all(
        connList.map(async (m) => {
          try {
            const cfg = await workspace.getConnectorConfig(m.providerId);
            return [m.providerId, cfg] as const;
          } catch {
            return [
              m.providerId,
              { path: "", workspace: "", project: "" },
            ] as const;
          }
        }),
      );
      const nextConfigs: Record<string, ConnectorConfig> = {};
      for (const [pid, cfg] of configEntries) {
        nextConfigs[pid] = cfg;
      }
      setConnectorConfigs(nextConfigs);

      // Load external executions for any work items that have externalPhase and providerId
      const withExec = wis.filter(
        (w) => Boolean(w.externalPhase) && Boolean(w.providerId),
      );
      if (withExec.length > 0) {
        const entries = await Promise.all(
          withExec.map(async (w) => {
            try {
              const ex = await workspace.getExternalExecution(
                w.providerId,
                w.ref.id,
              );
              return [w.ref.id, ex] as const;
            } catch {
              return null;
            }
          }),
        );
        const nextMap: Record<string, ConnectorExecution> = {};
        for (const entry of entries) {
          if (entry) nextMap[entry[0]] = entry[1];
        }
        setExecutions(nextMap);
      } else {
        setExecutions({});
      }
    } finally {
      setLoading(false);
    }
  }, [workspace]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshTick]);

  // Debounced FTS5 search
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      workspace
        .search(q)
        .then((hits) => {
          if (active) {
            setSearchHits(hits.filter((h) => h.ref.kind === "work_item"));
          }
        })
        .catch(() => {
          if (active) setSearchHits([]);
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [workspace, searchQuery]);

  const itemMap = useMemo(() => {
    const map = new Map<string, WorkItem>();
    for (const w of items) map.set(w.ref.id, w);
    return map;
  }, [items]);

  const entityMap = useMemo(() => {
    const map = new Map<string, Entity>();
    for (const e of entities) map.set(e.ref.id, e);
    return map;
  }, [entities]);

  const personEntities = useMemo(
    () => entities.filter((e) => e.kind === "person"),
    [entities],
  );

  const unresolvedBlockerCount = useCallback(
    (wi: WorkItem): number => {
      let count = 0;
      for (const b of wi.blockedBy ?? []) {
        const target = itemMap.get(b.id);
        if (!target || (target.status !== "done" && target.status !== "cancelled")) {
          count += 1;
        }
      }
      return count;
    },
    [itemMap],
  );

  const totalBlockedCount = useMemo(
    () =>
      items.filter(
        (w) => w.status === "blocked" || unresolvedBlockerCount(w) > 0,
      ).length,
    [items, unresolvedBlockerCount],
  );

  const connectorNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of connectors) {
      map.set(c.providerId, c.displayName);
    }
    return map;
  }, [connectors]);

  const hasConfiguredConnector = useMemo(
    () =>
      connectors.some((m) =>
        isValidConnectorConfig(
          connectorConfigs[m.providerId] ?? {
            path: "",
            workspace: "",
            project: "",
          },
          m.idFormat,
        ),
      ),
    [connectors, connectorConfigs],
  );

  const hasAnyExternalItem = useMemo(
    () =>
      items.some(
        (w) => Boolean(w.externalPhase) || Boolean(executions[w.ref.id]),
      ),
    [items, executions],
  );

  const showExternalFilterPill = hasConfiguredConnector || hasAnyExternalItem;

  const [assignmentFilter, setAssignmentFilter] = useState("");
  const { rows: matches, notice } = useAssignments(workspace, assignmentFilter || undefined, refreshTick);
  const filteredItems = useMemo(() => {
    let list = items;
    if (assignmentFilter) {
      const ids = new Set(matches?.map(d => d.work.id));
      list = list.filter(w => ids.has(w.ref.id));
    }
    if (statusFilter === "active") {
      list = list.filter(
        (w) => w.status !== "done" && w.status !== "cancelled",
      );
    } else if (statusFilter !== "all") {
      list = list.filter((w) => w.status === statusFilter);
    }
    if (onlyBlocked) {
      list = list.filter(
        (w) => w.status === "blocked" || unresolvedBlockerCount(w) > 0,
      );
    }
    if (onlyLinkedExternal) {
      list = list.filter(
        (w) => Boolean(w.externalPhase) || Boolean(executions[w.ref.id]),
      );
    }
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      const hitIds = new Set((searchHits ?? []).map((h) => h.ref.id));
      list = list.filter(
        (w) =>
          hitIds.has(w.ref.id) ||
          w.title.toLowerCase().includes(q) ||
          w.goal.toLowerCase().includes(q) ||
          w.acceptance.toLowerCase().includes(q),
      );
    }
    return list;
  }, [
    items,
    assignmentFilter,
    matches,
    statusFilter,
    onlyBlocked,
    onlyLinkedExternal,
    searchQuery,
    searchHits,
    executions,
    unresolvedBlockerCount,
  ]);

  // Auto-select first visible item when current selection is missing
  useEffect(() => {
    if (creating) return;
    if (selectedId && itemMap.has(selectedId)) return;
    if (filteredItems.length > 0) {
      setSelectedId(filteredItems[0].ref.id);
    } else if (items.length > 0 && !selectedId) {
      setSelectedId(items[0].ref.id);
    }
  }, [creating, selectedId, itemMap, filteredItems, items]);

  const selectedItem = creating ? null : (itemMap.get(selectedId) ?? null);

  const sourceField=params.get("field");
  useEffect(()=>{
    if (!selectedItem || selectedItem.ref.id !== paramItem ||
        Number(params.get("revision")) !== selectedItem.ref.revision) return;
    const field=sourceField==="title"?document.querySelector(".cd-wi-title-textarea"):
      sourceField==="goal"||sourceField==="acceptance"?document.getElementById("wi-"+sourceField+"-input"):null;
    if(field instanceof HTMLTextAreaElement){
      field.focus({preventScroll:true});
      field.scrollIntoView?.({block:"center"});
    }
  },[paramItem,sourceField,params,selectedItem?.ref.id,selectedItem?.ref.revision]);

  // Keep activeItemIdRef aligned synchronously with selectedItem
  const currentSelectedId = selectedItem?.ref.id ?? "";
  activeItemIdRef.current = currentSelectedId;

  // Reset transient notices only when switching to a different work item
  useEffect(() => {
    setDoneCommitmentNoticeCount(0);
    setMenuOpen(false);
    setDeleteModalOpen(false);
    setAddingBlocker(false);
    setBlockerError("");
    setAddingLink(false);
    setEventsExpanded(false);
    setItemTechOpen(false);
  }, [currentSelectedId]);

  // Load work-item reverse events (local & authorized external sync events) with strict item + sequence guards
  const loadItemEvents = useCallback(
    async (workItemId: string) => {
      const seq = ++itemEventsSeqRef.current;
      if (!workItemId) {
        setItemEvents([]);
        setItemEventsError("");
        setItemEventsLoading(false);
        return;
      }
      const isCurrent = () =>
        mountedRef.current &&
        itemEventsSeqRef.current === seq &&
        activeItemIdRef.current === workItemId;

      setItemEventsLoading(true);
      setItemEventsError("");
      try {
        const rows = await eventClient.workItemEvents(workItemId);
        if (!isCurrent()) return;
        setItemEvents(rows);
      } catch (err) {
        if (!isCurrent()) return;
        setItemEventsError(errorMessage(err));
      } finally {
        if (isCurrent()) {
          setItemEventsLoading(false);
        }
      }
    },
    [eventClient],
  );

  useEffect(() => {
    if (!currentSelectedId) {
      itemEventsSeqRef.current += 1;
      setItemEvents([]);
      setItemEventsError("");
      setItemEventsLoading(false);
      return;
    }
    setItemEvents([]);
    setItemEventsError("");
    void loadItemEvents(currentSelectedId);
  }, [currentSelectedId, eventsTick, refreshTick, loadItemEvents]);

  // Sync detail draft & load links/execution for selectedItem
  useEffect(() => {
    if (!selectedItem) {
      onContextChange(emptyRef());
      setLinks([]);
      return;
    }
    onContextChange(selectedItem.ref);
    setTitleDraft(selectedItem.title);
    setGoalDraft(selectedItem.goal);
    setAcceptanceDraft(selectedItem.acceptance);

    let active = true;
    workspace
      .listLinks("work_item", selectedItem.ref.id)
      .then((res) => {
        if (active) setLinks(res);
      })
      .catch(() => {
        if (active) setLinks([]);
      });

    if (selectedItem.externalPhase && selectedItem.providerId) {
      workspace
        .getExternalExecution(selectedItem.providerId, selectedItem.ref.id)
        .then((ex) => {
          if (active) {
            setExecutions((prev) => ({ ...prev, [selectedItem.ref.id]: ex }));
          }
        })
        .catch(() => undefined);
    }

    return () => {
      active = false;
    };
  }, [selectedItem?.ref.id, selectedItem?.ref.revision]);

  // Keyboard Escape handler for menus, modals, create form, drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (dockOrDialogActive()) return;
      if (e.key !== "Escape") return;
      if (deleteModalOpen) setDeleteModalOpen(false);
      else if (menuOpen) setMenuOpen(false);
      else if (addingBlocker) setAddingBlocker(false);
      else if (addingLink) setAddingLink(false);
      else if (drawerOpen) dismissDrawer();
      else if (creating) setCreating(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    deleteModalOpen,
    menuOpen,
    addingBlocker,
    addingLink,
    drawerOpen,
    creating,
  ]);

  const isFilterModified = !!assignmentFilter ||
    statusFilter !== "active" ||
    onlyBlocked ||
    onlyLinkedExternal ||
    searchQuery.trim() !== "";

  const resetFilters = () => {
    setAssignmentFilter("");
    setStatusFilter("active");
    setOnlyBlocked(false);
    setOnlyLinkedExternal(false);
    setSearchQuery("");
  };

  // Linked M1 objects for Island 4
  const linkedObjects = useMemo(() => {
    const entityIds = new Set<string>();
    const exchangeIds = new Set<string>();
    const commitmentIds = new Set<string>();
    const docIds = new Set<string>();

    for (const l of links) {
      const other =
        l.source.kind === "work_item" && l.source.id === selectedItem?.ref.id
          ? l.target
          : l.source;
      if (other.kind === "entity") entityIds.add(other.id);
      else if (other.kind === "exchange") exchangeIds.add(other.id);
      else if (other.kind === "commitment") commitmentIds.add(other.id);
      else if (other.kind === "document") docIds.add(other.id);
    }

    return {
      entities: entities.filter((e) => entityIds.has(e.ref.id)),
      exchanges: exchanges.filter((ex) => exchangeIds.has(ex.ref.id)),
      commitments: commitments.filter((c) => commitmentIds.has(c.ref.id)),
      documents: documents.filter((d) => docIds.has(d.ref.id)),
    };
  }, [links, selectedItem?.ref.id, entities, exchanges, commitments, documents]);

  const totalLinksCount =
    linkedObjects.entities.length +
    linkedObjects.exchanges.length +
    linkedObjects.commitments.length +
    linkedObjects.documents.length;

  const isDetailDirty = Boolean(
    selectedItem &&
      (titleDraft !== selectedItem.title ||
        goalDraft !== selectedItem.goal ||
        acceptanceDraft !== selectedItem.acceptance),
  );

  const handleCreateWorkItem = async () => {
    if (!newTitle.trim() || creatingSave) return;
    setCreatingSave(true);
    try {
      const saved = await workspace.saveWorkItem({
        ref: emptyRef(),
        title: newTitle.trim(),
        goal: newGoal.trim(),
        acceptance: newAcceptance.trim(),
        status: newStatus,
        priority: newPriority,
        ownerId: newOwnerId,
        blockedBy: [],
      });
      setItems((prev) => [saved, ...prev]);
      setNewTitle("");
      setNewGoal("");
      setNewAcceptance("");
      setNewStatus("todo");
      setNewPriority("medium");
      setNewOwnerId("");
      setCreating(false);
      setSelectedId(saved.ref.id);
      if (
        (saved.status === "done" || saved.status === "cancelled") &&
        statusFilter === "active"
      ) {
        setStatusFilter("all");
      }
      onToast?.({ title: `已创建工作事项「${saved.title}」`, tone: "ok" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "创建工作事项失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setCreatingSave(false);
    }
  };

  const persistItemUpdate = async (
    patch: Partial<{
      title: string;
      goal: string;
      acceptance: string;
      status: string;
      priority: string;
      ownerId: string;
      blockedBy: Ref[];
    }>,
    toastLabel?: string,
  ): Promise<WorkItem | null> => {
    if (!selectedItem) return null;
    setSavingDetail(true);
    try {
      const saved = await workspace.saveWorkItem({
        ref: selectedItem.ref,
        title: patch.title ?? titleDraft,
        goal: patch.goal ?? goalDraft,
        acceptance: patch.acceptance ?? acceptanceDraft,
        status: patch.status ?? selectedItem.status,
        priority: patch.priority ?? selectedItem.priority,
        ownerId: patch.ownerId ?? selectedItem.ownerId,
        blockedBy: patch.blockedBy ?? selectedItem.blockedBy ?? [],
      });
      setItems((prev) =>
        prev.map((w) => (w.ref.id === saved.ref.id ? saved : w)),
      );
      if (toastLabel) {
        onToast?.({ title: toastLabel, tone: "ok" });
      }
      onMutated();
      return saved;
    } catch (err) {
      if (isRevisionConflictError(err)) {
        onToast?.({
          title: "版本冲突，已重新加载最新工作事项",
          detail: errorMessage(err),
          tone: "error",
        });
        await loadAll();
      } else {
        onToast?.({
          title: "保存工作事项失败",
          detail: errorMessage(err),
          tone: "error",
        });
      }
      return null;
    } finally {
      setSavingDetail(false);
    }
  };

  const handleStatusChange = async (nextStatus: string) => {
    if (!selectedItem || nextStatus === selectedItem.status) return;
    const saved = await persistItemUpdate(
      { status: nextStatus },
      `状态已更新为「${labelWorkItemStatus(nextStatus)}」`,
    );
    if (saved && nextStatus === "done") {
      const openLinkedCommitments = linkedObjects.commitments.filter(
        (c) => c.status === "agreed" || c.status === "tentative",
      );
      setDoneCommitmentNoticeCount(openLinkedCommitments.length);
    } else if (saved) {
      setDoneCommitmentNoticeCount(0);
    }
  };

  const handleDeleteWorkItem = async () => {
    if (!selectedItem || deleting) return;
    setDeleting(true);
    try {
      await workspace.deleteObject(selectedItem.ref);
      const removedId = selectedItem.ref.id;
      setItems((prev) => prev.filter((w) => w.ref.id !== removedId));
      setExecutions((prev) => {
        const next = { ...prev };
        delete next[removedId];
        return next;
      });
      setDeleteModalOpen(false);
      setSelectedId("");
      onToast?.({ title: "已删除工作事项并清理检索索引", tone: "neutral" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "删除工作事项失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setDeleting(false);
    }
  };

  const blockerCandidates = useMemo(() => {
    if (!selectedItem) return [];
    const existingIds = new Set((selectedItem.blockedBy ?? []).map((b) => b.id));
    return items.filter(
      (w) => w.ref.id !== selectedItem.ref.id && !existingIds.has(w.ref.id),
    );
  }, [items, selectedItem]);

  const handleAddBlocker = async () => {
    if (!selectedItem || !blockerCandidateId || savingBlocker) return;
    const target = itemMap.get(blockerCandidateId);
    if (!target) return;
    setSavingBlocker(true);
    setBlockerError("");
    try {
      const nextBlockedBy = [...(selectedItem.blockedBy ?? []), target.ref];
      const saved = await workspace.saveWorkItem({
        ref: selectedItem.ref,
        title: titleDraft,
        goal: goalDraft,
        acceptance: acceptanceDraft,
        status: selectedItem.status,
        priority: selectedItem.priority,
        ownerId: selectedItem.ownerId,
        blockedBy: nextBlockedBy,
      });
      setItems((prev) =>
        prev.map((w) => (w.ref.id === saved.ref.id ? saved : w)),
      );
      setBlockerCandidateId("");
      setAddingBlocker(false);
      onToast?.({ title: `已添加前置阻塞「${target.title}」`, tone: "ok" });
      onMutated();
    } catch (err) {
      const msg = errorMessage(err);
      const isCycle = /cycle|dependency/i.test(msg);
      setBlockerError(
        isCycle
          ? `无法添加该依赖：与「${target.title}」形成循环阻塞，请调整依赖方向。`
          : msg,
      );
      setBlockerShaking(false);
      window.requestAnimationFrame(() => {
        setBlockerShaking(true);
        window.setTimeout(() => setBlockerShaking(false), 300);
      });
    } finally {
      setSavingBlocker(false);
    }
  };

  const handleRemoveBlocker = async (blockerId: string) => {
    if (!selectedItem) return;
    const nextBlockedBy = (selectedItem.blockedBy ?? []).filter(
      (b) => b.id !== blockerId,
    );
    await persistItemUpdate({ blockedBy: nextBlockedBy }, "已移除前置阻塞依赖");
  };

  const linkTargetOptions = useMemo(() => {
    if (linkKind === "entity") {
      return entities.map((e) => ({ id: e.ref.id, label: e.name, ref: e.ref }));
    }
    if (linkKind === "exchange") {
      return exchanges.map((ex) => ({
        id: ex.ref.id,
        label: ex.title || "未命名交流",
        ref: ex.ref,
      }));
    }
    if (linkKind === "commitment") {
      return commitments.map((c) => ({
        id: c.ref.id,
        label: c.body.slice(0, 60),
        ref: c.ref,
      }));
    }
    return documents.map((d) => ({
      id: d.ref.id,
      label: d.title || "未命名文档",
      ref: d.ref,
    }));
  }, [linkKind, entities, exchanges, commitments, documents]);

  const handleAddLink = async () => {
    if (!selectedItem || !linkTargetId || savingLink) return;
    const found = linkTargetOptions.find((o) => o.id === linkTargetId);
    if (!found) return;
    setSavingLink(true);
    try {
      const saved = await workspace.linkObjects({
        source: selectedItem.ref,
        target: found.ref,
        role: linkRole,
      });
      setLinks((prev) => [...prev, saved]);
      setLinkTargetId("");
      setAddingLink(false);
      onToast?.({ title: "已添加关联对象", tone: "ok" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "添加关联失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setSavingLink(false);
    }
  };

  const selectedExecution = selectedItem
    ? (executions[selectedItem.ref.id] ?? null)
    : null;
  const isSubmissionUnknown =
    selectedItem?.externalPhase === "submission_unknown" ||
    selectedExecution?.phase === "submission_unknown";

  const selectedUnresolvedBlockers = selectedItem
    ? unresolvedBlockerCount(selectedItem)
    : 0;
  const selectedBlocksCount = selectedItem?.blocks?.length ?? 0;

  return (
    <div className="cd-wi-layout">
      {/* Mobile Rail Bar (<= 1080px) */}
      <div className="cd-mobile-rail-bar" inert={drawerOpen}>
        <button
          type="button"
          className="cd-btn cd-btn--sm"
          ref={drawerButton} aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen(true)}
        >
          事项列表（{filteredItems.length}）
        </button>
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 13.5,
            fontWeight: 600,
          }}
        >
          {creating
            ? "新建工作事项"
            : selectedItem?.title || "选择工作事项"}
        </span>
        <button
          type="button"
          className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
          onClick={() => {
            setCreating(true);
            setDrawerOpen(false);
          }}
        >
          <PlusIcon size={14} />
          <span>新建</span>
        </button>
      </div>

      <div
        className={`cd-wi-mobile-drawer-backdrop ${drawerOpen ? "is-open" : ""}`}
        aria-hidden="true"
        onClick={dismissDrawer}
      />

      {/* Left Rail */}
      <aside
        className={`cd-wi-rail ${drawerOpen ? "is-open" : ""}`}
        ref={rail} aria-label="工作事项列表"
      >
        {drawerOpen && <button className="pf-action" onClick={dismissDrawer}>关闭</button>}
        <div className="cd-wi-search-row">
          <div className="cd-wi-search-wrap">
            <input
              type="search"
              className="cd-recessed-input cd-wi-search-input"
              aria-label="搜索工作事项"
              placeholder="搜索工作事项…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="cd-wi-search-clear"
                aria-label="清空搜索"
                onClick={() => setSearchQuery("")}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>

          <button
            type="button"
            className="cd-btn cd-btn--primary cd-btn--sm cd-btn--has-icon"
            style={{ minHeight: 34, flexShrink: 0 }}
            onClick={() => {
              setCreating(true);
              setDrawerOpen(false);
            }}
          >
            <PlusIcon size={14} />
            <span>新建</span>
          </button>
        </div>

        <div className="cd-wi-filters">
          <select
            className="cd-select cd-wi-status-filter"
            aria-label="按本地状态筛选"
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as StatusFilterValue)
            }
          >
            <option value="active">活跃事项</option>
            <option value="all">全部状态</option>
            {WORK_ITEM_STATUSES.map((st) => (
              <option key={st} value={st}>
                {labelWorkItemStatus(st)}
              </option>
            ))}
          </select>

          <AssignmentFilter value={assignmentFilter} select={key => {
            setAssignmentFilter(key);
            if (key && statusFilter === "active") setStatusFilter("all");
          }} />
          {notice}
          <div className="cd-wi-filter-pills">
            <button
              type="button"
              className="cd-wi-pill-toggle cd-wi-pill-toggle--blocked"
              aria-pressed={onlyBlocked}
              onClick={() => setOnlyBlocked((prev) => !prev)}
            >
              <span>
                {totalBlockedCount > 0
                  ? `仅看阻塞 · ${totalBlockedCount}`
                  : "仅看阻塞"}
              </span>
            </button>

            {showExternalFilterPill && (
              <button
                type="button"
                className="cd-wi-pill-toggle cd-wi-pill-toggle--external"
                aria-pressed={onlyLinkedExternal}
                onClick={() => setOnlyLinkedExternal((prev) => !prev)}
              >
                <span>已关联外部</span>
              </button>
            )}

            {isFilterModified && (
              <button
                type="button"
                className="cd-wi-filter-reset"
                onClick={resetFilters}
              >
                {assignmentFilter ? "清除筛选" : "重置"}
              </button>
            )}
          </div>
        </div>

        <div className="cd-rail-meta">
          <span className="cd-tabular">共 {filteredItems.length} 项</span>
        </div>

        <div className="cd-wi-rail-list">
          {loading ? (
            <>
              <div className="cd-skeleton" style={{ height: 68 }} />
              <div className="cd-skeleton" style={{ height: 68 }} />
              <div className="cd-skeleton" style={{ height: 68 }} />
            </>
          ) : filteredItems.length === 0 ? (
            <div className="cd-empty-state" style={{ padding: "18px 10px" }}>
              <h3 className="cd-empty-title" style={{ fontSize: 14 }}>
                没有匹配的工作事项
              </h3>
              <p className="cd-empty-desc" style={{ fontSize: 12.5 }}>
                {searchQuery.trim()
                  ? `未找到包含「${searchQuery.trim()}」的工作事项。`
                  : "当前筛选条件下没有可展示的工作事项。"}
              </p>
              {isFilterModified && (
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
                  onClick={resetFilters}
                >
                  清空筛选
                </button>
              )}
            </div>
          ) : (
            filteredItems.map((wi) => {
              const isSelected = !creating && wi.ref.id === selectedId;
              const blockedCount = unresolvedBlockerCount(wi);
              const exec = executions[wi.ref.id];
              const execPhase = exec?.phase || wi.externalPhase;
              const hasActiveRun = (exec?.snapshot?.runs ?? []).some((r) =>
                isActiveRunStatus(r.status),
              );
              const ownerName = wi.ownerId
                ? (entityMap.get(wi.ownerId)?.name ?? "")
                : "";
              return (
                <button
                  key={wi.ref.id}
                  type="button"
                  className={`cd-wi-row ${isSelected ? "is-selected" : ""} ${
                    wi.status === "done" ? "is-done" : ""
                  } ${wi.status === "cancelled" ? "is-cancelled" : ""}`}
                  onClick={() => {
                    setCreating(false);
                    setSelectedId(wi.ref.id);
                    if (drawerOpen) dismissDrawer();
                  }}
                >
                  <span className="cd-wi-row-top">
                    {(wi.priority === "urgent" ||
                      wi.priority === "high" ||
                      wi.priority === "medium") && (
                      <span
                        className={`cd-wi-priority-dot cd-wi-priority-dot--${wi.priority}`}
                        aria-hidden="true"
                      />
                    )}
                    <span className="cd-wi-row-title">{wi.title}</span>
                  </span>

                  <span className="cd-wi-row-signals">
                    <span
                      className={`cd-wi-badge ${workItemStatusBadgeClass(wi.status)}`}
                    >
                      {labelWorkItemStatus(wi.status)}
                    </span>

                    {blockedCount > 0 && (
                      <span className="cd-wi-badge cd-wi-badge--blocked cd-tabular">
                        <BlockedIcon size={11} />
                        <span>受阻 {blockedCount}</span>
                      </span>
                    )}

                    {(execPhase === "linked" ||
                      execPhase === "submission_unknown") && (
                      <span
                        className={`cd-wi-badge ${
                          execPhase === "submission_unknown"
                            ? "cd-wi-badge--blocked"
                            : "cd-badge--collab"
                        }`}
                      >
                        <span
                          className={
                            execPhase === "linked" ? "cd-mono" : undefined
                          }
                          translate={execPhase === "linked" ? "no" : undefined}
                        >
                          {execPhase === "submission_unknown"
                            ? "待对账"
                            : exec?.identifier ||
                              connectorNameMap.get(
                                exec?.providerId || wi.providerId,
                              ) ||
                              "外部关联"}
                        </span>
                        <span
                          className={`cd-wi-micro-dot ${
                            execPhase === "submission_unknown"
                              ? "cd-wi-micro-dot--warn"
                              : exec?.syncError
                                ? "cd-wi-micro-dot--error"
                                : hasActiveRun
                                  ? "cd-wi-micro-dot--active"
                                  : "cd-wi-micro-dot--ok"
                          }`}
                          aria-hidden="true"
                        />
                      </span>
                    )}

                    <span className="cd-wi-row-tail cd-tabular">
                      {ownerName || formatShortLocaleDate(wi.updatedAt)}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Stage */}
      <div className="cd-wi-stage" inert={drawerOpen}>
        {creating ? (
          <section
            className="cd-island cd-wi-create-card"
            aria-labelledby="wi-create-heading"
          >
            <div className="cd-island-header">
              <h2 id="wi-create-heading" className="cd-island-title">
                新建工作事项
              </h2>
            </div>

            <div className="cd-field">
              <label htmlFor="new-wi-title">事项标题（必填）</label>
              <input
                autoFocus id="new-wi-title"
                type="text"
                className="cd-recessed-input"
                placeholder="例如：整理下季度团队目标评审材料…"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                autoComplete="off"
              />
            </div>

            <div className="cd-model-grid">
              <div className="cd-field">
                <label htmlFor="new-wi-status">初始本地状态</label>
                <select
                  id="new-wi-status"
                  className="cd-select"
                  value={newStatus}
                  onChange={(e) => setNewStatus(e.target.value)}
                >
                  {WORK_ITEM_STATUSES.map((st) => (
                    <option key={st} value={st}>
                      {labelWorkItemStatus(st)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="cd-field">
                <label htmlFor="new-wi-priority">优先级</label>
                <select
                  id="new-wi-priority"
                  className="cd-select"
                  value={newPriority}
                  onChange={(e) => setNewPriority(e.target.value)}
                >
                  {WORK_ITEM_PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {labelWorkItemPriority(p)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="cd-field">
              <label htmlFor="new-wi-owner">负责人（可选）</label>
              <select
                id="new-wi-owner"
                className="cd-select"
                value={newOwnerId}
                onChange={(e) => setNewOwnerId(e.target.value)}
              >
                <option value="">未指定负责人</option>
                {personEntities.map((p) => (
                  <option key={p.ref.id} value={p.ref.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="cd-field">
              <label htmlFor="new-wi-goal">目标与背景（可选）</label>
              <textarea
                id="new-wi-goal"
                className="cd-textarea"
                style={{ minHeight: 76 }}
                placeholder="说明这项工作要达成的目标、背景与范围边界…"
                value={newGoal}
                onChange={(e) => setNewGoal(e.target.value)}
              />
            </div>

            <div className="cd-field">
              <label htmlFor="new-wi-acceptance">验收标准（可选）</label>
              <textarea
                id="new-wi-acceptance"
                className="cd-textarea"
                style={{ minHeight: 76 }}
                placeholder="列出可核验的完成条件，如交付文档、测试通过或人工复核项…"
                value={newAcceptance}
                onChange={(e) => setNewAcceptance(e.target.value)}
              />
            </div>

            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                disabled={!newTitle.trim() || creatingSave}
                onClick={() => void handleCreateWorkItem()}
              >
                {creatingSave ? "正在创建…" : "创建工作事项"}
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--ghost"
                disabled={creatingSave}
                onClick={() => setCreating(false)}
              >
                取消
              </button>
            </div>
          </section>
        ) : !selectedItem ? (
          <section
            className="cd-island cd-island--centered"
            aria-labelledby="wi-empty-title"
          >
            <h2 id="wi-empty-title" className="cd-empty-title">
              还没有工作事项
            </h2>
            <p className="cd-empty-desc">
              集中管理要推进的目标、前置依赖和相关资料；有需要时再按需关联外部协作工具。
            </p>
            <button
              type="button"
              className="cd-btn cd-btn--primary"
              style={{ visibility: drawerOpen ? "hidden" : "visible" }}
              onClick={() => setCreating(true)}
            >
              创建第一个工作事项
            </button>
          </section>
        ) : (
          <>
            {/* Island 1: Overview, Local Status, Goal & Acceptance */}
            <section className="cd-island" aria-label="工作事项概览与目标验收">
              <div className="cd-wi-controls-bar">
                <div className="cd-wi-prop-group">
                  <select
                    aria-label="本地工作事项状态"
                    className={`cd-wi-prop-select cd-wi-prop-select--status cd-wi-prop-select--${selectedItem.status}`}
                    value={selectedItem.status}
                    disabled={savingDetail}
                    onChange={(e) => void handleStatusChange(e.target.value)}
                  >
                    {WORK_ITEM_STATUSES.map((st) => (
                      <option key={st} value={st}>
                        {labelWorkItemStatus(st)}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="优先级"
                    className="cd-wi-prop-select"
                    value={selectedItem.priority}
                    disabled={savingDetail}
                    onChange={(e) =>
                      void persistItemUpdate(
                        { priority: e.target.value },
                        `优先级已更新为「${labelWorkItemPriority(e.target.value)}」`,
                      )
                    }
                  >
                    {WORK_ITEM_PRIORITIES.map((p) => (
                      <option key={p} value={p}>
                        优先级：{labelWorkItemPriority(p)}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="负责人"
                    className="cd-wi-prop-select"
                    value={selectedItem.ownerId}
                    disabled={savingDetail}
                    onChange={(e) =>
                      void persistItemUpdate(
                        { ownerId: e.target.value },
                        "已更新负责人",
                      )
                    }
                  >
                    <option value="">未指定负责人</option>
                    {personEntities.map((p) => (
                      <option key={p.ref.id} value={p.ref.id}>
                        负责人：{p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <SendToCanvasPopover
                    canvasClient={canvasClient}
                    getPayload={() => ({
                      kind: "work_item",
                      workItem: selectedItem,
                    })}
                    onNavigate={onNavigate}
                    onToast={onToast}
                  />
                  <div className="cd-popover-wrap">
                  <button
                    type="button"
                    className="cd-icon-btn"
                    style={{ width: 34, height: 34 }}
                    aria-label="更多事项操作"
                    aria-expanded={menuOpen}
                    onClick={() => setMenuOpen((prev) => !prev)}
                  >
                    <MoreIcon size={15} />
                  </button>
                  {menuOpen && (
                    <div ref={menuLayer} className="cd-popover-menu" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        className="cd-popover-item cd-popover-item--danger"
                        disabled={isSubmissionUnknown}
                        title={
                          isSubmissionUnknown
                            ? "派发待对账状态禁止删除，请先对账核验"
                            : undefined
                        }
                        onClick={() => {
                          setMenuOpen(false);
                          setDeleteModalOpen(true);
                        }}
                      >
                        <TrashIcon size={14} />
                        <span>
                          {isSubmissionUnknown
                            ? "待对账禁止删除"
                            : "删除工作事项"}
                        </span>
                      </button>
                    </div>
                  )}
                  </div>
                </div>
              </div>

              <div>
                <textarea
                  aria-label="工作事项标题"
                  rows={2}
                  className="cd-wi-title-textarea"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                />
                <div className="cd-wi-meta-bar cd-tabular">
                  <span>更新于 {formatFullDateTime(selectedItem.updatedAt)}</span>
                  <button
                    type="button"
                    className="cd-trace-chip"
                    onClick={() => {
                      setEventsExpanded(true);
                      window.requestAnimationFrame(() => {
                        eventsSectionRef.current?.scrollIntoView?.({
                          behavior: "smooth",
                          block: "start",
                        });
                      });
                    }}
                  >
                    <HistoryIcon size={12} />
                    <span>
                      {itemEvents.length > 0
                        ? `事件脉络 · ${itemEvents.length}`
                        : "事件脉络"}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="cd-tech-toggle"
                    aria-expanded={itemTechOpen}
                    onClick={() => setItemTechOpen((prev) => !prev)}
                  >
                    <span>
                      {itemTechOpen ? "收起技术明细" : "查看技术明细"}
                    </span>
                    <ChevronDownIcon
                      size={12}
                      style={{
                        transform: itemTechOpen ? "rotate(180deg)" : undefined,
                      }}
                    />
                  </button>
                </div>

                <div
                  className={`cd-expand ${itemTechOpen ? "cd-expand--open" : ""}`}
                >
                  <div className="cd-expand-inner">
                    {itemTechOpen && (
                      <div className="cd-expand-content" style={{ paddingTop: 8 }}>
                        <div className="cd-tech-box">
                          <div className="cd-tech-row">
                            <span className="cd-tech-key">work_item_id</span>
                            <span className="cd-tech-val" translate="no">
                              {selectedItem.ref.id}
                            </span>
                            <CopyButton
                              value={selectedItem.ref.id}
                              label="复制工作事项稳定 ID"
                            />
                          </div>
                          <div className="cd-tech-row">
                            <span className="cd-tech-key">revision</span>
                            <span className="cd-tech-val cd-tabular" translate="no">
                              v{selectedItem.ref.revision}
                            </span>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="cd-tint-box" style={{ gap: 12 }}>
                <div className="cd-field">
                  <label htmlFor="wi-goal-input">目标与背景</label>
                  <textarea
                    id="wi-goal-input"
                    className="cd-textarea"
                    style={{ minHeight: 76 }}
                    placeholder="说明这项工作要达成的目标、背景与范围边界…"
                    value={goalDraft}
                    onChange={(e) => setGoalDraft(e.target.value)}
                  />
                </div>

                <div className="cd-field">
                  <label htmlFor="wi-acceptance-input">验收标准</label>
                  <textarea
                    id="wi-acceptance-input"
                    className="cd-textarea"
                    style={{ minHeight: 76 }}
                    placeholder="列出可核验的完成条件，如交付文档、测试通过或人工复核项…"
                    value={acceptanceDraft}
                    onChange={(e) => setAcceptanceDraft(e.target.value)}
                  />
                </div>

                {isDetailDirty && (
                  <div className="cd-wi-dirty-bar">
                    <button
                      type="button"
                      className="cd-btn cd-btn--primary cd-btn--sm"
                      disabled={!titleDraft.trim() || savingDetail}
                      onClick={() =>
                        void persistItemUpdate(
                          {
                            title: titleDraft.trim(),
                            goal: goalDraft,
                            acceptance: acceptanceDraft,
                          },
                          "已保存工作事项修改",
                        )
                      }
                    >
                      {savingDetail ? "正在保存…" : "保存更改"}
                    </button>
                    <button
                      type="button"
                      className="cd-btn cd-btn--ghost cd-btn--sm"
                      disabled={savingDetail}
                      onClick={() => {
                        setTitleDraft(selectedItem.title);
                        setGoalDraft(selectedItem.goal);
                        setAcceptanceDraft(selectedItem.acceptance);
                      }}
                    >
                      放弃修改
                    </button>
                  </div>
                )}
              </div>

              {/* Business Redline 1: done does not auto-fulfill commitments */}
              {doneCommitmentNoticeCount > 0 && (
                <div className="cd-notice cd-notice--warn" role="status">
                  <span>
                    工作事项已标记为已完成。关联的 {doneCommitmentNoticeCount}{" "}
                    条双向承诺不会自动核销，如需结项请手动确认履约。
                  </span>
                  <button
                    type="button"
                    className="cd-btn cd-btn--sm"
                    onClick={() =>
                      commitmentsSectionRef.current?.scrollIntoView?.({
                        behavior: "smooth",
                        block: "center",
                      })
                    }
                  >
                    查看关联承诺
                  </button>
                </div>
              )}
            </section>

            <ReminderPanel key={JSON.stringify([selectedItem.ref.id, refreshTick, eventsTick])}
              workspace={workspace} eventClient={eventClient} item={selectedItem.ref.id} onNavigate={onNavigate} />
            <Assignments key={selectedItem.ref.id} item={selectedItem.ref.id} workspace={workspace} refreshTick={refreshTick + eventsTick} onNavigate={onNavigate} onMutated={onMutated} />
            {/* Island 2: Generic External Execution & Sync Slot */}
            <ExternalExecutionSlot
              item={selectedItem}
              execution={selectedExecution}
              connectors={connectors}
              connectorConfigs={connectorConfigs}
              workspace={workspace}
              onExecutionChange={(nextExec) => {
                setExecutions((prev) => ({
                  ...prev,
                  [selectedItem.ref.id]: nextExec,
                }));
                setItems((prev) =>
                  prev.map((w) =>
                    w.ref.id === selectedItem.ref.id
                      ? {
                          ...w,
                          externalPhase: nextExec.phase,
                          providerId: nextExec.providerId,
                        }
                      : w,
                  ),
                );
              }}
              onQuickStatusChange={async (st) => {
                await handleStatusChange(st);
              }}
              onDimSiblingsChange={setDimLowerIslands}
              onNavigate={onNavigate}
              onToast={onToast}
            />

            {/* Island 3: Dependencies & Blocking (blocked_by / blocks) */}
            <section
              className={`cd-island ${dimLowerIslands ? "cd-island--dimmed" : ""}`}
              aria-labelledby="wi-deps-title"
            >
              <div className="cd-island-header">
                <div className="cd-island-title-group">
                  <h3 id="wi-deps-title" className="cd-island-title">
                    依赖与阻塞
                  </h3>
                  {selectedUnresolvedBlockers > 0 ? (
                    <span className="cd-badge cd-badge--warn cd-tabular">
                      受 {selectedUnresolvedBlockers} 项前置阻塞
                    </span>
                  ) : selectedBlocksCount > 0 ? (
                    <span className="cd-badge cd-badge--neutral cd-tabular">
                      前置已清 · 影响 {selectedBlocksCount} 项下游
                    </span>
                  ) : (
                    <span className="cd-badge cd-badge--ok">无阻塞依赖</span>
                  )}
                </div>

                <button
                  type="button"
                  className="cd-btn cd-btn--sm cd-btn--has-icon"
                  aria-expanded={addingBlocker}
                  onClick={() => {
                    setAddingBlocker((prev) => !prev);
                    setBlockerError("");
                  }}
                >
                  <PlusIcon size={14} />
                  <span>添加前置依赖</span>
                </button>
              </div>

              {/* #7 Inline Add Blocker Card */}
              <div
                className={`cd-expand ${addingBlocker ? "cd-expand--open" : ""}`}
              >
                <div className="cd-expand-inner">
                  {addingBlocker && (
                    <div className="cd-expand-content">
                      <div className="cd-inline-card">
                        <div className="cd-field">
                          <label htmlFor="wi-blocker-select">
                            选择前置阻塞事项
                          </label>
                          <select
                            id="wi-blocker-select"
                            className={`cd-select ${
                              blockerError ? "is-error" : ""
                            } ${blockerShaking ? "is-shaking" : ""}`}
                            value={blockerCandidateId}
                            onChange={(e) => {
                              setBlockerCandidateId(e.target.value);
                              if (blockerError) setBlockerError("");
                            }}
                          >
                            <option value="">请选择工作事项…</option>
                            {blockerCandidates.map((c) => (
                              <option key={c.ref.id} value={c.ref.id}>
                                {c.title}（{labelWorkItemStatus(c.status)}）
                              </option>
                            ))}
                          </select>
                          {blockerError && (
                            <p className="cd-field-error" role="alert">
                              {blockerError}
                            </p>
                          )}
                        </div>
                        <div className="cd-actions">
                          <button
                            type="button"
                            className="cd-btn cd-btn--primary cd-btn--sm"
                            disabled={!blockerCandidateId || savingBlocker}
                            onClick={() => void handleAddBlocker()}
                          >
                            {savingBlocker ? "正在保存…" : "设为前置阻塞"}
                          </button>
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            onClick={() => {
                              setAddingBlocker(false);
                              setBlockerError("");
                            }}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="cd-ws-two-col">
                <div className="cd-tint-box">
                  <div className="cd-island-header">
                    <strong style={{ fontSize: 13.5 }}>
                      前置阻塞（等待完成）
                    </strong>
                    <span className="cd-hint">未完成项将标记本事项受阻</span>
                  </div>
                  <div className="cd-ws-list">
                    {(selectedItem.blockedBy ?? []).length === 0 ? (
                      <p className="cd-hint">暂无前置阻塞事项。</p>
                    ) : (
                      (selectedItem.blockedBy ?? []).map((bRef) => {
                        const target = itemMap.get(bRef.id);
                        const label = target?.title ?? bRef.id;
                        const st = target?.status ?? "todo";
                        return (
                          <div key={bRef.id} className="cd-wi-dep-row">
                            <button
                              type="button"
                              className="cd-ws-row"
                              style={{
                                minHeight: 44,
                                opacity: st === "done" ? 0.72 : 1,
                              }}
                              onClick={() => setSelectedId(bRef.id)}
                            >
                              <span className="cd-ws-row-main">
                                <span className="cd-ws-row-title">{label}</span>
                              </span>
                              <span
                                className={`cd-wi-badge ${workItemStatusBadgeClass(st)}`}
                              >
                                {labelWorkItemStatus(st)}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="cd-wi-remove-btn"
                              aria-label={`移除前置依赖：${label}`}
                              onClick={() => void handleRemoveBlocker(bRef.id)}
                            >
                              <CloseIcon size={13} />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>

                <div className="cd-tint-box">
                  <div className="cd-island-header">
                    <strong style={{ fontSize: 13.5 }}>
                      正在阻塞（下游事项）
                    </strong>
                    <span className="cd-hint">以下事项等待本项推进</span>
                  </div>
                  <div className="cd-ws-list">
                    {(selectedItem.blocks ?? []).length === 0 ? (
                      <p className="cd-hint">暂无受本项阻塞的下游事项。</p>
                    ) : (
                      (selectedItem.blocks ?? []).map((dRef) => {
                        const target = itemMap.get(dRef.id);
                        const label = target?.title ?? dRef.id;
                        const st = target?.status ?? "todo";
                        return (
                          <button
                            key={dRef.id}
                            type="button"
                            className="cd-ws-row"
                            style={{ minHeight: 44 }}
                            onClick={() => setSelectedId(dRef.id)}
                          >
                            <span className="cd-ws-row-main">
                              <span className="cd-ws-row-title">{label}</span>
                            </span>
                            <span
                              className={`cd-wi-badge ${workItemStatusBadgeClass(st)}`}
                            >
                              {labelWorkItemStatus(st)}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </section>

            {/* Island 4: Linked Workspace Objects (M1 Bidirectional Links) */}
            <section
              className={`cd-island ${dimLowerIslands ? "cd-island--dimmed" : ""}`}
              aria-labelledby="wi-links-title"
            >
              <div className="cd-island-header">
                <div className="cd-island-title-group">
                  <h3 id="wi-links-title" className="cd-island-title">
                    关联对象
                  </h3>
                  <span className="cd-badge cd-badge--neutral cd-tabular">
                    {totalLinksCount}
                  </span>
                </div>

                <button
                  type="button"
                  className="cd-btn cd-btn--sm cd-btn--has-icon"
                  aria-expanded={addingLink}
                  onClick={() => setAddingLink((prev) => !prev)}
                >
                  <LinkIcon size={14} />
                  <span>关联对象</span>
                </button>
              </div>

              {/* #7 Inline Add Link Card */}
              <div
                className={`cd-expand ${addingLink ? "cd-expand--open" : ""}`}
              >
                <div className="cd-expand-inner">
                  {addingLink && (
                    <div className="cd-expand-content">
                      <div className="cd-inline-card">
                        <div className="cd-model-grid">
                          <div className="cd-field">
                            <label htmlFor="wi-link-kind">对象类型</label>
                            <select
                              id="wi-link-kind"
                              className="cd-select"
                              value={linkKind}
                              onChange={(e) => {
                                setLinkKind(e.target.value as LinkTargetKind);
                                setLinkTargetId("");
                              }}
                            >
                              <option value="entity">人物与组织</option>
                              <option value="exchange">交流记录</option>
                              <option value="commitment">双向承诺</option>
                              <option value="document">本地文档</option>
                            </select>
                          </div>

                          <div className="cd-field">
                            <label htmlFor="wi-link-role">关联角色</label>
                            <select
                              id="wi-link-role"
                              className="cd-select"
                              value={linkRole}
                              onChange={(e) => setLinkRole(e.target.value)}
                            >
                              {WORK_ITEM_LINK_ROLES.map((r) => (
                                <option key={r} value={r}>
                                  {labelLinkRole(r)}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div className="cd-field">
                          <label htmlFor="wi-link-target">目标对象</label>
                          <select
                            id="wi-link-target"
                            className="cd-select"
                            value={linkTargetId}
                            onChange={(e) => setLinkTargetId(e.target.value)}
                          >
                            <option value="">请选择目标对象…</option>
                            {linkTargetOptions.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="cd-actions">
                          <button
                            type="button"
                            className="cd-btn cd-btn--primary cd-btn--sm"
                            disabled={!linkTargetId || savingLink}
                            onClick={() => void handleAddLink()}
                          >
                            {savingLink ? "正在关联…" : "添加关联"}
                          </button>
                          <button
                            type="button"
                            className="cd-btn cd-btn--ghost cd-btn--sm"
                            onClick={() => setAddingLink(false)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {totalLinksCount === 0 ? (
                <div className="cd-empty-state" style={{ padding: "18px 12px" }}>
                  <p className="cd-empty-desc" style={{ margin: 0 }}>
                    尚未关联人物、交流、承诺或本地文档。
                  </p>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => setAddingLink(true)}
                  >
                    添加关联
                  </button>
                </div>
              ) : (
                <div className="cd-wi-link-groups">
                  {linkedObjects.entities.length > 0 && (
                    <div className="cd-wi-link-group">
                      <h4 className="cd-wi-link-group-title">人物与组织</h4>
                      <div className="cd-wi-chip-wrap">
                        {linkedObjects.entities.map((ent) => (
                          <button
                            key={ent.ref.id}
                            type="button"
                            className="cd-entity-link"
                            onClick={() =>
                              onNavigate("organization", {
                                params: {
                                  entity: ent.ref.id,
                                  tab: "timeline",
                                },
                              })
                            }
                          >
                            {ent.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {linkedObjects.exchanges.length > 0 && (
                    <div className="cd-wi-link-group">
                      <h4 className="cd-wi-link-group-title">交流记录</h4>
                      <div className="cd-ws-list">
                        {linkedObjects.exchanges.map((ex) => (
                          <button
                            key={ex.ref.id}
                            type="button"
                            className="cd-ws-row cd-ws-row--flat"
                            onClick={() =>
                              onNavigate("organization", {
                                params: {
                                  entity: ex.participants?.[0] ?? "",
                                  tab: "exchanges",
                                  exchange: ex.ref.id,
                                },
                              })
                            }
                          >
                            <span className="cd-ws-row-main">
                              <span className="cd-ws-row-title">
                                {ex.title || "未命名交流"}
                              </span>
                              <span className="cd-ws-row-sub cd-tabular">
                                {formatShortDate(ex.occurredAt)}
                              </span>
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {linkedObjects.commitments.length > 0 && (
                    <div
                      ref={commitmentsSectionRef}
                      className="cd-wi-link-group"
                    >
                      <h4 className="cd-wi-link-group-title">双向承诺</h4>
                      <p className="cd-hint" style={{ margin: 0 }}>
                        承诺需人工确认履约，工作事项完成不会自动核销。
                      </p>
                      <div className="cd-ws-list">
                        {linkedObjects.commitments.map((c) => {
                          const fromName =
                            entityMap.get(c.promisorId)?.name ?? c.promisorId;
                          const toName =
                            entityMap.get(c.promiseeId)?.name ?? c.promiseeId;
                          const overdue =
                            c.status === "agreed" ? daysOverdue(c.dueAt) : 0;
                          return (
                            <button
                              key={c.ref.id}
                              type="button"
                              className="cd-ws-row cd-ws-row--flat"
                              onClick={() =>
                                onNavigate("organization", {
                                  params: {
                                    entity: c.promisorId || c.promiseeId,
                                    tab: "commitments",
                                  },
                                })
                              }
                            >
                              <span className="cd-ws-row-main">
                                <span className="cd-ws-row-title">{c.body}</span>
                                <span className="cd-ws-row-sub">
                                  {fromName} → {toName}
                                  {c.dueAt
                                    ? ` · 截止 ${formatShortDate(c.dueAt)}`
                                    : ""}
                                </span>
                              </span>
                              {c.status === "tentative" ? (
                                <span
                                  className="cd-badge cd-badge--neutral"
                                  style={{
                                    border:
                                      "1px dashed var(--cd-tentative-border)",
                                  }}
                                >
                                  待定提及
                                </span>
                              ) : overdue > 0 ? (
                                <span className="cd-badge cd-badge--error cd-tabular">
                                  已逾期 {overdue} 天
                                </span>
                              ) : (
                                <span
                                  className={`cd-badge ${
                                    c.status === "fulfilled"
                                      ? "cd-badge--ok"
                                      : "cd-badge--neutral"
                                  }`}
                                >
                                  {c.status === "fulfilled"
                                    ? "已履约"
                                    : c.status === "cancelled"
                                      ? "已取消"
                                      : "已约定"}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {linkedObjects.documents.length > 0 && (
                    <div className="cd-wi-link-group">
                      <h4 className="cd-wi-link-group-title">本地文档</h4>
                      <div className="cd-ws-list">
                        {linkedObjects.documents.map((doc) => (
                          <button
                            key={doc.ref.id}
                            type="button"
                            className="cd-ws-row cd-ws-row--flat"
                            onClick={() =>
                              onNavigate("documents", {
                                params: { doc: doc.ref.id },
                              })
                            }
                          >
                            <DocumentIcon size={15} />
                            <span className="cd-ws-row-main">
                              <span className="cd-ws-row-title">
                                {doc.title || "未命名文档"}
                              </span>
                            </span>
                            <span className="cd-hint cd-tabular">
                              v{doc.ref.revision}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Island 5: Reverse Source Event Trace & Rule Snapshot */}
            <WorkItemEventsIsland
              workItemId={selectedItem.ref.id}
              events={itemEvents}
              loading={itemEventsLoading}
              error={itemEventsError}
              eventsTick={eventsTick}
              eventClient={eventClient}
              connectors={connectors}
              expanded={eventsExpanded}
              dimmedClass={dimLowerIslands ? "cd-island--dimmed" : ""}
              sectionRef={eventsSectionRef}
              onToggleExpanded={() => setEventsExpanded((prev) => !prev)}
              onRetryLoad={() => void loadItemEvents(selectedItem.ref.id)}
              onNavigate={onNavigate}
            />
          </>
        )}
      </div>

      {/* Delete Confirmation Modal */}
      {deleteModalOpen && selectedItem && (
        <div
          ref={modalLayer} className="cd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="wi-delete-modal-title"
        >
          <div className="cd-modal-card">
            <h3 id="wi-delete-modal-title" className="cd-island-title">
              删除工作事项「{selectedItem.title}」？
            </h3>
            <p className="cd-muted" style={{ margin: 0 }}>
              删除后将同步清理本地全文搜索索引、依赖关系与对象链接，且无法恢复。本地删除不会影响外部工具中已创建的记录。
            </p>
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--danger"
                disabled={deleting}
                onClick={() => void handleDeleteWorkItem()}
              >
                {deleting ? "正在删除…" : "删除工作事项"}
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--ghost"
                disabled={deleting}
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
