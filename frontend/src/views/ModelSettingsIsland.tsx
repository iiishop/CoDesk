import { useEffect, useMemo, useRef, useState } from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type {
  ModelSettings,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { EyeIcon, EyeOffIcon } from "../components/Icons";
import { ProgressActionButton } from "../components/ProgressActionButton";
import {
  VerificationFlow,
  type VerificationStep,
} from "../components/VerificationFlow";
import { errorMessage, type WorkspaceClient } from "../services/workspaceClient";

type PresetId = "deepseek" | "openai" | "compatible";
type VisionMode = "auto" | "enabled" | "disabled";

const VISION_OPTIONS: readonly { id: VisionMode; label: string }[] = [
  { id: "auto", label: "自动识别" },
  { id: "enabled", label: "显式启用" },
  { id: "disabled", label: "强制禁用" },
];

function detectVisionMode(supportsVision?: boolean | null): VisionMode {
  if (supportsVision === true) return "enabled";
  if (supportsVision === false) return "disabled";
  return "auto";
}

function visionModeToPayload(mode: VisionMode): boolean | undefined {
  if (mode === "enabled") return true;
  if (mode === "disabled") return false;
  return undefined;
}

interface ModelSettingsIslandProps {
  status: Status;
  modelStatus: ModelStatus | null;
  workspace: WorkspaceClient;
  dimmedClass?: string;
  onModelStatusChange: (next: ModelStatus) => void;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

const PRESETS: Record<
  PresetId,
  { label: string; provider: string; baseUrl: string; modelPlaceholder: string }
> = {
  deepseek: {
    label: "DeepSeek",
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    modelPlaceholder: "deepseek-chat",
  },
  openai: {
    label: "OpenAI",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    modelPlaceholder: "gpt-4o-mini",
  },
  compatible: {
    label: "OpenAI 兼容接口",
    provider: "openai-compatible",
    baseUrl: "",
    modelPlaceholder: "qwen-max / custom-model",
  },
};

function detectPreset(ms: ModelStatus | null): PresetId {
  if (!ms) return "deepseek";
  if (ms.provider === "openai") return "openai";
  if (ms.baseUrl.includes("deepseek.com")) return "deepseek";
  return "compatible";
}

function isValidEndpointUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol === "https:") return true;
    if (
      u.protocol === "http:" &&
      (u.hostname === "localhost" ||
        u.hostname === "127.0.0.1" ||
        u.hostname === "::1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function mapModelError(raw: string, modelName: string): string {
  const lower = raw.toLowerCase();
  if (
    /\b(?:http\s*)?(?:401|403)\b/.test(lower) ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("invalid api key") ||
    lower.includes("rejected the api key")
  ) {
    return "API Key 无效或权限不足，请核对密钥后重试。";
  }
  if (
    /\b(?:http\s*)?404\b/.test(lower) ||
    lower.includes("model_not_found") ||
    lower.includes("not found")
  ) {
    return `当前接口未找到模型「${modelName || "未指定"}」，请检查模型名称或服务地址。`;
  }
  if (
    /\b(?:http\s*)?429\b/.test(lower) ||
    lower.includes("rate limit") ||
    lower.includes("insufficient quota")
  ) {
    return "模型接口请求频率受限或额度不足，请稍后再试。";
  }
  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("deadline") ||
    lower.includes("network") ||
    lower.includes("connect")
  ) {
    return "连接模型接口超时，请检查网络连接或代理配置；本地功能不受影响。";
  }
  if (lower.includes("re-enter the api key")) {
    return "切换服务商或 API Base URL 时，请重新输入 API Key。";
  }
  if (lower.includes("enter a valid api key")) {
    return "请输入有效的 API Key。";
  }
  if (
    lower.includes("sidecar") ||
    lower.includes("pi sidecar") ||
    lower.includes("pi runtime") ||
    lower.includes("pi is not ready") ||
    lower.includes("node runtime") ||
    lower.includes("node.js") ||
    /\bnode\b/.test(lower)
  ) {
    return "尚未检测到可用的 Agent 运行环境，请先在下方「Agent 运行环境」完成安装后再测试连通性。";
  }
  return raw || "连接模型接口失败，请检查配置后重试。";
}

export function ModelSettingsIsland({
  status,
  modelStatus,
  workspace,
  dimmedClass = "",
  onModelStatusChange,
  onToast,
}: ModelSettingsIslandProps) {
  const [preset, setPreset] = useState<PresetId>(() =>
    detectPreset(modelStatus),
  );
  const [baseUrl, setBaseUrl] = useState(
    modelStatus?.baseUrl || PRESETS.deepseek.baseUrl,
  );
  const [model, setModel] = useState(modelStatus?.model || "");
  const [visionMode, setVisionMode] = useState<VisionMode>(() =>
    detectVisionMode(modelStatus?.supportsVision),
  );
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);

  const [urlError, setUrlError] = useState("");
  const [modelError, setModelError] = useState("");
  const [keyError, setKeyError] = useState("");
  const [shakingField, setShakingField] = useState<string>("");

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testPhase, setTestPhase] = useState<
    "idle" | "validating" | "sidecar" | "probing" | "ok" | "error"
  >("idle");
  const [testBtnDone, setTestBtnDone] = useState(false);
  const [testLatencyMs, setTestLatencyMs] = useState<number | null>(null);
  const [testErrorMsg, setTestErrorMsg] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const testResetTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (testResetTimerRef.current !== undefined) {
        window.clearTimeout(testResetTimerRef.current);
      }
    };
  }, []);

  const isDirty = Boolean(
    apiKey.trim() ||
      baseUrl.trim() !== (modelStatus?.baseUrl || PRESETS.deepseek.baseUrl) ||
      model.trim() !== (modelStatus?.model || "") ||
      visionMode !== detectVisionMode(modelStatus?.supportsVision),
  );

  const syncedOnceRef = useRef(false);
  useEffect(() => {
    if (!modelStatus || syncedOnceRef.current) return;
    syncedOnceRef.current = true;
    const p = detectPreset(modelStatus);
    setPreset(p);
    setBaseUrl(modelStatus.baseUrl || PRESETS[p].baseUrl);
    setModel(modelStatus.model || "");
    setVisionMode(detectVisionMode(modelStatus.supportsVision));
  }, [modelStatus]);

  const triggerShake = (field: string) => {
    setShakingField("");
    window.requestAnimationFrame(() => {
      setShakingField(field);
      window.setTimeout(() => setShakingField(""), 300);
    });
  };

  const handleSelectPreset = (next: PresetId) => {
    setPreset(next);
    setUrlError("");
    if (PRESETS[next].baseUrl) {
      setBaseUrl(PRESETS[next].baseUrl);
    }
  };

  const buildPayload = (clearKey = false): ModelSettings => {
    const supportsVision = visionModeToPayload(visionMode);
    return {
      provider: PRESETS[preset].provider,
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      ...(supportsVision !== undefined ? { supportsVision } : {}),
      apiKey: clearKey ? "" : apiKey.trim(),
      clearKey,
    };
  };

  const validateForm = (requireKey: boolean): boolean => {
    let ok = true;
    if (!isValidEndpointUrl(baseUrl)) {
      setUrlError("请输入合法的 https:// API Base URL（或 http://localhost 本地地址）。");
      triggerShake("url");
      ok = false;
    } else {
      setUrlError("");
    }
    if (!model.trim()) {
      setModelError("请输入模型名称。");
      if (ok) triggerShake("model");
      ok = false;
    } else {
      setModelError("");
    }
    if (requireKey && !apiKey.trim() && !modelStatus?.hasKey) {
      setKeyError("请先输入 API Key。");
      if (ok) triggerShake("key");
      ok = false;
    } else {
      setKeyError("");
    }
    return ok;
  };

  const handleSave = async () => {
    if (!validateForm(false)) return;
    setSaving(true);
    try {
      const next = await workspace.setModelConfig(buildPayload(false));
      onModelStatusChange(next);
      setApiKey("");
      setTestPhase("idle");
      setTestErrorMsg("");
      onToast?.({ title: "模型 API 配置已安全保存", tone: "ok" });
    } catch (err) {
      const msg = mapModelError(errorMessage(err), model.trim());
      setTestErrorMsg(msg);
      onToast?.({ title: "保存模型配置失败", detail: msg, tone: "error" });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!validateForm(true)) return;
    setTesting(true);
    setTestErrorMsg("");
    setTestLatencyMs(null);
    setTestPhase("validating");

    const startedAt = performance.now();
    try {
      if (status.node.state !== "ready") {
        setTestPhase("error");
        setTestErrorMsg(
          "尚未检测到可用的 Agent 运行环境，请先在下方「Agent 运行环境」完成安装后再测试连通性。",
        );
        return;
      }
      setTestPhase("sidecar");
      await new Promise((r) => window.setTimeout(r, 80));
      setTestPhase("probing");
      await workspace.testModelConfig(buildPayload(false));
      const elapsed = Math.max(1, Math.round(performance.now() - startedAt));
      setTestLatencyMs(elapsed);
      setTestPhase("ok");
      setTestBtnDone(true);
      if (testResetTimerRef.current !== undefined) {
        window.clearTimeout(testResetTimerRef.current);
      }
      testResetTimerRef.current = window.setTimeout(() => {
        setTestBtnDone(false);
      }, 1500);
      // Also persist if user entered a new key or modified config
      if (isDirty || !modelStatus?.hasKey) {
        const saved = await workspace.setModelConfig(buildPayload(false));
        onModelStatusChange(saved);
        setApiKey("");
      }
      onToast?.({
        title: `模型连通性校验通过（${elapsed} ms）`,
        tone: "ok",
      });
    } catch (err) {
      const msg = mapModelError(errorMessage(err), model.trim());
      setTestPhase("error");
      setTestErrorMsg(msg);
    } finally {
      setTesting(false);
    }
  };

  const handleClearKey = async () => {
    setSaving(true);
    try {
      const next = await workspace.setModelConfig(buildPayload(true));
      onModelStatusChange(next);
      setApiKey("");
      setConfirmClear(false);
      setTestPhase("idle");
      setTestErrorMsg("");
      onToast?.({ title: "已清除本机保存的 API Key", tone: "neutral" });
    } catch (err) {
      onToast?.({
        title: "清除密钥失败",
        detail: errorMessage(err),
        tone: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  const statusBadge = useMemo(() => {
    if (testPhase === "error") {
      return { tone: "error", text: "连接失败" };
    }
    if (testPhase === "ok" || modelStatus?.state === "ready") {
      return {
        tone: "ok",
        text: `已连通${model || modelStatus?.model ? ` · ${model || modelStatus?.model}` : ""}`,
      };
    }
    if (modelStatus?.hasKey) {
      return { tone: "neutral", text: "已保存 · 未测试" };
    }
    return { tone: "warn", text: "未配置" };
  }, [testPhase, modelStatus, model]);

  const verificationSteps = useMemo<VerificationStep[]>(() => {
    if (testPhase === "idle") return [];
    const nodeMissing = status.node.state !== "ready";
    return [
      {
        id: "fmt",
        label: "校验 API Base URL 与密钥格式",
        status: testPhase === "validating" ? "active" : "done",
      },
      {
        id: "pi",
        label: "连接本地 Agent 服务",
        status:
          testPhase === "validating"
            ? "pending"
            : testPhase === "sidecar"
              ? "active"
              : testPhase === "error" && nodeMissing
                ? "error"
                : "done",
      },
      {
        id: "probe",
        label:
          testPhase === "ok" && testLatencyMs !== null
            ? `发送最小探测请求验证模型可用性（${testLatencyMs} ms）`
            : "发送最小探测请求验证模型可用性",
        status:
          testPhase === "probing"
            ? "active"
            : testPhase === "ok"
              ? "done"
              : testPhase === "error" && !nodeMissing
                ? "error"
                : "pending",
        ringOnDone: testPhase === "ok",
      },
    ];
  }, [testPhase, testLatencyMs, status.node.state]);

  const visionHint = useMemo(() => {
    const normalizedBase = baseUrl.trim().replace(/\/+$/, "");
    const isOfficialOpenAI =
      PRESETS[preset].provider === "openai" &&
      normalizedBase === "https://api.openai.com/v1";
    if (visionMode === "enabled") {
      return "显式启用：允许当前模型处理图片（适用于 deepseek-flash 等兼容视觉模型）。仅切换识图时留空 API Key 将保留原密钥，每次发送图片仍需单独确认。";
    }
    if (visionMode === "disabled") {
      return "强制禁用：禁止向当前模型发送图片，即使属于已知视觉模型目录。仅切换识图时留空 API Key 将保留原密钥。";
    }
    if (isOfficialOpenAI) {
      return "自动识别：按 OpenAI 已知视觉模型目录自动判断；非目录内模型请切换为「显式启用」。仅切换识图时留空 API Key 将保留原密钥，每次发送图片仍需单独确认。";
    }
    return "自动识别：兼容接口默认不假定支持识图；如需为 deepseek-flash 等视觉模型开启识图，请切换为「显式启用」。仅切换识图时留空 API Key 将保留原密钥，每次发送图片仍需单独确认。";
  }, [preset, baseUrl, visionMode]);

  return (
    <section
      id="system-model"
      tabIndex={-1}
      className={`cd-island ${dimmedClass}`}
      aria-labelledby="section-model-api"
    >
      <div className="cd-island-header">
        <div className="cd-island-title-group">
          <h2 id="section-model-api" className="cd-island-title">
            智能模型设置
          </h2>
          <span className={`cd-badge cd-badge--${statusBadge.tone}`}>
            {statusBadge.text}
          </span>
        </div>
      </div>

      <div className="cd-field">
        <span className="cd-kv-label">服务商预设</span>
        <div className="cd-segmented" role="tablist" aria-label="模型服务商预设">
          {(Object.keys(PRESETS) as PresetId[]).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={preset === id}
              className="cd-segmented-btn"
              onClick={() => handleSelectPreset(id)}
            >
              {PRESETS[id].label}
            </button>
          ))}
        </div>
      </div>

      <div className="cd-model-grid">
        <div className="cd-field">
          <label htmlFor="model-base-url">服务地址</label>
          <input
            id="model-base-url"
            type="url"
            className={`cd-recessed-input cd-mono ${urlError ? "is-error" : ""} ${
              shakingField === "url" ? "is-shaking" : ""
            }`}
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              if (urlError) setUrlError("");
            }}
            onBlur={() => {
              if (baseUrl.trim() && !isValidEndpointUrl(baseUrl)) {
                setUrlError(
                  "请输入合法的 https:// API Base URL（或 http://localhost 本地地址）。",
                );
              }
            }}
            placeholder={PRESETS[preset].baseUrl || "https://api.deepseek.com/v1"}
            autoComplete="off"
            spellCheck={false}
          />
          {urlError && (
            <p className="cd-field-error" role="alert">
              {urlError}
            </p>
          )}
        </div>

        <div className="cd-field">
          <label htmlFor="model-name-input">模型名称</label>
          <input
            id="model-name-input"
            type="text"
            className={`cd-recessed-input cd-mono ${modelError ? "is-error" : ""} ${
              shakingField === "model" ? "is-shaking" : ""
            }`}
            value={model}
            onChange={(e) => {
              setModel(e.target.value);
              if (modelError) setModelError("");
            }}
            placeholder={PRESETS[preset].modelPlaceholder}
            autoComplete="off"
            spellCheck={false}
          />
          {modelError && (
            <p className="cd-field-error" role="alert">
              {modelError}
            </p>
          )}
        </div>
      </div>

      <div className="cd-field">
        <label htmlFor="model-api-key">API Key</label>
        <div className="cd-password-wrap">
          <input
            id="model-api-key"
            type={showKey ? "text" : "password"}
            className={`cd-recessed-input cd-mono ${keyError ? "is-error" : ""} ${
              shakingField === "key" ? "is-shaking" : ""
            }`}
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value);
              if (keyError) setKeyError("");
            }}
            placeholder={
              modelStatus?.hasKey
                ? "sk-•••••• 已安全保存（留空保存沿用原密钥）"
                : "输入个人 API Key…"
            }
            autoComplete="new-password"
            spellCheck={false}
          />
          <button
            type="button"
            className="cd-icon-btn cd-password-toggle"
            aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
            onClick={() => setShowKey((prev) => !prev)}
          >
            {showKey ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
          </button>
        </div>
        {keyError && (
          <p className="cd-field-error" role="alert">
            {keyError}
          </p>
        )}
        <p className="cd-hint">
          密钥仅保存在本机安全凭据存储中，不写入工作区文档、Git 仓库或日志。
        </p>
      </div>

      <div className="cd-field">
        <span id="model-vision-label" className="cd-kv-label">
          支持识图（Vision）
        </span>
        <div
          className="cd-segmented"
          role="group"
          aria-labelledby="model-vision-label"
        >
          {VISION_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={visionMode === opt.id}
              className="cd-segmented-btn"
              onClick={() => setVisionMode(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <p className="cd-hint" aria-live="polite">
          {visionHint}
        </p>
      </div>

      <div className="cd-actions">
        <ProgressActionButton
          idleLabel={testPhase === "ok" ? "重新测试连通性" : "测试连通性"}
          activeLabel="正在探测…"
          doneLabel="连通性已通过"
          cancelLabel="取消探测"
          state={testing ? "active" : testBtnDone ? "done" : "idle"}
          disabled={testing || saving}
          receivedBytes={0}
          totalBytes={0}
          onStart={() => void handleTest()}
        />

        <button
          type="button"
          className={`cd-btn ${isDirty ? "cd-btn--primary" : ""}`}
          disabled={saving || testing}
          onClick={() => void handleSave()}
        >
          {saving ? "正在保存…" : "保存配置"}
        </button>

        {modelStatus?.hasKey && (
          <button
            type="button"
            className="cd-btn cd-btn--danger-ghost"
            disabled={saving || testing}
            onClick={() => setConfirmClear((prev) => !prev)}
          >
            清除密钥
          </button>
        )}
      </div>

      {/* Inline #7 Clear Key Confirmation */}
      <div className={`cd-expand ${confirmClear ? "cd-expand--open" : ""}`}>
        <div className="cd-expand-inner">
          {confirmClear && (
            <div className="cd-expand-content">
              <div className="cd-confirm-card">
                <p style={{ margin: 0, fontSize: 13.5 }}>
                  清除本机保存的 API Key？本地文档与组织数据不受影响，Personal
                  Agent 将切换为离线态。
                </p>
                <div className="cd-actions" style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="cd-btn cd-btn--danger cd-btn--sm"
                    disabled={saving}
                    onClick={() => void handleClearKey()}
                  >
                    清除密钥
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn--ghost cd-btn--sm"
                    onClick={() => setConfirmClear(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* #2 Multi-step Verification Flow */}
      <div
        className={`cd-expand ${testPhase !== "idle" ? "cd-expand--open" : ""}`}
      >
        <div className="cd-expand-inner">
          {testPhase !== "idle" && (
            <div className="cd-expand-content">
              <VerificationFlow
                steps={verificationSteps}
                footer={
                  testPhase === "error" && testErrorMsg ? (
                    <div className="cd-notice cd-notice--error" role="alert">
                      <span>{testErrorMsg}</span>
                    </div>
                  ) : testPhase === "ok" ? (
                    <div className="cd-notice cd-notice--ok" role="status">
                      <span>
                        模型接口已连通，Personal Agent 提案提取与会前简报已就绪。
                      </span>
                    </div>
                  ) : undefined
                }
              />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
