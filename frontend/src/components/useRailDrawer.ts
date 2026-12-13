import { cycleTab } from "./cycleTab";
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
    const shell = panel.closest(".cd-shell");
    const background = Array.from(
      shell?.querySelectorAll<HTMLElement>(
        ":scope > .cd-sidebar, :scope > .cd-skip-link, .cd-main-column > header, .cd-dock-anchor",
      ) ?? [],
    ).filter((el) => !el.inert);
    background.forEach((el) => {
      el.inert = true;
    });
    panel.querySelector<HTMLInputElement>("input[type=search]")?.focus();
    const trap = (event: KeyboardEvent) => cycleTab(panel, event);
    panel.addEventListener("keydown", trap);
    return () => {
      panel.removeEventListener("keydown", trap);
      background.forEach((el) => {
        el.inert = false;
      });
    };
  }, [open]);
  return rail;
}
