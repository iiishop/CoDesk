import { Difference, ChangeEditor, fields } from "./Followup";
import { useRef, useState, useId } from "react";
import { useCapture } from "../components/captureSession";
import { createOperationId } from "../services/workspaceClient";
import { RowEditor } from "./RowEditor";
import {
  dateLabel,
  hasBoundPerson,
  intents,
  kinds,
  roles,
  people,
  personLabel,
  type Profiles,
  tree,
  validate,
  type Batch,
  type Props,
  type Row,
} from "./model";
import "./assignment.css";
import { useProfiles } from "./useProfiles";

export function Facts({
  row,
  save,
  profiles,
}: {
  profiles: Profiles;
  row: Row;
  save?: (row: Row) => void;
}) {
  if (row.change && !row.distinct) {
    const target = row.change.target;
    const match = row.matches?.find((m) => m.ref.id === target?.id);
    return (
      <>
        <p>
          {target
            ? "匹配已有事项 · " +
              (match?.title ?? row.title) +
              " · 版本 " +
              target.revision
            : "请选择要更新的事项"}
        </p>
        {match && (
          <p>
            {[match.assignor, match.deliverable, match.due, match.reason]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
        {target && <Difference change={row.change} />}
      </>
    );
  }
  if (row.kind === "check") return <p>{row.quote}</p>;
  return (
    <>
      <dl className="as-grid">
        <div>
          <dt>事项截止</dt>
          <dd>{dateLabel(row.due)}</dd>
        </div>
        <div>
          <dt>预期交付物</dt>
          <dd>{row.deliverable || "待确认"}</dd>
        </div>
        {Object.entries(roles).map(([role, name]) => (
          <div key={role}>
            <dt>{name}</dt>
            <dd
              className={
                row.roles?.some(
                  (r) => r.role === role && !r.entity && r.candidates?.length,
                )
                  ? "as-ambiguous"
                  : ""
              }
            >
              {people(row, role, profiles) || "待确认"}
            </dd>
          </div>
        ))}
      </dl>
      {row.waits?.map((w, i) => (
        <div className="as-source" key={w.quote + i}>
          <div className="as-head">
            <strong>
              {w.status === "partial"
                ? "部分收到"
                : w.status === "replied"
                  ? "已回复"
                  : "等待回复"}{" "}
              · {personLabel(w.person, profiles)}
            </strong>
            <small>预计 {dateLabel(w.expected)}</small>
          </div>
          <p>
            {w.body} · “{w.quote}”
          </p>
          {w.promise && (
            <label className="as-inline">
              <input
                type="checkbox"
                disabled={!save}
                checked={w.link}
                onChange={(e) =>
                  save?.({
                    ...row,
                    waits: row.waits!.map((other) =>
                      w === other ? { ...w, link: e.target.checked } : other,
                    ),
                  })
                }
              />
              关联{personLabel(w.person, profiles)}的承诺 · 有明确答复
            </label>
          )}
        </div>
      ))}
      <p>汇报对象不会获得查看权限。</p>
    </>
  );
}
type CardProps = Props & {
  batch: Batch;
  onRead: (value: Batch) => void;
  focused?: boolean;
  dock?: boolean;
};
export function AssignmentCard(props: CardProps) {
  const session = useCapture(props.workspace, props.batch.batchId);
  const batch = session.batch ?? props.batch;
  if (session.failed || !batch.assignmentSource)
    return (
      <div role="alert">
        无法核对批次。
        <button
          onClick={() =>
            void session
              .read()
              .then(props.onRead, () => session.update({ failed: true }))
          }
        >
          重新核对
        </button>
      </div>
    );
  return <Card {...props} batch={batch} session={session} />;
}
function Card({
  batch,
  workspace,
  onNavigate,
  onMutated,
  onRead,
  focused,
  dock,
  session,
}: CardProps & { session: ReturnType<typeof useCapture> }) {
  const rows = (batch.items ?? []).flatMap((it) =>
    it.assignment ? [it.assignment] : [],
  );
  const group = useId();
  const inspector = useRef<HTMLElement>(null);
  const previewList = useRef<HTMLDivElement>(null);
  const [id, focus] = useState("");
  const [mode, set] = useState<{ view: string; digest: string; rev: number }>({
    view: "",
    digest: "",
    rev: 0,
  });
  const [error, warn] = useState("");
  const reviewRequired =
    batch.state === "pending" && !!session.assignmentNeedsReview;
  const view =
    reviewRequired && mode.view !== "reject"
      ? ""
      : mode.digest === batch.digest && mode.rev === batch.rev
        ? mode.view
        : "";
  function show(view: string) {
    set({ view, digest: batch.digest, rev: batch.rev });
    warn("");
  }
  const source = batch.assignmentSource!;
  const stamp = new Date(source.at).toLocaleString("zh-CN", {
    timeZone: source.zone,
    dateStyle: "long",
    timeStyle: "short",
  });
  const followup = rows.some((r) => r.change);
  const conflicted = batch.state === "conflicted" || reviewRequired;
  const pending = batch.state === "pending" && !reviewRequired;
  const chosen = rows.filter((r) => r.selected);
  const preview = pending && view === "preview";
  const bound = rows.some(hasBoundPerson);
  const profiles = useProfiles(workspace, bound ? batch : undefined, preview);
  const list = preview || batch.state === "applied" ? chosen : rows;
  const current = list.find((r) => r.id === id) ?? list[0];
  const busy = !!session.busy || !!session.loading;
  const locate = (item: string) =>
    onNavigate("workitems", { params: { item } });
  function jump(batch: string) {
    onNavigate("workspace", { params: { tab: "batches", batch } });
  }
  async function recheck(operationId: string) {
    const latest = await workspace.showBatch(batch.batchId);
    if (
      latest.batchId !== batch.batchId ||
      latest.rev < batch.rev ||
      !latest.digest ||
      !latest.assignmentSource ||
      !["pending", "conflicted"].includes(latest.state)
    )
      throw Error("批次已变化");
    return workspace.recheckAssignment(
      operationId,
      latest.batchId,
      latest.rev,
      latest.digest,
    );
  }
  async function send(action: string, next?: Row[]) {
    const problem = next
      ? validate(next)
      : action === "apply"
        ? validate(rows, true)
        : "";
    if (problem) return warn(problem);
    const base = {
      operationId: createOperationId("assignment"),
      batchId: batch.batchId,
      digest: batch.digest,
      rev: batch.rev,
    };
    const writing = session.write(batch, async () =>
      next
        ? workspace.editAssignment({ ...base, rows: next })
        : action === "recheck"
          ? recheck(base.operationId)
          : workspace.reviewBatch({ ...base, action, skip: [] }),
    );
    if (!writing) return;
    try {
      const fresh = await writing;
      // A rejected apply may leave the same pending snapshot. Both surfaces
      // must retire that preview until the authoritative comparison changes.
      if (
        followup &&
        action === "apply" &&
        fresh.state === "pending" &&
        fresh.rev === batch.rev &&
        fresh.digest === batch.digest
      )
        session.update({ assignmentNeedsReview: true, warning: "" });
      show("");
      onRead(fresh);
      onMutated();
      if (action === "revert" && fresh.compensation) jump(fresh.compensation);
      else if (action === "revert" && fresh.state === "applied")
        warn("存在后续引用，未撤销。");
    } catch {
      warn("操作结果未知，请重新核对。");
    }
  }
  function choose(row: Row, target: NonNullable<Row["change"]>["target"]) {
    save({
      ...row,
      selected: false,
      distinct: !target,
      change: { ...row.change!, target, waitIndex: 0 },
    });
  }
  function save(row: Row) {
    void send(
      "edit",
      rows.map((r) => (r.id === row.id ? row : r)),
    );
  }
  const status: Record<string, string> = {
    pending: "待审批 · 尚未写入",
    applied: "已生效",
    rejected: "已拒绝",
    reverted: "已撤销",
    conflicted: "存在冲突 · 未生效",
  };
  return (
    <article
      className={
        "assignment cd-batch-card" + (focused ? " is-highlighted" : "")
      }
      aria-label="确认交办事项"
    >
      <fieldset disabled={busy}>
        <div className="as-head">
          <h3>{preview ? "核对所选内容" : "确认交办事项"}</h3>
          <small>
            {status[batch.state] ?? "待核对"} · v{batch.rev}
          </small>
          {dock && (
            <button onClick={() => jump(batch.batchId)}>待审批与提醒</button>
          )}
        </div>
        <div className="as-source">
          <div className="as-head">
            <strong>我的原话 · {intents[source.intent] || "待核对"}</strong>
            <small>
              Personal Agent · {stamp} · {source.zone}
              {!dock && source.messageId && (
                <button
                  onClick={() => {
                    const request = new CustomEvent(
                      "codesk:locate-assignment",
                      { detail: source.messageId, cancelable: true },
                    );
                    if (window.dispatchEvent(request))
                      warn("原对话已不可用，可在上方核对原话。");
                  }}
                >
                  回到消息
                </button>
              )}
            </small>
          </div>
          {source.body}
        </div>
        {preview ? (
          <div className="as-preview" tabIndex={-1} ref={previewList}>
            {tree(chosen).map(({ row }) => (
              <section key={row.id}>
                <strong>{row.title}</strong> ·{" "}
                {row.change && !row.distinct
                  ? "更新 · " + fields[row.change.kind]
                  : kinds[row.kind]}
                {row.parent &&
                  " · 属于「" +
                    rows.find((r) => r.id === row.parent)?.title +
                    "」"}
                {row.blockedBy?.map((dep) => (
                  <span key={dep}>
                    {" "}
                    · 依赖「{rows.find((r) => r.id === dep)?.title}」
                  </span>
                ))}
                <Facts profiles={profiles} row={row} />
              </section>
            ))}
            <p>
              {followup ? "仅采纳以上内容。" : "仅创建以上内容。"}
              本次不授权、不发送。
            </p>
          </div>
        ) : reviewRequired ? null : (
          <div className="as-columns">
            <section>
              <div className="as-head">
                <strong>
                  {pending
                    ? followup
                      ? "待核对的变更"
                      : "AI 建议的安排"
                    : "事项明细"}
                </strong>
                <small>
                  已勾选 {chosen.length} / {rows.length}
                </small>
              </div>
              <p>选中名称可查看详情。</p>
              {tree(list).map(({ row, depth }) => (
                <div
                  className={"as-row" + (row === current ? " current" : "")}
                  key={row.id}
                  style={{ paddingInlineStart: 8 + Math.min(depth, 4) * 20 }}
                >
                  {pending && (
                    <input
                      type="checkbox"
                      disabled={
                        !!row.change && !row.distinct && !row.change.target
                      }
                      checked={row.selected}
                      aria-label={"采纳" + row.title}
                      onChange={() => save({ ...row, selected: !row.selected })}
                    />
                  )}
                  <button
                    className="as-name"
                    aria-pressed={row === current}
                    onClick={() => {
                      focus(row.id);
                      warn("");
                      const detail = inspector.current;
                      if (
                        detail &&
                        getComputedStyle(detail)
                          .getPropertyValue("--as-stacked")
                          .trim() === "1"
                      ) {
                        detail.focus({ preventScroll: true });
                        detail.scrollIntoView?.({ block: "start" });
                      }
                    }}
                  >
                    {row.title}
                    <small>
                      {row.change && !row.distinct
                        ? "更新 · " + fields[row.change.kind]
                        : kinds[row.kind]}
                      {row.parent &&
                        " · 上级「" +
                          rows.find((r) => r.id === row.parent)?.title +
                          "」"}
                      {row.change && !row.distinct
                        ? null
                        : row.due
                          ? " · " + dateLabel(row.due)
                          : row.kind === "work"
                            ? " · 时间待确认"
                            : ""}
                      {row.blockedBy?.map((dep) => (
                        <span key={dep}>
                          {" "}
                          · 依赖「{rows.find((r) => r.id === dep)?.title}」
                        </span>
                      ))}
                      {!!row.matches?.length &&
                        !row.distinct &&
                        !row.change?.target &&
                        " · 有相似事项"}
                    </small>
                  </button>
                  {pending && !row.change && (
                    <button
                      aria-label={"调整" + row.title}
                      onClick={() => {
                        focus(row.id);
                        show("adjust");
                      }}
                    >
                      调整
                    </button>
                  )}
                </div>
              ))}
            </section>
            {current && (
              <section ref={inspector} tabIndex={-1}>
                <div className="as-head">
                  <strong>{current.title}</strong>
                  {pending &&
                    (!current.change ||
                      current.change.target ||
                      current.distinct) && (
                      <button onClick={() => show("edit")}>编辑</button>
                    )}
                  {batch.state === "applied" && batch.applied?.[current.id] && (
                    <button
                      onClick={() => locate(batch.applied![current.id]!.id)}
                    >
                      查看事项
                    </button>
                  )}
                </div>
                <Facts
                  profiles={profiles}
                  row={current}
                  save={pending ? save : undefined}
                />
                {!!current.matches?.length && (
                  <details
                    key={current.id + batch.rev}
                    className="as-source"
                    open={!current.change?.target}
                  >
                    <summary>
                      {current.change?.target
                        ? "选择其他事项或另行创建"
                        : "核对相似事项"}
                    </summary>
                    {pending && current.change && (
                      <p>切换事项后，请核对最新值并重新勾选。</p>
                    )}
                    {current.matches.map((m) => (
                      <p key={m.ref.id}>
                        {pending && current.change && (
                          <label className="as-inline">
                            <input
                              type="radio"
                              name={group}
                              checked={current.change.target?.id === m.ref.id}
                              onChange={() => choose(current, m.ref)}
                            />
                            选择 {m.title} · {m.ref.id}
                          </label>
                        )}
                        <button onClick={() => locate(m.ref.id)}>
                          {pending && current.change ? "查看事项" : m.title}
                        </button>
                        {[m.assignor, m.deliverable, m.due, m.reason]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    ))}
                    {pending && (
                      <label className="as-inline">
                        <input
                          name={group}
                          type={current.change ? "radio" : "checkbox"}
                          checked={current.distinct}
                          onChange={() =>
                            current.change
                              ? choose(current, null)
                              : save({
                                  ...current,
                                  distinct: !current.distinct,
                                })
                          }
                        />
                        确认为不同事项，另行创建
                      </label>
                    )}
                  </details>
                )}
              </section>
            )}
          </div>
        )}
        {(error || session.warning) && (
          <p role="alert">{error || session.warning}</p>
        )}
        <div className="as-actions">
          {busy && (
            <span role="status">{preview ? "正在提交…" : "正在核对…"}</span>
          )}
          {followup && !view && (conflicted || pending) && (
            <>
              {conflicted && (
                <span role="alert">
                  {reviewRequired
                    ? "变更未生效，需重新核对最新值并勾选。"
                    : "提案已过期，未写入。请重新核对并勾选。"}
                </span>
              )}
              <button onClick={() => send("recheck")}>重新核对</button>
              {conflicted && (
                <button onClick={() => show("reject")}>拒绝更新</button>
              )}
            </>
          )}
          {pending &&
            (!view ? (
              <>
                <small>未核实的身份和日期保留待确认。</small>
                <button onClick={() => show("reject")}>
                  {followup ? "拒绝更新" : "拒绝创建"}
                </button>
                <button
                  className="primary"
                  disabled={!chosen.length}
                  onClick={() => {
                    const problem = validate(rows, true);
                    if (problem) warn(problem);
                    else {
                      show("preview");
                      requestAnimationFrame(() => {
                        previewList.current?.focus({ preventScroll: true });
                        previewList.current?.scrollIntoView?.({
                          block: "start",
                        });
                      });
                    }
                  }}
                >
                  核对所选内容
                </button>
              </>
            ) : preview ? (
              <>
                <button onClick={() => show("")}>返回修改</button>
                <button className="primary" onClick={() => send("apply")}>
                  {followup ? "确认采纳" : "确认创建"} {chosen.length} 项
                </button>
              </>
            ) : null)}
          {batch.state === "applied" &&
            !view &&
            (batch.compensation ? (
              <button onClick={() => jump(batch.compensation!)}>
                打开补偿草案
              </button>
            ) : (
              <button onClick={() => show("revert")}>整批撤销</button>
            ))}
          {(view === "reject" || view === "revert") && (
            <>
              <span>
                {view === "reject"
                  ? followup
                    ? "保留原值，不采纳本批建议。"
                    : "不创建本批任何事项。"
                  : "撤销本批 " + chosen.length + " 项，后续手改需另行核对。"}
                原话和已有档案保留。
              </span>
              <button onClick={() => show("")}>取消</button>
              <button onClick={() => send(view)}>
                {view === "reject" ? "确认拒绝" : "确认整批撤销"}
              </button>
            </>
          )}
        </div>
      </fieldset>
      {current &&
        (view === "adjust" || view === "edit") &&
        (current.change && !current.distinct ? (
          <ChangeEditor
            workspace={workspace}
            profiles={profiles}
            row={current}
            busy={busy}
            close={() => show("")}
            save={save}
          />
        ) : (
          <RowEditor
            row={current}
            rows={rows}
            adjust={view === "adjust"}
            busy={busy}
            workspace={workspace}
            zone={source.zone}
            close={() => show("")}
            save={(rows) => send("edit", rows)}
          />
        ))}
    </article>
  );
}
