import { useEffect, useMemo, useState } from "react";
import type {
  ChatRequest,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { catalog, type Catalog } from "../access/catalog";
import { Choices } from "../access/Choices";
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
  cancel,
  save,
  send,
}: Props) {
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
    let issue = "";
    if (sources.length !== fixed.length + keys.length)
      issue = "来源不可用，请移除后重新选择。";
    else if (chosen.some((c) => !sources.some((i) => matches(c, i))))
      issue = "请为每份引用的文档选择具体段落。";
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
  function reload() {
    choose(keys);
    setData(undefined);
    refresh((n) => n + 1);
  }
  return (
    <div
      className="cd-dock-sheet"
      role="dialog"
      aria-label="确认远端模型与检索范围授权"
    >
      <div className="cd-dock-sheet-head">
        <div className="cd-island-header">
          <strong>确认向远端模型发送本次提问</strong>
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
        className="cd-dock-sheet-body"
        style={{ overflowWrap: "anywhere", fontSize: 13 }}
      >
        {warning && <div role="alert">{warning}</div>}
        <div>本次提问：{question}</div>
        <div>
          目标模型：{model.model}（{model.provider}） · {model.baseUrl}
        </div>
        <div>
          授权范围：
          {selection?.sources.length
            ? selection.sources.map((i) => i.label).join("、")
            : "仅本次提问"}
        </div>
        {!!selection?.options.length && (
          <details
            className="access"
            open={chosen.some((c) => c.ref.kind === "document") || undefined}
          >
            <summary>选择参考资料（仅限模型获准处理的内容）</summary>
            <Choices
              title="来源"
              options={selection.options}
              values={keys}
              onChange={choose}
            />
          </details>
        )}
        {(selection?.issue || error) && (
          <div role="alert">{selection?.issue || error}</div>
        )}
      </div>
      <div className="cd-dock-sheet-foot">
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
