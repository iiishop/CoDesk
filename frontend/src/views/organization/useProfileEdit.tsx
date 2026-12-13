import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { NavigationGuard } from "../../state/router";
import type { Mode, EditSession } from "./ProfileEditor";

export function useProfileEdit(guard?: NavigationGuard) {
  const [mode, setMode] = useState<Mode>();
  const [pending, setPending] = useState<() => void>();
  const [generation, setGeneration] = useState(0);
  const session = useRef<EditSession>({ dirty: false, saving: false });
  const close = useCallback(() => {
    session.current = { dirty: false, saving: false };
    setMode(undefined);
    setGeneration((n) => n + 1);
  }, []);
  const leave = useCallback(
    (action: () => void) => {
      if (session.current.saving) return;
      const proceed = () => {
        close();
        action();
      };
      if (session.current.dirty) setPending(() => proceed);
      else proceed();
    },
    [close],
  );
  useEffect(() => {
    if (!guard || !mode) return;
    guard.current = leave;
    return () => {
      guard.current = null;
    };
  }, [mode, guard, leave]);
  const restoreFocus = useRef<Mode | undefined>(undefined);
  const cancel = useCallback(() => {
    restoreFocus.current = mode;
    close();
  }, [mode, close]);
  useLayoutEffect(() => {
    const previous = restoreFocus.current;
    restoreFocus.current = undefined;
    if (!previous || mode) return;
    const selector =
      previous === "new"
        ? window.innerWidth <= 1080
          ? ".cd-mobile-rail-bar button"
          : ".cd-org-rail .pf-new"
        : '[data-edit="' + previous + '"]';
    document.querySelector<HTMLElement>(selector)?.focus();
  }, [mode]);
  const dialog = pending && (
    <div
      className="cd-modal-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-label="放弃未保存的修改？"
    >
      <div className="cd-modal-card">
        <h3 className="cd-island-title">放弃未保存的修改？</h3>
        <div className="cd-actions">
          <button
            autoFocus
            className="cd-btn cd-btn--primary"
            onClick={() => setPending(undefined)}
          >
            继续编辑
          </button>
          <button
            className="cd-btn cd-btn--danger"
            onClick={() => {
              setPending(undefined);
              pending();
            }}
          >
            放弃修改
          </button>
        </div>
      </div>
    </div>
  );
  return {
    mode,
    generation,
    setMode,
    session: session.current,
    leave,
    cancel,
    dialog,
    pending,
    setPending,
  };
}
