import { useEffect, useState } from "react";
import type { InsightRule } from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { useOperation } from "../access/useOperation";
import type { WorkspaceClient } from "../services/workspaceClient";

type Options = {
  tick: number;
  rule: InsightRule;
  model: string;
  channel: string;
};

export function InsightSettings({
  workspace,
  tick,
  onSaved,
}: {
  workspace: WorkspaceClient;
  tick: number;
  onSaved: () => void;
}) {
  const [options, set] = useState<Options>();
  const [attempt, retry] = useState(0);
  const [error, fail] = useState("");
  const { busy, run } = useOperation();

  useEffect(() => {
    let live = true;
    Promise.all([
      workspace.insights.GetInsightRule(),
      workspace.disclosure.AccessCatalog().catch(() => null),
    ])
      .then(([rule, catalog]) => {
        if (!live) return;
        set({
          tick,
          rule,
          model: catalog?.model ?? "",
          channel: catalog?.channel ?? "",
        });
        fail(catalog ? "" : "无法读取模型通道。");
      })
      .catch(() => {
        if (!live) return;
        set(undefined);
        fail("无法读取工作建议设置。");
      });
    return () => {
      live = false;
    };
  }, [workspace, tick, attempt]);

  function reload() {
    set(undefined);
    fail("");
    retry((n) => n + 1);
  }

  function save(enabled: boolean, frequency: string) {
    if (!options || options.tick !== tick) return;
    const { rule, channel } = options;
    void run(
      "正在保存…",
      () =>
        workspace.insights.SaveInsightRule({
          version: rule.version,
          enabled,
          channel: enabled ? channel : "",
          frequency,
        }),
      onSaved,
      () => {
        set(undefined);
        fail("保存结果未确认。请重新读取后再调整。");
      },
    );
  }

  return (
    <section
      className="cd-island assignment reminders"
      aria-label="个人工作建议"
    >
      <div className="as-head">
        <h2 className="cd-island-title">个人工作建议</h2>
        <small>仅本人工作台可见</small>
      </div>
      {error && (
        <p role="alert">
          {error}
          <button onClick={reload}>重新读取</button>
        </p>
      )}
      {options ? (
        <Controls
          key={JSON.stringify([options.rule.version, options.channel])}
          options={options}
          busy={busy}
          stale={options.tick !== tick}
          save={save}
        />
      ) : (
        !error && <p role="status">正在读取工作建议设置…</p>
      )}
    </section>
  );
}

function Controls({
  options,
  busy,
  stale,
  save,
}: {
  options: Options;
  busy: string;
  stale: boolean;
  save: (enabled: boolean, frequency: string) => void;
}) {
  const { rule, model, channel } = options;
  const [frequency, choose] = useState(rule.frequency);
  const available =
    !!model && !!channel && (!rule.enabled || rule.channel === channel);
  return (
    <fieldset disabled={!!busy || stale}>
      <div className="as-columns">
        <div>
          <h3>后台分析</h3>
          <p>
            {stale
              ? "正在核对通道…"
              : available
                ? model
                : "请先配置可用的模型通道。"}
          </p>
          <p>
            开启后，应用会将获准的新增或变更资料交给此模型在后台分析，并按需补查获准的历史资料。只提供建议，不会联系他人或修改记录。
          </p>
        </div>
        <div>
          <label>
            分析频率
            <select
              value={frequency}
              onChange={(e) => choose(e.target.value)}
              disabled={!available}
            >
              <option value="daily">至少间隔 24 小时</option>
              <option value="hourly">至少间隔 1 小时</option>
            </select>
          </label>
          <p>
            与下方「提醒与桌面驻留」共用静默时段。关闭工作建议会清除当前建议和待分析事件，不影响本地提醒。
          </p>
        </div>
      </div>
      <div className="as-actions">
        <small role="status">
          {busy ||
            (stale
              ? "正在核对…"
              : rule.enabled
                ? "工作建议已开启"
                : "工作建议已关闭")}
        </small>
        {rule.enabled && (
          <button onClick={() => save(false, rule.frequency)}>
            关闭工作建议
          </button>
        )}
        <button
          className="primary"
          disabled={
            !available || (rule.enabled && frequency === rule.frequency)
          }
          onClick={() => save(true, frequency)}
        >
          {rule.enabled ? "保存分析频率" : "允许并开启"}
        </button>
      </div>
    </fieldset>
  );
}
