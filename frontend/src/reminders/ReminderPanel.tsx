import { useEffect, useState } from "react";
import { AccessEntry } from "../access/AccessEntry";
import { useOperation } from "../access/useOperation";
import { dateLabel } from "../assignment/model";
import type {
  Board,
  EventClient,
  Reminder,
  ReminderRules,
  Item,
} from "../services/eventClient";
import type { WorkspaceClient } from "../services/workspaceClient";
import type { AppRoute, NavigateOptions } from "../state/router";
import { PrivacyPreview } from "./PrivacyPreview";
import { conditions } from "./ReminderSettings";

type Props = {
  workspace: WorkspaceClient;
  eventClient: EventClient;
  onNavigate: (route: AppRoute, options: NavigateOptions) => void;
  inbox?: Item[];
  item?: string;
  today?: boolean;
};
type Snapshot = { board: Board; rules: ReminderRules; native: string };
export function ReminderPanel(props: Props) {
  const [attempt, retry] = useState(0);
  const [filter, select] = useState("");
  const [preview, show] = useState(false);
  const [snapshot, set] = useState<Snapshot>();
  const [error, fail] = useState(false);
  const { eventClient, workspace, today, item, onNavigate } = props;
  const { busy, run, cancel } = useOperation();

  function reset() {
    cancel();
    show(false);
    set(undefined);
    fail(false);
    retry((n) => n + 1);
  }
  useEffect(() => {
    let live = true;
    async function load() {
      const [board, rules, channels] = await Promise.all([
        eventClient.reminderBoard(),
        eventClient.getReminderRules(),
        today ? eventClient.channels().catch(() => null) : null,
      ]);
      if (live)
        set({ board, rules, native: channels?.native ?? "unavailable" });
    }
    load().catch(() => {
      if (live) fail(true);
    });
    return () => {
      live = false;
    };
  }, [eventClient, today, attempt]);

  if (error)
    return (
      <p role="alert">
        交办提醒暂不可用。<button onClick={reset}>重新核对</button>
      </p>
    );
  if (!snapshot)
    return (
      <p role="status" className="cd-hint">
        正在核对提醒…
      </p>
    );
  const { board, rules, native } = snapshot;
  const rows = (board.items ?? []).filter(
    (row) => !item || row.workId === item,
  );
  if (!today && !rows.length) return null;
  const visible = rows.filter(
    (r) =>
      !filter ||
      (filter === "today"
        ? r.condition === "near" && r.date === board.day
        : r.condition === filter),
  );
  const brief = board.briefDay === board.day ? (board.brief ?? []) : [];
  function togglePreview() {
    if (preview) {
      show(false);
      return;
    }
    // The stored brief can lose sources while the overview stays open.
    void run(
      "正在复核简报…",
      () => eventClient.reminderBoard(),
      (current) => {
        set((prev) => prev && { ...prev, board: current });
        show(current.briefDay === current.day && !!current.brief?.length);
      },
      () => {
        set(undefined);
        fail(true);
      },
    );
  }
  function source(row: Reminder) {
    void run(
      "正在核对来源…",
      async () => {
        const candidates = await workspace.queryAssignments("", board.day);
        const match = candidates.find(
          (d) => d.work.id === row.workId && d.work.revision === row.revision,
        );
        const batch =
          match &&
          [match, ...(match.history ?? [])].find(
            (d) => d.source.messageId === row.evidence,
          );
        if (!batch?.batchId) throw Error();
        return batch.batchId;
      },
      (batch) => onNavigate("workspace", { params: { tab: "batches", batch } }),
      () => {
        set(undefined);
        fail(true);
      },
    );
  }
  function entry(row: Reminder) {
    const receipt =
      row.eventId && props.inbox?.find((i) => i.eventId === row.eventId);
    return (
      <div
        className="as-head reminder-row"
        key={JSON.stringify([row.workId, row.condition, row.waitIndex])}
      >
        <div>
          <strong>{row.title}</strong>
          <p>
            {conditions.get(row.condition)}
            {row.date && " · " + dateLabel(row.date)}
            {receipt && receipt.readAt > 0 && " · 已查看"}
          </p>
          <div>{row.reason}</div>
        </div>
        <div className="as-head">
          {row.eventId && (
            <button
              onClick={() =>
                onNavigate("workspace", {
                  params: { tab: "timeline", event: row.eventId },
                })
              }
            >
              提醒记录
            </button>
          )}
          {row.evidence && (
            <button disabled={!!busy} onClick={() => source(row)}>
              查看依据
            </button>
          )}
          {item ? (
            <span>{row.next}</span>
          ) : (
            <button
              onClick={() =>
                onNavigate("workitems", { params: { item: row.workId } })
              }
            >
              {row.next || "查看事项"}
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <section className="cd-island assignment reminders" aria-label="交办提醒">
      <div className="as-head">
        <h3>交办提醒</h3>
        <div className="as-head">
          {!item && (
            <select
              aria-label="筛选提醒"
              value={filter}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">全部提醒</option>
              {Array.from(conditions, ([id, name]) => (
                <option key={id} value={id}>
                  {id === "waiting" ? "等回复" : name}
                </option>
              ))}
              <option value="today">今日截止</option>
            </select>
          )}
          {(today || item) && (
            <button
              onClick={() =>
                onNavigate("system", { sectionId: "system-reminders" })
              }
            >
              提醒设置
            </button>
          )}
        </div>
      </div>
      <small>
        {rules.enabled ? "仅提醒本人" : "主动提醒已关闭，仍可查看事项"} ·
        查看不改变事项进度
      </small>
      {visible.map(entry)}
      {!visible.length && (
        <p>
          {filter ? (
            <>
              没有符合条件的提醒。
              <button onClick={() => select("")}>清除筛选</button>
            </>
          ) : (
            "今天没有符合条件的事项。"
          )}
        </p>
      )}
      {busy && <p role="status">{busy}</p>}
      {today && (
        <>
          <div className="as-columns">
            <PrivacyPreview native={native} />
            <section>
              <div className="as-head">
                <h3>每日简报</h3>
                <small>
                  {rules.enabled && rules.brief ? rules.briefTime : "已关闭"} ·
                  仅本人
                </small>
              </div>
              <p>按本地获准记录整理，无需模型。</p>
              <p>
                {board.briefDay === board.day
                  ? brief.length
                    ? dateLabel(board.day)
                    : "暂无有效记录。"
                  : "今日简报尚未生成。"}
              </p>
              <div className="as-head">
                {brief.length > 0 && (
                  <button
                    aria-expanded={preview}
                    disabled={!!busy}
                    onClick={togglePreview}
                  >
                    {preview ? "收起简报" : "预览简报"}
                  </button>
                )}
                <AccessEntry
                  api={workspace.disclosure}
                  report
                  brief
                  onOpen={() => show(false)}
                />
              </div>
            </section>
          </div>
          {preview && (
            <section className="as-source" aria-label="私人简报">
              <strong>我的安排 · 仅本人</strong>
              {brief.map(entry)}
            </section>
          )}
        </>
      )}
    </section>
  );
}
