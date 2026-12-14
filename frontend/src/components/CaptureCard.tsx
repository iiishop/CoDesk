import { SelfNameChange } from "./SelfNameChange";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type {
  Batch,
  BatchItem,
  Ref,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { createOperationId, formatDateTime, type WorkspaceClient } from "../services/workspaceClient";
import type { AppRoute, NavigateOptions } from "../state/router";
import { capturePreview, reuseOnly, snapshotText } from "./capturePreview";
import { ChevronDownIcon, DocumentIcon, EditIcon, InboxIcon } from "./Icons";

import { useCapture } from "./captureSession";
import "../styles/capture.css";

export interface CaptureProps {
  workspace: WorkspaceClient;
  id: string;
  dock?: boolean;
  focused?: boolean;
  refreshTick?: number;
  onNavigate: (route: AppRoute, options?: NavigateOptions) => void;
  onMutated: () => void;
  onReviewed?: (state: string) => void;
}

function Dialog({
  title,
  close,
  children,
  focusTitle = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  focusTitle?: boolean;
}) {
  const heading = useRef<HTMLElement>(null);
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    if (focusTitle) {
      heading.current?.focus({ preventScroll: true });
      el.scrollTop = 0;
    } else {
      el.querySelector<HTMLElement>("input:not([readonly]), textarea, button")?.focus();
    }
    return () => el.close();
  }, [focusTitle]);
  return (
    <dialog
      ref={ref}
      className="cd-modal-card capture-dialog"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      <strong ref={heading} tabIndex={focusTitle ? -1 : undefined}>
        {title}
      </strong>
      {children}
    </dialog>
  );
}

const sourceKinds: Record<string, string> = {
  document: "文档",
  exchange: "交流记录",
  entity: "档案",
  claim: "关系与事实",
  commitment: "承诺",
  work_item: "工作事项",
  organization_relation: "组织关系",
  entry: "目录项",
  knowledge_record: "知识记录",
};
const decisions = [
  ["keep_both", "保留两者"],
  ["keep_existing", "保留旧值"],
  ["use_new", "采用新值"],
] as const;
const carriers = [
  ["exchange", "交流记录"],
  ["document", "Markdown 文档"],
] as const;
type Modal = "source" | "view" | "revert" | "reject";
export function CaptureCard(props: CaptureProps) {
  const { workspace, id, dock, refreshTick } = props;
  const session = useCapture(workspace, id);
  const { read, batch, failed, loading } = session;
  useLayoutEffect(() => {
    if (dock) void read().catch(() => undefined);
  }, [dock, read, refreshTick]);
  if (failed)
    return (
      <div role="alert">
        未能加载明细，请重试后再审批。
        <button disabled={loading} onClick={() => void read().catch(() => undefined)}>
          重试加载
        </button>
      </div>
    );
  if (!batch) return <div role="status">正在加载批次明细…</div>;
  const original = batch.items?.find((i) => i.source);
  if (!original) return null;
  return <Detail {...props} key={batch.state} batch={batch} session={session} original={original} />;
}

function Detail({
  batch,
  original,
  session,
  workspace,
  id,
  dock,
  focused,
  onNavigate,
  onMutated,
  onReviewed,
}: CaptureProps & {
  batch: Batch;
  original: BatchItem;
  session: ReturnType<typeof useCapture>;
}) {
  const { skips, choices, edit, update, write, warning } = session;
  const busy = !!(session.busy || session.loading);
  const items = batch.items ?? [];
  const [modal, setModal] = useState<Modal>();
  const root = useRef<HTMLElement>(null);
  useEffect(() => setModal(undefined), [batch.rev, batch.digest]);
  const pane = dock ? "dock" : "inbox";
  const open = session.groups[pane];
  const setOpen = (next: Record<string, boolean>) =>
    update({ groups: { ...session.groups, [pane]: next } });
  useLayoutEffect(() => {
    if (dock) {
      const pane = root.current?.closest(".cd-dock-chat-body");
      if (pane && !root.current?.closest(".cd-dock-chat-card")?.nextElementSibling)
        pane.scrollTop = pane.scrollHeight;
    }
  }, [dock]);
  const {
    selection,
    locked,
    checked,
    included,
    byRef,
    writable,
    count,
    reason,
    active,
    written,
    title,
    meta,
    summary,
  } = capturePreview(batch, original, session);
  const stamp = { batchId: id, rev: batch.rev, digest: batch.digest };
  function mutate(send: () => Promise<Batch>, review = false) {
    const request = write(batch, send);
    if (!request) return;
    void request.then(
      (fresh) => {
        if (review && fresh.state !== "pending") onReviewed?.(fresh.state);
        if (review || fresh.state !== batch.state) onMutated();
      },
      () => {
        if (review) onMutated();
      },
    );
  }
  function review(action: "apply" | "reject" | "revert") {
    setModal(undefined);
    mutate(
      () =>
        workspace.reviewBatch({
          ...stamp,
          operationId: createOperationId("rev"),
          action,
          skip: action === "apply" ? [...selection.skipIds] : [],
          ...(action === "apply" && Object.keys(selection.resolutions).length
            ? { resolutions: selection.resolutions }
            : {}),
        }),
      true,
    );
  }
  function goTo(ref: Ref, i?: BatchItem) {
    setModal(undefined);
    if (ref.kind === "document") onNavigate("documents", { params: { doc: ref.id } });
    else if (ref.kind === "exchange") {
      const participant = i?.participants
        ?.map(byRef)
        .find((p) => p?.profile?.kind === "person" && batch.applied?.[p.id]);
      const entity = participant && batch.applied?.[participant.id]?.id;
      onNavigate("organization", {
        params: { tab: "exchanges", exchange: ref.id, ...(entity ? { entity } : {}) },
      });
    } else if (ref.kind === "entity") onNavigate("organization", { params: { entity: ref.id } });
    else if (ref.kind === "commitment")
      onNavigate("organization", { params: { tab: "commitments", commitment: ref.id } });
    else if (ref.kind === "claim") {
      const subject = i?.subjectId;
      const entity = subject?.startsWith("@") ? batch.applied?.[subject.slice(1)]?.id : subject;
      onNavigate("organization", { params: { tab: "timeline", ...(entity ? { entity } : {}) } });
    } else if (ref.kind === "work_item") onNavigate("workitems", { params: { item: ref.id } });
    else if (ref.kind === "organization_relation") onNavigate("organization");
    else if (ref.kind === "knowledge_record")
      onNavigate("documents", { params: { tab: "knowledge", record: ref.id } });
    else if (ref.kind === "knowledge_type")
      onNavigate("documents", { params: { tab: "knowledge", type: ref.id } });
    else onNavigate("documents");
  }
  function inbox(batchId: string) {
    onNavigate("workspace", { params: { tab: "batches", batch: batchId } });
  }
  const source = original.source!;
  const viewSource = <button onClick={() => setModal("source")}>查看原话</button>;
  function row(i: BatchItem) {
    const cascade = selection.cascadedBy.get(i.id);
    const conflict = i.before || i.priorClaim;
    const editing = edit?.id === i.id && edit.dock === !!dock;
    const editableBody = i.kind !== "claim" || !!i.value;
    const invalid =
      editing &&
      (!edit.title.trim() ||
        ((i.body || i.kind === "entity" || i.source) && !edit.body.trim()) ||
        Object.values(edit.text).some((t) => !t.trim()));
    function cancel() {
      if (!busy) update({ edit: undefined, warning: "" });
    }
    return (
      <div key={i.id} className="capture-item">
        <div className="capture-line">
          <input
            type="checkbox"
            aria-label={"选择变更项 " + i.title}
            checked={checked(i)}
            disabled={busy || !!edit || !!i.source || locked(i)}
            onChange={() => {
              const next = new Set(skips);
              if (!next.delete(i.id)) next.add(i.id);
              update({ skips: next });
            }}
          />
          <div className="capture-label">
            <span>{title(i)}</span>
            <small className={i.layer === "inference" ? "inferred" : ""}>
              {cascade
                ? "已随「" + items.find((x) => x.id === cascade)?.title + "」跳过"
                : meta(i).filter(Boolean).join(" · ")}
            </small>
            {i.reason && <small>{i.reason}</small>}
          </div>
          <button
            aria-label={"编辑" + i.title}
            disabled={busy || !included(i) || (!!edit && !editing)}
            onClick={() =>
              update({
                edit: {
                  dock: !!dock,
                  id: i.id,
                  title: i.title,
                  body: i.body,
                  text: Object.fromEntries(
                    Object.entries(i.values ?? {}).flatMap(([k, v]) =>
                      v && !v.ref ? [[k, v.text]] : [],
                    ),
                  ),
                },
              })
            }
          >
            <EditIcon />
          </button>
        </div>
        {editing && (
          <Dialog title={"编辑" + i.title} close={cancel}>
            <label>
              标题
              <input
                readOnly={i.kind === "entity"}
                value={edit.title}
                onChange={(e) => update({ edit: { ...edit, title: e.target.value } })}
              />
            </label>
            {editableBody && (
              <label>
                {i.kind === "entity" ? "简介" : i.kind === "claim" ? i.title : "正文"}
                <textarea
                  rows={i.source ? 5 : 2}
                  value={edit.body}
                  onChange={(e) => update({ edit: { ...edit, body: e.target.value } })}
                />
              </label>
            )}
            {Object.entries(edit.text).map(([k, v]) => (
              <label key={k}>
                {k}
                <input
                  value={v}
                  onChange={(e) =>
                    update({ edit: { ...edit, text: { ...edit.text, [k]: e.target.value } } })
                  }
                />
              </label>
            ))}
            {invalid && <small role="alert">内容不能为空，请补充后保存。</small>}
            {warning && <small role="alert">{warning}</small>}
            <div className="capture-actions">
              <button disabled={busy} onClick={cancel}>
                取消
              </button>
              <button
                className="primary"
                disabled={busy || !!invalid}
                onClick={() =>
                  mutate(() =>
                    workspace.editBatch({
                      ...stamp,
                      operationId: createOperationId("edit"),
                      itemId: i.id,
                      title: edit.title,
                      body: edit.body,
                      text: edit.text,
                    }),
                  )
                }
              >
                保存
              </button>
            </div>
          </Dialog>
        )}
        {conflict && checked(i) && (
          <div className="capture-warning">
            <div className="capture-compare">
              <div>
                已有记录<p>{i.priorClaim?.value || i.priorClaim?.objectId || snapshotText(i.before)}</p>
              </div>
              <div>
                本次原话<p>{source.body}</p>
              </div>
            </div>
            <div className="capture-line" role="radiogroup" aria-label={i.title + "冲突"}>
              {decisions.map(([value, label]) => (
                <label key={value}>
                  <input
                    type="radio"
                    disabled={busy}
                    checked={choices[i.id] === value}
                    onChange={() => update({ choices: { ...choices, [i.id]: value } })}
                  />
                  {label}
                </label>
              ))}
            </div>
            <small>
              {choices[i.id] === "keep_existing"
                ? "保留原记录，跳过这项变更。"
                : choices[i.id] === "use_new"
                  ? "采用新值并保留历史。"
                  : "保留两者会新增待核实推断。"}
            </small>
          </div>
        )}
      </div>
    );
  }
  function group(label: string, rows: BatchItem[]) {
    if (!rows.length) return null;
    const expanded = open[label] ?? (!dock || rows.some((i) => i.priorClaim || i.before));
    const selected = rows.filter(included);
    return (
      <section>
        <button
          className="capture-fold"
          aria-expanded={expanded}
          onClick={() => setOpen({ ...open, [label]: !expanded })}
        >
          <ChevronDownIcon />
          {label}
          <small>
            {rows.every(reuseOnly)
              ? "复用 " + selected.length + " 份"
              : selected.length + " / " + rows.length}
          </small>
        </button>
        {expanded ? (
          <div className="capture-rows">{rows.map(row)}</div>
        ) : (
          <small className="capture-summary">{summary(selected)}</small>
        )}
      </section>
    );
  }
  return (
    <article
      ref={root}
      className={"capture " + (dock ? "capture-dock" : focused ? "cd-batch-card is-highlighted" : "cd-batch-card")}
      aria-label="对话沉淀"
      aria-busy={busy}
    >
      {batch.state === "pending" ? (
        <>
          {items.filter(i => i.profile?.aliases?.some(a => a.scope === "self_name")).map(i => (
            <SelfNameChange key={i.id} item={i} workspace={workspace} quote={source.body} />
          ))}
          <div className="capture-line">
            <strong>确认沉淀 · {writable.length} 项</strong>
            {dock ? (
              <button onClick={() => inbox(id)}>
                <InboxIcon size={14} />
                在工作台查看
              </button>
            ) : (
              viewSource
            )}
          </div>
          <section>
            <div className="capture-line">
              <div className="capture-segments" role="group" aria-label="原件载体">
                {carriers.map(([kind, label]) => (
                  <button
                    key={kind}
                    disabled={busy || !!edit}
                    aria-pressed={original.kind === kind}
                    onClick={() => {
                      if (kind !== original.kind)
                        mutate(() =>
                          workspace.editBatch({
                            ...stamp,
                            operationId: createOperationId("edit"),
                            itemId: original.id,
                            title: original.title,
                            body: original.body,
                            carrier: kind,
                          }),
                        );
                    }}
                  >
                    {kind === "document" ? (
                      <DocumentIcon size={14} />
                    ) : (
                      <svg
                        viewBox="0 0 16 16"
                        width="14"
                        height="14"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.4"
                      >
                        <path d="M2 2h12v10H6l-4 2zM5 5h6M5 8h4" />
                      </svg>
                    )}
                    {label}
                  </button>
                ))}
              </div>
              {!dock && <small>来自 Personal Agent 对话</small>}
            </div>
            {row(original)}
          </section>
          {group(
            "组织与人物",
            items.filter((i) => i.kind === "entity"),
          )}
          {group(
            "关系与时间线",
            items.filter((i) => i.kind === "claim"),
          )}
          {group(
            "跟进与开放知识",
            items.filter((i) => !i.source && i.kind !== "entity" && i.kind !== "claim"),
          )}
          {(reason || selection.cascadedBy.size > 0) && (
            <small role="status">
              {reason || "另有 " + selection.cascadedBy.size + " 项依赖未选内容，将一并跳过。"}
            </small>
          )}
          <div className="capture-line">
            {dock ? (
              viewSource
            ) : (
              <small>
                已选 {count} / {writable.length} 项
              </small>
            )}
            <div className="capture-actions">
              <button disabled={busy || !!edit} onClick={() => setModal("reject")}>
                暂不沉淀
              </button>
              <button className="primary" disabled={busy || !!reason} onClick={() => review("apply")}>
                {count === writable.length
                  ? "全部采纳"
                  : "采纳所选 (" + count + "/" + writable.length + ")"}
              </button>
            </div>
          </div>
        </>
      ) : batch.state === "applied" ? (
        <>
          <strong role="status">已沉淀至工作空间</strong>
          <div>
            {original.title}
            <small>
              {original.kind === "exchange" ? "交流记录" : "Markdown 文档"} · 已生效 {written} 项
              {batch.skipped?.length ? " · 跳过 " + batch.skipped.length + " 项" : ""}
            </small>
          </div>
          {(batch.compensation || !!batch.blockedBy?.length) && (
            <div className="capture-warning" role="status">
              <strong>未撤销，整批仍生效</strong>
              {batch.compensation && (
                <div>
                  已有后续修改，请核对当前现值与拟恢复值。
                  <button onClick={() => inbox(batch.compensation!)}>打开补偿草案</button>
                </div>
              )}
              {batch.blockedBy?.map((ref) => (
                <div key={ref.kind + ref.id}>
                  后续引用 · {sourceKinds[ref.kind] ?? ref.kind} <small>{ref.id}</small>
                  <button onClick={() => goTo(ref)}>查看引用</button>
                </div>
              ))}
            </div>
          )}
          <div className="capture-actions">
            <button onClick={() => setModal("view")}>查看</button>
            {!batch.compensation && (
              <button disabled={busy} onClick={() => setModal("revert")}>
                撤销回滚
              </button>
            )}
          </div>
        </>
      ) : batch.state === "conflicted" ? (
        <>
          <strong role="status">整批未生效</strong>
          <div className="capture-warning">
            审批期间数据发生变化，核对后请重新发起整理。
            {Object.entries(batch.latest ?? {}).map(([k, v]) => (
              <p key={k}>最新值 · {snapshotText(v)}</p>
            ))}
          </div>
          <div className="capture-line">
            {viewSource}
            <button disabled={busy} onClick={() => void session.read().catch(() => undefined)}>
              刷新最新值
            </button>
          </div>
        </>
      ) : (
        <>
          <strong>{original.title}</strong>
          <div role="status">
            {batch.state === "reverted"
              ? "已整批撤销 · 对话原话仍保留"
              : batch.state === "rejected"
                ? "已驳回 · 未写入工作空间"
                : "草案 · 未生效"}
          </div>
          {viewSource}
        </>
      )}
      {warning && <div role="alert">{warning}</div>}
      {modal && (
        <Dialog
          focusTitle={modal === "source"}
          title={
            modal === "source"
              ? "本轮原话"
              : modal === "view"
                ? "已生效的变更"
                : modal === "reject"
                  ? "暂不沉淀？"
                  : "撤销整批变更？"
          }
          close={() => setModal(undefined)}
        >
          {modal === "source" ? (
            <>
              <small>消息时间 · {formatDateTime(source.section)}</small>
              <div style={{ whiteSpace: "pre-wrap" }}>{source.body}</div>
              <details>
                <summary>原始时间与引用哈希</summary>
                <div>{source.section}</div>
                {source.quoteHash}
              </details>
            </>
          ) : modal === "view" ? (
            <>
              {active.map((i) => {
                const ref = batch.applied?.[i.id];
                return ref ? (
                  <button key={i.id} onClick={() => goTo(ref, i)}>
                    {title(i)}
                  </button>
                ) : (
                  <div key={i.id}>{title(i)}</div>
                );
              })}
              {viewSource}
            </>
          ) : modal === "reject" ? (
            "将驳回整批提案，不写入工作空间。对话原话仍保留。"
          ) : (
            "将撤销本批生效的 " +
            written +
            " 项变更。原话和复用的档案保留。若有后续修改或引用，整批将暂停撤销。"
          )}
          <div className="capture-actions">
            <button onClick={() => setModal(undefined)}>
              {modal === "view" || modal === "source" ? "关闭" : "取消"}
            </button>
            {(modal === "reject" || modal === "revert") && (
              <button className="primary" disabled={busy} onClick={() => review(modal)}>
                {modal === "reject" ? "确认驳回" : "确认整批撤销"}
              </button>
            )}
          </div>
        </Dialog>
      )}
    </article>
  );
}
