import { EditorView } from "@codemirror/view";
import { useLayoutEffect, useRef, useState } from "react";
import {
  MarkdownCodeMirror,
  type MarkdownCodeMirrorProps,
} from "../components/MarkdownCodeMirror";
import { imagePath, type DocumentImages } from "./images";
import { richEditor, tableActions } from "./rich";
import "./editor.css";

type Props = Omit<MarkdownCodeMirrorProps, "readOnly"> & {
  images: DocumentImages;
  onComposing?(value: boolean): void;
  mode: "rich" | "source";
  onModeChange(mode: Props["mode"]): void;
};

type Editor = ReturnType<typeof richEditor>;
let lifecycle = Promise.resolve();

// Mount with key={document.ref.id}. The parent owns mode, draft and save session.
export function MarkdownEditor(props: Props) {
  const latest = useRef(props);
  const root = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<Editor | null>(null);
  const text = useRef(props.value);
  const composing = useRef(false);
  const [locked, setLocked] = useState(false);
  const [loading, setLoading] = useState(true);
  const [inTable, setInTable] = useState(false);
  const [error, setError] = useState("");
  const [generation, reset] = useState(0);
  const rich = props.mode === "rich";

  useLayoutEffect(() => {
    const body = root.current?.parentElement;
    const editor = body?.closest<HTMLElement>(".cd-md");
    if (!body || !editor || !editor.closest(".cd-doc-editor-island")) return;
    // Keep the flex allocation stable while switching scroll owners. Measure
    // below wrapped tools and status rows, leaving room for three text lines.
    const measure = () => {
      const available =
        editor.getBoundingClientRect().bottom - body.getBoundingClientRect().top;
      const line = parseFloat(getComputedStyle(editor).lineHeight);
      editor.toggleAttribute("data-shared-scroll", available < 3 * line);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(editor);
    for (const child of editor.children) {
      if (child !== body) observer.observe(child);
    }
    return () => observer.disconnect();
  }, [generation, rich, loading, error]);

  function publish(value: string) {
    if (value === text.current) return;
    text.current = value;
    if (!composing.current) latest.current.onChange(value);
  }

  useLayoutEffect(() => {
    latest.current = props;
  });
  useLayoutEffect(() => {
    if (locked || text.current === props.value) return;
    text.current = props.value;
    reset((n) => n + 1);
  }, [props.value, locked]);

  useLayoutEffect(() => {
    if (!rich || !root.current) return;
    const host = root.current;
    let cancelled = false;
    let instance: Editor | undefined;
    setLoading(true);
    setInTable(false);
    lifecycle = lifecycle
      .then(async () => {
        if (cancelled) return;
        const initial = text.current;
        instance = richEditor(
          host,
          initial,
          (path) => latest.current.images.read(path),
          (next) => {
            if (!cancelled) publish(next);
          },
          (inside) => {
            if (!cancelled) setInTable(inside);
          },
        );
        const result = await instance.create();
        if (cancelled) return;
        if (
          result !== initial ||
          /^---[ \t]*\r?\n/.test(initial.trimStart()) ||
          /^\[\^[^\]]+\]:/m.test(initial)
        )
          throw new Error("需要保留特殊 Markdown 语法");
        active.current = instance;
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          setError("为保留原文，已切换到源码。");
          latest.current.onModeChange("source");
        }
      });
    return () => {
      cancelled = true;
      active.current = null;
      lifecycle = lifecycle.then(async () => {
        try {
          await instance?.destroy();
        } catch (error) {
          console.error("排版编辑器销毁失败", error);
        } finally {
          host.replaceChildren();
        }
      });
    };
  }, [rich, generation]);

  useLayoutEffect(
    () => () => {
      if (composing.current) latest.current.onComposing?.(false);
    },
    [],
  );

  const startText = useRef("");
  const pendingEnd = useRef(0);
  function start() {
    ++pendingEnd.current;
    if (composing.current) return;
    startText.current = text.current;
    composing.current = true;
    latest.current.onComposing?.(true);
    setLocked(true);
  }
  function end() {
    const token = ++pendingEnd.current;
    // Let the browser deliver final input and ProseMirror's post-IME rules first.
    window.setTimeout(() => {
      if (token !== pendingEnd.current || !root.current || !composing.current)
        return;
      composing.current = false;
      if (text.current !== startText.current)
        latest.current.onChange(text.current);
      latest.current.onComposing?.(false);
      setLocked(false);
    }, 0);
  }

  async function upload(files: File[]) {
    const editor = active.current;
    const area = root.current?.querySelector<HTMLElement>(".cm-content");
    const cm = area && EditorView.findFromDOM(area);
    if ((!editor && !cm) || composing.current) return;
    setError("");
    try {
      for (const file of files) {
        const path = imagePath(await props.images.archive(file));
        if (
          !root.current ||
          editor !== active.current ||
          (cm && !area?.isConnected) ||
          composing.current
        )
          return;
        const alt =
          file.name.replace(/\.[^.]+$/, "").replace(/[^\p{L}\p{N} _-]/gu, "") ||
          "图片";
        if (editor) editor.insert(path, alt);
        else if (cm) {
          cm.dispatch(
            cm.state.replaceSelection("![" + alt + "](" + path + ")"),
          );
          cm.focus();
        }
      }
    } catch {
      setError("图片归档失败，请检查文件后重试。");
    }
  }
  function transfer(event: React.ClipboardEvent | React.DragEvent) {
    const data =
      "clipboardData" in event ? event.clipboardData : event.dataTransfer;
    const images = Array.from(data.files).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (images.length || /<img\b/i.test(data.getData("text/html"))) {
      event.preventDefault();
      event.stopPropagation();
      if (images.length) void upload(images);
      else setError("请选择本地图片归档。");
    }
  }
  function switchMode() {
    setError("");
    props.onModeChange(rich ? "source" : "rich");
  }
  return (
    <section
      className="cd-md"
      onCompositionStartCapture={start}
      onCompositionEnd={end}
      onPasteCapture={transfer}
      onDropCapture={transfer}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onKeyDownCapture={(event) => {
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "s"
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (!composing.current) props.onSaveShortcut?.();
        }
      }}
      onClickCapture={(event) => {
        const link = (event.target as Element).closest("a");
        if (!link) return;
        event.preventDefault();
        const id = link.dataset.entityId;
        if (id)
          props.onClickEntityRef(props.resolvedNames[id]?.canonicalId ?? id);
      }}
    >
      <div className="cd-md-tools">
        {rich &&
          (inTable ? (
            (Object.keys(tableActions) as (keyof typeof tableActions)[]).map(
              (action) => (
                <button
                  type="button"
                  key={action}
                  disabled={locked}
                  onClick={() => active.current?.command(action)}
                >
                  {action}
                </button>
              ),
            )
          ) : (
            <button
              type="button"
              disabled={locked || loading}
              onClick={() => active.current?.command("插入表格")}
            >
              插入表格
            </button>
          ))}
        <input
          hidden
          ref={picker}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          onChange={(event) => {
            void upload(Array.from(event.target.files || []));
            event.target.value = "";
          }}
        />
        <button
          type="button"
          disabled={locked || (rich && loading)}
          onClick={() => picker.current?.click()}
        >
          插入图片
        </button>
        <button type="button" disabled={locked} onClick={switchMode}>
          {rich ? "源码" : "排版编辑"}
        </button>
      </div>
      {error && <div role="alert">{error}</div>}
      {rich && loading && <div role="status">正在打开文档…</div>}
      <div className="cd-doc-cm-scroll" key={generation + props.mode}>
        <div className="cd-doc-cm-inner" ref={root}>
          {!rich && (
            <MarkdownCodeMirror
              {...props}
              value={(locked ? startText.current : props.value).replaceAll(
                "\r\n",
                "\n",
              )}
              onChange={(value) =>
                publish(
                  text.current.includes("\r\n")
                    ? value.replaceAll("\n", "\r\n")
                    : value,
                )
              }
            />
          )}
        </div>
      </div>
    </section>
  );
}
