import { modalLayer, dismissOnEscape } from "./overlay";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ChatRequest,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { catalog, type Catalog } from "../access/catalog";

import { Choices, filterOptions } from "../access/Choices";
import {
  createOperationId,
  errorMessage,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type { ReferenceChoice } from "./useChatReferences";
import { CloseIcon } from "./Icons";

type Props = {
  workspace: WorkspaceClient;
  model: ModelStatus;
  sessionId: string;
  question: string;
  retryRoot?: string;
  warning?: string;
  chosen: ReferenceChoice[];
  removeReference: (choice: ReferenceChoice) => void;
  expire: (stale: ReferenceChoice[]) => void;
  cancel: () => void;
  save?: () => void;
  send: (request: ChatRequest) => void;
};

function matches({ ref }: ReferenceChoice, item: Catalog["items"][number]) {
  const fragment = item.ref;
  if (ref.id !== fragment.id || ref.revision !== fragment.revision)
    return false;
  switch (ref.kind) {
    case "entity":
      return fragment.kind === "field" && fragment.part === "name";
    case "work_item":
      return fragment.kind === "work_field" && fragment.part === "title";
    case "document":
      return fragment.kind === "paragraph";
    case "exchange":
    case "commitment":
      return fragment.kind === ref.kind;
    default:
      return false;
  }
}

const denied = "授权不可用或已过期。请在知悉范围核对来源与模型权限后重新预览。";

export function ChatConsent({
  workspace,
  model,
  sessionId,
  question,
  retryRoot,
  warning,
  chosen,
  expire,
  removeReference,
  cancel,
  save,
  send,
}: Props) {
  const title = useRef<HTMLElement>(null);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(() =>
    chosen.some((c) => c.ref.kind === "document"),
  );
  const [review, setReview] = useState(false);
  useLayoutEffect(() => {
    title.current?.focus({ preventScroll: true });
  }, []);
  const [task] = useState(() =>
    retryRoot
      ? retryRoot + "_" + createOperationId("retry")
      : createOperationId("chat"),
  );
  const [data, setData] = useState<Catalog>();
  const [keys, setKeys] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [ready, setReady] = useState<ChatRequest>();
  const [generation, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    workspace.disclosure
      .AccessCatalog()
      .then(catalog)
      .then((next) => {
        if (!live) return;
        if (!next.channel || !sessionId) throw Error();
        const stale = chosen.filter(
          (c) => !next.items.some((item) => matches(c, item)),
        );
        if (stale.length) return expire(stale);
        setData(next);
      })
      .catch(() => {
        if (live) setError(denied);
      });
    return () => {
      live = false;
    };
  }, [workspace, chosen, sessionId, generation, expire]);

  const selection = useMemo(() => {
    if (!data) return;
    const fixed = chosen.filter((c) => c.ref.kind !== "document");
    const items = data.items.filter((i) => i.selectable);
    const required = fixed.map((c) => items.find((i) => matches(c, i)));
    const options = items.filter((i) => !required.includes(i));
    const selected = keys.map((k) => options.find((i) => i.key === k));
    const sources = [...required, ...selected].filter((i) => i !== undefined);
    const missing = chosen.find(
      (c) => c.ref.kind === "document" && !sources.some((i) => matches(c, i)),
    );
    let issue = "";
    if (sources.length !== fixed.length + keys.length)
      issue = "来源不可用，请移除后重新选择。";
    else if (missing) issue = "请先选择《" + missing.title + "》的段落";
    else if (sources.length > 32) issue = "每轮最多选择 32 项来源。";
    return { options, sources, issue };
  }, [chosen, data, keys]);

  useEffect(() => {
    if (!data || !selection || selection.issue) return;
    let live = true;
    const q: ChatRequest = {
      task,
      sessionId,
      question,
      confirmed: false,
      scope: "private",
      model: model.model,
      baseUrl: model.baseUrl,
      version: data.draft.version,
      channel: data.channel,
      sources: selection.sources.map((i) => i.ref),
    };
    const timer = window.setTimeout(() => {
      live = false;
      setReady(undefined);
      setError("预览已过期，请重新预览。");
    }, 300000);
    workspace
      .previewChat(q)
      .then((token) => {
        if (!live) return;
        if (!token) throw Error();
        setReady({ ...q, token, confirmed: true });
      })
      .catch((err) => {
        if (live)
          setError(
            /revision_conflict|invalid_reference|stale_revision/.test(
              errorMessage(err),
            )
              ? "来源或会话已发生变更，请重新核对。"
              : denied,
          );
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [data, selection, task, sessionId, question, model.model, model.baseUrl]);

  function choose(next: string[]) {
    setError("");
    setReady(undefined);
    setKeys(next);
  }
  const visibleKeys = new Set(
    filterOptions(selection?.options ?? [], query).map((i) => i.key),
  );
  const hidden = keys.filter((k) => !visibleKeys.has(k)).length;
  const count = selection?.sources.length ?? 0;
  function reload() {
    title.current?.focus({ preventScroll: true });
    setReview(false);
    choose(keys);
    setData(undefined);
    refresh((n) => n + 1);
  }
  return (
    <div
      ref={modalLayer} aria-modal="true" className="cd-dock-sheet cd-chat-consent"
      onKeyDown={dismissOnEscape(cancel)}
      role="dialog"
      aria-label="确认远端模型与检索范围授权"
    >
      <div className="cd-dock-sheet-head">
        <div className="cd-island-header">
          <strong tabIndex={-1} ref={title}>
            确认向远端模型发送本次提问
          </strong>
          <button
            className="cd-icon-btn"
            aria-label="取消授权"
            onClick={cancel}
          >
            <CloseIcon size={14} />
          </button>
        </div>
      </div>
      <div
        key={review ? "review" : "question"}
        className="cd-dock-sheet-body"
        style={{ overflowWrap: "anywhere", fontSize: 13 }}
      >
        {(selection?.issue || error) && (
          <div role="alert">{selection?.issue || error}</div>
        )}
        {warning && <div role="alert">{warning}</div>}
        {review ? (
          <div className="access cd-consent-review">
            {selection?.sources.map((item) => (
              <div key={item.key} className="access-row">
                <span>
                  {item.label}
                  <small>{item.detail}</small>
                </span>
                <button
                  aria-label={"移除 " + item.label}
                  onClick={() => {
                    const fixed = chosen.find(
                      (c) => c.ref.kind !== "document" && matches(c, item),
                    );
                    if (fixed) return removeReference(fixed);
                    choose(keys.filter((k) => k !== item.key));
                    if (count === 1) setReview(false);
                    title.current?.focus({ preventScroll: true });
                  }}
                >
                  移除
                </button>
              </div>
            ))}
          </div>
        ) : (
          <>
            <div>本次提问：{question}</div>
            <div>
              目标模型：{model.model}（{model.provider}） · {model.baseUrl}
            </div>
            {selection && !selection.issue && (
              <div>
                授权范围：
                {count
                  ? selection.sources.map((i) => i.label).join("、")
                  : "仅本次提问"}
              </div>
            )}
            {!!selection?.options.length && (
              <details
                className="access"
                open={expanded}
                onToggle={(e) => setExpanded(e.currentTarget.open)}
              >
                <summary>选择参考资料（仅限模型获准处理的内容）</summary>
                <Choices
                  title="来源"
                  filter={{ query, setQuery }}
                  options={selection.options}
                  values={keys}
                  onChange={choose}
                />
              </details>
            )}
          </>
        )}
      </div>
      <div className="cd-dock-sheet-foot">
        {selection && (
          <div className="cd-consent-count">
            <span aria-live="polite">
              已选 {count} 项
              {!review && hidden ? "，筛选隐藏 " + hidden + " 项" : ""}
            </span>
            {count > 0 && (
              <button
                className="cd-btn cd-btn--ghost cd-btn--sm"
                onClick={() => {
                  setReview(!review);
                  title.current?.focus({ preventScroll: true });
                }}
              >
                {review ? "返回提问" : "核对已选"}
              </button>
            )}
          </div>
        )}
        <div
          className="cd-actions"
          style={{ justifyContent: "flex-end", flexWrap: "wrap" }}
        >
          <button className="cd-btn cd-btn--ghost cd-btn--sm" onClick={cancel}>
            取消
          </button>
          {save && (
            <button className="cd-btn cd-btn--sm" onClick={save}>
              仅保存为交办原话
            </button>
          )}
          {error && (
            <button className="cd-btn cd-btn--sm" onClick={reload}>
              重新预览
            </button>
          )}
          {ready && (
            <button
              className="cd-btn cd-btn--primary cd-btn--sm"
              onClick={() => send(ready)}
            >
              确认授权并发送
            </button>
          )}
          {!ready && !error && !selection?.issue && (
            <span role="status">正在核对权限…</span>
          )}
        </div>
      </div>
    </div>
  );
}
