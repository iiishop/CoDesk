import { modalLayer } from "./overlay";
import { computeBatchSelection, type ConflictChoice } from "./batchSelection";
import { AssignmentCard } from "../assignment/AssignmentCard";
import { CaptureCard } from "./CaptureCard";
import { readBatch } from "./captureSession";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BATCH_PAGE_SIZE, isPendingBatch } from "../services/pendingBatches";
import type {
  Batch,
  BatchItem,
  BatchSummary,
  Citation,
  FolderRow,
  RestorePreview,
  Value,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  createOperationId,
  errorMessage,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";

interface BatchApprovalPanelProps {
  workspace: WorkspaceClient;
  focusBatchId?: string;
  preview?: BatchSummary[];
  pending?: BatchSummary[];
  onRefresh?: () => void;
  refreshTick: number;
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

type BatchFilter = "pending" | "applied" | "all";

function isCompensationBatch(batch: Batch): boolean {
  const items = batch.items ?? [];
  return items.length > 0 && items[0].kind === "compensation";
}

function batchTitle(batch: Batch): string {
  if (isCompensationBatch(batch)) {
    return "补偿撤销草案 · 需核对并确认";
  }
  const items = batch.items ?? [];
  if (items.some((i) => i.kind === "knowledge_type" || i.kind === "knowledge_record")) {
    return `跨文档整理 · ${items.length} 项提案`;
  }
  return `Agent 暂存提案 · ${items.length} 项`;
}

function stateBadge(state: string, isComp: boolean): { label: string; cls: string } {
  if (isComp && (state === "draft" || state === "pending")) {
    return { label: "补偿草案 · 待确认", cls: "cd-badge--warn" };
  }
  switch (state) {
    case "pending":
      return { label: "待审批", cls: "cd-badge--accent" };
    case "conflicted":
      return { label: "存在冲突 · 未生效", cls: "cd-badge--warn" };
    case "applied":
      return { label: "已生效", cls: "cd-badge--ok" };
    case "reverted":
      return { label: "已回滚", cls: "cd-badge--neutral" };
    case "rejected":
      return { label: "已放弃", cls: "cd-badge--neutral" };
    default:
      return { label: "草案", cls: "cd-badge--warn" };
  }
}

const restoreLabels: Record<string,string> = {
  work_item:"工作事项", document:"Markdown 文档", exchange:"交流记录", entity:"档案", claim:"关系与事实", commitment:"承诺",
  object_link:"关联", entry:"目录项", knowledge_type:"知识类型", knowledge_record:"知识记录",
};

function formatRestoreJson(raw: string, proposed = false): string {
  if (!raw) return "（空）";
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.deleted === true) return proposed ? "删除本批新建的项目" : "已删除";
    const fields: Record<string,string> = {
      title:"标题", body:"正文", markdown:"正文", name:"名称", bio:"简介", tags:"标签",
      affiliations:"任职", contacts:"联系方式", attributes:"属性", aliases:"别名",
      alias:"别名", folder:"目录", predicate:"关系", value:"内容", validFrom:"生效", validTo:"截止", role:"关联",
    };
    const parts = Object.entries(fields).flatMap(([key,label])=>{
      const value=parsed[key];
      if (key === "role" && value === "mentions") return ["原件与记录的关联"];
      if (!value || Array.isArray(value) && !value.length) return [];
      return [label+"："+(Array.isArray(value) ? value.map(v=>typeof v==="string"?v:
        [v.organizationName,v.departmentName,v.title,v.text,v.key,v.value].filter(Boolean).join(" ")).join("、"):String(value))];
    });
    return parts.join(" · ") || raw;
  } catch {
    return raw;
  }
}

function labelResolutionChoice(choice: string): string {
  switch (choice) {
    case "keep_both":
      return "保留双方并新增风险/推理项";
    case "keep_existing":
      return "保留已有记录";
    case "use_new":
      return "采用新资料内容";
    default:
      return choice;
  }
}

function extractValueCitations(
  values: { [k: string]: Value | undefined } | null | undefined,
  citationsMap: { [k: string]: Citation | undefined } | null | undefined,
): Array<{ fieldKey: string; value: Value; citation?: Citation }> {
  if (!values) return [];
  const out: Array<{ fieldKey: string; value: Value; citation?: Citation }> = [];
  for (const [k, v] of Object.entries(values)) {
    if (!v) continue;
    const cite = v.chunkId ? citationsMap?.[v.chunkId] : undefined;
    out.push({ fieldKey: k, value: v, citation: cite });
  }
  return out;
}

export function BatchApprovalPanel({
  workspace,
  focusBatchId,
  preview,
  pending,
  onRefresh,
  refreshTick,
  onNavigate,
  onMutated,
  onToast,
}: BatchApprovalPanelProps) {
  const listSequence = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  const [summaries, setSummaries] = useState<BatchSummary[]>([]);
  const [detailsById, setDetailsById] = useState<Record<string, Batch>>({});
  const [detailLoadingIds, setDetailLoadingIds] = useState<Record<string, boolean>>({});
  const [detailErrorById, setDetailErrorById] = useState<Record<string, string>>({});
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState("");
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState<BatchFilter>("pending");
  const [busyBatchId, setBusyBatchId] = useState<string | null>(null);
  const [manualSkipByBatch, setManualSkipByBatch] = useState<Record<string, Set<string>>>({});
  const [conflictChoiceByKey, setConflictChoiceByKey] = useState<Record<string, ConflictChoice>>({});
  const [editing, setEditing] = useState<{
    batchId: string;
    itemId: string;
    title: string;
    body: string;
    values: Record<string, string>;
  } | null>(null);
  const [revertConfirmBatch, setRevertConfirmBatch] = useState<Batch | null>(null);
  const [techOpenByBatch, setTechOpenByBatch] = useState<Record<string, boolean>>({});
  const [highlightedBatchId, setHighlightedBatchId] = useState<string>(focusBatchId ?? "");

  const fetchBatchDetail = useCallback(
    async (batchId: string, addIfMissing = true) => {
      setDetailLoadingIds((prev) => ({ ...prev, [batchId]: true }));
      setDetailErrorById((prev) => {
        const next = { ...prev };
        delete next[batchId];
        return next;
      });
      try {
        const detail = await readBatch(workspace, batchId);
        setDetailsById((prev) => ({ ...prev, [batchId]: detail }));
        setSummaries((prev) => {
          const exists = prev.some((s) => s.batchId === detail.batchId);
          const nextSummary: BatchSummary = {
            batchId: detail.batchId,
            rev: detail.rev,
            task: detail.task,
            state: detail.state,
            digest: detail.digest,
            itemCount: (detail.items ?? []).length,
          };
          if (exists) {
            return prev.map((s) => (s.batchId === detail.batchId ? nextSummary : s));
          }
          if (!addIfMissing) return prev;
          return [nextSummary, ...prev];
        });
        return detail;
      } catch (err) {
        setDetailErrorById((prev) => ({
          ...prev,
          [batchId]: errorMessage(err),
        }));
        return null;
      } finally {
        setDetailLoadingIds((prev) => {
          const next = { ...prev };
          delete next[batchId];
          return next;
        });
      }
    },
    [workspace],
  );

  // Start the pending filter with the same rows as the workbench badge,
  // including proposals older than the first page of history.
  const loadSummaries = useCallback(
    async (nextOffset = 0, append = false) => {
      const sequence = ++listSequence.current;
      setLoadingList(true);
      setListError("");
      try {
        const [history, folderList] = await Promise.all([
          preview ?? workspace.listBatches("", nextOffset),
          workspace.listFolders().catch(() => []),
        ]);
        if (sequence !== listSequence.current) return;
        const page = pending && !append
          ? [...new Map([...history, ...pending.slice(0, BATCH_PAGE_SIZE)].map(row => [row.batchId, row])).values()]
          : history;
        setFolders(folderList);
        setHasMore(!preview && history.length >= BATCH_PAGE_SIZE);
        setOffset(nextOffset);
        setSummaries((prev) => {
          if (!append) {
            const focused = prev.find(s => s.batchId === focusBatchId);
            return focused && !page.some(s => s.batchId === focusBatchId) ? [focused,...page] : page;
          }
          const seen = new Set(prev.map((s) => s.batchId));
          return [...prev, ...page.filter((s) => !seen.has(s.batchId))];
        });
        // Load real details via ShowBatch(id) for every summary on this page
        await Promise.all(page.map((s) => fetchBatchDetail(s.batchId, false)));
      } catch (err) {
        if (sequence === listSequence.current) setListError(errorMessage(err));
      } finally {
        if (sequence === listSequence.current) setLoadingList(false);
      }
    },
    [workspace, fetchBatchDetail, focusBatchId, preview, pending],
  );

  useEffect(() => {
    void loadSummaries(0, false);
  }, [loadSummaries, refreshTick]);

  // Deep-link ?batch=<id>: always ensure ShowBatch(focusBatchId) is loaded even if not on page 1
  useEffect(() => {
    setHighlightedBatchId(focusBatchId ?? "");
    if (!focusBatchId) return;
    let active = true;
    void (async () => {
      const detail = await fetchBatchDetail(focusBatchId);
      if (!active) return;
      if (detail) {
        if (detail.state === "applied") setFilter("applied");
        else if (detail.state !== "pending" && detail.state !== "draft" && detail.state !== "conflicted") {
          setFilter("all");
        } else {
          setFilter("pending");
        }
      }
    })();
    return () => { active = false; };
  }, [focusBatchId, fetchBatchDetail]);

  const folderNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of folders) m.set(f.id, f.name);
    return m;
  }, [folders]);

  const pendingCount = useMemo(
    () =>
      summaries.filter(isPendingBatch).length,
    [summaries],
  );
  const appliedCount = useMemo(
    () => summaries.filter((b) => b.state === "applied").length,
    [summaries],
  );

  const visibleSummaries = useMemo(() => {
    if (filter === "pending") {
      return summaries.filter(isPendingBatch);
    }
    if (filter === "applied") {
      return summaries.filter((b) => b.state === "applied");
    }
    return summaries;
  }, [summaries, filter]);

  const focusedVisible = visibleSummaries.some(row => row.batchId === highlightedBatchId);
  useEffect(() => {
    if (!focusedVisible || loadingList) return;
    panel.current?.querySelector(".cd-batch-card.is-highlighted")?.scrollIntoView?.({ block: "nearest" });
  }, [highlightedBatchId, focusedVisible, loadingList]);

  const syncBatchDetail = (updated: Batch) => {
    setDetailsById((prev) => ({ ...prev, [updated.batchId]: updated }));
    setSummaries((prev) => {
      const nextSummary: BatchSummary = {
        batchId: updated.batchId,
        rev: updated.rev,
        task: updated.task,
        state: updated.state,
        digest: updated.digest,
        itemCount: (updated.items ?? []).length,
      };
      const idx = prev.findIndex((s) => s.batchId === updated.batchId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = nextSummary;
        return next;
      }
      return [nextSummary, ...prev];
    });
  };

  const toggleItemChecked = (batchId: string, itemId: string) => {
    setManualSkipByBatch((prev) => {
      const cur = new Set(prev[batchId] ?? []);
      if (cur.has(itemId)) cur.delete(itemId);
      else cur.add(itemId);
      return { ...prev, [batchId]: cur };
    });
  };

  const getBatchConflictChoices = (batch: Batch): Record<string, ConflictChoice> => {
    const out: Record<string, ConflictChoice> = {};
    for (const it of batch.items ?? []) {
      if (it.before) {
        const chosen = conflictChoiceByKey[`${batch.batchId}:${it.id}`];
        if (chosen) out[it.id] = chosen;
      }
    }
    return out;
  };

  const handleSaveEdit = async (batch: Batch) => {
    if (!editing || editing.batchId !== batch.batchId) return;
    setBusyBatchId(batch.batchId);
    try {
      const updated = await workspace.editBatch({
        operationId: createOperationId("edit"),
        batchId: batch.batchId,
        rev: batch.rev,
        digest: batch.digest,
        itemId: editing.itemId,
        title: editing.title,
        body: editing.body,
        text: Object.keys(editing.values).length > 0 ? editing.values : undefined,
      });
      syncBatchDetail(updated);
      setEditing(null);
      onToast?.({ title: "已更新批次项，原审批指纹已刷新", tone: "ok" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "保存修改失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setBusyBatchId(null);
    }
  };

  const handleApproveBatch = async (batch: Batch) => {
    setBusyBatchId(batch.batchId);
    try {
      let target = batch;
      const isComp = isCompensationBatch(batch);
      if (isComp && batch.state === "draft") {
        target = await workspace.stage("proposal submit", {
          task: batch.task,
          operationId: createOperationId("sub"),
          batchId: batch.batchId,
          rev: batch.rev,
        });
        await fetchBatchDetail(target.batchId);
        onMutated();
        return;
      }

      const items = target.items ?? [];
      const manualSkips = manualSkipByBatch[target.batchId] ?? new Set<string>();
      const conflictChoices = getBatchConflictChoices(target);
      const selection = computeBatchSelection(items, manualSkips, conflictChoices);

      if (!isComp && selection.unresolvedConflicts.length > 0) {
        onToast?.({
          title: `请先为「${selection.unresolvedConflicts[0].title}」选择冲突处置方式`,
          tone: "warn",
        });
        setBusyBatchId(null);
        return;
      }

      const skipList = isComp ? [] : [...selection.skipIds];
      const resolutions: Record<string, string> = isComp ? {} : selection.resolutions;
      const reviewed = await workspace.reviewBatch({
        operationId: createOperationId("rev"),
        batchId: target.batchId,
        rev: target.rev,
        digest: target.digest,
        action: "apply",
        skip: skipList,
        ...(Object.keys(resolutions).length > 0 ? { resolutions } : {}),
      });
      // Always re-read full ShowBatch after review to capture latest/citations/resolutions
      const refreshed = (await fetchBatchDetail(reviewed.batchId)) ?? reviewed;
      syncBatchDetail(refreshed);

      if (refreshed.state === "conflicted") {
        onToast?.({
          title: "检测到并发变更，整批未生效",
          detail: "底层对象已被修改，已刷新最新值供对照核查。",
          tone: "warn",
        });
      } else if (refreshed.state === "applied") {
        if (isComp) {
          const hadModified = Object.values(target.restores ?? {}).some((r) => r?.modified);
          onToast?.({
            title: hadModified
              ? "补偿撤销已生效，已按草案恢复原版本"
              : "补偿撤销已生效",
            tone: "ok",
          });
        } else {
          const skippedCnt = (refreshed.skipped ?? []).length;
          onToast?.({
            title:
              skippedCnt > 0
                ? `批次已生效（跳过 ${skippedCnt} 项）`
                : "批次变更已生效",
            tone: "ok",
          });
        }
      }
      onMutated();
      if (!preview) await loadSummaries(0, false);
    } catch (err) {
      const latest = isCompensationBatch(batch) ? await fetchBatchDetail(batch.batchId) : null;
      if (Object.values(latest?.restores ?? {}).some((restore) => restore?.stale)) {
        onToast?.({ title: "记录已再次修改，请刷新后核对", tone: "error" });
      } else {
        onToast?.({ title: "审批批次失败", detail: errorMessage(err), tone: "error" });
      }
    } finally {
      setBusyBatchId(null);
    }
  };

  const handleRejectBatch = async (batch: Batch) => {
    setBusyBatchId(batch.batchId);
    try {
      const reviewed = await workspace.reviewBatch({
        operationId: createOperationId("rej"),
        batchId: batch.batchId,
        rev: batch.rev,
        digest: batch.digest,
        action: "reject",
        skip: [],
      });
      syncBatchDetail(reviewed);
      onToast?.({ title: "已放弃该批次提案", tone: "neutral" });
      onMutated();
    } catch (err) {
      onToast?.({
        title: "放弃批次失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setBusyBatchId(null);
    }
  };

  const handleConfirmRevert = async () => {
    if (!revertConfirmBatch) return;
    const batch = revertConfirmBatch;
    setBusyBatchId(batch.batchId);
    try {
      const result = await workspace.reviewBatch({
        operationId: createOperationId("undo"),
        batchId: batch.batchId,
        rev: batch.rev,
        digest: batch.digest,
        action: "revert",
        skip: [],
      });
      syncBatchDetail(result);
      setRevertConfirmBatch(null);
      if (result.compensation) {
        await fetchBatchDetail(result.compensation);
        onToast?.({
          title: "检测到后续手动修改，已生成补偿撤销草案",
          detail: "请查看现值与拟恢复值后单独确认。",
          tone: "warn",
        });
      } else if (result.state === "reverted") {
        onToast?.({ title: "已整批撤销该批次变更", tone: "ok" });
      }
      onMutated();
      if (!preview) await loadSummaries(0, false);
    } catch (err) {
      onToast?.({
        title: "撤销批次失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setBusyBatchId(null);
    }
  };

  return (
    <div ref={panel} className="cd-batch-panel">
      {!preview && (
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div className="cd-segmented" role="tablist" aria-label="批次审批状态筛选">
          <button
            type="button"
            role="tab"
            aria-selected={filter === "pending"}
            className={`cd-segmented-btn cd-tabular ${filter === "pending" ? "is-active" : ""}`}
            onClick={() => setFilter("pending")}
          >
            待处理 ({pending?.length ?? pendingCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "applied"}
            className={`cd-segmented-btn cd-tabular ${filter === "applied" ? "is-active" : ""}`}
            onClick={() => setFilter("applied")}
          >
            已生效 ({appliedCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === "all"}
            className={`cd-segmented-btn cd-tabular ${filter === "all" ? "is-active" : ""}`}
            onClick={() => setFilter("all")}
          >
            全部 ({summaries.length})
          </button>
        </div>

        <button
          type="button"
          className="cd-btn cd-btn--ghost cd-btn--sm"
          disabled={loadingList}
          onClick={() => { onRefresh?.(); void loadSummaries(0, false); }}
        >
          刷新批次
        </button>
      </div>
      )}

      {listError && (
        <div className="cd-notice cd-notice--error" role="alert">
          <span>加载批次列表失败：{listError}</span>
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            onClick={() => void loadSummaries(0, false)}
          >
            重试
          </button>
        </div>
      )}

      {loadingList && summaries.length === 0 ? (
        <div className="cd-batch-card">
          <div className="cd-skeleton" style={{ height: 24, width: "40%" }} />
          <div className="cd-skeleton" style={{ height: 64 }} />
        </div>
      ) : visibleSummaries.length === 0 ? (
        <div className="cd-empty-state">
          <h3 className="cd-empty-title">
            暂无{filter === "pending" ? "待审批" : filter === "applied" ? "已生效" : ""}批次
          </h3>
          <p className="cd-empty-desc">
            在文档页批量导入资料并发起跨文档整理，或向 Personal Agent 提出整理需求后，待审批批次会显示在这里。
          </p>
        </div>
      ) : (
        visibleSummaries.map((summary) => {
          const batch = detailsById[summary.batchId];
          const isLoadingDetail = Boolean(detailLoadingIds[summary.batchId]);
          const detailErr = detailErrorById[summary.batchId];

          if (!batch || detailErr) {
            return (
              <article
                key={summary.batchId}
                className={`cd-batch-card ${highlightedBatchId === summary.batchId ? "is-highlighted" : ""}`}
              >
                <div className="cd-batch-card-head">
                  <div>
                    <h3 style={{ margin: 0, fontSize: 15, fontWeight: 640 }}>
                      批次提案 · {summary.itemCount} 项
                    </h3>
                    <div style={{ fontSize: 12.5, color: "var(--cd-text-secondary)", marginTop: 4 }}>
                      {isLoadingDetail ? "正在加载批次明细…" : "未能加载明细，请重试后再审批"}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      className="cd-btn cd-btn--ghost cd-btn--sm"
                      disabled={isLoadingDetail}
                      onClick={() => void fetchBatchDetail(summary.batchId)}
                    >
                      重试加载
                    </button>
                  </div>
                </div>
                {detailErr && (
                  <div className="cd-notice cd-notice--error" role="alert">
                    加载详情失败：{detailErr}
                  </div>
                )}
              </article>
            );
          }

          if (batch.assignmentSource && !isCompensationBatch(batch)) {
            return <AssignmentCard key={batch.batchId} batch={batch} workspace={workspace}
              focused={highlightedBatchId === batch.batchId} onNavigate={onNavigate}
              onMutated={onMutated} onRead={updated => {
                syncBatchDetail(updated);
                if (!preview && updated.state !== batch.state) setFilter(updated.state === "applied" ? "applied" : "all");
              }} />;
          }
          if (batch.items?.some(item => item.source)) {
            return <CaptureCard key={batch.batchId} workspace={workspace} id={batch.batchId}
              focused={highlightedBatchId === batch.batchId}
              onNavigate={onNavigate} onMutated={onMutated}
              onReviewed={preview ? undefined : state => setFilter(state === "applied" ? "applied" : state === "conflicted" ? "pending" : "all")} />;
          }
          const items = batch.items ?? [];
          const manualSkips = manualSkipByBatch[batch.batchId] ?? new Set<string>();
          const conflictChoices = getBatchConflictChoices(batch);
          const { skipIds, cascadedBy, unresolvedConflicts: activeUnresolved, selectedCount } =
            computeBatchSelection(items, manualSkips, conflictChoices);
          const isComp = isCompensationBatch(batch);
          const badge = stateBadge(batch.state, isComp);
          const isEditable = batch.state === "pending";
          const isBusy = busyBatchId === batch.batchId || isLoadingDetail;

          // Items with `before` require explicit resolution if not skipped/cascaded
          const unresolvedConflicts = isEditable && !isComp ? activeUnresolved : [];

          // Compensation stale guard
          const restoreEntries = Object.entries(batch.restores ?? {}).filter(
            ([, r]) => Boolean(r),
          ) as Array<[string, RestorePreview]>;
          restoreEntries.sort((a,b) => Number(b[1].modified) - Number(a[1].modified));
          const hasStaleRestore = isComp && (!restoreEntries.length || restoreEntries.some(([, r]) => r.stale));

          const mountItems = items.filter((i) => i.kind === "entry");
          const conflictItems = items.filter((i) => Boolean(i.before) && i.kind !== "compensation");
          const createItems = items.filter(
            (i) =>
              (i.kind === "knowledge_type" ||
                i.kind === "knowledge_record" ||
                i.kind === "object_link") &&
              !i.before,
          );

          const itemTitleById = new Map<string, string>();
          for (const it of items) itemTitleById.set(it.id, it.title);

          const cascadeCounts = new Map<string, number>();
          for (const rootId of cascadedBy.values()) {
            cascadeCounts.set(rootId, (cascadeCounts.get(rootId) ?? 0) + 1);
          }

          const renderCitationBlock = (
            fieldEntries: Array<{ fieldKey: string; value: Value; citation?: Citation }>,
          ) => {
            if (fieldEntries.length === 0) return null;
            return (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
                {fieldEntries.map(({ fieldKey, value, citation }) => (
                  <div key={`${fieldKey}-${value.chunkId}`} className="cd-evidence-quote" style={{ fontSize: 12.5 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <strong>{fieldKey}：</strong>
                      <span>{value.text}</span>
                      <span className={`cd-badge ${value.layer === "inference" ? "cd-badge--review" : "cd-badge--ok"}`}>
                        {value.layer === "inference" ? "推理" : "事实"}
                      </span>
                    </div>
                    {citation && (
                      <div style={{ fontSize: 12, color: "var(--cd-text-secondary)", marginTop: 2 }}>
                        <div>{citation.section || citation.doc}</div>
                        <div style={{ overflowWrap: "anywhere" }}>{citation.body}</div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            );
          };

          const renderItemRow = (it: BatchItem, indented = false) => {
            const isManualSkipped = manualSkips.has(it.id);
            const cascadeRootId = cascadedBy.get(it.id);
            const isCascaded = Boolean(cascadeRootId);
            const checked = !skipIds.has(it.id) && !isCascaded;
            const isEditingThis =
              editing?.batchId === batch.batchId && editing.itemId === it.id;
            const fieldEntries = extractValueCitations(it.values, batch.citations);
            const hasInference = fieldEntries.some((e) => e.value.layer === "inference");
            const wasSkippedInResult = (batch.skipped ?? []).includes(it.id);

            return (
              <div
                key={it.id}
                className={`cd-batch-item ${isCascaded || wasSkippedInResult ? "is-cascaded" : ""}`}
                style={indented ? { marginInlineStart: 16 } : undefined}
              >
                <div className="cd-batch-item-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                    {isEditable && !isComp && (
                      <input
                        type="checkbox"
                        aria-label={`选择变更项 ${it.title}`}
                        checked={checked}
                        disabled={isCascaded || isBusy}
                        onChange={() => toggleItemChecked(batch.batchId, it.id)}
                        style={{ width: 16, height: 16, flexShrink: 0 }}
                      />
                    )}
                    {it.kind === "knowledge_type" && (
                      <span className="cd-badge cd-badge--review">新知识类型</span>
                    )}
                    <strong style={{ fontSize: 13.5, overflowWrap: "anywhere" }}>
                      {it.title}
                    </strong>
                    {it.kind !== "knowledge_type" && it.kind !== "entry" && (
                      <span className={`cd-badge ${hasInference ? "cd-badge--review" : "cd-badge--ok"}`}>
                        {hasInference ? "推理" : "事实"}
                      </span>
                    )}
                    {it.depends && it.depends.length > 0 && (
                      <span className="cd-badge cd-badge--neutral">
                        依赖新类型「{itemTitleById.get(it.depends[0]) || it.depends[0]}」
                      </span>
                    )}
                    {it.kind === "entry" && it.folder && (
                      <span className="cd-badge cd-badge--neutral">
                        根目录 → {folderNameById.get(it.folder) || it.folder}
                      </span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    {isCascaded && cascadeRootId && (
                      <span className="cd-badge cd-badge--warn">
                        已随「{itemTitleById.get(cascadeRootId) || cascadeRootId}」级联剔除
                      </span>
                    )}
                    {wasSkippedInResult && batch.state !== "pending" && (
                      <span className="cd-badge cd-badge--neutral">已跳过</span>
                    )}
                    {isEditable && !isComp && !isCascaded && !isManualSkipped && !isEditingThis && (
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        onClick={() => {
                          const flatVals: Record<string, string> = {};
                          for (const [k, v] of Object.entries(it.values ?? {})) {
                            if (v) flatVals[k] = v.text;
                          }
                          setEditing({
                            batchId: batch.batchId,
                            itemId: it.id,
                            title: it.title,
                            body: it.body,
                            values: flatVals,
                          });
                        }}
                      >
                        编辑
                      </button>
                    )}
                  </div>
                </div>

                {isEditingThis && editing ? (
                  <div className="cd-batch-edit-form">
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                      <span>标题</span>
                      <input
                        type="text"
                        className="cd-recessed-input"
                        value={editing.title}
                        onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                      />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                      <span>说明 / 正文</span>
                      <textarea
                        className="cd-recessed-input"
                        rows={2}
                        value={editing.body}
                        onChange={(e) => setEditing({ ...editing, body: e.target.value })}
                      />
                    </label>
                    {Object.entries(editing.values).map(([k, val]) => (
                      <label key={k} style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                        <span>字段：{k}</span>
                        <input
                          type="text"
                          className="cd-recessed-input"
                          value={val}
                          onChange={(e) =>
                            setEditing({
                              ...editing,
                              values: { ...editing.values, [k]: e.target.value },
                            })
                          }
                        />
                      </label>
                    ))}
                    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        onClick={() => setEditing(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        disabled={isBusy}
                        onClick={() => void handleSaveEdit(batch)}
                      >
                        保存修改
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {it.body && (
                      <p style={{ margin: 0, fontSize: 13, color: "var(--cd-text-secondary)", overflowWrap: "anywhere" }}>
                        {it.body}
                      </p>
                    )}
                    {it.fields && it.fields.length > 0 && (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        {it.fields.map((f) => (
                          <span key={f.key} className="cd-badge cd-badge--neutral">
                            {f.key} · {f.kind}
                          </span>
                        ))}
                      </div>
                    )}
                    {renderCitationBlock(fieldEntries)}
                  </>
                )}
              </div>
            );
          };

          const collapsible = preview && !isComp && isEditable;
          const showDetails = !collapsible || expanded[batch.batchId];
          const primaryDisabled =
            isBusy ||
            hasStaleRestore ||
            (!isComp && (selectedCount === 0 || unresolvedConflicts.length > 0));

          return (
            <article
              key={batch.batchId}
              className={`cd-batch-card ${
                batch.state === "conflicted" || (isEditable && conflictItems.length > 0)
                  ? "cd-batch-card--conflict"
                  : ""
              } ${highlightedBatchId === batch.batchId ? "is-highlighted" : ""}`}
            >
              {/* Card Header */}
              <div className="cd-batch-card-head">
                <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <h3 style={{ margin: 0, fontSize: 15, fontWeight: 640 }}>
                      {batchTitle(batch)}
                    </h3>
                    <span className={`cd-badge ${badge.cls}`}>{badge.label}</span>
                  </div>
                  <div className="cd-tabular" style={{ fontSize: 12.5, color: "var(--cd-text-secondary)", marginTop: 4 }}>
                    {collapsible && items[0]?.title && <span>{items[0].title} · </span>}
                    {mountItems.length > 0 ? `归档 ${mountItems.length} · ` : ""}
                    {createItems.length > 0 ? `新建 ${createItems.length} · ` : ""}
                    {conflictItems.length > 0 ? `冲突对照 ${conflictItems.length} · ` : ""}
                    共 {items.length} 项
                  </div>
                </div>

                {/* Single Primary Action per state */}
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, flexWrap: "wrap" }}>
                  {collapsible && (
                    <button
                      type="button"
                      className="cd-btn cd-btn--ghost cd-btn--sm"
                      aria-expanded={Boolean(showDetails)}
                      onClick={() => setExpanded(prev => ({ ...prev, [batch.batchId]: !showDetails }))}
                    >
                      {showDetails ? "收起详情" : conflictItems.length ? "展开冲突" : "查看详情"}
                    </button>
                  )}
                  {(batch.state === "pending" || (isComp && batch.state === "draft")) && (
                    <>
                      {!isComp && unresolvedConflicts.length > 0 && (
                        <span style={{ fontSize: 12, color: "var(--cd-warn-text)" }}>
                          请先选择 {unresolvedConflicts.length} 处冲突的处置方式
                        </span>
                      )}
                      {!isComp && selectedCount === 0 && (
                        <span style={{ fontSize: 12, color: "var(--cd-text-muted)" }}>
                          请至少勾选 1 项变更
                        </span>
                      )}
                      {hasStaleRestore && (
                        <span style={{ fontSize: 12, color: "var(--cd-error-text)" }}>
                          目标已再次变更，禁止继续确认 <button type="button" onClick={() => void fetchBatchDetail(batch.batchId)}>刷新最新值</button>
                        </span>
                      )}
                      {showDetails && batch.state === "pending" && (
                        <button
                          type="button"
                          className="cd-btn cd-btn--ghost cd-btn--sm"
                          disabled={isBusy}
                          onClick={() => void handleRejectBatch(batch)}
                        >
                          {isComp ? "放弃补偿草案" : "放弃批次"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        disabled={primaryDisabled}
                        onClick={() => void handleApproveBatch(batch)}
                      >
                        {isBusy
                          ? "处理中…"
                          : isComp
                            ? batch.state === "draft" ? "提交补偿草案" : "确认补偿撤销"
                            : selectedCount === items.length
                              ? `全部批准 (${items.length})`
                              : `批准所选 (${selectedCount}/${items.length})`}
                      </button>
                    </>
                  )}
                  {batch.state === "applied" && !isComp && (
                    <>
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        disabled={isBusy}
                        onClick={() => setRevertConfirmBatch(batch)}
                      >
                        撤销此批次
                      </button>
                      <button
                        type="button"
                        className="cd-btn cd-btn--ghost cd-btn--sm"
                        onClick={() =>
                          onNavigate("workspace", {
                            params: {
                              tab: "timeline",
                              subjectType: "proposal_batch",
                              subjectId: batch.batchId,
                            },
                          })
                        }
                      >
                        查看事件脉络
                      </button>
                    </>
                  )}
                  {batch.state === "reverted" && (
                    <span style={{ fontSize: 12.5, color: "var(--cd-text-muted)" }}>
                      已整批撤销
                    </span>
                  )}
                </div>
              </div>

              {showDetails && <>
              {/* Conflicted terminal state notice */}
              {batch.state === "conflicted" && (
                <div className="cd-notice cd-notice--error" role="alert">
                  <span>整批未生效：审批期间已有记录发生并发修改，请对照下方最新值重新发起整理。</span>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => void fetchBatchDetail(batch.batchId)}
                  >
                    刷新最新值
                  </button>
                </div>
              )}

              {/* Group 1: Logical Folder Mounts */}
              {mountItems.length > 0 && (
                <section className="cd-batch-group">
                  <div className="cd-batch-group-title">
                    逻辑目录归档 · {mountItems.length} 项
                  </div>
                  <p style={{ margin: 0, fontSize: 12, color: "var(--cd-text-muted)" }}>
                    仅调整工作空间逻辑目录，不会移动磁盘原件。
                  </p>
                  {mountItems.map((it) => renderItemRow(it))}
                </section>
              )}

              {/* Group 2: New Types & Records */}
              {createItems.length > 0 && (
                <section className="cd-batch-group">
                  <div className="cd-batch-group-title">
                    新建类型与记录 · {createItems.length} 项
                  </div>
                  {[...cascadeCounts.entries()].map(([rootId, cnt]) => (
                    <div key={rootId} className="cd-notice cd-notice--warn" role="status">
                      已取消「{itemTitleById.get(rootId) || rootId}」，依赖它的 {cnt} 条记录将一并跳过，不会写入悬空数据。
                    </div>
                  ))}
                  {createItems.map((it) =>
                    renderItemRow(it, Boolean(it.depends && it.depends.length > 0)),
                  )}
                </section>
              )}

              {/* Group 3: Real Evidence-Backed Conflict Compare (item.before vs item.values + batch.citations) */}
              {conflictItems.length > 0 && (
                <section className="cd-batch-group">
                  <div className="cd-batch-group-title">
                    新旧内容冲突 · {conflictItems.length} 项
                  </div>
                  {unresolvedConflicts.length > 0 && (
                    <div className="cd-notice cd-notice--warn" role="status">
                      新资料与已有记录冲突，默认保留旧值。请对照原文后选择处置方式。
                    </div>
                  )}
                  {conflictItems.map((it) => {
                    const before = it.before!;
                    const latest = batch.latest?.[it.id];
                    const choice =
                      batch.state === "pending"
                        ? conflictChoices[it.id]
                        : (batch.resolutions?.[it.id] as ConflictChoice | undefined);
                    const beforeFields = extractValueCitations(before.values, batch.citations);
                    const newFields = extractValueCitations(it.values, batch.citations);
                    const cascadeRootId = cascadedBy.get(it.id);
                    const isCascaded = Boolean(cascadeRootId);
                    const checked = !skipIds.has(it.id) && !isCascaded;

                    return (
                      <div key={it.id} className={`cd-batch-item ${isCascaded ? "is-cascaded" : ""}`}>
                        <div className="cd-batch-item-head">
                          <div className="cd-conflict-heading">
                            {isEditable && (
                              <input
                                type="checkbox"
                                aria-label={`选择变更项 ${it.title}`}
                                checked={checked}
                                disabled={isCascaded || isBusy}
                                onChange={() => toggleItemChecked(batch.batchId, it.id)}
                                style={{ width: 16, height: 16 }}
                              />
                            )}
                            <strong style={{ fontSize: 13.5 }}>{it.title}</strong>
                            <span className="cd-badge cd-badge--neutral cd-tabular">
                              基线 v{before.rev}
                            </span>
                          </div>
                          {isCascaded && cascadeRootId && (
                            <span className="cd-badge cd-badge--warn">
                              已随「{itemTitleById.get(cascadeRootId) || cascadeRootId}」级联剔除
                            </span>
                          )}
                          {choice && batch.state !== "pending" && (
                            <span className="cd-badge cd-badge--accent">
                              处置：{labelResolutionChoice(choice)}
                            </span>
                          )}
                        </div>

                        <div className="cd-conflict-grid">
                          <div className="cd-conflict-card">
                            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--cd-text-secondary)" }}>
                              已有记录 · 原文依据（v{before.rev}）
                            </div>
                            <p style={{ margin: "6px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>
                              {before.body || before.title}
                            </p>
                            {renderCitationBlock(beforeFields)}
                          </div>
                          <div className="cd-conflict-card cd-conflict-card--new">
                            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--cd-warn-text)" }}>
                              新入库资料 · 原文依据
                            </div>
                            <p style={{ margin: "6px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>
                              {it.body || it.title}
                            </p>
                            {renderCitationBlock(newFields)}
                          </div>
                        </div>

                        {(isEditable || batch.state === "conflicted") && latest && latest.rev !== before.rev && (
                          <div className="cd-notice cd-notice--error" role="status">
                            并发最新值（v{latest.rev}）：{latest.body || latest.title}
                          </div>
                        )}

                        {isEditable && checked && (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }} role="radiogroup" aria-label={`冲突处置方式 ${it.title}`}>
                            {(
                              [
                                ["keep_both", "保留双方并新增风险项"],
                                ["keep_existing", "保留已有记录"],
                                ["use_new", "采用新资料内容"],
                              ] as const
                            ).map(([val, label]) => (
                              <button
                                key={val}
                                type="button"
                                className={`cd-chip-btn ${choice === val ? "is-active" : ""}`}
                                aria-pressed={choice === val}
                                onClick={() =>
                                  setConflictChoiceByKey((prev) => ({
                                    ...prev,
                                    [`${batch.batchId}:${it.id}`]: val,
                                  }))
                                }
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </section>
              )}

              {/* Compensation batch dual-value projection (restores) */}
              {isComp && (
                <section className="cd-batch-group">
                  <div className="cd-batch-group-title">
                    补偿撤销对照（确认后将按拟恢复值写入）
                  </div>
                  {restoreEntries.some(([, r]) => r.modified) && batch.state !== "applied" && (
                    <div className="capture-warning" role="status">
                      确认补偿撤销可能删除后续修改。请逐项核对，确认前保留当前值。
                    </div>
                  )}
                  {restoreEntries.map(([itemId, r]) => (
                    <div key={itemId} className="cd-batch-item">
                      <div className="cd-batch-item-head">
                        <strong style={{ fontSize: 13 }}>{restoreLabels[items.find(i=>i.id===itemId)?.type ?? ""] ?? "变更项"}</strong>
                        <div style={{ display: "flex", gap: 6 }}>
                          {r.modified && (
                            <span className="cd-badge cd-badge--warn">相对原批次已手动修改</span>
                          )}
                          {r.stale && (
                            <span className="cd-badge cd-badge--error">已过期 · 禁止继续确认</span>
                          )}
                        </div>
                      </div>
                      <div className="cd-conflict-grid">
                        <div className="cd-conflict-card">
                          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--cd-text-secondary)" }}>
                            当前现值
                          </div>
                          <p style={{ margin: "6px 0 0", fontSize: 12.5, overflowWrap: "anywhere" }}>
                            {formatRestoreJson(r.current)}
                          </p>
                        </div>
                        <div className="cd-conflict-card cd-conflict-card--new">
                          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--cd-warn-text)" }}>
                            拟恢复值
                          </div>
                          <p style={{ margin: "6px 0 0", fontSize: 12.5, overflowWrap: "anywhere" }}>
                            {formatRestoreJson(r.proposed, true)}
                          </p>
                        </div>
                      </div>
                      <details style={{ overflowWrap:"anywhere", fontSize:12 }}>
                        <summary>查看完整对照</summary>
                        {itemId}<p>{r.current}</p><p>{r.proposed}</p>
                      </details>
                    </div>
                  ))}
                </section>
              )}

              {/* Manual-Edit Protection Banner (original batch pointing to compensation draft) */}
              {batch.compensation && (
                <div className="cd-batch-protection-box" role="status">
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 620, color: "var(--cd-warn-text)" }}>
                      已暂缓直接覆盖，已生成补偿撤销草案
                    </div>
                    <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--cd-text-secondary)" }}>
                      该批次生效后已有对象被手动编辑。请打开补偿草案核对「当前现值」与「拟恢复值」后再决定是否确认。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm"
                    onClick={() => {
                      setFilter("pending");
                      setHighlightedBatchId(batch.compensation!);
                      void fetchBatchDetail(batch.compensation!);
                    }}
                  >
                    打开补偿草案
                  </button>
                </div>
              )}

              {/* Technical Details Drawer (reuses m4.css .cd-tech-box per Iris P3) */}
              <div className="cd-tech-drawer-wrap">
                <button
                  type="button"
                  className="cd-tech-toggle"
                  onClick={() =>
                    setTechOpenByBatch((prev) => ({
                      ...prev,
                      [batch.batchId]: !prev[batch.batchId],
                    }))
                  }
                >
                  {techOpenByBatch[batch.batchId] ? "收起技术明细" : "查看技术明细"}
                </button>
                {techOpenByBatch[batch.batchId] && (
                  <div className="cd-tech-box" style={{ fontFamily: "var(--cd-font-mono)", overflowWrap: "anywhere" }}>
                    <div className="cd-tech-line">batchId: {batch.batchId}</div>
                    <div className="cd-tech-line">rev: {batch.rev}</div>
                    <div className="cd-tech-line">digest: {batch.digest}</div>
                    <div className="cd-tech-line">task: {batch.task}</div>
                  </div>
                )}
              </div>
              </>}
            </article>
          );
        })
      )}

      {hasMore && (
        <button
          type="button"
          className="cd-btn cd-btn--ghost cd-btn--sm"
          style={{ alignSelf: "center" }}
          disabled={loadingList}
          onClick={() => void loadSummaries(offset + BATCH_PAGE_SIZE, true)}
        >
          加载更多批次
        </button>
      )}

      {/* Revert Confirmation Modal */}
      {revertConfirmBatch && (
        <div
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              if (!busyBatchId) setRevertConfirmBatch(null);
            }
          }}
          ref={modalLayer} className="cd-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cd-revert-batch-title"
        >
          <div className="cd-modal-card" style={{ width: "min(460px, calc(100vw - 32px))" }}>
            <h3 id="cd-revert-batch-title" className="cd-modal-title" style={{ margin: 0 }}>
              撤销批次「{batchTitle(revertConfirmBatch)}」？
            </h3>
            <p style={{ margin: 0, fontSize: 13.5, color: "var(--cd-text-secondary)", lineHeight: 1.55 }}>
              将按逆序还原该批次生效的 {revertConfirmBatch.items?.length ?? 0} 项变更（目录归档、新建记录与更新内容），原件文件与历史快照均完整保留。
            </p>
            <div className="cd-actions" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className="cd-btn cd-btn--ghost"
                disabled={Boolean(busyBatchId)}
                onClick={() => setRevertConfirmBatch(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                disabled={Boolean(busyBatchId)}
                onClick={() => void handleConfirmRevert()}
              >
                {busyBatchId ? "撤销中…" : "确认整批撤销"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
