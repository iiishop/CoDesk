import { useEffect, useState, type FormEvent } from "react";
import { useOperation } from "../access/useOperation";
import type { EventClient, ReminderRules } from "../services/eventClient";
import type { WorkspaceClient } from "../services/workspaceClient";
import "./reminders.css";

export const conditions = new Map([
  ["near", "临近截止"],
  ["waiting", "等待逾期"],
  ["blocked", "前置阻塞"],
  ["report", "待汇报"],
  ["decision", "待决策"],
]);

type Options = {
  tick: number;
  rules: ReminderRules;
  works: Map<string, string>;
};
export function ReminderSettings({
  eventClient,
  workspace,
  tick,
  onSaved,
}: {
  eventClient: EventClient;
  workspace: WorkspaceClient;
  tick: number;
  onSaved: () => void;
}) {
  const [options, set] = useState<Options>();
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  const [scope, select] = useState<{ version: number; value: string }>();
  const [saved, confirm] = useState(0);
  const { busy, run } = useOperation();
  useEffect(() => {
    let live = true;
    const day = new Date().toLocaleDateString("sv-SE");
    Promise.all([
      eventClient.getReminderRules(),
      workspace.queryAssignments("", day),
    ])
      .then(([rules, rows]) => {
        if (!live) return;
        const works = new Map(
          rows.map((d) => ["work:" + d.work.id, d.row.title]),
        );
        set({ rules, works, tick });
        fail("");
      })
      .catch(() => {
        if (!live) return;
        set(undefined);
        fail("无法读取提醒设置。");
      });
    return () => {
      live = false;
    };
  }, [workspace, eventClient, attempt, tick]);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!options || options.tick !== tick) return;
    const form = new FormData(event.currentTarget);
    const rules = {
      version: options.rules.version,
      enabled: form.has("enabled"),
      brief: form.has("brief"),
      briefTime: String(form.get("briefTime")),
      time: String(form.get("time")),
      leadDays: Number(form.get("leadDays")),
      repeat: String(form.get("repeat")),
      scope: String(form.get("scope")),
      conditions: form.getAll("conditions").map(String),
    };
    void run(
      "正在保存…",
      async () => {
        const result = await eventClient.saveReminderRules(rules);
        const current = await eventClient.getReminderRules();
        if (result.version !== current.version) throw Error();
        return current;
      },
      (current) => {
        set((prev) => prev && { ...prev, rules: current });
        confirm(current.version);
        onSaved();
      },
      () => {
        set(undefined);
        fail("规则可能已变化，保存结果未确认。请重新读取后调整。");
      },
    );
  }
  const rules = options?.rules;
  const chosen =
    scope && scope.version === rules?.version ? scope.value : rules?.scope;
  const missing = chosen?.startsWith("work:") && !options?.works.has(chosen);
  return (
    <section
      id="system-reminders"
      tabIndex={-1}
      className="cd-island assignment reminders"
      aria-label="交办提醒设置"
    >
      <div className="as-head">
        <h2 className="cd-island-title">交办提醒与每日简报</h2>
        <small>仅本人 · 本地时间</small>
      </div>
      {error ? (
        <p role="alert">
          {error}
          <button
            onClick={() => {
              fail("");
              retry((n) => n + 1);
            }}
          >
            重新读取
          </button>
        </p>
      ) : !rules ? (
        <p role="status">正在读取提醒设置…</p>
      ) : (
        <form
          key={rules.version}
          onSubmit={save}
          onChange={() => confirm(-1)}
          onReset={() => {
            confirm(0);
            select(undefined);
          }}
        >
          <fieldset
            disabled={!!busy || options.tick !== tick}
            className="as-columns"
          >
            <div>
              <h3>提醒方式</h3>
              <label>
                <input
                  type="checkbox"
                  name="enabled"
                  defaultChecked={rules.enabled}
                />
                开启主动提醒
              </label>
              <label>
                <input
                  type="checkbox"
                  name="brief"
                  defaultChecked={rules.brief}
                />
                生成每日简报
              </label>
              <label>
                简报时间
                <input
                  required
                  type="time"
                  name="briefTime"
                  defaultValue={rules.briefTime}
                />
              </label>
              <p>
                关闭主动提醒会暂停交办提醒与简报，保留规则。事项仍可在工作台查看。
              </p>
              <p>系统通知与勿扰在下方「提醒与桌面驻留」中单独设置。</p>
            </div>
            <div>
              <h3>自定义规则</h3>
              <label>
                适用事项
                <select
                  name="scope"
                  required
                  value={missing ? "" : chosen}
                  onChange={(e) =>
                    select({ version: rules.version, value: e.target.value })
                  }
                >
                  {missing && (
                    <option value="" disabled>
                      原事项不可用，请重新选择
                    </option>
                  )}
                  <option value="all">全部交办事项</option>
                  <option value="mine">我的事项</option>
                  <option value="assigned">他人交办的事项</option>
                  {Array.from(options.works, ([id, title]) => (
                    <option key={id} value={id}>
                      {options.tick === tick ? "仅 · " + title : "正在核对…"}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                每天提醒时间
                <input
                  required
                  type="time"
                  name="time"
                  defaultValue={rules.time}
                />
              </label>
              <fieldset>
                <legend>触发条件</legend>
                <div className="reminder-choices">
                  {Array.from(conditions, ([id, name]) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        name="conditions"
                        value={id}
                        defaultChecked={rules.conditions?.includes(id)}
                      />
                      {name}
                    </label>
                  ))}
                </div>
              </fieldset>
              <div className="as-grid">
                <label>
                  截止提前天数
                  <input
                    required
                    type="number"
                    name="leadDays"
                    min="0"
                    max="30"
                    defaultValue={rules.leadDays}
                  />
                </label>
                <label>
                  重复频率
                  <select name="repeat" defaultValue={rules.repeat}>
                    <option value="once">仅一次</option>
                    <option value="daily">每天一次</option>
                    <option value="weekly">每周一次</option>
                  </select>
                </label>
              </div>
              <p>提前 0 天表示截止当天。等回复按个人预计回复日判断。</p>
            </div>
          </fieldset>
          <div className="as-actions">
            <small role="status">
              {busy ||
                (saved === rules.version
                  ? "提醒设置已保存"
                  : saved === -1
                    ? "修改尚未保存"
                    : rules.enabled
                      ? "主动提醒已开启"
                      : "主动提醒已关闭")}
            </small>
            <button type="reset" disabled={!!busy}>
              取消修改
            </button>
            <button
              type="submit"
              className="primary"
              disabled={!!busy || options.tick !== tick}
            >
              保存提醒规则
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
