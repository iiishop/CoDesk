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
};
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
    ws.listEntities(""),
    q ? ws.search(q) : [],
  ]);
  const choices: ReferenceChoice[] = entities
    .filter(
      (e) => !e.redirectTo && e.name.toLowerCase().includes(q.toLowerCase()),
    )
    .map((e) => ({
      ref: e.ref,
      title: e.name,
      type: labelEntityKind(e.kind),
      parent:
        e.kind === "team" ? e.organizationName || "未归属部门" : undefined,
    }));
  const seen = new Set(choices.map(key));
  for (const { ref, title } of hits) {
    const item = { ref, title, type: otherTypes[ref.kind] };
    if (
      !item.type ||
      seen.has(key(item)) ||
      !title.toLowerCase().includes(q.toLowerCase())
    )
      continue;
    choices.push(item);
    seen.add(key(item));
  }
  return choices;
}

// Check live versions without resolving a redirected selection to a different ID.
// The chat service performs the authoritative visibility check inside the recall read.
export async function validateReferences(
  ws: WorkspaceClient,
  refs: ReferenceChoice[],
) {
  const results = await Promise.allSettled(
    refs.map(async ({ ref }) => {
      const { id, kind } = ref;
      const current = await (kind === "entity"
        ? ws.resolveEntity(id)
        : kind === "document"
          ? ws.getDocument(id, 0)
          : kind === "exchange"
            ? ws.getExchange(id)
            : kind === "commitment"
              ? ws.getCommitment(id)
              : ws.getWorkItem(id));
      if (
        !current ||
        current.ref.id !== id ||
        current.ref.kind !== kind ||
        current.ref.revision !== ref.revision ||
        ("status" in current &&
          kind === "work_item" &&
          current.status === "cancelled")
      )
        return false;
      return true;
    }),
  );
  return refs.filter((_, i) => {
    const result = results[i];
    return result.status === "rejected" || !result.value;
  });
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
  const [chosen, setChosen] = useState<ReferenceChoice[]>([]);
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
    setChosen((prev) =>
      prev.some((c) => key(c) === key(r)) ? prev : [...prev, r],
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
      {expired && <div role="alert">引用已失效。请移除后重新选择。</div>}
      <div className="cd-ref-chips" aria-label="手动引用">
        {chosen.map((r) => (
          <button
            disabled={locked}
            key={key(r)}
            title={label(r) + " · " + r.ref.id}
            className={r.expired ? "cd-ref-expired" : undefined}
            aria-label={
              "移除引用 " +
              label(r) +
              " · " +
              r.ref.id +
              (r.expired ? " 已失效" : "")
            }
            onClick={() =>
              setChosen((prev) => prev.filter((x) => key(x) !== key(r)))
            }
          >
            <span>{r.title}</span>
            {r.parent && <bdi>{branchLabel(r.parent)}</bdi>}
            {(r.parent ||
              chosen.some((x) => x !== r && x.title === r.title)) && (
              <bdi className="cd-ref-id">{shortId(r)}</bdi>
            )}
            {r.expired && <bdi>已失效</bdi>}
            <bdi aria-hidden="true">×</bdi>
          </button>
        ))}
        {chosen.length > 1 && (
          <button disabled={locked} onClick={() => setChosen([])}>
            清空引用
          </button>
        )}
      </div>
    </div>
  );
  return {
    expired,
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
