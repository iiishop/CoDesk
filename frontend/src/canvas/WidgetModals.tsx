import { modalLayer, menuLayer, dismissOnEscape } from "../components/overlay";
import { useEffect, useState, type KeyboardEvent } from "react";
import { CloseIcon } from "../components/Icons";
import { ThinkingPixelPill } from "../components/ThinkingPixelPill";
import type { Difference, WidgetVersion } from "../services/canvasClient";
import {
  BUILTIN_WIDGET_PRESETS,
  extractWidgetTitle,
  labelRowStatus,
  queryLabel,
  validateWidgetTree,
  type WidgetPreset,
} from "./widgetTypes";

/* ===== 1. Widget Create Popover (z-index: 30) ===== */

export interface WidgetCreatePopoverProps {
  prompt: string;
  onPromptChange: (next: string) => void;
  generating: boolean;
  offlineOrUnavailable: boolean;
  errorText?: string | null;
  onGenerate: () => void;
  onSelectPreset: (preset: WidgetPreset) => void;
  onAbort?: () => void;
  onClose: () => void;
}

export function WidgetCreatePopover({
  prompt,
  onPromptChange,
  generating,
  offlineOrUnavailable,
  errorText,
  onGenerate,
  onSelectPreset,
  onAbort,
  onClose,
}: WidgetCreatePopoverProps) {
  const [approval,setApproval] = useState("");
  const ready = !!prompt.trim() && approval === prompt;
  function requestPreview() {
    if (ready) {
      setApproval("");
      onGenerate();
    } else setApproval(prompt);
  }
  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!generating && !offlineOrUnavailable && prompt.trim()) {
        setApproval(prompt);
      }
    }
  };

  return (
    <div
      data-canvas-ui="true"
      ref={menuLayer} onKeyDown={dismissOnEscape(onClose)}
      className="cd-m2b-widget-popover"
      role="region"
      aria-label="添加实时联动控件"
    >
      <div className="cd-m2b-composer-head">
        <span className="cd-m2b-composer-title">添加实时联动控件</span>
        <button
          type="button"
          className="cd-m2b-icon-close"
          aria-label="关闭添加控件"
          title="关闭 (Esc)"
          onClick={onClose}
        >
          <CloseIcon size={13} />
        </button>
      </div>

      {offlineOrUnavailable && (
        <div className="cd-notice cd-notice--warn cd-m2b-degrade-notice" role="status">
          当前无法在线生成新控件，可直接放置常用预设实时控件
        </div>
      )}

      {errorText && (
        <div className="cd-notice cd-notice--error cd-m2b-degrade-notice" role="alert">
          {errorText}
        </div>
      )}

      {/* Quick preset chips */}
      <div className="cd-m2b-chip-row">
        {BUILTIN_WIDGET_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="cd-m2b-chip"
            onClick={() => {
              if (offlineOrUnavailable) {
                onSelectPreset(preset);
              } else {
                setApproval("");
                onPromptChange(preset.prompt);
              }
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>

      {/* Offline built-in preset cards */}
      <div className="cd-m2b-preset-list">
        {BUILTIN_WIDGET_PRESETS.slice(0, 2).map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="cd-m2b-preset-btn"
            onClick={() => onSelectPreset(preset)}
          >
            <strong style={{ fontSize: 13 }}>{preset.label}（内置实时预设）</strong>
            <span className="cd-m2b-quiet-hint">{preset.description}</span>
          </button>
        ))}
      </div>

      {generating ? (
        <ThinkingPixelPill label="正在组装联动控件…" onAbort={onAbort} />
      ) : (
        <>
          <textarea
            className="cd-recessed-input cd-m2b-textarea"
            aria-label="描述要生成的实时联动控件"
            name="canvas-widget-prompt"
            autoComplete="off"
            placeholder="描述想实时跟踪的工作内容，如：未完成工作事项与到期承诺…"
            value={prompt}
            onChange={(e) => {setApproval("");onPromptChange(e.target.value);}}
            onKeyDown={handleKeyDown}
          />
          {ready && <div role="status">仅将上方描述发给已配置的模型。生成后需另行确认放置。</div>}
          <div className="cd-m2b-composer-footer">
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm"
              disabled={offlineOrUnavailable || !prompt.trim()}
              onClick={requestPreview}
            >
              {ready ? "确认发送控件描述" : "生成预览"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/* ===== 2. Detached ProposeAction Confirmation Modal (z-index: 180) ===== */

export interface ActionConfirmModalProps {
  difference: Difference;
  requestId: string;
  staleError: string | null;
  submitting: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onCloseAndRefresh: () => void;
}

export function ActionConfirmModal({
  difference,
  requestId,
  staleError,
  submitting,
  onConfirm,
  onCancel,
  onCloseAndRefresh,
}: ActionConfirmModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (staleError) onCloseAndRefresh();
        else onCancel();
      }
    };
    window.addEventListener("keydown", onKey as unknown as EventListener);
    return () =>
      window.removeEventListener("keydown", onKey as unknown as EventListener);
  }, [staleError, onCancel, onCloseAndRefresh]);

  const beforeStatus = labelRowStatus(difference.before.status, difference.before.ref.kind);
  const afterStatus = labelRowStatus(difference.after, difference.before.ref.kind);

  return (
    <div
      data-canvas-ui="true"
      ref={modalLayer} className="cd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cd-m2b-action-modal-title"
    >
      <div className="cd-modal-card cd-m2b-modal-action">
        <h3 id="cd-m2b-action-modal-title" className="cd-modal-title" style={{ margin: 0 }}>
          将工作事项标记为已完成？
        </h3>

        {staleError && (
          <div className="cd-notice cd-notice--error" role="alert">
            该内容刚刚已被修改，本次变更已取消，请查看最新状态后再操作。
          </div>
        )}

        {/* Authoritative Real Object Card from Go */}
        <div className="cd-m2b-object-card">
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="cd-badge cd-badge--accent">工作事项</span>
            <span className="cd-m2b-quiet-hint">
              版本 v{difference.before.ref.revision}
            </span>
          </div>
          <p className="cd-m2b-object-title">{difference.before.title}</p>
        </div>

        {/* Before -> After Diff Block */}
        <div className="cd-m2b-diff-card">
          <span className="cd-m2b-diff-label">状态变更</span>
          <span className="cd-m2b-diff-values">
            <span className="cd-badge cd-badge--neutral">{beforeStatus.label}</span>
            <span aria-hidden="true" style={{ color: "var(--cd-text-muted)" }}>
              →
            </span>
            <span className={`cd-badge cd-badge--${afterStatus.tone}`}>
              {afterStatus.label}
            </span>
          </span>
        </div>

        {/* Collapsible Technical Details (internal identifiers tucked away here) */}
        <details className="cd-m2b-tech-details">
          <summary>查看技术明细</summary>
          <dl>
            <div>目标标识：{difference.before.ref.kind}/{difference.before.ref.id}</div>
            <div>预期版本：v{difference.before.ref.revision}</div>
            <div>操作票据：{difference.ticket}</div>
            <div>请求标识：{requestId}</div>
          </dl>
        </details>

        <div className="cd-actions" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
          {staleError ? (
            <button
              type="button"
              className="cd-btn cd-btn--primary"
              onClick={onCloseAndRefresh}
            >
              关闭并刷新控件
            </button>
          ) : (
            <>
              <button
                type="button"
                className="cd-btn cd-btn--ghost"
                disabled={submitting}
                onClick={onCancel}
              >
                取消
              </button>
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                disabled={submitting}
                onClick={onConfirm}
              >
                {submitting ? "提交中…" : "确认标记完成"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ===== 3. Widget Revision History & Rollback Modal (z-index: 180) ===== */

export interface WidgetHistoryModalProps {
  currentRev: number;
  versions: WidgetVersion[];
  restoring: boolean;
  onRestore: (restoreRev: number) => void;
  onClose: () => void;
}

export function WidgetHistoryModal({
  currentRev,
  versions,
  restoring,
  onRestore,
  onClose,
}: WidgetHistoryModalProps) {
  const [selectedRev, setSelectedRev] = useState<number>(currentRev);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey as unknown as EventListener);
    return () =>
      window.removeEventListener("keydown", onKey as unknown as EventListener);
  }, [onClose]);

  return (
    <div
      data-canvas-ui="true"
      ref={modalLayer} className="cd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cd-m2b-history-modal-title"
    >
      <div className="cd-modal-card cd-m2b-modal-history">
        <h3 id="cd-m2b-history-modal-title" className="cd-modal-title" style={{ margin: 0 }}>
          控件修订历史与回滚
        </h3>

        <div className="cd-m2b-history-list" role="listbox" aria-label="控件历史版本">
          {versions.map((v) => {
            const parsed = validateWidgetTree(v.tree);
            const title = parsed ? extractWidgetTitle(parsed.tree) : "实时联动控件";
            const isCurrent = v.widgetRev === currentRev;
            return (
              <button
                key={v.widgetRev}
                type="button"
                className="cd-m2b-history-item"
                aria-pressed={selectedRev === v.widgetRev}
                onClick={() => setSelectedRev(v.widgetRev)}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                  <strong style={{ fontSize: 13 }}>
                    修订 v{v.widgetRev} · {title}
                  </strong>
                  <span className="cd-m2b-quiet-hint">
                    追踪内容：
                    {parsed && parsed.queries.length > 0
                      ? parsed.queries.map(queryLabel).join("、")
                      : "无"}
                  </span>
                </div>
                {isCurrent && <span className="cd-badge cd-badge--ok">当前使用</span>}
              </button>
            );
          })}
        </div>

        <p className="cd-m2b-quiet-hint">
          回滚仅切换控件样式与查询范围，不会覆盖业务数据或恢复已撤回的权限。
        </p>

        <div className="cd-actions" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
          <button
            type="button"
            className="cd-btn cd-btn--ghost"
            disabled={restoring}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="cd-btn cd-btn--primary"
            disabled={restoring || selectedRev === currentRev}
            onClick={() => onRestore(selectedRev)}
          >
            {restoring ? "恢复中…" : "恢复所选版本"}
          </button>
        </div>
      </div>
    </div>
  );
}
