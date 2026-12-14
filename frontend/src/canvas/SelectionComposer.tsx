import { useState, type KeyboardEvent } from "react";
import { CloseIcon, ImageIcon, LassoSparkleIcon } from "../components/Icons";
import { ThinkingPixelPill } from "../components/ThinkingPixelPill";
import type { Hit, Preview } from "../services/canvasClient";

export interface FrameSelectionItem {
  frameId: string;
  frameKind: "frame" | "image" | "drawing" | "blank";
  frameLabel: string;
  sourceKind?: string;
  preview: Preview;
  selectedKeys: string[];
}

export interface SelectionComposerProps {
  items: FrameSelectionItem[];
  anchorScreen: { left: number; top: number; placeAbove: boolean };
  question: string;
  onQuestionChange: (next: string) => void;
  includeMargin: boolean;
  onToggleMargin: () => void;
  includeOverview: boolean;
  onToggleOverview: () => void;
  onToggleCandidate: (frameId: string, elementKey: string) => void;
  onRemoveFrame: (frameId: string) => void;
  onQuickIntent: (intentText: string, asWidget?: boolean) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onAbort?: () => void;
  onOpenSettings: () => void;
  submitting: boolean;
  offline: boolean;
  errorText?: string | null;
}

function roleLabel(role: string, entityKind?: string): string {
  switch (role) {
    case "title":
      return "标题";
    case "heading":
      return "小节";
    case "commitment":
      return "双向承诺";
    case "goal":
      return "目标";
    case "acceptance":
      return "验收要点";
    case "status":
      return "状态";
    case "badge":
      return "标签";
    case "paragraph":
      return "文档段落";
    default:
      if (entityKind === "commitment") return "双向承诺";
      if (entityKind === "work_item") return "工作事项";
      if (entityKind === "document") return "本地文档";
      if (entityKind === "entity") return "组织档案";
      return "内容条目";
  }
}

export function SelectionComposer({
  items,
  anchorScreen,
  question,
  onQuestionChange,
  includeMargin,
  onToggleMargin,
  includeOverview,
  onToggleOverview,
  onToggleCandidate,
  onRemoveFrame,
  onQuickIntent,
  onSubmit,
  onCancel,
  onAbort,
  onOpenSettings,
  submitting,
  offline,
  errorText,
}: SelectionComposerProps) {
  const [approval,setApproval]=useState<{items:FrameSelectionItem[];question:string}>()
  const approved=approval?.items===items && approval.question===question
  const [expandedSingle, setExpandedSingle] = useState(false);

  const hasExternalImage = items.some((it) => it.frameKind === "image");
  const isCrossFrame = items.length > 1;
  const single = items.length === 1 ? items[0] : null;
  const singleCandidates: Hit[] = single?.preview.candidates ?? [];
  const isSingleExactInternal =
    Boolean(single && single.frameKind === "frame" && singleCandidates.length === 1);
  const isSingleAmbiguous =
    Boolean(single && single.frameKind === "frame" && singleCandidates.length > 1);
  const isSingleExternal = Boolean(single && single.frameKind === "image");
  const isSingleDrawing = Boolean(single && single.frameKind === "drawing");
  const isSingleBlank = Boolean(single && single.frameKind === "blank");
  const singleDrawingParts = single?.preview.drawing ?? [];

  const firstState = items[0]?.preview.state ?? "ready";
  const isNeedsRuntime = !offline && firstState === "needs_runtime";
  const isNeedsModel = !offline && firstState === "needs_model";
  const isDegraded = offline || isNeedsRuntime || isNeedsModel;

  const missingSelection = items.some(
    (it) =>
      it.frameKind === "frame" &&
      (it.preview.candidates?.length ?? 0) > 0 &&
      it.selectedKeys.length === 0,
  );

  const canSubmit =
    !submitting &&
    !isDegraded &&
    items.length > 0 &&
    !missingSelection &&
    question.trim().length > 0;

  const drawingKindLabel = (kind: string) => {
    switch (kind) {
      case "shape":
        return "图形";
      case "edge":
        return "连线";
      case "note":
        return "便签";
      case "text":
        return "文字";
      case "pen":
      case "highlighter":
        return "笔迹";
      default:
        return "元素";
    }
  };

  let summaryTitle = "已选中画布内容";
  if (isCrossFrame) {
    const hasDrawingInCross = items.some((it) => it.frameKind === "drawing");
    summaryTitle = hasDrawingInCross
      ? `已选中 ${items.length} 处跨对象内容`
      : `已选中 ${items.length} 处跨帧内容`;
  } else if (isSingleExternal) {
    summaryTitle = "已圈选外部截图局部";
  } else if (isSingleDrawing) {
    summaryTitle =
      singleDrawingParts.length === 1
        ? `已选中 1 个${drawingKindLabel(singleDrawingParts[0].kind)}`
        : `已圈选 ${singleDrawingParts.length} 个画布元素`;
  } else if (isSingleBlank) {
    summaryTitle = "在画布空白处向 Agent 提问";
  } else if (isSingleExactInternal && singleCandidates[0]) {
    summaryTitle = `已选中 1 条${roleLabel(singleCandidates[0].role, singleCandidates[0].entityRef.kind)}`;
  } else if (isSingleAmbiguous) {
    summaryTitle = `圈选命中 ${singleCandidates.length} 处内容`;
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canSubmit) {if(hasExternalImage) onSubmit(); else setApproval({items,question});}
    }
  };

  return (
    <div
      data-canvas-ui="true"
      className={`cd-m2b-composer ${anchorScreen.placeAbove ? "cd-m2b-composer--above" : ""}`}
      role="region"
      aria-label="圈选提问"
      style={{ left: anchorScreen.left, top: anchorScreen.top }}
    >
      {/* 1. Context Summary Header */}
      <div className="cd-m2b-composer-head">
        <div className="cd-m2b-composer-title-wrap">
          {isSingleExternal ? (
            <ImageIcon size={14} style={{ flexShrink: 0 }} />
          ) : (
            <LassoSparkleIcon size={14} style={{ flexShrink: 0 }} />
          )}
          <span className="cd-m2b-composer-title" title={summaryTitle}>
            {summaryTitle}
          </span>
        </div>
        <button
          type="button"
          className="cd-m2b-icon-close"
          aria-label="取消圈选"
          title="取消圈选 (Esc)"
          onClick={onCancel}
        >
          <CloseIcon size={13} />
        </button>
      </div>

      {/* 2. Hit Scope Preview (4 modes) */}
      {isSingleExactInternal && singleCandidates[0] && (
        <div className="cd-m2b-preview-box">
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="cd-badge cd-badge--accent">
              {roleLabel(singleCandidates[0].role, singleCandidates[0].entityRef.kind)}
            </span>
          </div>
          <p
            className={`cd-m2b-excerpt ${expandedSingle ? "cd-m2b-excerpt--expanded" : ""}`}
          >
            {singleCandidates[0].excerpt}
          </p>
          {singleCandidates[0].excerpt.length > 64 && (
            <button
              type="button"
              className="cd-m2b-link-btn"
              onClick={() => setExpandedSingle((v) => !v)}
            >
              {expandedSingle ? "收起全文" : "展开全文"}
            </button>
          )}
          <p className="cd-m2b-quiet-hint">
            仅发送此条目的文字与关联信息，不上传截图
          </p>
        </div>
      )}

      {isSingleAmbiguous && single && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <p className="cd-m2b-quiet-hint" style={{ color: "var(--cd-text-secondary)", fontSize: 12 }}>
            圈选范围包含多处内容，请勾选要提问的对象
          </p>
          <div className="cd-m2b-candidate-list" role="group" aria-label="多义候选内容">
            {singleCandidates.map((cand) => {
              const checked = single.selectedKeys.includes(cand.elementKey);
              return (
                <label
                  key={cand.elementKey}
                  className={`cd-m2b-candidate-row ${checked ? "cd-m2b-candidate-row--selected" : ""}`}
                >
                  <input
                    type="checkbox"
                    className="cd-m2b-candidate-check"
                    checked={checked}
                    disabled={submitting}
                    onChange={() => onToggleCandidate(single.frameId, cand.elementKey)}
                  />
                  <span className="cd-m2b-candidate-text" title={cand.excerpt}>
                    {cand.excerpt}
                  </span>
                  <span className="cd-badge cd-badge--neutral">
                    {roleLabel(cand.role, cand.entityRef.kind)}
                  </span>
                </label>
              );
            })}
          </div>
          {missingSelection && (
            <p
              className="cd-m2b-quiet-hint"
              role="alert"
              style={{ color: "var(--cd-error-text)" }}
            >
              请至少勾选 1 项内容
            </p>
          )}
        </div>
      )}

      {isCrossFrame && (
        <div className="cd-m2b-candidate-list" role="list" aria-label="跨帧命中清单">
          {items.map((it, idx) => {
            const cands = it.preview.candidates ?? [];
            const isAmbiguousFrame = it.frameKind === "frame" && cands.length > 1;
            const frameMissingPick = isAmbiguousFrame && it.selectedKeys.length === 0;
            return (
              <div
                key={it.frameId}
                role="listitem"
                style={{ display: "flex", flexDirection: "column", gap: 4 }}
              >
                <div className="cd-m2b-cross-row">
                  <span className="cd-m2b-seq-pill">{idx + 1}</span>
                  {it.frameKind === "image" ? (
                    <>
                      {it.preview.png && (
                        <img
                          src={it.preview.png}
                          alt={`${it.frameLabel} 裁片预览`}
                          width={48}
                          height={36}
                          className="cd-m2b-crop-thumb cd-m2b-crop-thumb--sm"
                        />
                      )}
                      <span className="cd-m2b-candidate-text" title={it.frameLabel}>
                        {it.frameLabel}
                      </span>
                      <span className="cd-badge cd-badge--warn">外部截图（待确认外发）</span>
                    </>
                  ) : it.frameKind === "drawing" ? (
                    <>
                      <span className="cd-m2b-candidate-text" title={it.frameLabel}>
                        {it.frameLabel}
                      </span>
                      <span className="cd-badge cd-badge--neutral">
                        自绘元素（{it.preview.drawing?.length ?? 0} 项）
                      </span>
                    </>
                  ) : (
                    <>
                      <span
                        className="cd-m2b-candidate-text"
                        title={cands[0]?.excerpt || it.frameLabel}
                      >
                        {it.frameLabel}
                      </span>
                      <span className="cd-badge cd-badge--neutral">
                        {isAmbiguousFrame
                          ? `页面帧 · 已选 ${it.selectedKeys.length}/${cands.length}`
                          : `页面帧 · ${cands.length} 项`}
                      </span>
                    </>
                  )}
                  <button
                    type="button"
                    className="cd-m2b-icon-close"
                    style={{ width: 22, height: 22 }}
                    aria-label="移出本次提问范围"
                    title="移出本次提问范围"
                    disabled={submitting}
                    onClick={() => onRemoveFrame(it.frameId)}
                  >
                    <CloseIcon size={11} />
                  </button>
                </div>

                {isAmbiguousFrame && (
                  <div
                    role="group"
                    aria-label={`${it.frameLabel} 多义候选`}
                    style={{ display: "flex", flexDirection: "column", gap: 4, paddingLeft: 26 }}
                  >
                    {cands.map((cand) => {
                      const checked = it.selectedKeys.includes(cand.elementKey);
                      return (
                        <label
                          key={cand.elementKey}
                          className={`cd-m2b-candidate-row ${checked ? "cd-m2b-candidate-row--selected" : ""}`}
                        >
                          <input
                            type="checkbox"
                            className="cd-m2b-candidate-check"
                            checked={checked}
                            disabled={submitting}
                            onChange={() => onToggleCandidate(it.frameId, cand.elementKey)}
                          />
                          <span className="cd-m2b-candidate-text" title={cand.excerpt}>
                            {cand.excerpt}
                          </span>
                          <span className="cd-badge cd-badge--neutral">
                            {roleLabel(cand.role, cand.entityRef.kind)}
                          </span>
                        </label>
                      );
                    })}
                    {frameMissingPick && (
                      <p
                        className="cd-m2b-quiet-hint"
                        role="alert"
                        style={{ color: "var(--cd-error-text)" }}
                      >
                        请至少勾选 1 项内容
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {isSingleExternal && single && (
        <div className="cd-m2b-preview-box">
          <div className="cd-m2b-crop-row">
            {single.preview.png && (
              <img
                src={single.preview.png}
                alt="截图裁片缩略图"
                width={64}
                height={48}
                className="cd-m2b-crop-thumb"
              />
            )}
            <p className="cd-m2b-excerpt" style={{ WebkitLineClamp: 3 }}>
              已截取圈选局部，遮盖区域将自动烘焙保护
            </p>
          </div>
          <div className="cd-m2b-chip-row">
            <button
              type="button"
              className="cd-m2b-chip"
              aria-pressed={includeMargin}
              disabled={submitting}
              onClick={onToggleMargin}
            >
              附带周边留白
            </button>
            <button
              type="button"
              className="cd-m2b-chip"
              aria-pressed={includeOverview}
              disabled={submitting}
              onClick={onToggleOverview}
            >
              附带低清全景
            </button>
          </div>
        </div>
      )}

      {isSingleDrawing && single && (
        <div className="cd-m2b-preview-box">
          <div className="cd-m2b-chip-row">
            {Object.entries(
              singleDrawingParts.reduce<Record<string, number>>((acc, p) => {
                const label = drawingKindLabel(p.kind);
                acc[label] = (acc[label] ?? 0) + 1;
                return acc;
              }, {}),
            ).map(([label, count]) => (
              <span key={label} className="cd-badge cd-badge--neutral cd-tabular">
                {label} {count}
              </span>
            ))}
          </div>
          {singleDrawingParts.some((p) => p.label?.trim()) && (
            <p className="cd-m2b-excerpt">
              {singleDrawingParts
                .map((p) => p.label?.trim())
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
          <p className="cd-m2b-quiet-hint">
            将发送所选元素的文字、连线关系与相对位置，不上传截图
          </p>
        </div>
      )}

      {isSingleBlank && single && (
        <div
          className="cd-m2b-preview-box"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            padding: "8px 10px",
          }}
        >
          <span className="cd-badge cd-badge--accent" style={{ flexShrink: 0 }}>
            全库检索
          </span>
          <span
            className="cd-m2b-quiet-hint"
            style={{ color: "var(--cd-text-secondary)", lineHeight: 1.35 }}
          >
            可结合工作空间资料，在此处生成流程图、要点便签或实时联动控件
          </span>
        </div>
      )}

      {/* Degradation Notice (offline / no Node / no model) */}
      {offline && (
        <div className="cd-notice cd-notice--warn cd-m2b-degrade-notice" role="status">
          <span>
            当前处于离线状态，已有标注与联动控件仍可正常查看；联网后可再次提问。
          </span>
        </div>
      )}
      {isNeedsRuntime && (
        <div className="cd-notice cd-notice--warn cd-m2b-degrade-notice" role="status">
          <span>
            Agent 运行环境尚未就绪，当前可预览圈选内容；安装后即可向 Agent 提问。
          </span>
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            style={{ flexShrink: 0 }}
            onClick={onOpenSettings}
          >
            前往设置
          </button>
        </div>
      )}
      {isNeedsModel && (
        <div className="cd-notice cd-notice--warn cd-m2b-degrade-notice" role="status">
          <span>尚未配置对话模型，当前仅支持本地预览圈选范围。</span>
          <button
            type="button"
            className="cd-btn cd-btn--ghost cd-btn--sm"
            style={{ flexShrink: 0 }}
            onClick={onOpenSettings}
          >
            配置模型
          </button>
        </div>
      )}

      {errorText && (
        <div className="cd-notice cd-notice--error cd-m2b-degrade-notice" role="alert">
          <span>{errorText}</span>
        </div>
      )}

      {/* 3. Question Input or Thinking State */}
      {submitting ? (
        <ThinkingPixelPill label="正在分析圈选内容…" onAbort={onAbort} />
      ) : (
        <>
          <textarea
            className="cd-recessed-input cd-m2b-textarea"
            aria-label="向 Agent 提问"
            name="canvas-selection-question"
            autoComplete="off"
            placeholder={
              isSingleBlank
                ? "描述想画的流程、要整理的主题，或要生成的联动控件…"
                : isSingleDrawing
                  ? "让 Agent 补充连线、整理便签，或基于所选图形生成联动控件…"
                  : "问问这部分内容，或让 Agent 标出风险与要点…"
            }
            value={question}
            onChange={(e) => onQuestionChange(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <div className="cd-m2b-chip-row">
            {isSingleBlank ? (
              <>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("请按工作空间资料画一张清晰流程图")}
                >
                  按资料画流程图
                </button>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("请整理当前项目风险并生成要点便签")}
                >
                  整理项目风险便签
                </button>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("根据工作空间资料生成一张实时联动控件", true)}
                >
                  生成联动控件
                </button>
              </>
            ) : isSingleDrawing ? (
              <>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("请补全所选图形的流程步骤与连线")}
                >
                  补全流程与连线
                </button>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("请标出所选流程中的风险或遗漏环节")}
                >
                  标出风险或遗漏
                </button>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("基于所选图形生成一张实时联动控件", true)}
                >
                  生成联动控件
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("请标出这段内容中的风险或阻塞点")}
                >
                  标出风险或阻塞
                </button>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("请将这部分重点整理为清晰便签")}
                >
                  整理要点便签
                </button>
                <button
                  type="button"
                  className="cd-m2b-chip"
                  onClick={() => onQuickIntent("根据这部分内容生成一张实时联动控件", true)}
                >
                  生成联动控件
                </button>
              </>
            )}
          </div>
          {approved && <p role="status">发送给 {items[0]?.preview.model || "已配置的模型"} · 仅上方选区及问题</p>}
          <div className="cd-m2b-composer-footer">
            <button
              type="button"
              className="cd-btn cd-btn--primary cd-btn--sm"
              disabled={!canSubmit}
              onClick={()=>{
                if(!hasExternalImage && !approved){setApproval({items,question});return}
                setApproval(undefined)
                onSubmit()
              }}
            >
              {hasExternalImage ? "预览并确认外发" : approved ? "确认发送选区与问题" : "发送提问"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
