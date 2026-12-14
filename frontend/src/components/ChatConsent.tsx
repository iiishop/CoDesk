import { verifyPlan } from "./chatLookup";
import { fileLabel, fileStatus, stamp } from "./ChatTools";
import { modalLayer, dismissOnEscape } from "./overlay";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  ChatRequest,
  ChatPlan,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { Ref } from "../../bindings/github.com/iiishop/CoDesk/internal/access/models";
import { catalog, refKey, type Catalog } from "../access/catalog";
import { Choices, filterOptions } from "../access/Choices";
import {
  createOperationId,
  errorMessage,
  type WorkspaceClient,
} from "../services/workspaceClient";
import { conceal, type ReferenceChoice } from "./useChatReferences";
import {
  fragment,
  inspect,
  same,
  manualSources,
  removeSource,
  excludes,
  type SourceDraft,
} from "./chatSources";
import { CloseIcon } from "./Icons";
import "../styles/chatPlan.css";

type Props = {
  workspace: WorkspaceClient;
  model: ModelStatus;
  sessionId: string;
  question: string;
  retryRoot?: string;
  warning?: string;
  reviewOf?: string;
  lookupOf?: string;
  chosen: ReferenceChoice[];
  setChosen: Dispatch<SetStateAction<ReferenceChoice[]>>;
  draft: SourceDraft;
  update: Dispatch<SetStateAction<SourceDraft>>;
  cancel: () => void;
  save?: () => void;
  audience?: string[];
  changeAudience?: (ids: string[]) => void;
  send: (r: ChatRequest, plan: ChatPlan) => void;
};
const reasons: Record<string, string> = {
  permission: "模型、父级或来源许可不符。请核对许可后刷新。",
  unsupported: "此片段暂不能交给模型。请移除或重选。",
  stale: "引用已失效。请移除后重新选择。",
  unavailable: "无法核对，请重新选择或移除。",
  empty: "片段内容为空，请移除或重新选择。",
  duplicate: "同一片段已选，请移除重复项。",
  excluded: "来源或其依据已排除。请移除此项或明确恢复原来源。",
};
const denied = "授权不可用或已过期。请核对来源与模型权限后重新预览。";
export function ChatConsent({
  workspace,
  model,
  sessionId,
  question,
  retryRoot,
  warning,
  reviewOf,
  lookupOf,
  chosen,
  setChosen,
  draft,
  update,
  cancel,
  save,
  audience,
  changeAudience,
  send,
}: Props) {
  const heading = useRef<HTMLElement>(null);
  const issueRef = useRef<HTMLDivElement>(null);
  const locked = useRef(false);
  const [task] = useState(() =>
    retryRoot
      ? retryRoot + "_" + createOperationId("retry")
      : createOperationId("chat"),
  );
  const [data, setData] = useState<Catalog>();
  const [snapshot, setSnapshot] = useState<{ plan: ChatPlan; key: object }>();
  const [error, setError] = useState("");
  const [generation, refresh] = useState(0);
  const [review, setReview] = useState(false);
  const { checked, excluded, manualOnly, query } = draft;
  const files = useMemo(
    () => draft.files?.filter((f) => f.selected !== false),
    [draft.files],
  );
  const inputIds = useMemo(
    () =>
      files?.flatMap((f) =>
        fileStatus(f) === "ready" && f.id ? [f.id] : [],
      ) ?? [],
    [files],
  );
  const invalid = (files?.length ?? 0) !== inputIds.length;
  const docs = chosen.filter((c) => c.ref.kind === "document");
  const expanded = draft.expanded ?? !!docs.length;
  // Redacting the chip label must not request a fresh ticket for the same refs.
  const selection = JSON.stringify(manualSources(chosen, checked));
  const manual = useMemo<Ref[]>(() => JSON.parse(selection), [selection]);
  const key = useMemo(
    () => ({}),
    [
      data,
      audience,
      manual,
      inputIds,
      excluded,
      manualOnly,
      task,
      sessionId,
      question,
      model.model,
      model.baseUrl,
      reviewOf,
      lookupOf,
      workspace,
    ],
  );
  const plan = snapshot?.key === key ? snapshot.plan : undefined;
  const missing = docs.filter(
    (c) =>
      !checked.some(
        (r) =>
          r.kind === "paragraph" &&
          r.id === c.ref.id &&
          r.revision === c.ref.revision,
      ),
  );
  const local = useMemo(
    () => manual.map((r) => (data ? inspect(data, r).reason : "")),
    [data, manual],
  );
  const recipients = audience ?? [];
  const identities = data?.identitiesList ?? [];
  const unknown = recipients.some((id) => !data?.names.has(id));
  const limit = unknown
    ? "请重新核对受众成员。"
    : invalid
      ? "临时文件未就绪，请返回处理或移除。"
      : !question && !inputIds.length
        ? "请补充提问或文件。"
        : manual.length + inputIds.length > 32
          ? "每轮最多选择 32 项来源。"
          : excluded.length > 128
            ? "本轮排除已超过 128 项。"
            : "";
  const blocked = local.some(Boolean) || !!missing.length || !!limit;
  function reload() {
    setSnapshot(undefined);
    setData(undefined);
    setError("");
    refresh((n) => n + 1);
    heading.current?.focus();
  }
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    let live = true;
    workspace.disclosure
      .AccessCatalog()
      .then(catalog)
      .then((next) => {
        if (!next.channel || !sessionId) throw Error();
        if (!live) return;
        setChosen((prev) => {
          let changed = false;
          const values = prev.map((c) => {
            const { reason, current } = inspect(next, fragment(c));
            const hidden = reason === "unavailable";
            if (!!reason === !!c.expired && hidden === !!c.concealed) return c;
            changed = true;
            if (hidden) return conceal(c);
            return {
              ...c,
              expired: !!reason,
              ...(c.concealed && current
                ? { title: current.label, concealed: false }
                : {}),
            };
          });
          return changed ? values : prev;
        });
        setData(next);
      })
      .catch(() => {
        if (live) {
          setChosen((prev) => prev.map(conceal));
          setError(denied);
        }
      });
    return () => {
      live = false;
    };
  }, [generation, workspace, sessionId]);
  // Invalidate the previous ticket before paint, including on parent-side changes.
  useLayoutEffect(() => {
    setSnapshot(undefined);
    if (!data) return;
    setError("");
    if (blocked) return;
    let live = true;
    const req: ChatRequest = {
      task,
      ...(audience?.length ? { audience } : {}),
      sessionId,
      question,
      scope: "private",
      confirmed: false,
      model: model.model,
      baseUrl: model.baseUrl,
      version: data.draft.version,
      channel: data.channel,
      ...(reviewOf
        ? { reviewOf }
        : {
            sources: manual,
            excluded,
            manualOnly,
            ...(lookupOf ? { lookupOf } : {}),
            // Enables retention for this private question. Only a subsequent
            // model lookup may return history, never the initial plan.
            ...(!manualOnly && !audience?.length && !inputIds.length
              ? { includeHistory: true }
              : {}),
            ...(inputIds.length ? { inputIds } : {}),
          }),
    };
    const timeout = window.setTimeout(
      () => {
        live = false;
        setSnapshot(undefined);
        setError("预览已过期，请重新预览。");
      },
      Math.min(
        300000,
        ...(files ?? []).map((f) =>
          f.expires ? f.expires * 1000 - Date.now() : 300000,
        ),
      ),
    );
    workspace
      .planChat(req)
      .then((next) => {
        if (!live) return;
        if (next.blocked?.length) {
          if (reviewOf || next.blocked.some((i) => !manual[i])) throw Error();
          const hidden = next.blocked.filter(
            (_, n) => (next.reasons?.[n] ?? "unavailable") === "unavailable",
          );
          if (hidden.length)
            setChosen((prev) => {
              const values = prev.map((c) =>
                !c.concealed && hidden.some((i) => same(fragment(c), manual[i]))
                  ? conceal(c)
                  : c,
              );
              return values.some((c, i) => c !== prev[i]) ? values : prev;
            });
          setSnapshot({ key, plan: { ...next, parts: null, request: req } });
          return;
        }
        verifyPlan(req, next, files);
        setSnapshot({ key, plan: next });
      })
      .catch((err) => {
        if (live)
          setError(
            errorMessage(err).includes("evidence_budget")
              ? "原话和资料超出本轮预算，请减少内容后重试。"
              : denied,
          );
      });
    return () => {
      live = false;
      clearTimeout(timeout);
    };
  }, [
    data,
    audience,
    inputIds,
    blocked,
    manual,
    excluded,
    manualOnly,
    task,
    sessionId,
    question,
    model.model,
    model.baseUrl,
    reviewOf,
    lookupOf,
    workspace,
  ]);
  const issues = local.slice();
  plan?.blocked?.forEach(
    (i, n) => (issues[i] = plan.reasons?.[n] || "unavailable"),
  );
  // Check the actual authorized text, including automatic picks. Never
  // filter a signed request in place: removal must obtain another plan.
  const refs = plan?.request.sources ?? manual;
  plan?.parts?.forEach((part, i) => {
    if (!part.trim()) issues[i] = "empty";
  });
  const pending = issues.filter(Boolean).length + missing.length;
  const ready =
    !pending && !limit && !error && plan?.request.token ? plan : undefined;
  const count =
    refs.length - issues.filter(Boolean).length + (ready?.context?.length ?? 0);
  const options = (data?.items ?? []).filter(
    (i) =>
      i.selectable &&
      !chosen.some((c) => same(fragment(c), i.ref)) &&
      !manual.some((r, n) => issues[n] === "unavailable" && same(r, i.ref)),
  );
  const visible = new Set(filterOptions(options, query).map((i) => i.key));
  const hidden = checked.filter((r) => !visible.has(refKey(r))).length;
  function remove(r: Ref) {
    update((d) => removeSource(d, r));
    if (chosen.some((c) => same(fragment(c), r)))
      setChosen((prev) => prev.filter((c) => !same(fragment(c), r)));
    if (refs.length <= 1) setReview(false);
    heading.current?.focus();
  }
  function replace(old: Ref, r: Ref) {
    setChosen((prev) =>
      prev.map((c) =>
        same(fragment(c), old)
          ? { ...c, ref: { ...c.ref, revision: r.revision }, expired: false }
          : c,
      ),
    );
    update((d) => ({
      ...d,
      checked: d.checked.map((x) => (same(x, old) ? r : x)),
      excluded: d.excluded.filter((x) => !excludes(x, r)),
    }));
    heading.current?.focus();
  }
  function toggle(keys: string[]) {
    const removed = checked.find((r) => !keys.includes(refKey(r)));
    if (removed) {
      remove(removed);
      return;
    }
    const item = options.find(
      (i) => keys.includes(i.key) && !checked.some((r) => refKey(r) === i.key),
    );
    if (!item) return;
    const r = item.ref;
    const prior = checked.find((x) => same(x, r));
    if (prior) {
      issueRef.current?.focus();
      return;
    }
    update((d) => ({
      ...d,
      checked: [...d.checked, r],
      excluded: d.excluded.filter((x) => !excludes(x, r)),
    }));
  }
  function problem(r: Ref, i: number, reason: string) {
    const { current, newer } = inspect(data!, r);
    const label =
      reason === "unavailable"
        ? "手选引用 " + (i + 1)
        : (current?.label ?? newer?.label ?? "手选引用 " + (i + 1));
    return (
      <section key={refKey(r)} className="cd-plan-problem">
        <strong>{label} · 需处理</strong>
        <div>{reasons[reason] ?? reasons.unavailable}</div>
        <details>
          <summary>核对许可</summary>
          {recipients.length ? "共同版" : "仅供本人"} · {model.model}
          。请在知悉范围核对原始资料及其父级的处理许可，修改需单独确认。
        </details>
        <button onClick={reload}>刷新重选</button>
        {newer && reason === "stale" && (
          <button
            aria-label={"替换 " + label + " 为新版"}
            onClick={() => replace(r, newer.ref)}
          >
            替换为新版 v{r.revision} → v{newer.ref.revision}
          </button>
        )}
        <button aria-label={"移除 " + label} onClick={() => remove(r)}>
          移除本项
        </button>
      </section>
    );
  }
  const hint =
    limit ||
    error ||
    (pending ? "请处理失效或未选完整的引用。" : !ready ? "正在核对预览…" : "");
  return (
    <div
      ref={modalLayer}
      aria-modal="true"
      className="cd-dock-sheet cd-chat-consent cd-plan cd-send-plan"
      role="dialog"
      aria-label="确认远端模型与检索范围授权"
      onKeyDown={dismissOnEscape(cancel)}
    >
      <div className="cd-dock-sheet-head">
        <div className="cd-island-header">
          <strong tabIndex={-1} ref={heading}>
            {reviewOf
              ? "仅整理 · 重新确认模型处理"
              : lookupOf
                ? "模型申请取材 · 重新核对并授权"
                : "确认向远端模型发送本次提问"}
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
      <div className="cd-dock-sheet-body" key={review ? "review" : "question"}>
        {!review && (
          <>
            <div>
              {model.provider} · {model.model} · {model.baseUrl} ·{" "}
              {recipients.length
                ? "共同版 · " +
                  recipients
                    .map((id) => data?.names.get(id) ?? "待核对")
                    .join("、")
                : "仅供本人"}
            </div>
            {changeAudience && (!!identities.length || !!recipients.length) && (
              <details className="access">
                <summary>
                  选择受众 ·{" "}
                  {recipients.length
                    ? recipients.length + " 人共同版"
                    : "仅本人"}
                </summary>
                <p>
                  先按共同可见范围取材，不对外发送。换人将清除旧资料与结果，分版请分别提问。
                </p>
                {identities.map((item) => {
                  const ids =
                    item.selector.kind === "person"
                      ? [item.selector.id]
                      : (item.memberIds ?? []);
                  const valid =
                    ids.length > 0 && ids.every((id) => data?.names.has(id));
                  const checked =
                    valid && ids.every((id) => recipients.includes(id));
                  return (
                    <label key={item.key}>
                      <input
                        type="checkbox"
                        disabled={!valid}
                        checked={checked}
                        onChange={() => {
                          setSnapshot(undefined);
                          changeAudience(
                            checked
                              ? recipients.filter((id) => !ids.includes(id))
                              : [...new Set([...recipients, ...ids])],
                          );
                        }}
                      />
                      {item.label} · {item.selector.id}
                      {!valid ? " · 成员待核对" : ""}
                    </label>
                  );
                })}
                {!!recipients.length && (
                  <button onClick={() => changeAudience([])}>改为仅本人</button>
                )}
              </details>
            )}
            <div className="cd-plan-question">
              本次提问：{question || "（仅临时文件，无附加问题）"}
            </div>
          </>
        )}
        {warning && <div role="alert">{warning}</div>}
        {reviewOf && <div>沿用原证据与排除，仅重试整理，不重复问答。</div>}
        {(pending > 0 || error || limit) && (
          <div role="alert" tabIndex={-1} ref={issueRef}>
            {error || limit}
            {data &&
              issues.map((reason, i) => reason && problem(refs[i], i, reason))}
            {data &&
              missing.map((c, i) => {
                const r = fragment(c),
                  info = inspect(data, r);
                return info.reason ? (
                  problem(r, manual.length + i, info.reason)
                ) : (
                  <div key={refKey(r)}>
                    <span>请先选择《{c.title}》的段落</span>
                    <button onClick={() => remove(r)}>移除本项</button>
                  </div>
                );
              })}
          </div>
        )}
        {invalid &&
          files?.map((f) => (
            <div key={f.key}>
              {f.label} · {fileLabel(f)}
            </div>
          ))}
        {!!ready?.request.inputIds?.length && (
          <div>仅发送已核对的文字，不调用工具、不自动归档。</div>
        )}
        {ready?.context?.map((v) => (
          <div key={v.kind + v.id} className="cd-plan-question">
            <strong>
              {v.kind === "link"
                ? "网页摘录"
                : v.kind === "image"
                  ? "识图结果（待核实）"
                  : v.kind === "file"
                    ? "临时文件"
                    : "我的原话"}{" "}
              · {v.source ?? v.id}
            </strong>
            <div>
              {stamp(v.created)} · 会话 {v.sessionId} · {v.id}
            </div>
            <div>{v.text}</div>
            {!reviewOf && v.kind === "user" && (
              <button
                onClick={() => remove({ kind: "chat", id: v.id, revision: 1 })}
              >
                本轮移除原话
              </button>
            )}
          </div>
        ))}
        {lookupOf && ready && !count && (
          <p>没有选用资料。确认后只发送原问题，请模型澄清。</p>
        )}
        {ready && !count && <div>授权范围：仅本次提问</div>}
        {!reviewOf && !manualOnly && !files?.length && (
          <p>模型可在本次提问中继续查阅已获许可的资料。可停止，也可在答复下查看实际取材。</p>
        )}
        {refs.map((r, i) => {
          if (issues[i]) return null;
          const label = data?.labels.get(refKey(r)) ?? "来源 " + (i + 1);
          return (
            <div key={refKey(r)} className="cd-plan-row">
              <div>
                {label} ·{" "}
                {reviewOf ? "原证据" : i < manual.length ? "手选" : "自动补充"}
                {ready && (
                  <details>
                    <summary>查看原片段 · v{r.revision}</summary>
                    <div className="cd-plan-question">{ready.parts?.[i]}</div>
                  </details>
                )}
              </div>
              {!reviewOf && (
                <button aria-label={"移除 " + label} onClick={() => remove(r)}>
                  移除
                </button>
              )}
            </div>
          );
        })}
        {ready?.incomplete && (
          <div role="status">
            自动补充受数量或预算限制，未包含全部相关片段。
          </div>
        )}
        {!review && !reviewOf && (
          <>
            <label>
              <input
                type="checkbox"
                checked={!manualOnly}
                onChange={() =>
                  update((d) => ({ ...d, manualOnly: !manualOnly }))
                }
              />
              {lookupOf
                ? "按模型申请自动补充获准的相关片段"
                : "允许模型自动补充已授权资料，可随时停止"}
            </label>
            {!lookupOf && !manualOnly && !audience?.length && !inputIds.length && (
              <small>本次原话可供该模型跨会话召回。可在记忆设置中忘记。</small>
            )}
            {!!excluded.length && (
              <div>本轮已排除 {excluded.length} 项，自动查找不会补回。</div>
            )}
            {!!options.length && (
              <details
                className="access"
                open={expanded}
                onToggle={(e) => {
                  const open = e.currentTarget.open;
                  if (open !== expanded)
                    update((d) => ({ ...d, expanded: open }));
                }}
              >
                <summary>选择参考资料（仅限模型获准处理的内容）</summary>
                <Choices
                  title="来源"
                  filter={{
                    query,
                    setQuery: (query) => update((d) => ({ ...d, query })),
                  }}
                  options={options}
                  values={checked.map(refKey)}
                  onChange={toggle}
                />
              </details>
            )}
          </>
        )}
      </div>
      <div className="cd-dock-sheet-foot">
        <div className="cd-consent-count">
          <span aria-live="polite">
            {pending
              ? count + " 项可用，" + pending + " 项需处理"
              : hidden && !review
                ? "已选 " + count + " 项，筛选隐藏 " + hidden + " 项"
                : count + " 项可用"}
          </span>
          {pending > 0 ? (
            <button onClick={() => issueRef.current?.focus()}>
              定位处理项
            </button>
          ) : (
            count > 0 && (
              <button
                onClick={() => {
                  setReview(!review);
                  heading.current?.focus();
                }}
              >
                {review ? "返回提问" : "核对已选"}
              </button>
            )
          )}
        </div>
        <div className="cd-actions">
          {hint && (
            <span id="plan-hint">
              {pending
                ? "请先处理引用"
                : error
                  ? "预览失败"
                  : limit
                    ? "请核对来源"
                    : hint}
            </span>
          )}
          <button className="cd-btn cd-btn--ghost cd-btn--sm" onClick={cancel}>
            取消
          </button>
          {save && !recipients.length && !manual.length && !reviewOf && (
            <button className="cd-btn cd-btn--sm" onClick={save}>
              仅保存为交办原话
            </button>
          )}
          {error && (
            <button className="cd-btn cd-btn--sm" onClick={reload}>
              重新预览
            </button>
          )}
          <button
            className="cd-btn cd-btn--primary cd-btn--sm"
            disabled={!ready}
            aria-describedby={hint ? "plan-hint" : undefined}
            onClick={() => {
              if (!ready || locked.current) return;
              locked.current = true;
              send({ ...ready.request, confirmed: true }, ready);
            }}
          >
            {reviewOf ? "确认仅整理" : "确认授权并发送"}
          </button>
        </div>
      </div>
    </div>
  );
}
