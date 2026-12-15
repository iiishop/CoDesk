import {
  emptySources,
  fragment,
  removeSource,
  excludes,
  inspect,
  same,
} from "./chatSources";
import { lookupEntities } from "../services/entityLookup";
import { catalog } from "../access/catalog";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type { Ref } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../services/workspaceClient";
import { labelEntityKind } from "../views/organization/orgLabels";

export type ReferenceChoice = {
  ref: Ref;
  title: string;
  type: string;
  parent?: string;
  expired?: boolean;
  concealed?: boolean;
};
export function conceal(r: ReferenceChoice): ReferenceChoice {
  return {
    ...r,
    title: "手选引用",
    parent: undefined,
    expired: true,
    concealed: true,
  };
}
const otherTypes: Record<string, string> = {
  document: "文档",
  exchange: "交流",
  commitment: "承诺",
  work_item: "工作事项",
};
const shortId = (r: ReferenceChoice) => r.ref.id.slice(-8);
const key = ({ ref }: ReferenceChoice) => ref.kind + ":" + ref.id;
const label = (r: ReferenceChoice) =>
  [r.title, r.parent].filter(Boolean).join(" · ");
// The Wails display-history field is capped at 2048 UTF-8 bytes.
export function scopeFor(refs: ReferenceChoice[]) {
  if (!refs.length) return "全局对话";
  const text = "参考：" + refs.map(label).join("、");
  if (new TextEncoder().encode(text).length <= 2048) return text;
  return (
    Array.from(text).slice(0, 480).join("") + "…（共 " + refs.length + " 项）"
  );
}

async function candidates(ws: WorkspaceClient, q: string) {
  const [entities, hits] = await Promise.all([
    lookupEntities(ws, q),
    q ? ws.search(q) : [],
  ]);
  const choices: ReferenceChoice[] = entities.map((e) => ({
    ref: e.ref,
    title: e.name,
    type: labelEntityKind(e.kind),
    parent: e.kind === "team" ? e.organizationName || "未归属部门" : undefined,
  }));
  // Search already matched the local body or title. Never turn a full-text
  // entity mention into a profile choice or attach the snippet to a choice.
  const seen = new Map<string, number>();
  for (const { ref, title } of hits) {
    if (!Object.hasOwn(otherTypes, ref.kind)) continue;
    const item = { ref, title, type: otherTypes[ref.kind] };
    const id = key(item);
    const prior = seen.get(id);
    if (
      !ref.id ||
      !Number.isSafeInteger(ref.revision) ||
      ref.revision < 1 ||
      (prior !== undefined && prior !== ref.revision)
    )
      throw Error("revision_conflict");
    if (prior !== undefined) continue;
    choices.push(item);
    seen.set(id, ref.revision);
  }
  return choices;
}

function branchLabel(parent: string) {
  const chars = Array.from(parent);
  return chars.length > 9 ? "…" + chars.slice(-5).join("") : parent;
}

// Both the scroll area and the floating sheet inherit this measured increment.
function useReferenceSpace(visible: boolean, expired: boolean) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    const column = el?.closest<HTMLElement>(".cd-main-column");
    if (!el || !column) return;
    const measure = () => {
      if (root.current !== el) return;
      column.style.setProperty(
        "--cd-reference-space",
        el.getBoundingClientRect().height + 10 + "px",
      );
    };
    measure();
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(measure)
        : null;
    observer?.observe(el);
    if (expired)
      el.querySelector(".cd-ref-expired")?.scrollIntoView?.({
        block: "nearest",
      });
    return () => {
      observer?.disconnect();
      column.style.removeProperty("--cd-reference-space");
    };
  }, [visible, expired]);
  return root;
}

export function useChatReferences(
  ws: WorkspaceClient,
  input: RefObject<HTMLInputElement | null>,
  text: string,
  setText: (s: string) => void,
  enabled: boolean,
  locked: boolean,
) {
  const [sourceDraft, setSourceDraft] = useState(emptySources);
  const [chosen, setChosen] = useState<ReferenceChoice[]>([]);
  useEffect(() => {
    function revoke() {
      setToken(undefined);
      setOptions([]);
      setChosen((prev) => prev.map(conceal));
    }
    window.addEventListener("codesk:access-changed", revoke);
    return () => window.removeEventListener("codesk:access-changed", revoke);
  }, []);
  function unpick(list: ReferenceChoice[]) {
    setSourceDraft((prev) =>
      list.reduce((d, c) => removeSource(d, fragment(c)), prev),
    );
    setChosen((prev) => prev.filter((c) => !list.includes(c)));
  }
  const [token, setToken] = useState<{
    start: number;
    end: number;
    q: string;
  }>();
  const [options, setOptions] = useState<ReferenceChoice[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [index, setIndex] = useState(-1);
  const composing = useRef(false);
  const open =
    enabled &&
    !locked &&
    !!token &&
    text.slice(token.start, token.end) === "@" + token.q;
  function close() {
    setToken(undefined);
    setIndex(-1);
  }
  function update(el: HTMLInputElement) {
    const end = el.selectionStart ?? 0;
    const match = el.value
      .slice(0, end)
      .match(/(?:^|[^a-zA-Z0-9._%+@-])@([^@\s]*)$/u);
    if (!enabled || composing.current || !match || end !== el.selectionEnd) {
      close();
      return;
    }
    const q = match[1];
    const start = end - q.length - 1;
    setIndex(-1);
    setState("loading");
    setOptions([]);
    setToken({ start, end, q });
  }
  useEffect(() => {
    if (!open || !token) return;
    let active = true;
    const timer = setTimeout(() => {
      candidates(ws, token.q)
        .then((results) => {
          if (active) {
            setOptions(results);
            setState("ready");
          }
        })
        .catch(() => {
          if (active) setState("error");
        });
    }, 100);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, token, ws]);
  useEffect(() => {
    if (index >= 0)
      document
        .getElementById("cd-choice-" + index)
        ?.scrollIntoView?.({ block: "nearest" });
  }, [index]);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    const pos = caret.current;
    caret.current = null;
    input.current?.focus();
    input.current?.setSelectionRange(pos, pos);
  }, [input, text, token]);

  function choose(r: ReferenceChoice) {
    if (!token || locked) return;
    const ref = fragment(r);
    setSourceDraft((d) => ({
      ...d,
      excluded: d.excluded.filter((x) => !excludes(x, ref)),
      // A paragraph selection is valid only for its original document revision.
      checked: d.checked.filter(
        (x) =>
          !same(x, ref) &&
          !(
            ref.kind === "document" &&
            x.kind === "paragraph" &&
            x.id === ref.id &&
            x.revision !== ref.revision
          ),
      ),
    }));
    function mark(reason: string) {
      if (!reason) return;
      setChosen((prev) =>
        prev.map((x) =>
          x !== r
            ? x
            : reason === "unavailable"
              ? conceal(x)
              : { ...x, expired: true },
        ),
      );
    }
    ws.disclosure
      .AccessCatalog()
      .then(catalog)
      .then((data) => mark(inspect(data, ref).reason))
      .catch(() => mark("unavailable"));
    setChosen((prev) =>
      prev.some((c) => key(c) === key(r))
        ? prev.map((c) => (key(c) === key(r) ? r : c))
        : [...prev, r],
    );
    caret.current = token.start;
    setText(text.slice(0, token.start) + text.slice(token.end));
    close();
  }
  function handleKey(e: KeyboardEvent<HTMLInputElement>) {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229)
      return true;
    if (!open || !["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(e.key))
      return false;
    e.preventDefault();
    e.stopPropagation();
    const n = options.length;
    if (e.key === "Enter" && options[index]) choose(options[index]);
    else if (e.key === "Enter" || e.key === "Escape") close();
    else if (n)
      setIndex((i) =>
        e.key === "ArrowDown" ? (i + 1) % n : i <= 0 ? n - 1 : i - 1,
      );
    return true;
  }
  const popup = open && (
    <div className="cd-mentions" onMouseDown={(e) => e.preventDefault()}>
      <div id="cd-choices" role="listbox" aria-label="参考对象">
        {options.map((r, i) => (
          <div
            id={"cd-choice-" + i}
            role="option"
            aria-selected={i === index}
            key={key(r)}
            onClick={() => choose(r)}
          >
            <span aria-hidden="true">{Array.from(r.title)[0]}</span>
            <div>
              <strong>{r.title}</strong>
              <small>
                <span>
                  {r.type}
                  {r.parent && " · " + r.parent}
                </span>
                <bdi>{shortId(r)}</bdi>
              </small>
            </div>
          </div>
        ))}
      </div>
      {state === "loading" ? (
        <p>搜索中…</p>
      ) : state === "error" ? (
        <p>
          搜索失败{" "}
          <button
            onClick={() => {
              setState("loading");
              setToken({ ...token });
            }}
          >
            重试搜索
          </button>
        </p>
      ) : (
        !options.length && <p>没有匹配的档案，换个名称试试。</p>
      )}
    </div>
  );
  const expired = chosen.some((r) => r.expired);
  const visible = enabled && chosen.length > 0;
  const root = useReferenceSpace(visible, expired);
  const chips = visible && (
    <div className="cd-references" ref={root}>
      {expired && <div aria-live="polite">引用需处理，请打开预览核对。</div>}
      <div className="cd-ref-chips" aria-label="手动引用">
        {chosen.map((r, index) => (
          <button
            disabled={locked}
            key={key(r)}
            title={r.concealed ? undefined : label(r) + " · " + r.ref.id}
            className={r.expired ? "cd-ref-expired" : undefined}
            aria-label={
              r.concealed
                ? "移除手选引用 " + (index + 1)
                : "移除引用 " +
                  label(r) +
                  " · " +
                  r.ref.id +
                  (r.expired ? " 已失效" : "")
            }
            onClick={() => unpick([r])}
          >
            <span>{r.title}</span>
            {r.parent && <bdi>{branchLabel(r.parent)}</bdi>}
            {!r.concealed &&
              (r.parent ||
                chosen.some((x) => x !== r && x.title === r.title)) && (
                <bdi className="cd-ref-id">{shortId(r)}</bdi>
              )}
            {r.expired && <bdi>需处理</bdi>}
            <bdi aria-hidden="true">×</bdi>
          </button>
        ))}
        {chosen.length > 1 && (
          <button disabled={locked} onClick={() => unpick(chosen)}>
            清空引用
          </button>
        )}
      </div>
    </div>
  );
  return {
    sourceDraft,
    setSourceDraft,
    chosen,
    setChosen,
    handleKey,
    composing,
    popup,
    chips,
    close,
    bindings: {
      role: "combobox",
      "aria-expanded": open,
      "aria-autocomplete": "list" as const,
      "aria-controls": open ? "cd-choices" : undefined,
      "aria-activedescendant":
        open && index >= 0 ? "cd-choice-" + index : undefined,
      onCompositionStart: () => {
        composing.current = true;
        close();
      },
      onCompositionEnd: (e: React.CompositionEvent<HTMLInputElement>) => {
        composing.current = false;
        update(e.currentTarget);
      },
      onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
        setText(e.target.value);
        update(e.target);
      },
      onClick: (e: React.MouseEvent<HTMLInputElement>) =>
        update(e.currentTarget),
      onKeyUp: (e: KeyboardEvent<HTMLInputElement>) => {
        if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key))
          update(e.currentTarget);
      },
      onBlur: close,
    },
  };
}
