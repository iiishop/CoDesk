import { useEffect, useMemo, useRef, useState } from "react";
import type { Status } from "../../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type { Config as MulticaConfig } from "../../bindings/github.com/iiishop/CoDesk/internal/multica/models";
import { CopyButton } from "../components/CopyButton";
import { ProgressActionButton } from "../components/ProgressActionButton";
import {
  VerificationFlow,
  type VerificationStep,
} from "../components/VerificationFlow";
import {
  formatFullDateTime,
  isAbsoluteCliPath,
  isEmptyMulticaConfig,
  isValidMulticaConfig,
  mapMulticaError,
  UUID_LOWER_RE,
} from "../services/workItemContract";
import { errorMessage, type WorkspaceClient } from "../services/workspaceClient";

interface MulticaSettingsIslandProps {
  status: Status;
  workspace: WorkspaceClient;
  dimmedClass?: string;
  onToast?: (toast: {
    title: string;
    detail?: string;
    tone: "ok" | "warn" | "error" | "neutral";
  }) => void;
}

export function MulticaSettingsIsland({
  status,
  workspace,
  dimmedClass = "",
  onToast,
}: MulticaSettingsIslandProps) {
  const [savedConfig, setSavedConfig] = useState<MulticaConfig>({
    path: "",
    workspace: "",
    project: "",
  });
  const [pathDraft, setPathDraft] = useState("");
  const [workspaceDraft, setWorkspaceDraft] = useState("");
  const [projectDraft, setProjectDraft] = useState("");

  const [pathError, setPathError] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [projectError, setProjectError] = useState("");
  const [shakingField, setShakingField] = useState("");

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testPhase, setTestPhase] = useState<
    "idle" | "cli" | "workspace" | "project" | "ok" | "error"
  >("idle");
  const [testBtnDone, setTestBtnDone] = useState(false);
  const [testLatencyMs, setTestLatencyMs] = useState<number | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState("");
  const [testErrorMsg, setTestErrorMsg] = useState("");
  const [failedStep, setFailedStep] = useState<"cli" | "workspace" | "project">(
    "cli",
  );
  const resetTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    let active = true;
    workspace
      .getMulticaConfig()
      .then((cfg) => {
        if (!active) return;
        setSavedConfig(cfg);
        setPathDraft(cfg.path);
        setWorkspaceDraft(cfg.workspace);
        setProjectDraft(cfg.project);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, [workspace]);

  const currentDraft: MulticaConfig = useMemo(
    () => ({
      path: pathDraft.trim(),
      workspace: workspaceDraft.trim(),
      project: projectDraft.trim(),
    }),
    [pathDraft, workspaceDraft, projectDraft],
  );

  const isDirty =
    currentDraft.path !== savedConfig.path ||
    currentDraft.workspace !== savedConfig.workspace ||
    currentDraft.project !== savedConfig.project;

  const isSavedConfigured = isValidMulticaConfig(savedConfig);

  const triggerShake = (field: string) => {
    setShakingField("");
    window.requestAnimationFrame(() => {
      setShakingField(field);
      window.setTimeout(() => setShakingField(""), 300);
    });
  };

  const validateDraft = (allowEmptyClear: boolean): boolean => {
    if (allowEmptyClear && isEmptyMulticaConfig(currentDraft)) {
      setPathError("");
      setWorkspaceError("");
      setProjectError("");
      return true;
    }
    let ok = true;
    if (currentDraft.path && !isAbsoluteCliPath(currentDraft.path)) {
      setPathError("CLI 路径须为空（自动探测 PATH）或填写绝对路径。");
      triggerShake("path");
      ok = false;
    } else {
      setPathError("");
    }
    if (!UUID_LOWER_RE.test(currentDraft.workspace)) {
      setWorkspaceError("请输入完整的小写 Workspace UUID。");
      if (ok) triggerShake("workspace");
      ok = false;
    } else {
      setWorkspaceError("");
    }
    if (!UUID_LOWER_RE.test(currentDraft.project)) {
      setProjectError("请输入完整的小写 Project UUID。");
      if (ok) triggerShake("project");
      ok = false;
    } else {
      setProjectError("");
    }
    return ok;
  };

  const handleSave = async () => {
    if (!validateDraft(true)) return;
    setSaving(true);
    try {
      await workspace.saveMulticaConfig(currentDraft);
      setSavedConfig(currentDraft);
      setTestPhase("idle");
      setTestErrorMsg("");
      onToast?.({
        title: isEmptyMulticaConfig(currentDraft)
          ? "已清除 Multica 连接配置"
          : "Multica 配置已保存",
        tone: "ok",
      });
    } catch (err) {
      const msg = mapMulticaError(errorMessage(err));
      setTestErrorMsg(msg);
      onToast?.({ title: "保存 Multica 配置失败", detail: msg, tone: "error" });
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreAutoPath = () => {
    setPathDraft("");
    setPathError("");
  };

  const handleCheck = async () => {
    if (!validateDraft(false)) return;
    setTesting(true);
    setTestErrorMsg("");
    setTestLatencyMs(null);
    setTestPhase("cli");

    const startedAt = performance.now();
    try {
      await new Promise((r) => window.setTimeout(r, 40));
      setTestPhase("workspace");
      await new Promise((r) => window.setTimeout(r, 40));
      setTestPhase("project");
      await workspace.checkMultica(currentDraft);
      const elapsed = Math.max(1, Math.round(performance.now() - startedAt));
      setTestLatencyMs(elapsed);
      setLastCheckedAt(new Date().toISOString());
      setTestPhase("ok");
      setTestBtnDone(true);
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => {
        setTestBtnDone(false);
      }, 1500);
      onToast?.({
        title: `Multica 只读连通性核验通过（${elapsed} ms）`,
        tone: "ok",
      });
    } catch (err) {
      const raw = errorMessage(err);
      const lower = raw.toLowerCase();
      if (lower.includes("project_mismatch")) {
        setFailedStep("project");
      } else if (
        lower.includes("workspace_mismatch") ||
        lower.includes("401") ||
        lower.includes("403")
      ) {
        setFailedStep("workspace");
      } else {
        setFailedStep("cli");
      }
      setLastCheckedAt(new Date().toISOString());
      setTestPhase("error");
      setTestErrorMsg(mapMulticaError(raw));
    } finally {
      setTesting(false);
    }
  };

  const statusBadge = useMemo(() => {
    if (testPhase === "error") {
      const isAuth = /权限|登录|workspace_mismatch/i.test(testErrorMsg);
      return {
        tone: isAuth ? "warn" : "error",
        text: isAuth ? "未登录或权限不足" : "连接异常",
      };
    }
    if (testPhase === "ok") {
      return { tone: "ok", text: "已连通" };
    }
    if (isSavedConfigured) {
      return { tone: "neutral", text: "已配置 · 未检测" };
    }
    return { tone: "neutral", text: "未启用（离线可用）" };
  }, [testPhase, testErrorMsg, isSavedConfigured]);

  const verificationSteps = useMemo<VerificationStep[]>(() => {
    if (testPhase === "idle") return [];
    return [
      {
        id: "cli",
        label: "定位并校验 multica CLI 可执行文件与版本",
        status:
          testPhase === "cli"
            ? "active"
            : testPhase === "error" && failedStep === "cli"
              ? "error"
              : "done",
      },
      {
        id: "ws",
        label: "只读检查本机登录会话与目标 Workspace 权限",
        status:
          testPhase === "cli"
            ? "pending"
            : testPhase === "workspace"
              ? "active"
              : testPhase === "error" && failedStep === "cli"
                ? "pending"
                : testPhase === "error" && failedStep === "workspace"
                  ? "error"
                  : "done",
      },
      {
        id: "proj",
        label:
          testPhase === "ok" && testLatencyMs !== null
            ? `核验默认 Project 可达性（不写入测试数据 · ${testLatencyMs} ms）`
            : "核验默认 Project 可达性（不写入测试数据）",
        status:
          testPhase === "project"
            ? "active"
            : testPhase === "ok"
              ? "done"
              : testPhase === "error" && failedStep === "project"
                ? "error"
                : "pending",
        ringOnDone: testPhase === "ok",
      },
    ];
  }, [testPhase, failedStep, testLatencyMs]);

  const pathPlaceholder =
    status.os === "windows"
      ? "例如 C:\\Users\\name\\bin\\multica.exe…"
      : "例如 /usr/local/bin/multica…";

  return (
    <section
      id="system-multica"
      tabIndex={-1}
      className={`cd-island ${dimmedClass}`}
      aria-labelledby="section-multica-connector"
    >
      <div className="cd-island-header">
        <div className="cd-island-title-group">
          <h2 id="section-multica-connector" className="cd-island-title">
            Multica 外部执行连接器
          </h2>
          <span className={`cd-badge cd-badge--${statusBadge.tone}`}>
            {statusBadge.text}
          </span>
        </div>
      </div>

      {/* Read-only Probe Summary */}
      <div className="cd-tint-box">
        <dl className="cd-kv-grid">
          <div className="cd-kv-item">
            <dt>匹配来源</dt>
            <dd>{savedConfig.path ? "手动指定" : "系统 PATH"}</dd>
          </div>
          <div className="cd-kv-item">
            <dt>当前工作区</dt>
            <dd className="cd-mono" translate="no">
              {savedConfig.workspace || "未配置"}
            </dd>
          </div>
          <div className="cd-kv-item">
            <dt>默认项目</dt>
            <dd className="cd-mono" translate="no">
              {savedConfig.project || "未配置"}
            </dd>
          </div>
          <div className="cd-kv-item">
            <dt>上次检测时间</dt>
            <dd className="cd-tabular">
              {lastCheckedAt ? formatFullDateTime(lastCheckedAt) : "尚未检测"}
            </dd>
          </div>
        </dl>

        <div className="cd-kv-item">
          <span className="cd-kv-label">可执行文件路径</span>
          <div className="cd-path-row">
            <span className="cd-mono cd-path-value" translate="no">
              {savedConfig.path || "multica（自动从系统 PATH 解析）"}
            </span>
            {savedConfig.path && (
              <CopyButton value={savedConfig.path} label="复制 multica CLI 路径" />
            )}
          </div>
        </div>
      </div>

      {/* Config Form */}
      <div className="cd-field">
        <label htmlFor="multica-cli-path">
          multica CLI 路径（留空自动探测 PATH）
        </label>
        <input
          id="multica-cli-path"
          name="multicaPath"
          type="text"
          className={`cd-recessed-input cd-mono ${pathError ? "is-error" : ""} ${
            shakingField === "path" ? "is-shaking" : ""
          }`}
          value={pathDraft}
          onChange={(e) => {
            setPathDraft(e.target.value);
            if (pathError) setPathError("");
          }}
          placeholder={pathPlaceholder}
          autoComplete="off"
          spellCheck={false}
          disabled={saving || testing}
        />
        {pathError && (
          <p className="cd-field-error" role="alert">
            {pathError}
          </p>
        )}
      </div>

      <div className="cd-model-grid">
        <div className="cd-field">
          <label htmlFor="multica-workspace-id">默认 Workspace（UUID）</label>
          <input
            id="multica-workspace-id"
            name="multicaWorkspace"
            type="text"
            className={`cd-recessed-input cd-mono ${
              workspaceError ? "is-error" : ""
            } ${shakingField === "workspace" ? "is-shaking" : ""}`}
            value={workspaceDraft}
            onChange={(e) => {
              setWorkspaceDraft(e.target.value);
              if (workspaceError) setWorkspaceError("");
            }}
            placeholder="例如 2a8a7e5b-31c5-441a-a371-60c9c9e52ffd…"
            autoComplete="off"
            spellCheck={false}
            disabled={saving || testing}
          />
          {workspaceError && (
            <p className="cd-field-error" role="alert">
              {workspaceError}
            </p>
          )}
        </div>

        <div className="cd-field">
          <label htmlFor="multica-project-id">默认 Project（UUID）</label>
          <input
            id="multica-project-id"
            name="multicaProject"
            type="text"
            className={`cd-recessed-input cd-mono ${
              projectError ? "is-error" : ""
            } ${shakingField === "project" ? "is-shaking" : ""}`}
            value={projectDraft}
            onChange={(e) => {
              setProjectDraft(e.target.value);
              if (projectError) setProjectError("");
            }}
            placeholder="例如 d47a6fe6-cf4f-4dc3-8371-f68d13575369…"
            autoComplete="off"
            spellCheck={false}
            disabled={saving || testing}
          />
          {projectError && (
            <p className="cd-field-error" role="alert">
              {projectError}
            </p>
          )}
        </div>
      </div>

      <p className="cd-hint" style={{ margin: 0 }}>
        默认复用本机已登录的 multica CLI
        会话，CoDesk 不存储、不写入也不在日志中输出任何凭据或 Token。
      </p>

      <div className="cd-actions">
        <ProgressActionButton
          idleLabel={testPhase === "ok" ? "重新检测连通性" : "检测连通性"}
          activeLabel="正在检测…"
          doneLabel="连通性已通过"
          cancelLabel="取消检测"
          state={testing ? "active" : testBtnDone ? "done" : "idle"}
          disabled={testing || saving}
          receivedBytes={0}
          totalBytes={0}
          onStart={() => void handleCheck()}
        />

        <button
          type="button"
          className={`cd-btn ${isDirty ? "cd-btn--primary" : ""}`}
          disabled={saving || testing}
          onClick={() => void handleSave()}
        >
          {saving ? "正在保存…" : "保存配置"}
        </button>

        {pathDraft.trim() !== "" && (
          <button
            type="button"
            className="cd-btn cd-btn--ghost"
            disabled={saving || testing}
            onClick={handleRestoreAutoPath}
          >
            恢复自动探测
          </button>
        )}
      </div>

      {/* KitesMotion #2: Read-only 3-step Verification Flow */}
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
                        只读核验通过（耗时{" "}
                        <strong className="cd-tabular">
                          {testLatencyMs ?? 1} ms
                        </strong>
                        ），未向远端工作区写入测试数据。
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
