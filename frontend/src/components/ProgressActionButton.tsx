import { formatProgressPercent } from "../state/formatters";
import { CheckStrokeIcon, CloseIcon, DownloadIcon } from "./Icons";

interface ProgressActionButtonProps {
  idleLabel: string;
  activeLabel: string;
  doneLabel?: string;
  cancelLabel: string;
  state: "idle" | "active" | "done";
  disabled?: boolean;
  receivedBytes?: number;
  totalBytes?: number;
  onStart: () => void;
  onCancel?: () => void;
}

export function ProgressActionButton({
  idleLabel,
  activeLabel,
  doneLabel,
  cancelLabel,
  state,
  disabled = false,
  receivedBytes = 0,
  totalBytes = 0,
  onStart,
  onCancel,
}: ProgressActionButtonProps) {
  const percent = formatProgressPercent(receivedBytes, totalBytes);
  const progressRatio = percent !== null ? percent / 100 : 0.25;

  if (state === "active") {
    return (
      <span className="cd-progress-btn-group">
        <span className="cd-progress-btn" aria-live="polite">
          <span
            className="cd-progress-btn-fill"
            aria-hidden="true"
            style={{ transform: `scaleX(${progressRatio})` }}
          />
          <span className="cd-progress-btn-label">
            <DownloadIcon size={14} />
            <span className="cd-btn-text-morph">
              {activeLabel}
              {percent !== null ? ` ${percent}%` : ""}
            </span>
          </span>
        </span>
        {onCancel && (
          <button
            type="button"
            className="cd-progress-btn-cancel"
            aria-label={cancelLabel}
            title={cancelLabel}
            onClick={onCancel}
          >
            <CloseIcon size={13} />
          </button>
        )}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={`cd-btn cd-btn--has-icon ${
        state === "done" ? "cd-btn--done" : "cd-btn--primary"
      }`}
      disabled={disabled}
      onClick={onStart}
    >
      {state === "done" ? (
        <CheckStrokeIcon size={14} />
      ) : (
        <DownloadIcon size={14} />
      )}
      <span key={state} className="cd-btn-text-morph">
        {state === "done" && doneLabel ? doneLabel : idleLabel}
      </span>
    </button>
  );
}
