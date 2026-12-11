import { useCallback, useEffect, useState } from "react";

export type AppRoute = "workspace" | "canvas" | "organization" | "system";

export type SystemSectionId =
  | "system-storage"
  | "system-node"
  | "system-pi"
  | "system-update";

export interface RouteMeta {
  id: AppRoute;
  label: string;
  hash: `#/${AppRoute}`;
}

export const APP_ROUTES: readonly RouteMeta[] = [
  { id: "workspace", label: "工作台", hash: "#/workspace" },
  { id: "canvas", label: "共享空间", hash: "#/canvas" },
  { id: "organization", label: "组织与记忆", hash: "#/organization" },
  { id: "system", label: "运行时与更新", hash: "#/system" },
] as const;

const VALID_ROUTES = new Set<string>(APP_ROUTES.map((item) => item.id));

export function parseRouteFromHash(hash: string): AppRoute {
  const normalized = hash.replace(/^#\/?/, "").split(/[/?#]/)[0] ?? "";
  if (VALID_ROUTES.has(normalized)) {
    return normalized as AppRoute;
  }
  return "workspace";
}

export function useHashRoute(): {
  route: AppRoute;
  navigate: (next: AppRoute, sectionId?: SystemSectionId) => void;
} {
  const [route, setRoute] = useState<AppRoute>(() =>
    parseRouteFromHash(window.location.hash),
  );

  useEffect(() => {
    const onHashChange = () => {
      setRoute(parseRouteFromHash(window.location.hash));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = useCallback((next: AppRoute, sectionId?: SystemSectionId) => {
    const targetHash = `#/${next}`;
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
    setRoute(next);
    if (sectionId) {
      window.requestAnimationFrame(() => {
        const target = document.getElementById(sectionId);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "start" });
          target.focus?.({ preventScroll: true });
        }
      });
    }
  }, []);

  return { route, navigate };
}
