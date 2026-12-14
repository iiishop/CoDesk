import { modalLayer, menuLayer, dismissOnEscape } from "../components/overlay";
import {
  useEffect,
  useMemo,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  HistoryClockIcon,
  LockShieldIcon,
  MoreIcon,
  WidgetLayoutIcon,
} from "../components/Icons";
import { RollingPercent } from "../components/RollingPercent";
import type { Box, Row } from "../services/canvasClient";
import { worldToScreen, type Camera } from "./geometry";
import {
  widgetQueryKey,
  type QuerySubscriptionState,
  type WidgetLiveSnapshot,
} from "./widgetLiveStore";
import {
  extractWidgetTitle,
  labelRowStatus,
  queryLabel,
  SAMPLE_WIDGET_ROWS,
  validateWidgetTree,
  type WidgetNode,
  type WidgetQueryId,
  type WidgetTree,
} from "./widgetTypes";

export interface WidgetFrameProps {
  widgetId: string;
  widgetRev: number;
  bounds: Box;
  rawTree: string;
  camera: Camera;
  selected: boolean;
  previewMode?: boolean;
  offline?: boolean;
  liveSnapshot?: WidgetLiveSnapshot;
  pendingActionKey?: string | null;
  onSelect: () => void;
  onStartMove?: (ev: ReactPointerEvent<HTMLDivElement>) => void;
  onConfirmPlace?: () => void;
  onDiscardPreview?: () => void;
  onOpenHistory?: () => void;
  onRefresh?: () => void;
  onInspectInfo?: () => void;
  onRemove?: () => void;
  onProposeAction?: (
    subscriptionId: string,
    row: Row,
    actionId: "complete",
  ) => void;
}

interface RenderContext {
  previewMode: boolean;
  getRows: (queryId: WidgetQueryId) => {
    rows: readonly Row[];
    changedIds: ReadonlySet<string>;
    subscriptionId: string;
    loading: boolean;
  };
  pendingActionKey: string | null;
  onProposeAction?: (
    subscriptionId: string,
    row: Row,
    actionId: "complete",
  ) => void;
}

function renderTier1Node(
  node: WidgetNode,
  ctx: RenderContext,
  pathKey: string,
): ReactNode {
  switch (node.type) {
    case "Stack": {
      const dir = node.direction ?? "vertical";
      const gap = node.gap ?? "md";
      const align = node.align ?? "stretch";
      const justify = node.justify ?? "start";
      return (
        <div
          key={pathKey}
          className={`cd-w-stack cd-w-stack--${dir} cd-w-gap-${gap} cd-w-align-${align} cd-w-justify-${justify}`}
        >
          {(node.children ?? []).map((child, idx) =>
            renderTier1Node(child, ctx, `${pathKey}.${idx}`),
          )}
        </div>
      );
    }

    case "Grid": {
      const cols = node.columns ?? 2;
      const gap = node.gap ?? "sm";
      return (
        <div key={pathKey} className={`cd-w-grid cd-w-grid--${cols} cd-w-gap-${gap}`}>
          {(node.children ?? []).map((child, idx) =>
            renderTier1Node(child, ctx, `${pathKey}.${idx}`),
          )}
        </div>
      );
    }

    case "Card": {
      const surface = node.surface ?? "tint";
      const pad = node.padding ?? "md";
      return (
        <div
          key={pathKey}
          className={`cd-w-card cd-w-card--${surface} cd-w-card--pad-${pad}`}
        >
          {(node.children ?? []).map((child, idx) =>
            renderTier1Node(child, ctx, `${pathKey}.${idx}`),
          )}
        </div>
      );
    }

    case "Text": {
      const variant = node.variant ?? "body";
      const tone = node.tone ?? "default";
      const clampClass =
        node.clamp && node.clamp !== "none" ? `cd-w-clamp-${node.clamp}` : "";
      const styleColor = node.token ? { color: `var(${node.token})` } : undefined;
      return (
        <p
          key={pathKey}
          className={`cd-w-text cd-w-text--${variant} cd-w-tone-${tone} ${clampClass}`}
          style={styleColor}
        >
          {node.text ?? ""}
        </p>
      );
    }

    case "Badge": {
      const tone = node.tone ?? "neutral";
      const text = node.text ?? "";
      return (
        <span
          key={pathKey}
          className={`cd-badge cd-badge--${tone} cd-w-badge`}
          title={text}
        >
          {text}
        </span>
      );
    }

    case "Progress": {
      const queryId = node.queryId ?? "openWork";
      const { rows } = ctx.getRows(queryId);
      const count = rows.length;
      const denom = Math.max(count, 20);
      const pct = count === 0 ? 0 : Math.min(100, Math.round((count / denom) * 100));
      const ratio = pct / 100;
      const tone = node.tone ?? "accent";
      return (
        <div key={pathKey} className="cd-w-progress">
          <div className="cd-w-progress-head">
            <span className="cd-w-text cd-w-clamp-1">
              {node.label || queryLabel(queryId)}
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <span>{count} 项</span>
              <RollingPercent percent={pct} />
            </span>
          </div>
          <div
            className="cd-w-progress-track"
            role="progressbar"
            aria-label={node.label || queryLabel(queryId)}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
          >
            <div
              className={`cd-w-progress-fill cd-w-progress-fill--${tone}`}
              style={{ transform: `scaleX(${ratio})` }}
            />
          </div>
        </div>
      );
    }

    case "List": {
      const queryId = node.queryId ?? "openWork";
      const { rows, changedIds, subscriptionId, loading } = ctx.getRows(queryId);
      const actionChild =
        node.children?.length === 1 && node.children[0].type === "ActionButton"
          ? node.children[0]
          : null;

      if (loading) {
        return (
          <div
            key={pathKey}
            className="cd-widget-skeleton"
            aria-busy="true"
            aria-label="正在加载最新数据…"
          >
            <div className="cd-widget-skeleton-row" />
            <div className="cd-widget-skeleton-row" />
            <div className="cd-widget-skeleton-row" />
          </div>
        );
      }

      if (rows.length === 0) {
        return (
          <div key={pathKey} className="cd-w-empty">
            <span className="cd-w-empty-icon" aria-hidden="true">
              <WidgetLayoutIcon size={16} />
            </span>
            <p className="cd-w-text cd-w-text--subtitle">
              当前没有{queryLabel(queryId)}
            </p>
            <p className="cd-w-text cd-w-text--caption">
              在工作区新增或更新相关内容后，这里会自动同步显示。
            </p>
          </div>
        );
      }

      const btnVariant = actionChild?.variant ?? "primary";
      const btnClass =
        btnVariant === "danger"
          ? "cd-btn cd-btn--danger cd-btn--sm cd-w-action-btn"
          : btnVariant === "ghost"
            ? "cd-btn cd-btn--ghost cd-btn--sm cd-w-action-btn"
            : "cd-btn cd-btn--sm cd-w-action-btn cd-w-row-action-btn";

      return (
        <div key={pathKey} className="cd-w-list" role="list">
          {rows.slice(0, 20).map((row) => {
            const st = labelRowStatus(row.status, row.ref.kind);
            const isFlashing = changedIds.has(row.ref.id);
            const rowActionKey = `${subscriptionId}:${row.ref.id}`;
            const busy = ctx.pendingActionKey === rowActionKey;
            return (
              <div
                key={row.ref.id}
                role="listitem"
                className={`cd-w-list-row ${isFlashing ? "cd-w-list-row--flashing" : ""}`}
              >
                <span className="cd-w-list-title" title={row.title}>
                  {row.title}
                </span>
                <span className="cd-w-list-right">
                  <span className={`cd-badge cd-badge--${st.tone} cd-w-badge`} title={st.label}>
                    {st.label}
                  </span>
                  {actionChild && queryId === "openWork" && (
                    <button
                      type="button"
                      className={btnClass}
                      disabled={ctx.previewMode || !subscriptionId || busy}
                      title={ctx.previewMode ? "放置后可用" : "标记为已完成"}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        if (!ctx.previewMode && subscriptionId && ctx.onProposeAction) {
                          ctx.onProposeAction(subscriptionId, row, "complete");
                        }
                      }}
                    >
                      {busy ? "核对中…" : "标记完成"}
                    </button>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      );
    }

    case "EmptyState": {
      const actionChild =
        node.children?.length === 1 && node.children[0].type === "ActionButton"
          ? node.children[0]
          : null;
      return (
        <div key={pathKey} className="cd-w-empty">
          <span className="cd-w-empty-icon" aria-hidden="true">
            <WidgetLayoutIcon size={16} />
          </span>
          <p className="cd-w-text cd-w-text--subtitle">{node.text ?? ""}</p>
          {node.description && (
            <p className="cd-w-text cd-w-text--caption">{node.description}</p>
          )}
          {actionChild && (
            <button
              type="button"
              className="cd-btn cd-btn--ghost cd-btn--sm cd-w-action-btn"
              disabled={ctx.previewMode}
              title={ctx.previewMode ? "放置后可用" : undefined}
            >
              标记完成
            </button>
          )}
        </div>
      );
    }

    case "ActionButton": {
      // Standalone ActionButton (e.g. sibling of openWork List) triggers on first openWork item
      const { rows, subscriptionId } = ctx.getRows("openWork");
      const firstRow = rows[0];
      const variant = node.variant ?? "primary";
      const cls =
        variant === "danger"
          ? "cd-btn cd-btn--danger cd-btn--sm cd-w-action-btn"
          : variant === "ghost"
            ? "cd-btn cd-btn--ghost cd-btn--sm cd-w-action-btn"
            : variant === "secondary"
              ? "cd-btn cd-btn--secondary cd-btn--sm cd-w-action-btn"
              : "cd-btn cd-btn--primary cd-btn--sm cd-w-action-btn";
      return (
        <button
          key={pathKey}
          type="button"
          className={cls}
          disabled={ctx.previewMode || !subscriptionId || !firstRow}
          title={ctx.previewMode ? "放置后可用" : "标记首项为已完成"}
          onClick={(ev) => {
            ev.stopPropagation();
            if (!ctx.previewMode && subscriptionId && firstRow && ctx.onProposeAction) {
              ctx.onProposeAction(subscriptionId, firstRow, "complete");
            }
          }}
        >
          标记完成
        </button>
      );
    }
  }
}

/**
 * Strips a redundant leading title Text (or horizontal Stack containing only the same title Text
 * and status Badges) when the WidgetFrame header already renders that exact title.
 */
function stripDuplicateHeaderNode(root: WidgetNode, frameTitle: string): WidgetNode {
  if (
    (root.type !== "Stack" || root.direction === "horizontal") &&
    root.type !== "Card"
  ) {
    return root;
  }
  const children = root.children ?? [];
  if (children.length < 2) return root;
  const first = children[0];
  const isSameTitleText = first.type === "Text" && first.text === frameTitle;
  const isHeaderStack =
    first.type === "Stack" &&
    first.direction === "horizontal" &&
    (first.children ?? []).length > 0 &&
    (first.children ?? []).some((c) => c.type === "Text" && c.text === frameTitle) &&
    (first.children ?? []).every((c) => c.type === "Text" || c.type === "Badge");
  if (!isSameTitleText && !isHeaderStack) return root;
  return {
    ...root,
    children: children.slice(1),
  };
}

export function WidgetFrame({
  widgetId,
  widgetRev,
  bounds,
  rawTree,
  camera,
  selected,
  previewMode = false,
  offline = false,
  liveSnapshot,
  pendingActionKey = null,
  onSelect,
  onStartMove,
  onConfirmPlace,
  onDiscardPreview,
  onOpenHistory,
  onRefresh,
  onInspectInfo,
  onRemove,
  onProposeAction,
}: WidgetFrameProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const validated = useMemo(() => validateWidgetTree(rawTree), [rawTree]);
  const tree: WidgetTree | null = validated?.tree ?? null;
  const queries = validated?.queries ?? [];
  const title = tree ? extractWidgetTitle(tree) : "实时联动控件";

  const queryStates: QuerySubscriptionState[] = useMemo(() => {
    if (previewMode || !liveSnapshot) return [];
    return queries
      .map((q) => liveSnapshot.byKey.get(widgetQueryKey(widgetId, widgetRev, q)))
      .filter((s): s is QuerySubscriptionState => Boolean(s));
  }, [previewMode, liveSnapshot, queries, widgetId, widgetRev]);

  const anyRevoked = !previewMode && queryStates.some((s) => s.status === "revoked");
  const latestUpdateAt = queryStates.reduce(
    (max, s) => Math.max(max, s.justUpdatedAt),
    0,
  );
  const isJustUpdated =
    !previewMode && latestUpdateAt > 0 && nowTick - latestUpdateAt < 1600;

  useEffect(() => {
    if (!isJustUpdated) return;
    const remaining = Math.max(50, 1600 - (Date.now() - latestUpdateAt));
    const t = setTimeout(() => setNowTick(Date.now()), remaining);
    return () => clearTimeout(t);
  }, [isJustUpdated, latestUpdateAt]);

  const topLeft = worldToScreen(camera, { x: bounds.x, y: bounds.y });

  const renderCtx: RenderContext = {
    previewMode,
    pendingActionKey,
    onProposeAction,
    getRows(queryId) {
      if (previewMode) {
        return {
          rows: SAMPLE_WIDGET_ROWS[queryId] ?? [],
          changedIds: new Set<string>(),
          subscriptionId: "",
          loading: false,
        };
      }
      const st = liveSnapshot?.byKey.get(widgetQueryKey(widgetId, widgetRev, queryId));
      if (!st) {
        return {
          rows: [],
          changedIds: new Set<string>(),
          subscriptionId: "",
          loading: true,
        };
      }
      return {
        rows: st.rows,
        changedIds: st.changedRowIds,
        subscriptionId: st.subscriptionId,
        loading: st.status === "loading",
      };
    },
  };

  let statusDot = "cd-widget-status-dot--live";
  let statusBadge = "实时联动";
  let statusBadgeClass = "cd-badge cd-badge--ok";
  if (previewMode) {
    statusDot = "cd-widget-status-dot--preview";
    statusBadge = "样例预览";
    statusBadgeClass = "cd-badge cd-badge--warn";
  } else if (anyRevoked) {
    statusDot = "cd-widget-status-dot--revoked";
    statusBadge = "暂停访问";
    statusBadgeClass = "cd-badge cd-badge--error";
  } else if (offline) {
    statusDot = "cd-widget-status-dot--local";
    statusBadge = "本地数据";
    statusBadgeClass = "cd-badge cd-badge--neutral";
  } else if (isJustUpdated) {
    statusDot = "cd-widget-status-dot--live";
    statusBadge = "刚更新";
    statusBadgeClass = "cd-badge cd-badge--accent";
  }

  return (
    <div
      data-canvas-ui="true"
      ref={previewMode ? modalLayer : undefined}
      role={previewMode ? "dialog" : undefined}
      aria-label={previewMode ? "控件放置预览" : undefined}
      aria-modal={previewMode || undefined}
      onKeyDown={previewMode ? (event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onDiscardPreview?.();
        }
      } : undefined}
      data-widget-id={widgetId}
      data-widget-rev={widgetRev}
      className={`cd-widget-frame ${selected ? "cd-widget-frame--selected" : ""} ${previewMode ? "cd-widget-frame--preview" : ""}`}
      style={{
        left: topLeft.x,
        top: topLeft.y,
        width: Math.max(280, Math.min(640, bounds.w)),
        height: Math.max(160, Math.min(680, bounds.h)),
        transform: `scale(${camera.zoom})`,
      }}
      onPointerDown={(ev) => {
        if ((ev.target as HTMLElement).closest("button")) return;
        onSelect();
      }}
    >
      {/* Header (38px) */}
      <div
        className="cd-widget-header"
        onPointerDown={(ev) => {
          if ((ev.target as HTMLElement).closest("button")) return;
          onSelect();
          onStartMove?.(ev);
        }}
      >
        <div className="cd-widget-header-left">
          <span className={`cd-widget-status-dot ${statusDot}`} aria-hidden="true" />
          <span className="cd-widget-title" title={title}>
            {title}
          </span>
        </div>

        <div className="cd-widget-header-right">
          <span
            className={statusBadgeClass}
            style={{ height: 22, fontSize: 11.5 }}
            aria-live="polite"
          >
            {statusBadge}
          </span>

          {!previewMode && (
            <div className="cd-widget-header-actions">
              <button
                type="button"
                className="cd-widget-icon-btn"
                aria-label="历史版本与回滚"
                title="历史版本与回滚"
                onClick={() => onOpenHistory?.()}
              >
                <HistoryClockIcon size={14} />
              </button>
              <button
                type="button"
                className="cd-widget-icon-btn"
                aria-label="更多操作"
                title="更多操作"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
              >
                <MoreIcon size={14} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Overflow Menu */}
      {menuOpen && !previewMode && (
        <div ref={menuLayer} onKeyDown={dismissOnEscape(() => setMenuOpen(false))} className="cd-widget-menu" role="menu" aria-label="控件操作">
          <button
            type="button"
            role="menuitem"
            className="cd-widget-menu-item"
            onClick={() => {
              setMenuOpen(false);
              onRefresh?.();
            }}
          >
            刷新数据
          </button>
          <button
            type="button"
            role="menuitem"
            className="cd-widget-menu-item"
            onClick={() => {
              setMenuOpen(false);
              onInspectInfo?.();
            }}
          >
            查看控件信息
          </button>
          <button
            type="button"
            role="menuitem"
            className="cd-widget-menu-item cd-widget-menu-item--danger"
            onClick={() => {
              setMenuOpen(false);
              onRemove?.();
            }}
          >
            移出画布
          </button>
        </div>
      )}

      {/* Sample Preview Banner */}
      {previewMode && (
        <div className="cd-widget-preview-banner" role="status">
          当前展示样例数据，确认放置后将接入本地真实工作数据
        </div>
      )}

      {/* Widget Body */}
      <div className="cd-widget-body">
        {anyRevoked ? (
          <div className="cd-widget-revoked" role="alert">
            <span className="cd-widget-revoked-icon" aria-hidden="true">
              <LockShieldIcon size={16} />
            </span>
            <p className="cd-w-text cd-w-text--subtitle">
              暂无权限查看此数据，或关联对象已被移除。
            </p>
            {onRemove && (
              <button
                type="button"
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={onRemove}
              >
                移出画布
              </button>
            )}
          </div>
        ) : !tree ? (
          <div className="cd-widget-revoked" role="alert">
            <p className="cd-w-text cd-w-text--subtitle">控件结构校验未通过，无法渲染</p>
          </div>
        ) : (
          renderTier1Node(stripDuplicateHeaderNode(tree.root, title), renderCtx, "root")
        )}
      </div>

      {/* Preview Confirmation Footer */}
      {previewMode && (
        <div className="cd-widget-preview-footer">
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            onClick={onDiscardPreview}
          >
            丢弃
          </button>
          <button
            type="button"
            className="cd-btn cd-btn--primary cd-btn--sm"
            onClick={onConfirmPlace}
          >
            确认放置并连接数据
          </button>
        </div>
      )}
    </div>
  );
}
