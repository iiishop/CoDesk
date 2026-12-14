import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { ChatInputActions } from "./ChatInputActions";
import type {
  ChatSession,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import {
  createOperationId,
  type WorkspaceClient,
} from "../services/workspaceClient";
import type { SourceDraft, FileItem } from "./chatSources";
import { dismissOnEscape, modalLayer } from "./overlay";

type Props = {
  model: ModelStatus | null;
  archived: () => void;
  workspace: WorkspaceClient;
  session: string;
  draft: SourceDraft;
  update: Dispatch<SetStateAction<SourceDraft>>;
  change: (target: string) => Promise<void>;
  disabled: boolean;
};
const states: Record<string, string> = {
  confirm_link: "待确认地址",
  unavailable: "无法读取，可移除后粘贴正文",
  pending_vision: "待识图，暂不能发送",
  invalid: "文件无效或已损坏",
  unsupported: "暂不支持",
  too_large: "文件超限",
  low_confidence: "只读取到部分内容",
  reading: "读取中",
  ready: "已就绪",
  expired: "已过期，请重新选择",
};
export const fileStatus = (f: FileItem) =>
  f.expires && f.expires * 1000 <= Date.now() ? "expired" : f.state;
export const fileLabel = (f: FileItem) => states[fileStatus(f)] ?? "无法读取";
function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reader.onabort = () => reject(Error());
    reader.readAsDataURL(file);
  });
}
export function ChatTools({
  model,
  archived,
  workspace,
  session,
  draft,
  update,
  change,
  disabled,
}: Props) {
  const [url, setURL] = useState("");
  const replace = useRef<FileItem | undefined>(undefined);
  const [epoch, bump] = useState(0);
  const [reading, setReading] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<"files" | "sessions">();
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const files = draft.files ?? [];
  const locked = disabled || busy || files.some((f) => f.state === "reading");
  useEffect(() => {
    setURL("");
    function cancel() {
      seq.current++;
      setBusy(false);
      setReading("");
      bump((x) => x + 1);
      update((d) =>
        d.files?.some((v) => v.state === "reading")
          ? {
              ...d,
              files: d.files.map((v) =>
                v.state === "reading" ? { ...v, state: "invalid" } : v,
              ),
            }
          : d,
      );
    }
    window.addEventListener("codesk:access-changed", cancel);
    return () => {
      seq.current++;
      window.removeEventListener("codesk:access-changed", cancel);
    };
  }, [session]);
  async function addLink() {
    if (locked || !session || !url.trim() || files.length >= 32) return;
    const n = seq.current;
    const key = createOperationId("link");
    setBusy(true);
    setError("");
    try {
      const result = await workspace.prepareChatInput({
        sessionId: session,
        task: key,
        url: url.trim(),
      });
      if (n !== seq.current) {
        if (result.id)
          void workspace.discardChatInput(result.id).catch(() => {});
        return;
      }
      if (
        result.state !== "confirm_link" ||
        !result.id ||
        !result.token ||
        !result.label ||
        !result.expires
      )
        throw Error();
      setURL("");
      update((d) => ({
        ...d,
        files: [...(d.files ?? []), { ...result, key, kind: "link" }],
      }));
    } catch {
      if (n === seq.current) setError("地址不可用。可返回提问粘贴正文。");
    } finally {
      if (n === seq.current) setBusy(false);
    }
  }
  async function run(
    f: FileItem,
    action: (active: () => boolean) => Promise<FileItem>,
    failure: string,
  ) {
    if (locked || fileStatus(f) === "expired") return;
    const n = seq.current;
    setBusy(true);
    setReading(f.key);
    setError("");
    try {
      const result = await action(
        () => n === seq.current && fileStatus(f) !== "expired",
      );
      if (n !== seq.current || fileStatus(f) === "expired") return;
      update((d) => ({
        ...d,
        files: d.files?.map((v) => (v.key === f.key ? result : v)),
      }));
    } catch {
      if (n === seq.current) setError(failure);
    } finally {
      if (n === seq.current) {
        setBusy(false);
        setReading("");
      }
    }
  }
  async function remove(f: FileItem) {
    const n = ++seq.current;
    setBusy(true);
    setReading("");
    setError("");
    try {
      if (f.id && (f.kind === "link" || fileStatus(f) !== "expired"))
        await workspace.discardChatInput(f.id);
    } catch {
      if (f.kind !== "link") {
        setError("无法移除，请重新核对。");
        return;
      }
    } finally {
      if (n === seq.current) setBusy(false);
    }
    if (n === seq.current)
      update((d) => ({ ...d, files: d.files?.filter((x) => x.key !== f.key) }));
  }
  useEffect(() => {
    const expiry = files
      .map((f) => f.expires ?? 0)
      .filter((t) => t * 1000 > Date.now());
    if (!expiry.length) return;
    const timer = setTimeout(
      () =>
        update((d) => ({
          ...d,
          files: d.files?.map((f) =>
            fileStatus(f) === "expired"
              ? {
                  key: f.key,
                  id: f.kind === "link" ? f.id : undefined,
                  label: f.label,
                  kind: f.kind,
                  state: "expired",
                  selected: f.selected,
                }
              : f,
          ),
        })),
      Math.max(0, Math.min(...expiry) * 1000 - Date.now() + 1),
    );
    return () => clearTimeout(timer);
  }, [draft.files]);
  async function select(target: string) {
    if (locked || disabled) return;
    setBusy(true);
    try {
      await change(target);
      setView(undefined);
    } catch {
      setError("切换未完成，请先核对本地会话。");
    } finally {
      setBusy(false);
    }
  }
  async function prepare(items: File[], previous?: FileItem) {
    if (!session || locked || disabled || !items.length) return;
    setView("files");
    setError("");
    const n = seq.current;
    if (files.length + items.length - (previous ? 1 : 0) > 32) {
      setError("最多选择 32 项。");
      return;
    }
    if (previous?.id && fileStatus(previous) !== "expired") {
      setBusy(true);
      try {
        await workspace.discardChatInput(previous.id);
      } catch {
        setError("无法替换，请先移除。");
        return;
      } finally {
        setBusy(false);
      }
      if (n !== seq.current) return;
    }
    const rows = items.map((file) => ({
      key: createOperationId("file"),
      label: file.name,
      state: "reading",
    }));
    update((d) => ({
      ...d,
      files: previous
        ? d.files?.map((v) => (v.key === previous.key ? rows[0] : v))
        : [...(d.files ?? []), ...rows],
    }));
    for (const [i, file] of items.entries()) {
      if (n !== seq.current) return;
      const row = rows[i];
      let value: FileItem = { ...row, state: "invalid" };
      try {
        if (file.size > 18 * 1024 * 1024) value.state = "too_large";
        else {
          const data = await encode(file);
          if (n !== seq.current) return;
          value = {
            ...(await workspace.prepareChatInput({
              sessionId: session,
              task: row.key,
              name: file.name,
              data,
            })),
            key: row.key,
          };
          if (
            value.id &&
            value.state === "pending_vision" &&
            /\.(png|jpe?g|webp)$/i.test(file.name)
          ) {
            value.kind = "image";
            value.image = file;
          }
        }
      } catch {
        /* Keep individual failures visible alongside successful inputs. */
      }
      if (n !== seq.current) {
        if (value.id) void workspace.discardChatInput(value.id).catch(() => {});
        return;
      }
      update((d) => ({
        ...d,
        files: d.files?.map((f) => (f.key === row.key ? value : f)),
      }));
    }
  }
  useEffect(() => {
    const input = document.querySelector(".cd-dock-input");
    if (!input) return;
    function receive(event: Event) {
      const items = Array.from(
        (event as ClipboardEvent).clipboardData?.files ??
          (event as DragEvent).dataTransfer?.files ??
          [],
      );
      if (items.length) {
        event.preventDefault();
        void prepare(items);
      }
    }
    function over(e: Event) {
      if ((e as DragEvent).dataTransfer?.types.includes("Files"))
        e.preventDefault();
    }
    input.addEventListener("paste", receive);
    input.addEventListener("drop", receive);
    input.addEventListener("dragover", over);
    return () => {
      input.removeEventListener("paste", receive);
      input.removeEventListener("drop", receive);
      input.removeEventListener("dragover", over);
    };
  });
  function close() {
    if (!locked) setView(undefined);
  }
  return (
    <>
      <button
        aria-haspopup="dialog"
        className="cd-dock-quick-chip"
        disabled={disabled}
        onClick={async () => {
          setView("sessions");
          setError("");
          setSessions([]);
          try {
            setSessions((await workspace.chatSessions()) ?? []);
          } catch {
            setError("无法读取会话。");
          }
        }}
      >
        会话
      </button>
      <button
        aria-haspopup="dialog"
        className="cd-dock-quick-chip"
        disabled={disabled}
        onClick={() => {
          setError("");
          setView("files");
        }}
      >
        临时文件
        {files.length
          ? " · " + files.filter((f) => f.selected !== false).length
          : ""}
      </button>
      {view && (
        <div
          className="cd-dock-sheet cd-chat-consent cd-plan"
          role="dialog"
          aria-modal="true"
          aria-label={view === "sessions" ? "切换会话" : "临时文件"}
          ref={modalLayer}
          onKeyDown={dismissOnEscape(close)}
        >
          <div className="cd-dock-sheet-head">
            <strong tabIndex={-1}>
              {view === "sessions" ? "切换会话" : "临时文件"}
            </strong>
          </div>
          <div className="cd-dock-sheet-body">
            {error && <div role="alert">{error}</div>}
            {view === "sessions" ? (
              <>
                <button disabled={locked} onClick={() => void select("")}>
                  新建会话
                </button>
                {sessions.map((s) => (
                  <button
                    key={s.id}
                    disabled={locked || s.active}
                    onClick={() => void select(s.id)}
                  >
                    {s.active ? "当前会话" : "会话"} · {s.id} ·{" "}
                    {stamp(s.created)}
                  </button>
                ))}
              </>
            ) : (
              <>
                <div>
                  仅本会话可用，30
                  分钟或重启后失效。确认后发送提取的文字，不自动归档。
                </div>
                <button
                  disabled={locked || disabled}
                  onClick={() => {
                    replace.current = undefined;
                    if (picker.current) {
                      picker.current.multiple = true;
                      picker.current.click();
                    }
                  }}
                >
                  添加文件
                </button>
                <input
                  ref={picker}
                  hidden
                  aria-label="选择临时文件"
                  type="file"
                  multiple
                  disabled={locked || disabled}
                  onChange={(e) => {
                    void prepare(
                      Array.from(e.target.files ?? []),
                      replace.current,
                    );
                    replace.current = undefined;
                    e.target.value = "";
                  }}
                />
                <div className="cd-link-entry">
                  <label>
                    公开 HTTPS 链接
                    <input
                      type="url"
                      autoComplete="off"
                      spellCheck={false}
                      value={url}
                      disabled={locked}
                      onChange={(e) => setURL(e.target.value)}
                    />
                  </label>
                  <button
                    disabled={locked || !url.trim() || files.length >= 32}
                    onClick={() => void addLink()}
                  >
                    核对地址
                  </button>
                </div>
                {files.map((f) => (
                  <div key={f.key}>
                    {fileStatus(f) === "ready" && (
                      <input
                        type="checkbox"
                        disabled={locked}
                        aria-label={"本轮使用 " + f.label}
                        checked={f.selected !== false}
                        onChange={() =>
                          update((d) => ({
                            ...d,
                            files: d.files?.map((v) =>
                              v.key === f.key
                                ? { ...v, selected: v.selected === false }
                                : v,
                            ),
                          }))
                        }
                      />
                    )}
                    {f.label} · {fileLabel(f)}
                    {fileStatus(f) !== "expired" && f.preview && (
                      <details open={f.kind === "image"}>
                        <summary>核对提取内容</summary>
                        <div className="cd-original-body">{f.preview}</div>
                      </details>
                    )}
                    {fileStatus(f) !== "expired" && (
                      <ChatInputActions
                        key={epoch}
                        file={f}
                        workspace={workspace}
                        model={model}
                        session={session}
                        locked={locked}
                        run={(action, failure) => void run(f, action, failure)}
                        archived={archived}
                      />
                    )}
                    {f.kind !== "link" && (
                      <>
                        {fileStatus(f) !== "ready" && !f.id && (
                          <div>可替换、移除或返回提问粘贴正文。</div>
                        )}
                        <button
                          disabled={locked}
                          onClick={() => {
                            replace.current = f;
                            if (picker.current) {
                              picker.current.multiple = false;
                              picker.current.click();
                            }
                          }}
                        >
                          替换 {f.label}
                        </button>
                      </>
                    )}
                    {reading === f.key && <span role="status">处理中…</span>}
                    <button
                      disabled={
                        locked &&
                        !(reading === f.key && f.state === "confirm_link")
                      }
                      onClick={() => void remove(f)}
                    >
                      移除 {f.label}
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
          <div className="cd-dock-sheet-foot">
            <button className="cd-btn" disabled={locked} onClick={close}>
              返回提问
            </button>
          </div>
        </div>
      )}
    </>
  );
}
export function stamp(t?: number) {
  return t ? new Date(t * 1000).toLocaleString() : "时间未知";
}
export function ChatMemory({
  correct,workspace,
  id,
}: {
  workspace: WorkspaceClient;
  id: string;
  correct?:()=>void;
}) {
  const [note, setNote] = useState("");
  const [permission, setPermission] = useState<{
    model: string;
    channel: string;
  }>();
  const [busy, setBusy] = useState(false);
  async function save(mode: "allow" | "forget") {
    setBusy(true);
    try {
      await workspace.setChatMemory(id, permission?.channel ?? "", mode);
      if(mode==="forget")window.dispatchEvent(new Event("codesk:access-changed"));
      setNote(
        mode === "allow"
          ? "已允许该模型跨会话召回"
          : "已停止自动召回，原文仍保留",
      );
    } catch {
      setNote("未能更新，请核对模型许可。");
    } finally {
      setPermission(undefined);
      setBusy(false);
    }
  }
  return (
    <details>
      <summary>记忆设置</summary>
      <p>已授权原话可自动召回，不会自动改为正式事实。更正会作为新消息发出，原文保留。</p>
      <button className="cd-chat-action" disabled={!correct || busy} onClick={correct}>引用原话更正</button>
      {note && <span role="status">{note}</span>}
      {permission ? (
        <>
          <div>允许 {permission.model} 在其他会话中召回这条原话？</div>
          <button
            className="cd-chat-action"
            disabled={busy}
            onClick={() => void save("allow")}
          >
            确认允许
          </button>
          <button
            className="cd-chat-action"
            onClick={() => setPermission(undefined)}
          >
            取消
          </button>
        </>
      ) : (
        <button
          className="cd-chat-action"
          disabled={busy}
          onClick={async () => {
            try {
              const { model, channel } =
                await workspace.disclosure.AccessCatalog();
              if (!channel) throw Error();
              setPermission({ model, channel });
            } catch {
              setNote("请核对模型通道。");
            }
          }}
        >
          跨会话召回
        </button>
      )}
      <button
        disabled={busy}
        className="cd-chat-action"
        onClick={() => void save("forget")}
      >
        忘记这条原话
      </button>
    </details>
  );
}
