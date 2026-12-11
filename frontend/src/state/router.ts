import { useCallback, useEffect, useState } from "react";

export type AppRoute = "workspace" | "canvas" | "organization" | "system";

export interface RouteMeta {
  id: AppRoute;
  label: string;
  shortLabel: string;
  description: string;
  hash: `#/${AppRoute}`;
}

export const APP_ROUTES: readonly RouteMeta[] = [
  {
    id: "workspace",
    label: "核心工作台",
    shortLabel: "工作台",
    description: "Workspace First 主工作区、本地数据与运行时概览",
    hash: "#/workspace",
  },
  {
    id: "canvas",
    label: "共享空间",
    shortLabel: "画布",
    description: "人机共享视觉空间与画布占位（后续版本接入）",
    hash: "#/canvas",
  },
  {
    id: "organization",
    label: "组织与记忆",
    shortLabel: "组织",
    description: "组织认知、双时间线与记忆导航占位（v0.1 不含深度研究）",
    hash: "#/organization",
  },
  {
    id: "system",
    label: "运行时与更新",
    shortLabel: "系统",
    description: "SQLite/FTS5 健康、Node.js、Pi Sidecar 与应用内更新",
    hash: "#/system",
  },
] as const;

const VALID_ROUTES = new Set<string>(APP_ROUTES.map((item) => item.id));

export function parseRouteFromHash(hash: string): AppRoute {
  const normalized = hash.replace(/^#\/?/, "").split(/[/?]/)[0] ?? "";
  if (VALID_ROUTES.has(normalized)) {
    return normalized as AppRoute;
  }
  return "workspace";
}

export function useHashRoute(): {
  route: AppRoute;
  navigate: (next: AppRoute) => void;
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

  const navigate = useCallback((next: AppRoute) => {
    const targetHash = `#/${next}`;
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
    setRoute(next);
  }, []);

  return { route, navigate };
}
