import { openLayer } from "./overlay";
import {
  useCallback,
  useState,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";

export function useDrawerTrigger() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerButton = useRef<HTMLButtonElement>(null);
  const restoreTrigger = useRef(false);
  const dismissDrawer = useCallback(() => {
    restoreTrigger.current = true;
    setDrawerOpen(false);
  }, []);
  useLayoutEffect(() => {
    if (!drawerOpen && restoreTrigger.current) {
      restoreTrigger.current = false;
      drawerButton.current?.focus();
    }
  }, [drawerOpen]);
  return { drawerOpen, setDrawerOpen, drawerButton, dismissDrawer };
}

export function useRailDrawer(
  open: boolean,
  setOpen: (open: boolean) => void,
  trigger: RefObject<HTMLButtonElement | null>,
) {
  const rail = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    let narrow = window.innerWidth <= 1080;
    let last = document.activeElement;
    function remember(e: FocusEvent) {
      if (e.target instanceof HTMLElement && e.target !== document.body)
        last = e.target;
    }
    function resize() {
      const next = window.innerWidth <= 1080;
      if (next === narrow) return;
      narrow = next;
      if (next) {
        if (rail.current?.contains(last)) trigger.current?.focus();
      } else {
        setOpen(false);
        if (
          trigger.current?.parentElement?.contains(last) ||
          rail.current?.contains(last)
        ) {
          rail.current
            ?.querySelector<HTMLInputElement>("input[type=search]")
            ?.focus();
        }
      }
    }
    document.addEventListener("focusin", remember);
    window.addEventListener("resize", resize);
    return () => {
      document.removeEventListener("focusin", remember);
      window.removeEventListener("resize", resize);
    };
  }, [setOpen, trigger]);

  useLayoutEffect(() => {
    const panel = rail.current;
    if (!open || !panel) return;
    const veil = panel.parentElement?.querySelector<HTMLElement>(
      ":scope > .cd-rail-veil, :scope > .cd-wi-mobile-drawer-backdrop",
    );
    const close = openLayer(panel, veil ?? undefined);
    panel.querySelector<HTMLInputElement>("input[type=search]")?.focus();
    return close;
  }, [open]);
  return rail;
}
