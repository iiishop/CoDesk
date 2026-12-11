import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import * as CoDesk from "../bindings/github.com/iiishop/CoDesk/internal/desktop/service";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";

const phase: Record<string, string> = {
  idle: "未检查", unsupported: "当前平台不支持", checking: "正在检查", current: "已是最新版本",
  available: "有新版本", downloading: "正在下载", verifying: "正在校验", ready: "可用",
  installing: "正在安装", connecting: "正在连接", failed: "失败", cancelled: "已取消",
  missing: "未检测到", incompatible: "版本不兼容", offline: "离线", starting: "正在启动",
};

function describe(value: string) { return phase[value] ?? value; }

function Progress({ received, total }: { received: number; total: number }) {
  if (total > 0) return <progress aria-label="下载进度" value={received} max={total} />;
  return <progress aria-label="下载中" />;
}

function App() {
  const [status, setStatus] = useState<Status>();
  const [nodePath, setNodePath] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let ready = false;
    async function refresh() {
      try {
        const snapshot = await CoDesk.GetStatus();
        if (!active) return;
        setStatus(snapshot);
        if (!ready) {
          ready = true;
          await CoDesk.MarkReady();
        }
      } catch (err) {
        if (active) setError(String(err));
      } finally {
        if (active) timer = window.setTimeout(refresh, 500);
      }
    }
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, []);

  function action(call: () => Promise<unknown>) {
    setError("");
    void call().catch((err: unknown) => setError(String(err)));
  }

  if (!status) return <main><h1>CoDesk</h1><p role="status">{error || "正在加载"}</p></main>;
  const { node, nodeInstall, update } = status;
  const nodeBusy = ["downloading", "connecting"].includes(nodeInstall.phase);
  const updateBusy = ["checking", "downloading", "verifying", "installing"].includes(update.phase);
  return (
    <main>
      <h1>CoDesk</h1>
      <p>{status.version} · {status.os} / {status.architecture}</p>
      {error && <p role="alert">{error}</p>}
      <section aria-labelledby="storage">
        <h2 id="storage">本地存储</h2>
        <p>SQLite {status.sqliteHealthy ? "正常" : "异常"} · FTS5 {status.fts5Healthy ? "正常" : "异常"}</p>
        {status.storageError && <p>{status.storageError}</p>}
      </section>
      <section aria-labelledby="runtime">
        <h2 id="runtime">Node.js 与 Pi</h2>
        <p>Node.js {describe(node.state)} {node.version && <span>{node.version}</span>}</p>
        {node.path && <p>{node.path}</p>}
        <form onSubmit={(event) => { event.preventDefault(); action(() => CoDesk.SetNodePath(nodePath)); }}>
          <label htmlFor="node-path">Node.js 可执行文件的绝对路径</label>{" "}
          <input id="node-path" value={nodePath} onChange={(event) => setNodePath(event.target.value)} />
          {" "}<button disabled={nodeBusy}>保存路径</button>
        </form>
        <button disabled={nodeBusy} onClick={() => action(CoDesk.RefreshNode)}>重新检测</button>{" "}
        <button disabled={nodeBusy || node.state === "ready"} onClick={() => action(CoDesk.InstallNode)}>一键下载安装 Node.js</button>{" "}
        {nodeInstall.phase === "downloading" && <>
          <button onClick={() => action(CoDesk.CancelNodeInstall)}>取消</button>
          <Progress received={nodeInstall.receivedBytes} total={nodeInstall.totalBytes} />
        </>}
        {nodeInstall.phase !== "idle" && <p>{describe(nodeInstall.phase)} {nodeInstall.message}</p>}
        <p>Pi {describe(status.piState)} {status.piError}</p>
      </section>
      <section aria-labelledby="updates">
        <h2 id="updates">应用更新</h2>
        <label><input type="checkbox" checked={status.previewUpdates} disabled={updateBusy}
          onChange={(event) => action(() => CoDesk.SetPreviewUpdates(event.target.checked))} /> 接收预发行版</label>{" "}
        <button disabled={updateBusy} onClick={() => action(CoDesk.CheckUpdate)}>检查更新</button>
        <p role="status">{describe(update.phase)} {update.message}</p>
        {status.lastInstall === "installed" && <p>更新已安装</p>}
        {status.lastInstall.startsWith("failed: ") && <p role="alert">{status.lastInstall}</p>}
        {update.release && <>
          <h3>{update.release.tag}</h3>
          <pre style={{ whiteSpace: "pre-wrap" }}>{update.release.notes}</pre>
          {["available", "cancelled", "failed"].includes(update.phase) &&
            <button onClick={() => action(CoDesk.DownloadUpdate)}>下载更新</button>}
          {update.phase === "ready" && <button disabled={nodeBusy} onClick={() => action(CoDesk.InstallUpdate)}>重启并安装</button>}
        </>}
        {update.phase === "downloading" && <Progress received={update.receivedBytes} total={update.totalBytes} />}
        {["checking", "downloading", "verifying"].includes(update.phase) &&
          <button onClick={() => action(CoDesk.CancelUpdate)}>取消</button>}
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
