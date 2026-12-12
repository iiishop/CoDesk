import { useEffect, useRef, useState } from "react";
import type { HealthTone } from "../state/formatters";
import { CloseIcon } from "./Icons";

export interface ToastMessage {
  id: string;
  title: string;
  detail?: string;
  tone: HealthTone;
  persistent?: boolean;
  action?: {
    label: string;
    onClick: () => void;
  };
}

interface ToastStackProps {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}

const PIXEL_PATTERNS: Record<HealthTone, readonly number[]> = {
  ok: [
    0, 0, 0, 0, 1,
    0, 0, 0, 1, 0,
    1, 0, 1, 0, 0,
    0, 1, 0, 0, 0,
    0, 0, 0, 0, 0,
  ],
  warn: [
    0, 0, 1, 0, 0,
    0, 1, 1, 1, 0,
    1, 0, 1, 0, 1,
    0, 1, 1, 1, 0,
    0, 0, 1, 0, 0,
  ],
  error: [
    1, 0, 0, 0, 1,
    0, 1, 0, 1, 0,
    0, 0, 1, 0, 0,
    0, 1, 0, 1, 0,
    1, 0, 0, 0, 1,
  ],
  neutral: [
    0, 1, 1, 1, 0,
    1, 0, 0, 0, 1,
    1, 0, 1, 0, 1,
    1, 0, 0, 0, 1,
    0, 1, 1, 1, 0,
  ],
};

export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
  const [hovered, setHovered] = useState(false);
  const timersRef = useRef<Map<string, number>>(new Map());

  const visible = toasts.slice(0, 3);

  useEffect(() => {
    const timers = timersRef.current;
    if (hovered) {
      timers.forEach((id) => window.clearTimeout(id));
      timers.clear();
      return;
    }

    for (const toast of visible) {
      if (toast.persistent || toast.tone === "error") continue;
      if (!timers.has(toast.id)) {
        const handle = window.setTimeout(() => {
          timers.delete(toast.id);
          onDismiss(toast.id);
        }, 4500);
        timers.set(toast.id, handle);
      }
    }

    const activeIds = new Set(visible.map((item) => item.id));
    timers.forEach((handle, key) => {
      if (!activeIds.has(key)) {
        window.clearTimeout(handle);
        timers.delete(key);
      }
    });
  }, [visible, hovered, onDismiss]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((id) => window.clearTimeout(id));
      timers.clear();
    };
  }, []);

  if (visible.length === 0) return null;

  return (
    <div
      className="cd-toast-stack"
      aria-live="polite"
      aria-label="系统状态通知"
    >
      <div
        className="cd-toast-list"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        {visible.map((toast, index) => (
          <div
            key={toast.id}
            data-index={index}
            className="cd-toast-item"
            role={toast.tone === "error" ? "alert" : "status"}
          >
            <span
              className={`cd-pixel-grid cd-pixel-grid--${toast.tone}`}
              aria-hidden="true"
            >
              {PIXEL_PATTERNS[toast.tone].map((on, cellIndex) => (
                <span
                  key={cellIndex}
                  className={`cd-pixel-cell ${on ? "cd-pixel-cell--on" : ""}`}
                />
              ))}
            </span>
            <div className="cd-toast-body">
              <div className="cd-toast-title">{toast.title}</div>
              {toast.detail && (
                <div className="cd-toast-detail">{toast.detail}</div>
              )}
              {toast.action && (
                <button
                  type="button"
                  className="cd-toast-action"
                  onClick={() => {
                    toast.action?.onClick();
                    onDismiss(toast.id);
                  }}
                >
                  {toast.action.label}
                </button>
              )}
            </div>
            <button
              type="button"
              className="cd-toast-close"
              aria-label="关闭通知"
              onClick={() => onDismiss(toast.id)}
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
