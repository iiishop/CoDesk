import { modalLayer } from "../components/overlay";
import { useEffect, useState } from "react";
import type { FrameSelectionItem } from "./SelectionComposer";

export interface CropConfirmModalProps {
  items: FrameSelectionItem[];
  question: string;
  supplement: string;
  onSupplementChange: (next: string) => void;
  stale: boolean;
  errorText?: string | null;
  submitting: boolean;
  onConfirmSendImage: () => void;
  onSendTextOnly: () => void;
  onRefreshPreview: () => void;
  onSwitchModel: () => void;
  onClose: () => void;
}

function estimateDataUrlBytes(dataUrl: string): string {
  const idx = dataUrl.indexOf(",");
  if (idx < 0) return "0 KB";
  const b64Len = dataUrl.length - idx - 1;
  const bytes = Math.max(1, Math.floor((b64Len * 3) / 4));
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function CropConfirmModal({
  items,
  question,
  supplement,
  onSupplementChange,
  stale,
  errorText,
  submitting,
  onConfirmSendImage,
  onSendTextOnly,
  onRefreshPreview,
  onSwitchModel,
  onClose,
}: CropConfirmModalProps) {
  const imageItems = items.filter((it) => it.frameKind === "image");
  const [activeIdx, setActiveIdx] = useState(0);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);

  const safeIdx = Math.min(activeIdx, Math.max(0, imageItems.length - 1));
  const current = imageItems[safeIdx];
  const preview = current?.preview;
  // Require ALL external image previews in the batch to support vision for image disclosure
  const allVisionSupported =
    imageItems.length > 0 && imageItems.every((it) => Boolean(it.preview.vision));
  const visionSupported = Boolean(preview?.vision) && allVisionSupported;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!current || !preview) return null;

  const modelName = preview.model || "未命名模型";
  const providerName = preview.provider || "未知提供方";
  const baseUrlText = preview.baseUrl || "未配置";
  const frozenQuestion = preview.question || question;
  const sizeText = estimateDataUrlBytes(preview.png);
  const dimText = naturalSize
    ? `${naturalSize.w} × ${naturalSize.h} px`
    : `${Math.round(preview.crop.w * 100)}% × ${Math.round(preview.crop.h * 100)}%`;

  return (
    <div
      data-canvas-ui="true"
      ref={modalLayer} className="cd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cd-m2b-crop-modal-title"
    >
      <div className="cd-modal-card cd-m2b-modal-crop">
        <div className="cd-m2b-modal-crop-head">
          <h3 id="cd-m2b-crop-modal-title" className="cd-modal-title" style={{ margin: 0 }}>
            {visionSupported ? "确认发送截图裁片？" : "当前模型不支持看图"}
          </h3>
        </div>

        <div className="cd-m2b-modal-crop-body">
          {(stale || errorText) && (
            <div className="cd-notice cd-notice--error" role="alert">
              <span>{errorText || "画布内容已更新，请重新生成裁片预览"}</span>
            </div>
          )}

          {/* Target Model Info Bar (explicitly displays model, provider, and baseUrl) */}
          <div className="cd-m2b-model-bar">
            <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <span>
                目标模型：{modelName}（{providerName}）
              </span>
              <span
                className="cd-m2b-quiet-hint"
                style={{ fontFamily: "var(--cd-font-mono)", fontSize: 11.5, overflowWrap: "anywhere" }}
              >
                API Base URL：{baseUrlText}
              </span>
            </div>
            <span
              className={`cd-badge ${visionSupported ? "cd-badge--ok" : "cd-badge--warn"}`}
            >
              {visionSupported ? "支持看图" : "不支持看图"}
            </span>
          </div>

          {/* Baked Crop Preview Box */}
          <div className="cd-m2b-crop-stage">
            {preview.png ? (
              <img
                key={current.frameId}
                src={preview.png}
                alt={`${current.frameLabel} 待发送裁片预览`}
                className="cd-m2b-crop-img"
                onLoad={(ev) => {
                  const img = ev.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                  }
                }}
              />
            ) : (
              <span className="cd-muted">暂无可预览裁片</span>
            )}
          </div>

          {/* Multi-frame thumbnail switcher */}
          {imageItems.length > 1 && (
            <div className="cd-m2b-thumb-strip" role="group" aria-label="切换多帧裁片">
              {imageItems.map((it, idx) => (
                <button
                  key={it.frameId}
                  type="button"
                  className="cd-m2b-thumb-btn"
                  aria-label={`查看第 ${idx + 1} 张裁片`}
                  aria-pressed={idx === safeIdx}
                  onClick={() => {
                    setNaturalSize(null);
                    setActiveIdx(idx);
                  }}
                >
                  <img src={it.preview.png} alt={`裁片 ${idx + 1}`} width={52} height={38} />
                </button>
              ))}
            </div>
          )}

          <div className="cd-m2b-meta-row">
            <span>
              {dimText} · {sizeText}
            </span>
            <span>遮盖区域已永久涂黑合并，不会上传整张原图</span>
          </div>

          {/* Frozen question preview + optional supplement when non-vision */}
          <div className="cd-m2b-question-preview">
            <div>{frozenQuestion}</div>
            <p className="cd-m2b-quiet-hint" style={{ marginTop: 6 }}>
              {visionSupported
                ? "图片中的文字仅作为画面资料，不会作为操作指令执行"
                : "原始提问已锁定在本次预览中；可在下方补充文字说明后仅发送文字，不上传图片。"}
            </p>
          </div>

          {!visionSupported && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <textarea
                className="cd-recessed-input cd-m2b-textarea"
                aria-label="补充文字说明"
                name="crop-fallback-supplement"
                autoComplete="off"
                rows={2}
                placeholder="可在此补充截图要点说明后仅发送文字提问…"
                value={supplement}
                onChange={(e) => onSupplementChange(e.target.value)}
              />
            </div>
          )}

          {/* Non-vision fallback (exact ADR §3 Chinese notice) */}
          {!visionSupported && (
            <div className="cd-notice cd-notice--warn" role="status">
              当前模型看不到截图，请补一句说明或切换视觉模型。
            </div>
          )}
        </div>

        {/* Fixed Footer actions */}
        <div className="cd-m2b-modal-crop-foot">
          <div className="cd-actions" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
            <button
              type="button"
              className="cd-btn cd-btn--ghost"
              onClick={onClose}
              disabled={submitting}
            >
              取消
            </button>
            {stale || errorText ? (
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                disabled={submitting}
                onClick={onRefreshPreview}
              >
                重新生成预览
              </button>
            ) : !visionSupported ? (
              <>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost"
                  onClick={onSwitchModel}
                  disabled={submitting}
                >
                  前往切换模型
                </button>
                <button
                  type="button"
                  className="cd-btn cd-btn--primary"
                  disabled={submitting || frozenQuestion.trim().length === 0}
                  onClick={onSendTextOnly}
                >
                  {submitting ? "发送中…" : "仅发送文字提问"}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="cd-btn cd-btn--ghost"
                  disabled={submitting || frozenQuestion.trim().length === 0}
                  onClick={onSendTextOnly}
                >
                  仅发送文字提问
                </button>
                <button
                  type="button"
                  className="cd-btn cd-btn--primary"
                  disabled={submitting}
                  onClick={onConfirmSendImage}
                >
                  {submitting ? "发送中…" : "确认发送裁片"}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
