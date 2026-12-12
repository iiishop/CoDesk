import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  Batch,
  BatchItem,
  FolderRow,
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
type ConflictChoice = "keep_both" | "keep_existing" | "adopt_new";

function computeCascadedSkipSet(
  items: BatchItem[],
  manualSkips: Set<string>,
): { effectiveSkips: Set<string>; cascadedBy: Map<string, string> } {
  const effectiveSkips = new Set<string>(manualSkips);
  const cascadedBy = new Map<string, string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const it of items) {
      if (effectiveSkips.has(it.id)) continue;
      const deps = it.depends ?? [];
      for (const dep of deps) {
        if (effectiveSkips.has(dep)) {
          effectiveSkips.add(it.id);
          cascadedBy.set(it.id, cascadedBy.get(dep) ?? dep);
          changed = true;
          break;
        }
      }
    }
  }
  return { effectiveSkips, cascadedBy };
}

function isCompensationBatch(batch: Batch): boolean {
  const items = batch.items ?? [];
  return items.length > 0 && items[0].kind === "compensation";
}

function isConflictItem(it: BatchItem): boolean {
  return Boolean(
    it.current &&
      (it.title.includes("冲突") ||
        it.body.includes("冲突") ||
        Object.values(it.values ?? {}).some((v) => v?.layer === "conflict")),
  );
}

function batchTitle(batch: Batch): string {
  if (isCompensationBatch(batch)) {
    return "补偿撤销草案 · 保护手动修改";
  }
  const items = batch.items ?? [];
  if (items.some((i) => i.kind === "knowledge_type" || i.kind === "knowledge_record")) {
    return `跨文档整理 · ${items.length} 项提案`;
  }
  return `Agent 暂存提案 · ${items.length} 项`;
}

function stateBadge(batch: Batch): { label: string; cls: string } {
  if (isCompensationBatch(batch) && (batch.state === "draft" || batch.state === "pending")) {
    return { label: "补偿草案 · 待确认", cls: "cd-badge--warn" };
  }
  switch (batch.state) {
    case "pending":
      return { label: "待审批", cls: "cd-badge--accent" };
    case "conflicted":
      return { label: "存在冲突", cls: "cd-badge--warn" };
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

export function BatchApprovalPanel({
  workspace,
  focusBatchId,
  refreshTick,
  onNavigate,
  onMutated,
  onToast,
}: BatchApprovalPanelProps) {
  const [batches, setBatches] = useState<Batch[]>([]);
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<BatchFilter>("pending");
  const [busyBatchId, setBusyBatchId] = useState<string | null>(null);
  const [manualSkipByBatch, setManualSkipByBatch] = useState<Record<string, Set<string>>>({});
  const [conflictChoiceByItem, setConflictChoiceByItem] = useState<Record<string, ConflictChoice>>({});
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

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [list, folderList] = await Promise.all([
        workspace.listBatches("", 0).catch(() => []),
        workspace.listFolders().catch(() => []),
      ]);
      setBatches(list);
      setFolders(folderList);
    } finally {
      setLoading(false);
    }
  }, [workspace]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshTick]);

  useEffect(() => {
    if (focusBatchId) {
      setHighlightedBatchId(focusBatchId);
      const target = batches.find((b) => b.batchId === focusBatchId);
      if (target) {
        if (target.state === "applied") setFilter("applied");
        else if (target.state !== "pending" && target.state !== "draft") setFilter("all");
        else setFilter("pending");
      }
    }
  }, [focusBatchId, batches]);

  const folderNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of folders) m.set(f.id, f.name);
    return m;
  }, [folders]);

  const pendingCount = useMemo(
    () =>
      batches.filter(
        (b) => b.state === "pending" || b.state === "conflicted" || (b.state === "draft" && isCompensationBatch(b)),
      ).length,
    [batches],
  );
  const appliedCount = useMemo(
    () => batches.filter((b) => b.state === "applied").length,
    [batches],
  );

  const visibleBatches = useMemo(() => {
    if (filter === "pending") {
      return batches.filter(
        (b) => b.state === "pending" || b.state === "conflicted" || (b.state === "draft" && isCompensationBatch(b)),
      );
    }
    if (filter === "applied") {
      return batches.filter((b) => b.state === "applied");
    }
    return batches;
  }, [batches, filter]);

  const replaceBatch = (updated: Batch) => {
    setBatches((prev) => {
      const idx = prev.findIndex((b) => b.batchId === updated.batchId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = updated;
        return next;
      }
      return [updated, ...prev];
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
      replaceBatch(updated);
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
      if (isCompensationBatch(batch) && batch.state === "draft") {
        target = await workspace.stage("proposal submit", {
          task: batch.task,
          operationId: createOperationId("sub"),
          batchId: batch.batchId,
          rev: batch.rev,
        });
        replaceBatch(target);
      }
      const items = target.items ?? [];
      const manualSkips = manualSkipByBatch[target.batchId] ?? new Set<string>();
      const { effectiveSkips } = computeCascadedSkipSet(items, manualSkips);
      const skipList = isCompensationBatch(target) ? [] : [...effectiveSkips];
      const reviewed = await workspace.reviewBatch({
        operationId: createOperationId("rev"),
        batchId: target.batchId,
        rev: target.rev,
        digest: target.digest,
        action: "apply",
        skip: skipList,
      });
      replaceBatch(reviewed);
      onToast?.({
        title: isCompensationBatch(target)
          ? "补偿撤销已生效，手动修改已保留"
          : "批次变更已生效",
        tone: "ok",
      });
      onMutated();
      await loadAll();
    } catch (err) {
      onToast?.({
        title: "审批批次失败",
        detail: errorMessage(err),
        tone: "error",
      });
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
      replaceBatch(reviewed);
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
      replaceBatch(result);
      setRevertConfirmBatch(null);
      if (result.compensation) {
        onToast?.({
          title: "已保护您的手动修改，已生成补偿撤销草案",
          tone: "warn",
        });
      } else {
        onToast?.({ title: "已整批撤销该批次变更", tone: "ok" });
      }
      onMutated();
      await loadAll();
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
    <div className="cd-batch-panel">
      {/* Lightweight state filter */}
      <div className="cd-segmented" role="tablist" aria-label="批次审批状态筛选" style={{ alignSelf: "flex-start" }}>
        <button
          type="button"
          role="tab"
          aria-selected={filter === "pending"}
          className={`cd-segmented-btn cd-tabular ${filter === "pending" ? "is-active" : ""}`}
          onClick={() => setFilter("pending")}
        >
          待处理 ({pendingCount})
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
          全部 ({batches.length})
        </button>
      </div>

      {loading ? (
        <div className="cd-batch-card">
          <div className="cd-skeleton" style={{ height: 24, width: "40%" }} />
          <div className="cd-skeleton" style={{ height: 64 }} />
        </div>
      ) : visibleBatches.length === 0 ? (
        <div className="cd-empty-state">
          <h3 className="cd-empty-title">暂无{filter === "pending" ? "待审批" : filter === "applied" ? "已生效" : ""}批次</h3>
          <p className="cd-empty-desc">
            在文档页批量导入资料并发起跨文档整理，或向 Personal Agent 提出整理需求后，待审批批次会显示在这里。
          </p>
        </div>
      ) : (
        visibleBatches.map((batch) => {
          const items = batch.items ?? [];
          const manualSkips = manualSkipByBatch[batch.batchId] ?? new Set<string>();
          const { effectiveSkips, cascadedBy } = computeCascadedSkipSet(items, manualSkips);
          const badge = stateBadge(batch);
          const isEditable = batch.state === "pending";
          const isComp = isCompensationBatch(batch);
          const selectedCount = items.length - effectiveSkips.size;
          const isBusy = busyBatchId === batch.batchId;

          const mountItems = items.filter((i) => i.kind === "entry");
          const createItems = items.filter(
            (i) =>
              (i.kind === "knowledge_type" ||
                i.kind === "knowledge_record" ||
                i.kind === "object_link") &&
              !i.current,
          );
          const conflictItems = items.filter((i) => isConflictItem(i));
          const updateItems = items.filter(
            (i) => Boolean(i.current) && i.kind !== "compensation" && !isConflictItem(i),
          );

          const itemTitleById = new Map<string, string>();
          for (const it of items) itemTitleById.set(it.id, it.title);

          // Summarize cascade warnings per cancelled root
          const cascadeCounts = new Map<string, number>();
          for (const rootId of cascadedBy.values()) {
            cascadeCounts.set(rootId, (cascadeCounts.get(rootId) ?? 0) + 1);
          }

          const renderItemRow = (it: BatchItem, indented = false) => {
            const isManualSkipped = manualSkips.has(it.id);
            const cascadeRootId = cascadedBy.get(it.id);
            const isCascaded = Boolean(cascadeRootId);
            const checked = !effectiveSkips.has(it.id);
            const isEditingThis =
              editing?.batchId === batch.batchId && editing.itemId === it.id;
            const values = Object.entries(it.values ?? {}).filter(([, v]) => Boolean(v));
            const hasInference = values.some(([, v]) => v?.layer === "inference");

            return (
              <div
                key={it.id}
                className={`cd-batch-item ${isCascaded ? "is-cascaded" : ""}`}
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
                    {values.length > 0 && (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                        {values.map(([k, v]) => (
                          <span key={k} style={{ fontSize: 12.5, color: "var(--cd-text)" }}>
                            <strong style={{ fontWeight: 560 }}>{k}：</strong>
                            {v!.text}
                          </span>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          };

          return (
            <article
              key={batch.batchId}
              className={`cd-batch-card ${
                batch.state === "conflicted" || conflictItems.length > 0
                  ? "cd-batch-card--conflict"
                  : ""
              } ${highlightedBatchId === batch.batchId ? "is-highlighted" : ""}`}
            >
              {/* Card Header */}
              <div className="cd-batch-card-head">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <h3 style={{ margin: 0, fontSize: 15, fontWeight: 640 }}>
                      {batchTitle(batch)}
                    </h3>
                    <span className={`cd-badge ${badge.cls}`}>{badge.label}</span>
                  </div>
                  <div className="cd-tabular" style={{ fontSize: 12.5, color: "var(--cd-text-secondary)", marginTop: 4 }}>
                    {mountItems.length > 0 ? `归档 ${mountItems.length} · ` : ""}
                    {createItems.length > 0 ? `新建 ${createItems.length} · ` : ""}
                    {updateItems.length > 0 ? `更新 ${updateItems.length} · ` : ""}
                    {conflictItems.length > 0 ? `冲突 ${conflictItems.length} · ` : ""}
                    共 {items.length} 项
                  </div>
                </div>

                {/* Single Primary Action per state */}
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, flexWrap: "wrap" }}>
                  {(batch.state === "pending" || (isComp && batch.state === "draft")) && (
                    <>
                      {!isComp && selectedCount === 0 && (
                        <span style={{ fontSize: 12, color: "var(--cd-text-muted)" }}>
                          请至少勾选 1 项变更
                        </span>
                      )}
                      {batch.state === "pending" && !isComp && (
                        <button
                          type="button"
                          className="cd-btn cd-btn--ghost cd-btn--sm"
                          disabled={isBusy}
                          onClick={() => void handleRejectBatch(batch)}
                        >
                          放弃批次
                        </button>
                      )}
                      <button
                        type="button"
                        className="cd-btn cd-btn--primary cd-btn--sm"
                        disabled={isBusy || (!isComp && selectedCount === 0)}
                        onClick={() => void handleApproveBatch(batch)}
                      >
                        {isBusy
                          ? "处理中…"
                          : isComp
                            ? "确认补偿撤销"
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
                          onNavigate("inbox", {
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

              {/* Group 3: Updates */}
              {updateItems.length > 0 && (
                <section className="cd-batch-group">
                  <div className="cd-batch-group-title">
                    更新已有对象 · {updateItems.length} 项
                  </div>
                  {updateItems.map((it) => renderItemRow(it))}
                </section>
              )}

              {/* Group 4: Side-by-side Conflict Compare */}
              {conflictItems.length > 0 && (
                <section className="cd-batch-group">
                  <div className="cd-batch-group-title">
                    新旧内容冲突 · {conflictItems.length} 项
                  </div>
                  <div className="cd-notice cd-notice--warn" role="status">
                    检测到多份资料描述不一致，默认不覆盖旧值，请对照原文后决定
                  </div>
                  {conflictItems.map((it) => {
                    const choice = conflictChoiceByItem[it.id] ?? "keep_both";
                    return (
                      <div key={it.id} className="cd-batch-item">
                        <strong style={{ fontSize: 13.5 }}>{it.title}</strong>
                        <div className="cd-conflict-grid">
                          <div className="cd-conflict-card">
                            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--cd-text-secondary)" }}>
                              已有记录 · 原文依据
                            </div>
                            <p style={{ margin: "6px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>
                              {it.current}
                            </p>
                          </div>
                          <div className="cd-conflict-card cd-conflict-card--new">
                            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--cd-warn-text)" }}>
                              新入库资料 · 原文依据
                            </div>
                            <p style={{ margin: "6px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>
                              {it.body}
                            </p>
                          </div>
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }} role="radiogroup" aria-label="冲突处置方式">
                          {(
                            [
                              ["keep_both", "保留双方并新增风险项"],
                              ["keep_existing", "保留已有记录"],
                              ["adopt_new", "采用新资料内容"],
                            ] as const
                          ).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              className={`cd-chip-btn ${choice === val ? "is-active" : ""}`}
                              aria-pressed={choice === val}
                              onClick={() =>
                                setConflictChoiceByItem((prev) => ({
                                  ...prev,
                                  [it.id]: val,
                                }))
                              }
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </section>
              )}

              {/* Compensation batch items */}
              {isComp && (
                <section className="cd-batch-group">
                  {items.map((it) => (
                    <div key={it.id} className="cd-batch-item">
                      <strong style={{ fontSize: 13.5 }}>{it.title}</strong>
                      <p style={{ margin: 0, fontSize: 13, color: "var(--cd-text-secondary)" }}>
                        {it.body}
                      </p>
                    </div>
                  ))}
                </section>
              )}

              {/* Manual-Edit Protection Banner */}
              {batch.compensation && (
                <div className="cd-batch-protection-box" role="status">
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 620, color: "var(--cd-warn-text)" }}>
                      已保护您的手动修改，未直接覆盖
                    </div>
                    <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--cd-text-secondary)" }}>
                      该批次生效后已有对象被手动编辑。系统已生成一份补偿撤销草案，仅回滚未改动项并保留您的修改供逐项确认。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="cd-btn cd-btn--primary cd-btn--sm"
                    onClick={() => {
                      setFilter("pending");
                      setHighlightedBatchId(batch.compensation!);
                    }}
                  >
                    打开补偿草案
                  </button>
                </div>
              )}

              {/* Technical Details Drawer (collapsed by default) */}
              <div className="cd-tech-drawer-wrap">
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost cd-btn--sm"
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
                  <div className="cd-tech-drawer-body" style={{ fontFamily: "var(--cd-font-mono)", fontSize: 11.5, marginTop: 8 }}>
                    <div>batchId: {batch.batchId}</div>
                    <div>rev: {batch.rev}</div>
                    <div>digest: {batch.digest}</div>
                    <div>task: {batch.task}</div>
                  </div>
                )}
              </div>
            </article>
          );
        })
      )}

      {/* Revert Confirmation Modal */}
      {revertConfirmBatch && (
        <div
          className="cd-modal-backdrop"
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
