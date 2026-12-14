import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Insight } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { kinds, refKey } from "../access/catalog";
import { useOperation } from "../access/useOperation";
import type { WorkspaceClient } from "../services/workspaceClient";

const labels = new Map([
  ["opportunity", "共同机会"],
  ["risk", "风险"],
  ["waiting", "未回复"],
  ["omission", "遗漏"],
]);

// The workbench remounts this panel on every event or access change.
// No text or in-flight source read survives that boundary.
export function InsightPanel({ api }: { api: WorkspaceClient["insights"] }) {
  const [item, setItem] = useState<Insight>();
  const [source, show] = useState<{ index: number; text: string }>();
  const [failure, setFailure] = useState<"failed" | "retrying">();
  const [attempt, retry] = useState(0);
  const { busy, run } = useOperation();

  const retryButton = useRef<HTMLButtonElement>(null);
  const firstSource = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  useLayoutEffect(() => {
    if (!returnFocus.current) return;
    returnFocus.current = false;
    const target = failure ? retryButton.current : firstSource.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "center" });
  }, [failure, item]);

  function withdraw() {
    setItem(undefined);
    show(undefined);
    setFailure("failed");
  }

  useEffect(() => {
    let live = true;
    api
      .InsightBoard()
      .then((rows) => {
        if (!live) return;
        returnFocus.current = document.activeElement === retryButton.current;
        setItem(rows?.[0]);
        setFailure(undefined);
      })
      .catch(() => {
        if (live) withdraw();
      });
    return () => {
      live = false;
    };
  }, [api, attempt]);

  function open(button: HTMLButtonElement, id: string, index: number) {
    if (busy) return;
    show(undefined);
    if (source?.index === index) return;
    void run(
      "正在核验出处…",
      () => api.OpenInsightSource(id, index),
      (text) => show({ index, text }),
      () => {
        returnFocus.current = document.activeElement === button;
        withdraw();
      },
    );
  }

  if (failure)
    return (
      <div className="cd-notice cd-notice--error" role="alert">
        无法核验工作建议，已隐藏相关内容。
        <button
          ref={retryButton}
          className="cd-btn cd-btn--sm insight-retry"
          aria-disabled={failure === "retrying"}
          onClick={() => {
            if (failure === "retrying") return;
            setFailure("retrying");
            retry((n) => n + 1);
          }}
        >
          {failure === "retrying" ? "正在读取…" : "重新读取"}
        </button>
      </div>
    );
  if (!item) return null;
  return (
    <section
      className="cd-island assignment reminders"
      aria-label="个人工作建议"
    >
      <div className="as-head">
        <h2 className="cd-island-title">
          工作建议 · {labels.get(item.kind) ?? "待核实"}
        </h2>
        <small>AI 生成 · 仅本人可见</small>
      </div>
      <div className="as-columns">
        <div>
          <h3>依据</h3>
          <p>{item.reason}</p>
        </div>
        <div>
          <h3>建议下一步</h3>
          <p>{item.next}</p>
        </div>
      </div>
      <div className="as-actions">
        <small role="status">{busy || "查看原文"}</small>
        {item.sources?.map((ref, index) => (
          <button
            key={refKey(ref)}
            ref={index === 0 ? firstSource : undefined}
            aria-disabled={!!busy}
            aria-expanded={source?.index === index}
            onClick={(event) => open(event.currentTarget, item.id, index)}
          >
            {source?.index === index ? "收起" : ""}出处 {index + 1} ·{" "}
            {kinds[ref.kind] ?? "工作资料"}
          </button>
        ))}
      </div>
      {source && (
        <div className="as-source" aria-label="出处原文" role="region">
          {source.text}
        </div>
      )}
    </section>
  );
}
