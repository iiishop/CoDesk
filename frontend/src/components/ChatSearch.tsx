import {
  useLayoutEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type ReactNode,
} from "react";
import type { ChatPage } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { CanvasClient } from "../services/canvasClient";
import type { WorkspaceClient } from "../services/workspaceClient";
import { refKey } from "../access/catalog";
import { stamp } from "./ChatTools";
import type { SourceDraft } from "./chatSources";
import {
  canOpen,
  readSource,
  sourceGroup,
  sourceKinds,
  type Destination,
  type SourceKind,
} from "./searchSource";

/** P1-8: Safe keyword highlight without dangerouslySetInnerHTML */
function highlightMatches(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q || !text) return text;
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchIdx = lowerText.indexOf(lowerQ, cursor);
  let key = 0;
  while (matchIdx !== -1) {
    if (matchIdx > cursor) {
      parts.push(text.slice(cursor, matchIdx));
    }
    parts.push(
      <mark key={key++} className="cd-search-mark">
        {text.slice(matchIdx, matchIdx + q.length)}
      </mark>,
    );
    cursor = matchIdx + q.length;
    matchIdx = lowerText.indexOf(lowerQ, cursor);
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.length > 0 ? parts : text;
}

// Keep navigation metadata, never results or source bodies, outside the panel.
export type SearchPosition = {
  query: string;
  kind: SourceKind | "";
  trail: string[];
  focus: string;
  scroll: number;
  origin: string;
};
export type SearchKeys = { handle: (key: string) => boolean };
type Props = {
  ref: Ref<SearchKeys>;
  workspace: WorkspaceClient;
  canvas?: CanvasClient;
  query: string;
  session: string;
  excluded: SourceDraft["excluded"];
  initial?: SearchPosition;
  refresh?: number;
  visit: (target: Destination, position: SearchPosition) => void;
};
export function ChatSearch({
  ref,
  workspace,
  canvas,
  query,
  session,
  excluded,
  initial,
  refresh,
  visit,
}: Props) {
  const [kind, setKind] = useState(initial?.kind ?? "");
  const [trail, setTrail] = useState(initial?.trail ?? [""]);
  const [page, setPage] = useState<ChatPage>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLElement>(null);
  const generation = useRef(0);
  const restoring = useRef(initial);
  // Access changes also increment App.refreshTick. A refresh must not silently
  // undo a failed read or reopen a revoked result set.
  const suspended = useRef(false);
  function restart() {
    suspended.current = false;
    restoring.current = undefined;
    setTrail([""]);
  }
  const cursor = trail.at(-1) ?? "";
  const params = {
    query,
    sessionId: session,
    excluded,
    cursor,
    ...(kind ? { kinds: [...sourceKinds[kind]] } : {}),
  };
  const items = page?.items ?? [];
  function fail(message: string) {
    generation.current++;
    suspended.current = true;
    restoring.current = undefined;
    setPage(undefined);
    setError(message);
    setBusy(false);
  }
  useLayoutEffect(() => {
    if (suspended.current) return;
    const n = ++generation.current;
    setPage(undefined);
    setBusy(true);
    setError("");
    setActive(0);
    const timer = setTimeout(async () => {
      if (n !== generation.current) return;
      try {
        const next = await workspace.searchChat(params);
        if (n !== generation.current) return;
        if (
          next.items?.some(
            (h) => h.state !== "local" || !h.ref.id || !h.locator,
          )
        )
          throw Error();
        setPage(next);
        setBusy(false);
      } catch {
        if (n === generation.current) fail("搜索未完成，请从第一页重查。");
      }
    }, 150);
    const revoke = () => fail("许可已变化，请重新查询。");
    window.addEventListener("codesk:access-changed", revoke);
    return () => {
      generation.current++;
      clearTimeout(timer);
      window.removeEventListener("codesk:access-changed", revoke);
    };
  }, [workspace, query, kind, trail, excluded, session, refresh]);
  useLayoutEffect(() => {
    const body = root.current?.parentElement;
    if (!body) return;
    if (error) {
      body.scrollTop = 0;
      root.current?.querySelector<HTMLButtonElement>(".cd-requery")?.focus();
      return;
    }
    if (!page) return;
    const prior = restoring.current;
    restoring.current = undefined;
    body.scrollTop = prior?.scroll ?? 0;
    if (!prior) return;
    const index = items.findIndex((h) => refKey(h.ref) === prior.focus);
    if (index < 0) {
      fail("原记录已变化，请重新查询。");
      return;
    }
    setActive(index);
    root.current
      ?.querySelectorAll<HTMLButtonElement>(".cd-search-hit")
      [index]?.focus({ preventScroll: true });
  }, [page, error]);

  async function open(index: number) {
    const hit = items[index];
    if (busy || !hit || !canOpen(hit, session)) return;
    const n = ++generation.current;
    const saved = {
      query,
      kind,
      trail,
      focus: refKey(hit.ref),
      scroll: root.current?.parentElement?.scrollTop ?? 0,
      origin: window.location.hash,
    };
    setBusy(true);
    try {
      // Recheck the cursor, local visibility and exact part. A locator alone
      // is not unique for different fields of the same object.
      const current = await workspace.searchChat(params);
      if (n !== generation.current) return;
      const found = current.items?.find(
        (h) =>
          refKey(h.ref) === saved.focus &&
          h.locator === hit.locator &&
          h.sessionId === hit.sessionId,
      );
      if (!found || found.label !== hit.label || found.snippet !== hit.snippet)
        throw Error();
      const dest = await readSource(
        workspace,
        canvas,
        found,
        session,
        query,
        () => generation.current === n,
      );
      if (n === generation.current) visit(dest, saved);
    } catch {
      if (n === generation.current) fail("原文已变化或不可用，请重新查询。");
    }
  }
  useImperativeHandle(ref, () => ({
    handle(key) {
      if (busy || !items.length) return false;
      if (key === "Enter") {
        void open(active);
        return true;
      }
      if (key !== "ArrowDown" && key !== "ArrowUp") return false;
      const next =
        (active + (key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      setActive(next);
      root.current
        ?.querySelectorAll(".cd-search-hit")
        [next]?.scrollIntoView?.({ block: "nearest" });
      return true;
    },
  }));
  return (
    <section ref={root} className="cd-local-search">
      <label>
        仅关键词检索　
        <select
          aria-label="筛选来源类型"
          value={kind}
          onChange={(event) => {
            setKind(event.target.value as typeof kind);
            restart();
          }}
        >
          <option value="">全部来源</option>
          {Object.keys(sourceKinds).map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </label>
      {busy && <div role="status">正在核对…</div>}
      {error && (
        <div role="alert">
          {error}
          <button className="cd-chat-action cd-requery" onClick={restart}>
            重新查询
          </button>
        </div>
      )}
      {page && (
        <>
          <div>
            第 {trail.length} 页 · 仅本地{page.incomplete ? " · " : ""}
            {page.incomplete && <span>搜索未完成</span>}
          </div>
          {!page.incomplete && !items.length && !cursor && (
            <p>未找到匹配内容</p>
          )}
          {items.map((h, i) => {
            const available = canOpen(h, session);
            return (
              <button
                key={refKey(h.ref)}
                className={"cd-search-hit" + (i === active ? " is-active" : "")}
                disabled={!available || busy}
                onPointerMove={() => setActive(i)}
                onFocus={() => setActive(i)}
                onClick={() => void open(i)}
              >
                <strong>{highlightMatches(h.label, query)}</strong>
                {h.snippet &&
                  h.snippet !== h.label &&
                  h.snippet !== "别名/名称命中：" + h.label && (
                    <span>{h.snippet}</span>
                  )}
                <small>
                  {sourceGroup(h.ref.kind) ?? "本地记录"} ·{" "}
                  {h.sessionId
                    ? "会话 " + h.sessionId + " · " + stamp(h.at) + " · "
                    : ""}
                  {available ? "打开原文" : "暂无可核对的定位"}
                </small>
              </button>
            );
          })}
          {trail.length > 1 && (
            <button
              className="cd-chat-action"
              disabled={busy}
              onClick={() => setTrail(trail.slice(0, -1))}
            >
              上一页
            </button>
          )}
          {page.nextCursor && (
            <button
              className="cd-chat-action"
              disabled={busy}
              onClick={() => setTrail([...trail, page.nextCursor!])}
            >
              下一页
            </button>
          )}
        </>
      )}
    </section>
  );
}
