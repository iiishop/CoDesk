/// <reference types="vite/client" />
import type { NodeViewConstructor } from "@milkdown/kit/prose/view";
import { TextSelection } from "@milkdown/kit/prose/state";

// Only trusted library code goes into srcdoc. The opaque-origin frame has
// no network access. Even the result is displayed only as a passive image.
export function renderDiagram(
  source: string,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    const nonce = crypto.randomUUID();
    frame.style.cssText =
      "position:fixed;left:-10000px;width:960px;height:600px;visibility:hidden";
    frame.setAttribute("sandbox", "allow-scripts");
    const timeout = window.setTimeout(() => fail("渲染超时"), 8000);
    function cleanup() {
      window.clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      window.removeEventListener("message", receive);
      frame.remove();
    }
    function fail(message: string) {
      cleanup();
      reject(new Error(message));
    }
    const abort = () => fail("已取消");
    function receive(event: MessageEvent) {
      if (!frame.contentWindow || event.source !== frame.contentWindow) return;
      if (event.data === "ready") {
        frame.contentWindow.postMessage(source, "*");
      } else if (
        typeof event.data?.svg === "string" &&
        event.data.svg.startsWith("<svg")
      ) {
        cleanup();
        resolve(
          "data:image/svg+xml;charset=utf-8," +
            encodeURIComponent(event.data.svg),
        );
      } else fail(String(event.data?.error || "无法渲染"));
    }
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort);
    window.addEventListener("message", receive);
    import("mermaid/dist/mermaid.min.js?raw")
      .then(({ default: library }) => {
        if (signal.aborted || !frame.isConnected) return;
        frame.srcdoc = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
<body><script nonce="${nonce}">${library.replace(/<\/script/gi, "<\\/script")}
</script><script nonce="${nonce}">
mermaid.initialize({ startOnLoad:false, securityLevel:"strict", htmlLabels:false, suppressErrorRendering:true });
addEventListener("message", async ({data}) => {
  try {
    const {svg} = await mermaid.render("diagram", data);
    parent.postMessage({svg}, "*");
  } catch (e) { parent.postMessage({error:String(e)}, "*"); }
}, {once:true});
parent.postMessage("ready", "*");
</script>`;
      })
      .catch(() => fail("无法加载本地图表"));
    document.body.append(frame);
  });
}

export const codeView: NodeViewConstructor = (node, view, getPos) => {
  const dom = document.createElement("div");
  const contentDOM = document.createElement("pre");
  dom.append(contentDOM);
  if (node.attrs.language !== "mermaid") return { dom, contentDOM };
  const preview = document.createElement("button");
  preview.type = "button";
  preview.contentEditable = "false";
  preview.className = "cd-diagram";
  preview.title = "编辑 Mermaid 源码";
  dom.append(preview);
  let version = 0;
  let job: AbortController | undefined;
  let editing = false;
  let source = node.textContent;
  function refresh() {
    const current = ++version;
    job?.abort();
    preview.hidden = editing;
    if (editing) contentDOM.hidden = false;
    if (editing) return;
    preview.textContent = "正在绘制图表…";
    job = new AbortController();
    renderDiagram(source, job.signal)
      .then((url) => {
        if (version !== current) return;
        const image = new Image();
        image.alt = "Mermaid 图表";
        image.src = url;
        preview.replaceChildren(image);
        contentDOM.hidden = true;
      })
      .catch((error: Error) => {
        if (version !== current) return;
        contentDOM.hidden = false;
        const line = /line\s+(\d+)/i.exec(error.message)?.[1];
        preview.textContent = line
          ? "图表语法错误，第 " + line + " 行"
          : error.message === "渲染超时"
            ? error.message
            : "无法绘制图表，请从第 1 行检查源码";
      });
  }
  function focus() {
    const pos = getPos();
    const head = view.state.selection.head;
    const active =
      view.hasFocus() &&
      pos != null &&
      head > pos &&
      head <= pos + source.length + 1;
    if (editing !== active) {
      editing = active;
      refresh();
    }
  }
  function blur() {
    if (editing) {
      editing = false;
      refresh();
    }
  }
  preview.onclick = () => {
    const pos = getPos();
    if (pos == null) return;
    editing = true;
    refresh();
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, pos + 1)),
    );
    view.focus();
  };
  view.dom.addEventListener("focus", focus);
  view.dom.addEventListener("blur", blur);
  document.addEventListener("selectionchange", focus);
  refresh();
  return {
    dom,
    contentDOM,
    stopEvent: (e) => preview.contains(e.target as Node),
    ignoreMutation: (m) =>
      m.type !== "selection" &&
      (preview.contains(m.target) || m.type === "attributes"),
    update(next) {
      if (!node.sameMarkup(next)) return false;
      if (source !== next.textContent) {
        source = next.textContent;
        refresh();
      }
      return true;
    },
    destroy() {
      ++version;
      job?.abort();
      view.dom.removeEventListener("focus", focus);
      view.dom.removeEventListener("blur", blur);
      document.removeEventListener("selectionchange", focus);
    },
  };
};
