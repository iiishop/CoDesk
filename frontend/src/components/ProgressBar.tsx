import { formatBytes, formatProgressPercent } from "../state/formatters";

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
  const determinate = totalBytes > 0;

  return (
    <div className="cd-progress-wrap" aria-live="polite">
      {determinate ? (
        <progress aria-label={label} value={receivedBytes} max={totalBytes} />
      ) : (
        <progress aria-label={label} />
      )}
      <div className="cd-progress-meta">
        <span>
          {formatBytes(receivedBytes)}
          {determinate ? ` / ${formatBytes(totalBytes)}` : ""}
        </span>
        <span>{percent !== null ? `${percent}%` : "计算中…"}</span>
      </div>
    </div>
  );
}
