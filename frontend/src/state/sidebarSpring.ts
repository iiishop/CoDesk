import { useEffect, useRef, useState, type RefObject } from "react";

export const SIDEBAR_EXPANDED_WIDTH = 240;
export const SIDEBAR_COLLAPSED_WIDTH = 64;
export const SIDEBAR_COLLAPSED_STORAGE_KEY = "codesk.sidebar.collapsed";

export interface SpringConfig {
  readonly stiffness: number;
  readonly damping: number;
  readonly mass: number;
}

export const SIDEBAR_SPRING_CONFIG: SpringConfig = {
  stiffness: 420,
  damping: 36,
  mass: 1,
} as const;

export interface SpringState {
  position: number;
  velocity: number;
}

const MAX_FRAME_DT = 0.05;
const SUBSTEP_DT = 1 / 240;
const REST_DISPLACEMENT = 0.08;
const REST_VELOCITY = 0.4;

export function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSidebarCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSED_STORAGE_KEY,
      collapsed ? "1" : "0",
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/**
 * Advances a damped harmonic oscillator (stiffness=420, damping=36, mass=1)
 * using fixed sub-steps for unconditional stability and smooth interruption.
 */
export function stepSpring(
  state: SpringState,
  target: number,
  dtSeconds: number,
  config: SpringConfig = SIDEBAR_SPRING_CONFIG,
): SpringState & { settled: boolean } {
  const clampedDt = Math.max(0, Math.min(dtSeconds, MAX_FRAME_DT));
  let { position, velocity } = state;
  let remaining = clampedDt;

  while (remaining > 0) {
    const h = Math.min(SUBSTEP_DT, remaining);
    const force =
      -config.stiffness * (position - target) - config.damping * velocity;
    const accel = force / config.mass;
    velocity += accel * h;
    position += velocity * h;
    remaining -= h;
  }

  const settled =
    Math.abs(target - position) <= REST_DISPLACEMENT &&
    Math.abs(velocity) <= REST_VELOCITY;

  if (settled) {
    return { position: target, velocity: 0, settled: true };
  }
  return { position, velocity, settled: false };
}

function queryMedia(query: string): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return null;
  }
  return window.matchMedia(query);
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(
    () => queryMedia("(prefers-reduced-motion: reduce)")?.matches ?? false,
  );

  useEffect(() => {
    const mql = queryMedia("(prefers-reduced-motion: reduce)");
    if (!mql) {
      return;
    }
    const onChange = (event: MediaQueryListEvent) => {
      setReduced(event.matches);
    };
    setReduced(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return reduced;
}

/**
 * Animates the sidebar width directly on the DOM element (zero React re-renders
 * per frame) with an interruptible spring (`stiffness: 420, damping: 36`).
 * Respects `prefers-reduced-motion` and mobile `< 640px` horizontal layout.
 */
export function useSidebarSpringWidth(
  sidebarRef: RefObject<HTMLElement | null>,
  collapsed: boolean,
  reducedMotion: boolean,
): void {
  const targetWidth = collapsed
    ? SIDEBAR_COLLAPSED_WIDTH
    : SIDEBAR_EXPANDED_WIDTH;
  const springRef = useRef<SpringState>({
    position: targetWidth,
    velocity: 0,
  });
  const targetRef = useRef<number>(targetWidth);
  const rafRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number | null>(null);
  const initializedRef = useRef<boolean>(false);

  useEffect(() => {
    const el = sidebarRef.current;
    targetRef.current = targetWidth;
    const isMobile = queryMedia("(max-width: 639px)")?.matches ?? false;

    const cancelAnim = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastTimeRef.current = null;
    };

    if (isMobile) {
      cancelAnim();
      springRef.current = { position: targetWidth, velocity: 0 };
      if (el) {
        el.style.width = "";
      }
      initializedRef.current = true;
      return;
    }

    if (!initializedRef.current || reducedMotion) {
      cancelAnim();
      springRef.current = { position: targetWidth, velocity: 0 };
      if (el) {
        el.style.width = `${targetWidth}px`;
      }
      initializedRef.current = true;
      return;
    }

    if (
      Math.abs(springRef.current.position - targetWidth) <= REST_DISPLACEMENT &&
      Math.abs(springRef.current.velocity) <= REST_VELOCITY
    ) {
      cancelAnim();
      springRef.current = { position: targetWidth, velocity: 0 };
      if (el) {
        el.style.width = `${targetWidth}px`;
      }
      return;
    }

    const tick = (now: number) => {
      const node = sidebarRef.current;
      if (!node) {
        rafRef.current = null;
        lastTimeRef.current = null;
        return;
      }

      const dt =
        lastTimeRef.current === null
          ? 1 / 60
          : Math.max(0.001, (now - lastTimeRef.current) / 1000);
      lastTimeRef.current = now;

      const next = stepSpring(
        springRef.current,
        targetRef.current,
        dt,
        SIDEBAR_SPRING_CONFIG,
      );
      springRef.current = { position: next.position, velocity: next.velocity };
      node.style.width = `${next.position.toFixed(2)}px`;

      if (next.settled) {
        node.style.width = `${targetRef.current}px`;
        rafRef.current = null;
        lastTimeRef.current = null;
      } else {
        rafRef.current = window.requestAnimationFrame(tick);
      }
    };

    if (rafRef.current === null) {
      lastTimeRef.current = null;
      rafRef.current = window.requestAnimationFrame(tick);
    }
  }, [sidebarRef, targetWidth, reducedMotion]);

  // Clear inline width if viewport resizes into mobile (< 640px) and restore when leaving.
  useEffect(() => {
    const mql = queryMedia("(max-width: 639px)");
    if (!mql) {
      return;
    }
    const onChange = (event: MediaQueryListEvent) => {
      const node = sidebarRef.current;
      if (!node) {
        return;
      }
      if (event.matches) {
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        node.style.width = "";
      } else {
        springRef.current = { position: targetRef.current, velocity: 0 };
        node.style.width = `${targetRef.current}px`;
      }
    };
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [sidebarRef]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);
}
