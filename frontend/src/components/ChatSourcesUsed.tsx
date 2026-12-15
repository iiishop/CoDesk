import { useRef, useState } from "react";
import type { ChatPlan } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { Ref } from "../../bindings/github.com/iiishop/CoDesk/internal/access/models";
import type { WorkspaceClient } from "../services/workspaceClient";
import { currentPermission } from "./chatLookup";
import { stamp } from "./ChatTools";
import { refKey } from "../access/catalog";

// Keep the disclosure record in the live turn only, without confirmation tokens.
export function usedSources(plan: ChatPlan) {
  const {
    model,
    channel,
    version,
    task,
    sessionId,
    scope,
    baseUrl,
    audience,
    sources,
  } = plan.request;
  return {
    request: {
      model,
      channel,
      version,
      task,
      sessionId,
      scope,
      baseUrl,
      audience,
      sources,
      question: "",
      confirmed: false,
    },
    incomplete: plan.incomplete,
    items: [
      ...(sources ?? []).map((ref, i) => ({
        ref,
        text: plan.parts?.[i] ?? "",
        label: ref.kind + " · " + ref.id + " · v" + ref.revision,
      })),
      ...(plan.context ?? []).map((v) => ({
        ref: {
          kind: v.kind === "user" ? "chat" : v.kind,
          id: v.id,
          revision: 1,
        },
        text: v.text,
        label: [
          v.kind === "user" ? "我的原话" : v.kind,
          v.source || v.id,
          stamp(v.created),
          v.sessionId,
        ].join(" · "),
      })),
    ],
  };
}
export type Trace = ReturnType<typeof usedSources>;
export function ChatSourcesUsed({
  trace,
  workspace,
  exclude,
}: {
  trace: Trace[];
  workspace: WorkspaceClient;
  exclude: (ref: Ref) => void;
}) {
  const [open, setOpen] = useState(false);
  const [names, setNames] = useState(new Map<string, string>());
  const [error, setError] = useState(false);
  const [removed, setRemoved] = useState<string[]>([]);
  const seq = useRef(0);
  if (!trace.some((t) => t.items.length || t.incomplete)) return null;
  return (
    <details
      onToggle={async (e) => {
        const n = ++seq.current;
        setOpen(false);
        setError(false);
        if (!e.currentTarget.open) return;
        try {
          const last = trace[trace.length - 1].request;
          const [history, access] = await Promise.all([
            workspace.getChatHistory(),
            currentPermission(workspace, last),
          ]);
          // GetChatHistory clears the scope of a response it can no longer
          // disclose. Do not replay the live excerpts after that point.
          if (
            history.sessionId !== last.sessionId ||
            !history.messages?.some(
              (m) =>
                m.task === last.task &&
                m.sender === "assistant" &&
                !!m.scopeLabel &&
                !!m.text,
            )
          )
            throw Error();
          const available = new Set(
            access.items?.filter((i) => i.selectable).map((i) => refKey(i.ref)),
          );
          if (
            trace.some((t) =>
              t.request.sources?.some((r) => !available.has(refKey(r))),
            )
          )
            throw Error();

          if (seq.current === n) {
            setNames(
              new Map(access.items?.map((i) => [refKey(i.ref), i.label])),
            );
            setOpen(true);
          }
        } catch {
          if (seq.current === n) setError(true);
        }
      }}
    >
      <summary>本轮取材 · {trace.length} 次调用</summary>
      {error && <p role="status">当前无法核对许可。</p>}
      {open &&
        trace.map(({ request, items, incomplete }, i) => (
          <section key={request.task}>
            <strong>
              第 {i + 1} 次 · {request.model} · {request.baseUrl}
            </strong>
            {incomplete && <p>仅使用了部分资料</p>}
            {!items.length && <p>仅问题</p>}
            {items.map(({ ref, text, label }, index) => (
              <div key={refKey(ref)} className="cd-plan-question">
                <div>
                  {index < (request.sources?.length ?? 0) && <strong>来源 {index + 1} · </strong>}
                  {names.has(refKey(ref)) && names.get(refKey(ref)) + " · "}
                  {label}
                </div>
                <div>{text}</div>
                {!["file", "link", "image"].includes(ref.kind) && (
                  <button
                    className="cd-chat-action"
                    disabled={removed.includes(refKey(ref))}
                    onClick={() => {
                      exclude(ref);
                      setRemoved((old) => [...old, refKey(ref)]);
                    }}
                  >
                    {removed.includes(refKey(ref))
                      ? "已从下次提问排除"
                      : "下次提问排除"}
                  </button>
                )}
              </div>
            ))}
          </section>
        ))}
    </details>
  );
}
