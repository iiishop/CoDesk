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

export const TOAST_DURATION_MS: Record<HealthTone, number> = {
  ok: 4000,
  neutral: 4000,
  warn: 7000,
  error: 7000,
};

interface ToastTimerEntry {
  handle?: number;
  startedAt: number;
  remainingMs: number;
}

export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
  const [hovered, setHovered] = useState(false);
  const timersRef = useRef<Map<string, ToastTimerEntry>>(new Map());
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const visible = toasts.slice(0, 3);
  const visibleIdsKey = visible.map((item) => item.id).join("\0");
  const effectiveHovered = hovered && visible.length > 0;

  useEffect(() => {
    if (visible.length === 0 && hovered) {
      setHovered(false);
    }
  }, [visible.length, hovered]);

  useEffect(() => {
    const timers = timersRef.current;
    const activeIds = new Set(visible.map((item) => item.id));

    timers.forEach((entry, key) => {
      if (!activeIds.has(key)) {
        if (entry.handle !== undefined) {
          window.clearTimeout(entry.handle);
        }
        timers.delete(key);
      }
    });

    if (effectiveHovered) {
      const now = Date.now();
      timers.forEach((entry) => {
        if (entry.handle !== undefined) {
          window.clearTimeout(entry.handle);
          entry.handle = undefined;
          entry.remainingMs = Math.max(0, entry.remainingMs - (now - entry.startedAt));
        }
      });
      return;
    }

    const now = Date.now();
    for (const toast of visible) {
      let entry = timers.get(toast.id);
      if (!entry) {
        entry = {
          startedAt: now,
          remainingMs: TOAST_DURATION_MS[toast.tone],
        };
        timers.set(toast.id, entry);
      }
      if (entry.handle === undefined) {
        entry.startedAt = now;
        const delay = Math.max(0, entry.remainingMs);
        entry.handle = window.setTimeout(() => {
          timers.delete(toast.id);
          onDismissRef.current(toast.id);
        }, delay);
      }
    }
  }, [visibleIdsKey, effectiveHovered]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((entry) => {
        if (entry.handle !== undefined) {
          window.clearTimeout(entry.handle);
        }
      });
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
