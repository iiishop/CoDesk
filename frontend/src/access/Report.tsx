import { People } from "./Roster";
import { useLayoutEffect, useRef, useState } from "react";
import { type EditorProps, refKey } from "./catalog";
import { Choices } from "./Choices";
import { useOperation } from "./useOperation";
import type { AudienceReport } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";

type Ticket = Pick<AudienceReport, "token" | "audience">;
function verify(result: AudienceReport, ids: string[]) {
  const actual = result.audience ?? [];
  if (
    !result.token ||
    !result.body.trim() ||
    actual.length !== ids.length ||
    !ids.every((id) => actual.includes(id))
  )
    throw Error();
  return result;
}
function save(body: string) {
  if (!body.trim()) throw Error();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob([body], { type: "text/plain;charset=utf-8" }),
  );
  link.download = "报告.txt";
  try {
    link.click();
  } finally {
    URL.revokeObjectURL(link.href);
  }
}
export function Report({
  api,
  data,
  fail,
  close,
  brief,
}: EditorProps & { brief?: boolean }) {
  const [period, setPeriod] = useState(brief ? "daily" : "");
  const periodName =
    period === "daily" ? "日报" : period === "weekly" ? "周报" : "报告";
  const items = data.items.filter((i) => i.selectable);
  const [keys, select] = useState<string[]>([]);
  const [chosen, choose] = useState<string[]>([]);
  const [separate, split] = useState(false);
  const [enabled, enable] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [visible, show] = useState<AudienceReport>();
  const [projection, project] = useState(false);
  const { busy, run, cancel } = useOperation();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus();
  }, [confirm, visible, projection, busy]);
  const identities = data.identitiesList.filter(
    (i) =>
      i.selector.kind === "person" ||
      (i.memberIds?.length && i.memberIds.every((id) => data.names.has(id))),
  );
  const audience = [
    ...new Set(
      identities
        .filter((i) => chosen.includes(i.key))
        .flatMap((i) =>
          i.selector.kind === "person" ? [i.selector.id] : (i.memberIds ?? []),
        ),
    ),
  ];
  const refs = items.filter((i) => keys.includes(i.key)).map((i) => i.ref);
  function back() {
    cancel();
    show(undefined);
    setConfirm(false);
    setTickets([]);
    project(false);
  }
  function generate() {
    const groups =
      separate && audience.length > 1 ? audience.map((id) => [id]) : [audience];
    void run(
      "正在核对权限并生成…",
      async (signal) => {
        const versions: Ticket[] = [];
        for (const ids of groups) {
          signal.throwIfAborted();
          const request = {
            channel: data.channel,
            version: data.draft.version,
            refs,
            audience: ids,
            confirmed: !!period || ids.length > 0,
          };
          const pending = period
            ? api.GenerateBriefReport(period, request)
            : api.GenerateReport(request);
          const abort = () => {
            if ("cancel" in pending && typeof pending.cancel === "function")
              void Promise.resolve(pending.cancel()).catch(() => {});
          };
          signal.addEventListener("abort", abort);
          try {
            const { token } = verify(await pending, ids);
            versions.push({ token, audience: ids });
          } finally {
            signal.removeEventListener("abort", abort);
          }
        }
        signal.throwIfAborted();
        const first = verify(
          await api.ViewReport(versions[0].token),
          groups[0],
        );
        return { versions, first };
      },
      ({ versions, first }) => {
        setTickets(versions);
        show(first);
        setConfirm(false);
      },
      fail,
    );
  }
  function view(ticket: Ticket, onlyBody = false) {
    show(undefined);
    void run(
      "正在核对权限…",
      async () =>
        verify(await api.ViewReport(ticket.token), ticket.audience ?? []),
      (result) => {
        show(result);
        project(onlyBody);
      },
      fail,
    );
  }
  function download(token: string) {
    show(undefined);
    void run(
      "正在复核导出权限…",
      () => api.ExportReport(token),
      (body) => {
        save(body);
        back();
      },
      () => fail("未导出报告，原预览已失效。请重新核对。"),
    );
  }
  return (
    <section
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        if (projection && visible) view(visible);
        else if (confirm || visible || busy) back();
        else close();
      }}
    >
      <h2 tabIndex={-1} ref={heading}>
        {busy
          ? "准备报告"
          : projection
            ? "报告"
            : visible
              ? audience.length
                ? "受众报告"
                : "私人草稿"
              : confirm
                ? "确认报告受众"
                : "准备报告"}
      </h2>
      {busy ? (
        <div role="status">
          {busy}
          <button onClick={back}>
            取消{busy.includes("生成") ? "生成" : "操作"}
          </button>
        </div>
      ) : visible ? (
        projection ? (
          <>
            <article>{visible.body}</article>
            <footer>
              <button onClick={() => view(visible)}>退出受众视图</button>
            </footer>
          </>
        ) : (
          <>
            {tickets.length > 1 && (
              <div className="access-actions">
                {tickets.map((t) => (
                  <button
                    key={t.token}
                    aria-pressed={visible.token === t.token}
                    onClick={() => view(t)}
                  >
                    {data.names.get(t.audience![0])}
                  </button>
                ))}
              </div>
            )}
            <p className="access-note">
              <People data={data} title="报告受众" ids={visible.audience} />
            </p>
            {period && <strong>{periodName} · 仅预览，未发送</strong>}
            <article>{visible.body}</article>
            <small>
              本人核对来源 ·{" "}
              {visible.sources
                ?.map((s) => data.labels.get(refKey(s)))
                .filter(Boolean)
                .join("、")}
            </small>
            <footer>
              <button onClick={back}>重新选择</button>
              {!!audience.length && (
                <>
                  <small>已导出的副本可能无法追回。</small>
                  <button onClick={() => view(visible, true)}>
                    查看受众视图
                  </button>
                  <button
                    className="primary"
                    onClick={() => download(visible.token)}
                  >
                    导出当前版
                  </button>
                </>
              )}
            </footer>
          </>
        )
      ) : confirm ? (
        <>
          <p className="access-note">
            <People data={data} title="报告受众" ids={audience} />
          </p>
          <p>
            {periodName} ·{" "}
            {!audience.length
              ? "仅本人可见"
              : separate && audience.length > 1
                ? "分别生成，每人独立取材"
                : "共同版，仅使用所有受众都可知的资料"}{" "}
            · {data.model}
          </p>
          <small>按当前名单重新检索和生成，不沿用私人草稿或聊天内容。</small>
          <footer>
            <button onClick={back}>返回修改</button>
            <button className="primary" onClick={generate}>
              确认并重新生成
            </button>
          </footer>
        </>
      ) : (
        <>
          <label>
            报告类型
            <select value={period} onChange={(e) => setPeriod(e.target.value)}>
              <option value="">一般报告</option>
              <option value="daily">日报</option>
              <option value="weekly">周报</option>
            </select>
          </label>
          <div className="access-grid">
            <div>
              <Choices
                title="参考资料"
                options={items}
                values={keys}
                onChange={select}
              />
              <small>只选择取材范围，不会添加受众。</small>
            </div>
            <div>
              <Choices
                title="报告受众"
                options={identities}
                values={chosen}
                onChange={choose}
              />
              <p className="access-note">
                <People data={data} title="报告受众" ids={audience} />
              </p>
              {audience.length > 1 && (
                <label>
                  生成方式
                  <select
                    value={separate ? "separate" : "common"}
                    onChange={(e) => split(e.target.value === "separate")}
                  >
                    <option value="common">共同版</option>
                    <option value="separate">分别生成</option>
                  </select>
                </label>
              )}
            </div>
          </div>
          <label>
            处理方式
            <select
              value={enabled && data.channel ? "model" : "deny"}
              onChange={(e) => enable(e.target.value === "model")}
            >
              {data.channel && <option value="model">{data.model}</option>}
              <option value="deny">禁止 AI</option>
            </select>
          </label>
          {enabled && data.channel && (
            <small translate="no">{data.model}</small>
          )}
          <small>
            {!enabled || !data.channel
              ? "无法使用 AI 生成，请手动整理或在设置中核对模型。"
              : "只使用当前处理端获准使用的资料。换模型后需重新核对。"}
          </small>
          <footer>
            <small>
              {!keys.length
                ? "请选择参考资料。"
                : audience.length
                  ? "请先确认受众。"
                  : "仅本人可见。"}
            </small>
            <button
              className="primary"
              disabled={!enabled || !data.channel || !refs.length}
              onClick={() =>
                audience.length || period ? setConfirm(true) : generate()
              }
            >
              {audience.length || period ? "核对受众" : "生成私人草稿"}
            </button>
          </footer>
        </>
      )}
    </section>
  );
}
