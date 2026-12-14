import { useEffect, useRef, useState } from "react";
import type {
  ChatInput,
  FolderRow,
  ModelStatus,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { WorkspaceClient } from "../services/workspaceClient";
import type { FileItem } from "./chatSources";

type Props = {
  file: FileItem;
  model: ModelStatus | null;
  session: string;
  workspace: WorkspaceClient;
  locked: boolean;
  run: (
    action: (active: () => boolean) => Promise<FileItem>,
    failure: string,
  ) => void;
  archived: () => void;
};

function Thumbnail({ image }: { image: File }) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (!ref.current || !URL.createObjectURL) return;
    const url = URL.createObjectURL(image);
    ref.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [image]);
  return (
    <img
      ref={ref}
      alt={"待识别图片 " + image.name}
      width={112}
      style={{ display: "block", maxHeight: 112, objectFit: "contain" }}
    />
  );
}
export function ChatInputActions({
  file: f,
  model,
  workspace,
  session,
  locked,
  run,
  archived,
}: Props) {
  const [allowed, allow] = useState(false);
  const [folders, setFolders] = useState<FolderRow[]>();
  const [folder, setFolder] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const id = f.id;
  if (!id) return null;
  function resolved(input: ChatInput): FileItem {
    if (
      input.id !== id ||
      !input.label ||
      !input.expires ||
      input.expires * 1000 <= Date.now() ||
      !(
        (input.state === "ready" && input.preview) ||
        (f.kind === "link" &&
          input.state === "confirm_link" &&
          input.token &&
          input.token !== f.token)
      )
    )
      throw Error();
    return { ...input, key: f.key, kind: f.kind, selected: f.selected };
  }
  if (f.state === "confirm_link" && f.token && f.kind === "link") {
    const token = f.token;
    return (
      <div>
        <p>
          网站可见出口 IP。仅获取静态正文，地址变化需再次确认。确认有效期 5
          分钟。
        </p>
        <button
          disabled={locked}
          onClick={() =>
            run(async () => {
              const result = await workspace.readChatLink({
                sessionId: session,
                task: f.key,
                id,
                url: f.label,
                token,
                confirmed: true,
              });
              if (result.state === "unavailable")
                return {
                  kind: "link",
                  key: f.key,
                  label: f.label,
                  state: "unavailable",
                };
              return resolved(result);
            }, "读取未完成，请移除后重新核对地址或粘贴正文。")
          }
        >
          确认读取本地址
        </button>
      </div>
    );
  }
  if (f.state === "pending_vision" && f.kind === "image") {
    const capable =
      model?.state === "ready" &&
      model.hasKey &&
      (model.supportsVision ??
        (model.provider === "openai" &&
          model.baseUrl === "https://api.openai.com/v1"));
    return (
      <div>
        {f.image && <Thumbnail image={f.image} />}
        {model && (
          <div>
            {model.provider} · {model.model} · {model.baseUrl}
          </div>
        )}
        {capable ? (
          <>
            <div>
              仅发这一张重编码 PNG（最多 1 MiB）识图。提问和归档另行确认。
            </div>
            <label>
              <input
                type="checkbox"
                checked={allowed}
                disabled={locked}
                onChange={(e) => allow(e.target.checked)}
              />
              仅允许本次发送这张图
            </label>
            <button
              disabled={locked || !allowed}
              onClick={() => {
                if (!allowed) return;
                allow(false);
                run(async (active) => {
                  const c = await workspace.disclosure.AccessCatalog();
                  if (
                    !active() ||
                    !c.channel ||
                    !c.draft.version ||
                    c.model !== model.model + " · " + model.baseUrl
                  )
                    throw Error();
                  return resolved(
                    await workspace.describeChatInput({
                      sessionId: session,
                      id,
                      channel: c.channel,
                      version: c.draft.version,
                      confirmed: true,
                    }),
                  );
                }, "识图未完成，请核对模型和许可。");
              }}
            >
              确认发图识别
            </button>
          </>
        ) : (
          <p>当前模型不可识图，请替换文件或粘贴正文。</p>
        )}
      </div>
    );
  }
  if (f.state !== "ready") return null;
  if (f.archived) return <div role="status">已归档 · {f.archived}</div>;
  return (
    <div>
      {!folders ? (
        <button
          disabled={locked || loading}
          onClick={async () => {
            setLoading(true);
            setError("");
            try {
              setFolders(await workspace.listFolders());
            } catch {
              setError("目录读取失败，请重试。");
            } finally {
              setLoading(false);
            }
          }}
        >
          另存到资料库
        </button>
      ) : (
        <>
          <label>
            归档目录
            <select
              disabled={locked}
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
            >
              <option value="">选择目录</option>
              {folders.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name} · {row.id}
                </option>
              ))}
            </select>
          </label>
          <button
            disabled={!folder || locked}
            onClick={() =>
              run(async () => {
                const receipt = await workspace.archiveChatInput(
                  session,
                  id,
                  folder,
                  true,
                );
                if (
                  !receipt.entry ||
                  !receipt.ref.id ||
                  receipt.ref.kind !== "document"
                )
                  throw Error();
                archived();
                return {
                  ...f,
                  archived:
                    folders.find((r) => r.id === folder)?.name +
                    " · " +
                    receipt.ref.id,
                };
              }, "归档未确认，临时项已保留。可在原目录重试。")
            }
          >
            {f.kind === "link" ? "确认归档网页摘录" : "确认归档原件"}
          </button>
          <button
            disabled={locked}
            onClick={() => {
              setFolder("");
              setFolders(undefined);
            }}
          >
            取消归档
          </button>
        </>
      )}
      {error && <div role="alert">{error}</div>}
    </div>
  );
}
