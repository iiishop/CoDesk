import { formatBytes, formatProgressPercent } from "../state/formatters";
import { RollingPercent } from "./RollingPercent";

interface ProgressBarProps {
  label: string;
  receivedBytes: number;
  totalBytes: number;
}

export function ProgressBar({
  label,
  receivedBytes,
  totalBytes,
}: ProgressBarProps) {
  const percent = formatProgressPercent(receivedBytes, totalBytes);
  const determinate = totalBytes > 0 && percent !== null;

  return (
    <div className="cd-progress-block" aria-live="polite">
      <div
        className="cd-progress-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={determinate ? totalBytes : undefined}
        aria-valuenow={determinate ? Math.min(receivedBytes, totalBytes) : undefined}
      >
        {determinate ? (
          <div
            className="cd-progress-fill"
            style={{ transform: `scaleX(${percent / 100})` }}
          />
        ) : (
          <div className="cd-progress-fill cd-progress-fill--indeterminate" />
        )}
      </div>
      <div className="cd-progress-meta">
        <span className="cd-mono">
          {formatBytes(receivedBytes)}
          {determinate ? ` / ${formatBytes(totalBytes)}` : ""}
        </span>
        <RollingPercent percent={percent} />
      </div>
    </div>
  );
}
