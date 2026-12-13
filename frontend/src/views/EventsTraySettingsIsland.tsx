import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MorphToggle } from "../components/MorphToggle";
import {
  emptyEventFilter,
  isValidHHmm,
  labelNativeChannelState,
  labelTrayChannelState,
  type Channels,
  type EventClient,
  type Settings,
} from "../services/eventClient";
import { errorMessage } from "../services/workspaceClient";
import type {
  AppRoute,
  NavigateOptions,
  SystemSectionId,
} from "../state/router";

interface EventsTraySettingsIslandProps {
  eventClient: EventClient;
  eventsTick: number;
  dimmedClass?: string;
  onNavigate: (
    next: AppRoute,
    options?: NavigateOptions | SystemSectionId,
  ) => void;
  onEventsMutated: () => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

interface RuleMeta {
  key: "due" | "overdue" | "daily" | "change";
  title: string;
  description: string;
}

const LOCAL_RULES: readonly RuleMeta[] = [
  {
    key: "due",
    title: "承诺到期前提醒",
    description:
      "针对已约定且设有截止日期的承诺提前 24 小时提醒；待定草稿与无截止日不触发。",
  },
  {
    key: "overdue",
    title: "逾期承诺跟进提醒",
    description: "正式约定超过截止时间仍未履约时提醒跟进。",
  },
  {
    key: "daily",
    title: "未整理交流每日汇总",
    description: "按本地日汇总标记为待整理的交流记录，正文不进入系统通知。",
  },
];

const EXTERNAL_RULE: RuleMeta = {
  key: "change",
  title: "关联外部事项进展变化",
  description: "当已授权的外部来源出现新进展时记录提醒。",
};

export function EventsTraySettingsIsland({
  eventClient,
  eventsTick,
  dimmedClass = "",
  onNavigate,
  onEventsMutated,
  onToast,
}: EventsTraySettingsIslandProps) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [channels, setChannels] = useState<Channels>({
    tray: "unavailable",
    native: "off",
  });
  const [hasExternalSources, setHasExternalSources] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [quietStartDraft, setQuietStartDraft] = useState("22:00");
  const [quietEndDraft, setQuietEndDraft] = useState("08:00");
  const lastNonEqualQuietRef = useRef<{ start: string; end: string }>({
    start: "22:00",
    end: "08:00",
  });
  const [quietError, setQuietError] = useState("");
  const [quietShaking, setQuietShaking] = useState(false);
  const [savingQuiet, setSavingQuiet] = useState(false);
  const [savingRuleKey, setSavingRuleKey] = useState<string | null>(null);
  const [savingResident, setSavingResident] = useState(false);
  const [savingNative, setSavingNative] = useState(false);

  const [showTrayDiag, setShowTrayDiag] = useState(false);
  const [showNativeDiag, setShowNativeDiag] = useState(false);

  const mountedRef = useRef(true);
  const latestSettingsRef = useRef<Settings | null>(null);
  const pendingWritesRef = useRef(0);
  const writeEpochRef = useRef(0);
  const readSeqRef = useRef(0);
  const channelsSeqRef = useRef(0);
  const settingsSyncStaleRef = useRef(false);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const localTimeZone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "本地时区";
    } catch {
      return "本地时区";
    }
  }, []);

  const applyChannelsIfLatest = useCallback((seq: number, ch: Channels) => {
    if (!mountedRef.current || seq !== channelsSeqRef.current) return;
    setChannels(ch);
  }, []);

  const loadAll = useCallback(async () => {
    const myReadSeq = ++readSeqRef.current;
    const startWriteEpoch = writeEpochRef.current;
    const startedWhileWriting = pendingWritesRef.current > 0;
    const myChannelsSeq = startedWhileWriting ? -1 : ++channelsSeqRef.current;
    const isFreshRead = () =>
      mountedRef.current &&
      !startedWhileWriting &&
      myReadSeq === readSeqRef.current &&
      startWriteEpoch === writeEpochRef.current &&
      pendingWritesRef.current === 0;
    if (!startedWhileWriting) {
      setLoadError("");
    }
    try {
      const [s, ch, events] = await Promise.all([
        eventClient.getSettings(),
        eventClient.channels(),
        eventClient.timeline(emptyEventFilter()).catch(() => []),
      ]);
      if (!isFreshRead()) {
        return;
      }
      latestSettingsRef.current = s;
      settingsSyncStaleRef.current = false;
      setSettings(s);
      applyChannelsIfLatest(myChannelsSeq, ch);
      setHasExternalSources(
        events.some((ev) => ev.providerId !== "" && ev.providerId !== "local"),
      );
      if (s.quietStart !== s.quietEnd) {
        lastNonEqualQuietRef.current = {
          start: s.quietStart,
          end: s.quietEnd,
        };
        setQuietStartDraft(s.quietStart);
        setQuietEndDraft(s.quietEnd);
      } else {
        setQuietStartDraft(lastNonEqualQuietRef.current.start);
        setQuietEndDraft(lastNonEqualQuietRef.current.end);
      }
    } catch (err) {
      if (!isFreshRead()) {
        return;
      }
      setLoadError(errorMessage(err));
    } finally {
      if (isFreshRead()) {
        setLoading(false);
      }
    }
  }, [eventClient, applyChannelsIfLatest]);

  const refreshChannels = useCallback(async () => {
    const seq = ++channelsSeqRef.current;
    try {
      const ch = await eventClient.channels();
      applyChannelsIfLatest(seq, ch);
    } catch {
      // Keep last known channel snapshot on transient refresh failure.
    }
  }, [eventClient, applyChannelsIfLatest]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, eventsTick]);

  useEffect(() => {
    const unsubscribe = eventClient.subscribe({
      onTray: () => {
        void refreshChannels();
      },
    });
    void refreshChannels();
    return unsubscribe;
  }, [eventClient, refreshChannels]);

  const triggerQuietShake = () => {
    setQuietShaking(false);
    window.requestAnimationFrame(() => {
      setQuietShaking(true);
      window.setTimeout(() => setQuietShaking(false), 300);
    });
  };

  const enqueueSettingsPatch = useCallback(
    (
      patch: Partial<Settings>,
      options?: {
        successToast?: string;
        onDone?: (res: { saved: Settings; channels: Channels }) => void;
        onError?: (err: unknown) => void;
      },
    ): Promise<void> => {
      pendingWritesRef.current += 1;
      writeEpochRef.current += 1;
      const task = writeQueueRef.current.then(async () => {
        try {
          if (settingsSyncStaleRef.current || !latestSettingsRef.current) {
            const truth = await eventClient.getSettings();
            latestSettingsRef.current = truth;
            settingsSyncStaleRef.current = false;
            if (mountedRef.current) {
              setSettings(truth);
            }
          }
          const base = latestSettingsRef.current;
          const next: Settings = { ...base, ...patch };
          try {
            await eventClient.saveSettings(next);
          } finally {
            // Invalidate any loadAll that started while SaveSettings was in flight
            writeEpochRef.current += 1;
          }
          latestSettingsRef.current = next;
          if (mountedRef.current) {
            setSettings(next);
          }
          try {
            const myChannelsSeq = ++channelsSeqRef.current;
            const [freshSettings, freshChannels] = await Promise.all([
              eventClient.getSettings(),
              eventClient.channels(),
            ]);
            latestSettingsRef.current = freshSettings;
            settingsSyncStaleRef.current = false;
            if (!mountedRef.current) return;
            setLoadError("");
            setSettings(freshSettings);
            applyChannelsIfLatest(myChannelsSeq, freshChannels);
            onEventsMutated();
            if (options?.onDone) {
              options.onDone({ saved: freshSettings, channels: freshChannels });
            } else if (options?.successToast) {
              onToast?.({ title: options.successToast, tone: "ok" });
            }
          } catch (readErr) {
            settingsSyncStaleRef.current = true;
            if (mountedRef.current) {
              setLoadError(
                `设置已保存，但回读最新状态失败，请重试：${errorMessage(readErr)}`,
              );
            }
            throw readErr;
          }
        } finally {
          pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
        }
      });
      writeQueueRef.current = task.catch((err) => {
        if (options?.onError) {
          options.onError(err);
        }
      });
      return task;
    },
    [eventClient, applyChannelsIfLatest, onEventsMutated, onToast],
  );

  const quietEnabled = Boolean(
    settings && settings.quietStart !== settings.quietEnd,
  );
  const isOvernight =
    isValidHHmm(quietStartDraft) &&
    isValidHHmm(quietEndDraft) &&
    quietStartDraft > quietEndDraft;

  const handleToggleQuiet = async (enabled: boolean) => {
    if (!settings || savingQuiet) return;
    setQuietError("");
    setSavingQuiet(true);
    try {
      const patch: Partial<Settings> = enabled
        ? {
            quietStart: lastNonEqualQuietRef.current.start || "22:00",
            quietEnd: lastNonEqualQuietRef.current.end || "08:00",
          }
        : {
            quietStart: "00:00",
            quietEnd: "00:00",
          };
      await enqueueSettingsPatch(patch, {
        successToast: enabled ? "已开启静默时段" : "已关闭静默时段",
        onError: (err) => {
          onToast?.({
            title: "更新静默时段失败",
            detail: errorMessage(err),
            tone: "error",
          });
        },
      });
    } catch {
      // handled in onError
    } finally {
      setSavingQuiet(false);
    }
  };

  const handleSaveQuietRange = async () => {
    if (!settings || savingQuiet) return;
    if (!isValidHHmm(quietStartDraft) || !isValidHHmm(quietEndDraft)) {
      setQuietError("请输入有效的 24 小时制时间（如 22:00）。");
      triggerQuietShake();
      return;
    }
    if (quietStartDraft === quietEndDraft) {
      setQuietError("开始与结束时间不能相同（如需关闭请关闭上方开关）。");
      triggerQuietShake();
      return;
    }
    setQuietError("");
    setSavingQuiet(true);
    try {
      lastNonEqualQuietRef.current = {
        start: quietStartDraft,
        end: quietEndDraft,
      };
      await enqueueSettingsPatch(
        {
          quietStart: quietStartDraft,
          quietEnd: quietEndDraft,
        },
        {
          successToast: "已更新静默时段",
          onError: (err) => {
            setQuietError(errorMessage(err));
            triggerQuietShake();
          },
        },
      );
    } catch {
      // handled in onError
    } finally {
      setSavingQuiet(false);
    }
  };

  const handleToggleRule = async (
    key: "due" | "overdue" | "daily" | "change",
    enabled: boolean,
  ) => {
    if (!settings || savingRuleKey === key) return;
    setSavingRuleKey(key);
    try {
      await enqueueSettingsPatch(
        { [key]: enabled },
        {
          onError: (err) => {
            onToast?.({
              title: "更新提醒规则失败",
              detail: errorMessage(err),
              tone: "error",
            });
          },
        },
      );
    } catch {
      // handled in onError
    } finally {
      setSavingRuleKey((prev) => (prev === key ? null : prev));
    }
  };

  const handleToggleResident = async (enabled: boolean) => {
    if (!settings || savingResident) return;
    setSavingResident(true);
    try {
      await enqueueSettingsPatch(
        { resident: enabled },
        {
          successToast: enabled ? "已开启关窗驻留系统托盘" : "已关闭关窗驻留",
          onError: (err) => {
            onToast?.({
              title: "更新托盘驻留设置失败",
              detail: errorMessage(err),
              tone: "error",
            });
          },
        },
      );
    } catch {
      // handled in onError
    } finally {
      setSavingResident(false);
    }
  };

  const handleToggleNative = async (enabled: boolean) => {
    if (!settings || savingNative) return;
    setSavingNative(true);
    try {
      await enqueueSettingsPatch(
        { native: enabled },
        {
          onDone: (res) => {
            if (enabled) {
              if (res.saved.native && res.channels.native === "ready") {
                onToast?.({ title: "已启用系统原生通知", tone: "ok" });
              } else {
                onToast?.({
                  title: "系统原生通知未能开启",
                  detail: "已自动保持关闭，提醒仍完整保留在本地收件箱。",
                  tone: "warn",
                });
              }
            } else {
              onToast?.({ title: "已关闭系统原生通知", tone: "neutral" });
            }
          },
          onError: (err) => {
            onToast?.({
              title: "更新系统通知设置失败",
              detail: errorMessage(err),
              tone: "error",
            });
          },
        },
      );
    } catch {
      // handled in onError
    } finally {
      setSavingNative(false);
    }
  };

  const trayMeta = labelTrayChannelState(channels.tray);
  const nativeMeta = labelNativeChannelState(channels.native);
  const hasDegradedChannel = nativeMeta.degraded;
  const visibleRules = hasExternalSources
    ? [...LOCAL_RULES, EXTERNAL_RULE]
    : LOCAL_RULES;

  return (
    <section
      id="system-events-tray"
      tabIndex={-1}
      className={`cd-island ${dimmedClass}`}
      aria-labelledby="section-events-tray"
    >
      <div className="cd-island-header">
        <div className="cd-island-title-group">
          <h2 id="section-events-tray" className="cd-island-title">
            提醒与桌面驻留
          </h2>
          {hasDegradedChannel && (
            <span className="cd-badge cd-badge--warn">部分通道已降级</span>
          )}
        </div>

        <button
          type="button"
          className="cd-btn cd-btn--ghost cd-btn--sm"
          onClick={() => onNavigate("workspace", { params: { tab: "inbox" } })}
        >
          打开工作台提醒
        </button>
      </div>

      {loadError && (
        <div className="cd-notice cd-notice--error" role="alert">
          <span>读取提醒设置失败：{loadError}</span>
        </div>
      )}

      {loading || !settings ? (
        <div className="cd-tint-box">
          <div className="cd-skeleton" style={{ width: "60%", height: 36 }} />
          <div className="cd-skeleton" style={{ width: "85%", height: 48 }} />
        </div>
      ) : (
        <>
          {/* Group 1: Quiet Hours */}
          <div className="cd-tint-box cd-events-settings-group">
            <div className="cd-events-row-head">
              <MorphToggle
                id="quiet-hours-toggle"
                name="quietHours"
                checked={quietEnabled}
                disabled={savingQuiet}
                label="启用静默时段"
                onChange={(checked) => void handleToggleQuiet(checked)}
              />
              <span className="cd-badge cd-badge--neutral" translate="no">
                本地时区 · {localTimeZone}
              </span>
            </div>

            {quietEnabled && (
              <div className="cd-quiet-time-row">
                <label className="cd-quiet-time-field" htmlFor="quiet-start">
                  <span>开始时间</span>
                  <input
                    id="quiet-start"
                    name="quietStart"
                    type="time"
                    className={`cd-recessed-input cd-tabular cd-quiet-time-input ${
                      quietError ? "is-error" : ""
                    } ${quietShaking ? "is-shaking" : ""}`}
                    value={quietStartDraft}
                    onChange={(e) => {
                      setQuietStartDraft(e.target.value);
                      if (quietError) setQuietError("");
                    }}
                    disabled={savingQuiet}
                  />
                </label>

                <span className="cd-hint">至</span>

                <label className="cd-quiet-time-field" htmlFor="quiet-end">
                  <span>结束时间</span>
                  <input
                    id="quiet-end"
                    name="quietEnd"
                    type="time"
                    className={`cd-recessed-input cd-tabular cd-quiet-time-input ${
                      quietError ? "is-error" : ""
                    } ${quietShaking ? "is-shaking" : ""}`}
                    value={quietEndDraft}
                    onChange={(e) => {
                      setQuietEndDraft(e.target.value);
                      if (quietError) setQuietError("");
                    }}
                    disabled={savingQuiet}
                  />
                </label>

                {isOvernight && (
                  <span className="cd-badge cd-badge--neutral">次日结束</span>
                )}

                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  disabled={savingQuiet}
                  onClick={() => void handleSaveQuietRange()}
                >
                  {savingQuiet ? "正在保存…" : "保存时段"}
                </button>
              </div>
            )}

            {quietError && (
              <p className="cd-field-error" role="alert">
                {quietError}
              </p>
            )}

            <p className="cd-hint" style={{ margin: 0 }}>
              静默期间仅写入本地收件箱，结束时合并摘要。同对象冷却 6 小时，系统通知每 15 分钟最多 1 次。
            </p>
          </div>

          {/* Group 2: Reminder Rules (Zero version tags, zero hardcoded connectors) */}
          <div className="cd-tint-box cd-events-settings-group">
            <strong style={{ fontSize: 13.5 }}>本地提醒规则</strong>
            <div className="cd-rule-list">
              {visibleRules.map((rule) => (
                <div key={rule.key} className="cd-rule-row">
                  <div className="cd-rule-copy">
                    <span className="cd-rule-title">{rule.title}</span>
                    <span className="cd-rule-desc">{rule.description}</span>
                  </div>
                  <MorphToggle
                    id={`rule-toggle-${rule.key}`}
                    name={`rule-${rule.key}`}
                    checked={settings[rule.key]}
                    disabled={savingRuleKey === rule.key}
                    label={`启用${rule.title}`}
                    hideLabel
                    onChange={(checked) =>
                      void handleToggleRule(rule.key, checked)
                    }
                  />
                </div>
              ))}
            </div>
          </div>

          {/* Group 3: System Tray & Resident (Default OFF) */}
          <div className="cd-tint-box cd-events-settings-group">
            <div className="cd-events-row-head">
              <MorphToggle
                id="tray-resident-toggle"
                name="resident"
                checked={trayMeta.ready ? settings.resident : false}
                disabled={!trayMeta.ready || savingResident}
                label="关闭主窗口时驻留系统托盘"
                onChange={(checked) => void handleToggleResident(checked)}
              />
              <span className={`cd-badge ${trayMeta.badgeClass}`}>
                {trayMeta.label}
              </span>
            </div>

            <p className="cd-hint" style={{ margin: 0 }}>
              开启后关闭窗口会隐藏到托盘并继续本地提醒；选择退出、系统注销或应用更新将直接退出进程。
            </p>

            {!trayMeta.ready && (
              <div className="cd-notice cd-notice--warn" role="status">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    当前环境不支持系统托盘，关闭窗口将直接退出应用；本地收件箱与事件记录不受影响。
                  </div>
                  <div className="cd-diag-wrap">
                    <button
                      type="button"
                      className="cd-tech-toggle"
                      aria-expanded={showTrayDiag}
                      onClick={() => setShowTrayDiag((prev) => !prev)}
                    >
                      {showTrayDiag ? "收起诊断信息" : "查看诊断信息"}
                    </button>
                    {showTrayDiag && (
                      <code className="cd-diag-code cd-mono" translate="no">
                        tray={channels.tray}
                      </code>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Group 4: Optional Native System Notification (Default OFF, ZERO test send button) */}
          <div
            className="cd-tint-box cd-events-settings-group"
            aria-live="polite"
          >
            <div className="cd-events-row-head">
              <MorphToggle
                id="native-notification-toggle"
                name="native"
                checked={settings.native}
                disabled={savingNative || channels.native === "unavailable"}
                label="启用系统原生通知"
                onChange={(checked) => void handleToggleNative(checked)}
              />
              {savingNative ? (
                <span className="cd-badge cd-badge--warn">请求授权中…</span>
              ) : nativeMeta.label ? (
                <span className={`cd-badge ${nativeMeta.badgeClass}`}>
                  {nativeMeta.label}
                </span>
              ) : null}
            </div>

            <p className="cd-hint" style={{ margin: 0 }}>
              应用在后台时仅展示通用标题与未读数量，不泄露承诺或交流正文；前台使用时自动静默。
            </p>

            {channels.native === "ready" && settings.native && (
              <p className="cd-hint" style={{ margin: 0 }}>
                受系统勿扰模式或便携包移动影响，横幅可能不显示；所有提醒均完整保留在本地收件箱。
              </p>
            )}

            {channels.native === "permission_denied" && (
              <div className="cd-notice cd-notice--warn" role="status">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    系统未授予通知权限，当前仅保留应用内收件箱提醒。请在系统通知设置中允许
                    CoDesk 后重新检查。
                  </div>
                  <div className="cd-diag-wrap">
                    <button
                      type="button"
                      className="cd-tech-toggle"
                      aria-expanded={showNativeDiag}
                      onClick={() => setShowNativeDiag((prev) => !prev)}
                    >
                      {showNativeDiag ? "收起诊断信息" : "查看诊断信息"}
                    </button>
                    {showNativeDiag && (
                      <code className="cd-diag-code cd-mono" translate="no">
                        native={channels.native}
                      </code>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  disabled={savingNative}
                  onClick={() => void handleToggleNative(true)}
                >
                  重新检查权限
                </button>
              </div>
            )}

            {(channels.native === "init_failed" ||
              channels.native === "send_failed" ||
              channels.native === "unconfirmed") && (
              <div className="cd-notice cd-notice--error" role="alert">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    原生通知通道初始化或发送异常，已自动关闭该通道，本地收件箱不受影响。
                  </div>
                  <div className="cd-diag-wrap">
                    <button
                      type="button"
                      className="cd-tech-toggle"
                      aria-expanded={showNativeDiag}
                      onClick={() => setShowNativeDiag((prev) => !prev)}
                    >
                      {showNativeDiag ? "收起诊断信息" : "查看诊断信息"}
                    </button>
                    {showNativeDiag && (
                      <code className="cd-diag-code cd-mono" translate="no">
                        native={channels.native}
                      </code>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="cd-btn cd-btn--sm"
                  disabled={savingNative}
                  onClick={() => void handleToggleNative(true)}
                >
                  重试启用
                </button>
              </div>
            )}

            {channels.native === "unavailable" && (
              <div className="cd-notice cd-notice--warn" role="status">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    当前环境不支持系统原生通知，所有提醒将保留在本地收件箱中。
                  </div>
                  <div className="cd-diag-wrap">
                    <button
                      type="button"
                      className="cd-tech-toggle"
                      aria-expanded={showNativeDiag}
                      onClick={() => setShowNativeDiag((prev) => !prev)}
                    >
                      {showNativeDiag ? "收起诊断信息" : "查看诊断信息"}
                    </button>
                    {showNativeDiag && (
                      <code className="cd-diag-code cd-mono" translate="no">
                        native={channels.native}
                      </code>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
