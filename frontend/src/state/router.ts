import { useCallback, useEffect, useState, useRef } from "react";

export type AppRoute =
  | "workspace"
  | "workitems"
  | "organization"
  | "documents"
  | "canvas"
  | "system";

export type SystemSectionId =
  | "system-storage"
  | "system-model"
  | "system-events-tray"
  | "system-reminders"
  | "system-node"
  | "system-pi"
  | "system-connectors"
  | "system-update";

export interface RouteMeta {
  id: AppRoute;
  label: string;
  hash: `#/${AppRoute}`;
}

export const APP_ROUTES: readonly RouteMeta[] = [
  { id: "workspace", label: "工作台", hash: "#/workspace" },
  { id: "workitems", label: "工作事项", hash: "#/workitems" },
  { id: "organization", label: "档案库", hash: "#/organization" },
  { id: "documents", label: "文档", hash: "#/documents" },
  { id: "canvas", label: "画布", hash: "#/canvas" },
  { id: "system", label: "设置", hash: "#/system" },
] as const;

const VALID_ROUTES = new Set<string>(APP_ROUTES.map((item) => item.id));

export interface ParsedHashLocation {
  route: AppRoute;
  params: URLSearchParams;
  sectionId?: SystemSectionId;
}

export interface NavigateOptions {
  sectionId?: SystemSectionId;
  params?: Record<string, string | undefined>;
}

export function parseHashLocation(hash: string): ParsedHashLocation {
  const raw = hash.replace(/^#\/?/, "");
  const [beforeAnchor, anchor] = raw.split("#");
  const [pathPart = "", queryPart = ""] = (beforeAnchor ?? "").split("?");
  const routeKey = pathPart.split("/")[0] ?? "";
  const route: AppRoute = VALID_ROUTES.has(routeKey)
    ? (routeKey as AppRoute)
    : "workspace";
  const params = new URLSearchParams(queryPart);
  if (routeKey === "inbox" && !params.get("tab")) {
    params.set("tab", params.has("batch") ? "batches"
      : params.has("event") || params.has("targetId") ? "timeline" : "inbox");
  }
  // Knowledge records are targets of batch events in the Go journal.
  if (routeKey === "inbox" && params.get("subjectType") === "knowledge_record"
    && params.get("subjectId") && !params.has("targetId")) {
    params.set("targetType", "knowledge_record");
    params.set("targetId", params.get("subjectId")!);
    params.delete("subjectType");
    params.delete("subjectId");
  }
  const normalizedAnchor =
    anchor === "system-multica" ? "system-connectors" : anchor;
  const sectionId = normalizedAnchor
    ? (normalizedAnchor as SystemSectionId)
    : undefined;
  return { route, params, sectionId };
}

// Replace the current entry so Back never lands on a redirect.
function canonicalizeInbox(hash: string, location: ParsedHashLocation) {
  if (!/^#\/?inbox(?:[?#]|$)/.test(hash)) return hash;
  const anchor = location.sectionId ? "#" + location.sectionId : "";
  const canonical = "#/workspace?" + location.params.toString() + anchor;
  window.history.replaceState(window.history.state, "", canonical);
  return canonical;
}

export function parseRouteFromHash(hash: string): AppRoute {
  return parseHashLocation(hash).route;
}

export function buildHashUrl(
  next: AppRoute,
  options?: NavigateOptions | SystemSectionId,
): string {
  const opts: NavigateOptions =
    typeof options === "string" ? { sectionId: options } : (options ?? {});
  const search = new URLSearchParams();
  if (opts.params) {
    for (const [k, v] of Object.entries(opts.params)) {
      if (v !== undefined && v !== "") {
        search.set(k, v);
      }
    }
  }
  const qs = search.toString();
  const anchor = opts.sectionId ? `#${opts.sectionId}` : "";
  return `#/${next}${qs ? `?${qs}` : ""}${anchor}`;
}

export type NavigationGuard = React.MutableRefObject<
  ((proceed: () => void) => void) | null
>;
export function useHashRoute(): {
  guard: NavigationGuard;
  route: AppRoute;
  params: URLSearchParams;
  sectionId?: SystemSectionId;
  navigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
} {
  const guard: NavigationGuard = useRef(null);
  const accepted = useRef(window.location.hash);
  const [loc, setLoc] = useState<ParsedHashLocation>(() =>
    parseHashLocation(window.location.hash),
  );

  useEffect(() => {
    accepted.current = canonicalizeInbox(accepted.current, parseHashLocation(accepted.current));
    const onHashChange = () => {
      const hash = window.location.hash;
      // navigate() already applied this location synchronously.
      if (hash === accepted.current) return;
      const proceed = () => {
        const parsed = parseHashLocation(hash);
        accepted.current = canonicalizeInbox(hash, parsed);
        setLoc(parsed);
        if (parsed.sectionId) {
          window.requestAnimationFrame(() => {
            const target = document.getElementById(parsed.sectionId!);
            target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
            target?.focus?.({ preventScroll: true });
          });
        }
      };
      if (guard.current) {
        window.history.replaceState(
          null,
          "",
          accepted.current || window.location.pathname + window.location.search,
        );
        guard.current(() => {
          // Accept the original history entry without creating another hashchange.
          window.history.replaceState(null, "", hash || window.location.pathname + window.location.search);
          proceed();
        });
      } else proceed();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = useCallback(
    (next: AppRoute, options?: NavigateOptions | SystemSectionId) => {
      const targetHash = buildHashUrl(next, options);
      const sectionId =
        typeof options === "string" ? options : options?.sectionId;
      const proceed = () => {
        accepted.current = targetHash;
        if (window.location.hash !== targetHash) {
          window.location.hash = targetHash;
        }
        setLoc(parseHashLocation(targetHash));
        if (sectionId) {
          window.requestAnimationFrame(() => {
            const target = document.getElementById(sectionId);
            if (target) {
              target.scrollIntoView?.({ behavior: "smooth", block: "start" });
              target.focus?.({ preventScroll: true });
            }
          });
        }
      };
      if (guard.current) guard.current(proceed);
      else proceed();
    },
    [],
  );

  return {
    guard,
    route: loc.route,
    params: loc.params,
    sectionId: loc.sectionId,
    navigate,
  };
}
