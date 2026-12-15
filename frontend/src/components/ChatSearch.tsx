import {
  useLayoutEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type ReactNode,
} from "react";
import type {
  ChatPage,
  ChatOriginal,
  ChatHit,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { CanvasClient } from "../services/canvasClient";
import type { WorkspaceClient } from "../services/workspaceClient";
import { refKey } from "../access/catalog";
import {
  labelWorkItemStatus,
  WORK_ITEM_STATUSES,
} from "../services/workItemContract";
import {
  labelEntityKind,
  labelClaimStatus,
  labelCommitmentStatus,
} from "../views/organization/orgLabels";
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

const entityStates = ["person", "organization", "team", "project", "topic"];
const labels = new Map<string, string>([
  ...WORK_ITEM_STATUSES.map(
    (code) => [code, labelWorkItemStatus(code)] as const,
  ),
  ...entityStates.map((code) => [code, labelEntityKind(code)] as const),
  ...["confirmed", "pending", "rejected", "superseded"].map(
    (code) => [code, labelClaimStatus(code)] as const,
  ),
  ...["tentative", "agreed", "fulfilled"].map(
    (code) => [code, labelCommitmentStatus(code)] as const,
  ),
  ["current", "当前版本"],
  ["active", "有效"],
  ["recorded", "已记录"],
  ["user", "我的原话"],
  ["assistant", "模型答复（非事实）"],
  ["draft", "草稿"],
  ["conflicted", "有冲突"],
  ["read", "已读"],
  ["unread", "未读"],
  ["generated", "已生成"],
  ["quote", "引文"],
  ["waiting", "等回复"],
]);
const codes = new Map(Array.from(labels, ([code, label]) => [label, code]));
type Filters = { from: string; end: string; states: string; semantic: boolean };
function day(value: string, next = false) {
  const d = new Date(value + "T00:00:00");
  if (next) d.setDate(d.getDate() + 1);
  return d.getTime() / 1000;
}
function keyOf(h: ChatHit) {
  return JSON.stringify([
    refKey(h.ref),
    h.anchor && refKey(h.anchor),
    h.sessionId,
    h.locator,
  ]);
}
// Keep navigation metadata, never results or source bodies, outside the panel.
export type SearchPosition = {
  query: string;
  kind: SourceKind | "";
  filters: Filters;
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
  const [filters, setFilters] = useState<Filters>(
    initial?.filters ?? { from: "", end: "", states: "", semantic: false },
  );
  const [original, setOriginal] = useState<ChatOriginal>();
  const back = useRef<HTMLButtonElement>(null);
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
  const states = [
    ...new Set(
      filters.states
        .split(/[,，、\s]+/)
        .filter(Boolean)
        .map((v) => codes.get(v) ?? v),
    ),
  ];
  function change(update: Partial<Filters>) {
    setFilters({ ...filters, ...update });
    restart();
  }
  const entityOnly =
    kind === "档案与字段" &&
    states.length > 0 &&
    states.every((state) => entityStates.includes(state));
  const params = {
    ...(filters.from ? { from: day(filters.from) } : {}),
    ...(filters.end ? { until: day(filters.end, true) } : {}),
    ...(states.length ? { states } : {}),
    semantic: filters.semantic,
    query,
    sessionId: session,
    excluded,
    cursor,
    ...(kind
      ? { kinds: entityOnly ? ["entity"] : [...sourceKinds[kind]] }
      : {}),
  };
  const items = page?.items ?? [];
  function fail(message: string) {
    generation.current++;
    suspended.current = true;
    restoring.current = undefined;
    setOriginal(undefined);
    setPage(undefined);
    setError(message);
    setBusy(false);
  }
  useLayoutEffect(() => {
    if (suspended.current) return;
    const n = ++generation.current;
    setOriginal(undefined);
    setPage(undefined);
    setBusy(true);
    setError("");
    setActive(0);
    if (filters.from && filters.end && filters.from > filters.end) {
      fail("结束日期不能早于开始日期。");
      return;
    }
    const timer = setTimeout(async () => {
      if (n !== generation.current) return;
      try {
        const next = await workspace.searchChat(params);
        if (n !== generation.current) return;
        if (next.items?.some((h) => !h.ref.id || !h.locator)) throw Error();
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
  }, [workspace, query, kind, filters, trail, excluded, session, refresh]);
  useLayoutEffect(() => {
    const body = root.current?.parentElement;
    if (!body) return;
    if (original) {
      body.scrollTop = 0;
      back.current?.focus();
      return;
    }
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
    const index = items.findIndex((h) => keyOf(h) === prior.focus);
    if (index < 0) {
      fail("原记录已变化，请重新查询。");
      return;
    }
    setActive(index);
    root.current
      ?.querySelectorAll<HTMLButtonElement>(".cd-search-hit")
      [index]?.focus({ preventScroll: true });
  }, [page, error, original]);

  async function open(index: number, inline = false) {
    const hit = items[index];
    if (busy || !hit || original) return;
    const n = ++generation.current;
    const saved = {
      query,
      kind,
      trail,
      filters,
      focus: keyOf(hit),
      scroll: root.current?.parentElement?.scrollTop ?? 0,
      origin: window.location.hash,
    };
    setBusy(true);
    try {
      // Recheck the cursor, local visibility and exact part. A locator alone
      // is not unique for different fields of the same object.
      const current = await workspace.searchChat(params);
      if (n !== generation.current) return;
      const found = current.items?.find((h) => keyOf(h) === saved.focus);
      if (!found || found.label !== hit.label || found.snippet !== hit.snippet)
        throw Error();
      const source = await workspace.openChatHit(hit.ref, hit.locator);
      if (n !== generation.current) return;
      if (
        keyOf(source.hit) !== saved.focus ||
        source.hit.label !== hit.label ||
        source.hit.state !== hit.state ||
        typeof source.body !== "string"
      )
        throw Error();
      if (inline || !canOpen(source.hit, session)) {
        restoring.current = saved;
        setPage(undefined);
        setOriginal(source);
        setBusy(false);
        return;
      }
      const dest = await readSource(
        workspace,
        canvas,
        source.hit,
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
  if (original)
    return (
      <section ref={root} className="cd-local-search">
        <button
          className="cd-chat-action"
          ref={back}
          onClick={() => setTrail([...trail])}
        >
          返回搜索结果
        </button>
        <h3>{original.hit.label}</h3>
        <small>
          {sourceGroup(original.hit.ref.kind)} ·{" "}
          {labels.get(original.hit.state) ?? original.hit.state}{" "}
          {original.hit.anchor?.id} · 版本 {original.hit.ref.revision}{" "}
          {original.hit.ref.part} {original.hit.sessionId}{" "}
          {stamp(original.hit.at)}
        </small>
        <div className="cd-original-body">
          {highlightMatches(original.body, query)}
        </div>
      </section>
    );
  return (
    <section ref={root} className="cd-local-search">
      <label>
        来源　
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
      <div className="cd-search-filters">
        <label>
          开始日期
          <input
            type="date"
            value={filters.from}
            onChange={(e) => change({ from: e.target.value })}
          />
        </label>
        <label>
          结束日期
          <input
            type="date"
            value={filters.end}
            onChange={(e) => change({ end: e.target.value })}
          />
        </label>
        <label>
          业务状态
          <input
            placeholder="例如 进行中、已阻塞"
            list="cd-search-states"
            value={filters.states}
            onChange={(e) => change({ states: e.target.value })}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={filters.semantic}
            onChange={(e) => change({ semantic: e.target.checked })}
          />
          语义近似
        </label>
      </div>
      <datalist id="cd-search-states">
        {Array.from(codes.keys(), (label) => (
          <option key={label} value={label} />
        ))}
      </datalist>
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
            第 {trail.length} 页 · 仅本地 ·{" "}
            {page.mode === "hybrid" ? "本地向量匹配" : "仅关键词检索"}
            {page.incomplete ? " · " : ""}
            {page.incomplete && <span>搜索未完成</span>}
          </div>
          {!page.incomplete && !items.length && !cursor && (
            <p>未找到匹配内容</p>
          )}
          {items.map((h, i) => {
            const available = canOpen(h, session);
            return (
              <div key={keyOf(h)}>
                <button
                  className={
                    "cd-search-hit" + (i === active ? " is-active" : "")
                  }
                  disabled={busy}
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
                    {h.sessionId && "会话 " + h.sessionId + " · "}
                    {h.at ? stamp(h.at) + " · " : ""}
                    {h.state && (labels.get(h.state) ?? h.state) + " · "}
                    {h.ref.kind === "project_link" &&
                      "项目 " + h.anchor?.id + " · "}
                    打开原文
                  </small>
                </button>
                {available && (
                  <button
                    className="cd-chat-action"
                    aria-label={"就地阅读 " + h.label}
                    disabled={busy}
                    onClick={() => void open(i, true)}
                  >
                    就地阅读
                  </button>
                )}
              </div>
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
