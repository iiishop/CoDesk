import { Editor, EditorStatus, editorViewCtx } from "@milkdown/kit/core";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownEditor } from "./MarkdownEditor";
import { imagePath } from "./images";
import { richEditor } from "./rich";
import { renderDiagram } from "./diagram";

const original =
  "# 中文😀\n\n\n- [ ] 待办\n\n|a|b|\n|---|---|\n|转义\\|  空格|`a\\|b`|\n";
const path = "assets/" + "a".repeat(64) + ".png";
const archive = vi.fn(async () => path);
const read = vi.fn(async () => "data:image/png;base64,YQ==");
const changes = vi.fn();
function Fixture({ initial = original }) {
  const [mode, onModeChange] = useState<"rich" | "source">("rich");
  const [value, setValue] = useState(initial);
  return (
    <MarkdownEditor
      {...{ value, mode, onModeChange }}
      onChange={(next) => {
        changes(next);
        setValue(next);
      }}
      entities={[]}
      resolvedNames={{}}
      onClickEntityRef={vi.fn()}
      images={{ read, archive }}
    />
  );
}
afterEach(() => {
  vi.useRealTimers();
});

it("returns the exact original source before edits, including line endings", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const value = original.replaceAll("\n", "\r\n");
  const editor = richEditor(host, value, read, changes, vi.fn());
  try {
    expect(await editor.create()).toBe(value);
    expect(changes).not.toHaveBeenCalled();
  } finally {
    await editor.destroy();
    host.remove();
  }
});

it("keeps one active view in StrictMode and toggles without dirty events", async () => {
  const { container, unmount } = render(
    <StrictMode>
      <Fixture />
    </StrictMode>,
  );
  await screen.findByRole("checkbox");
  expect(container.querySelectorAll(".ProseMirror")).toHaveLength(1);
  fireEvent.click(screen.getByText("源码"));
  expect(container.querySelectorAll(".ProseMirror")).toHaveLength(0);
  fireEvent.click(screen.getByText("排版编辑"));
  const check = await screen.findByRole("checkbox");
  expect(changes).not.toHaveBeenCalled();
  fireEvent.click(check);
  expect(changes).toHaveBeenLastCalledWith(original.replace("[ ]", "[x]"));
  fireEvent.click(screen.getByRole("checkbox"));
  expect(changes).toHaveBeenLastCalledWith(original);
  unmount();
  await waitFor(() => expect(container.querySelector(".milkdown")).toBeNull());
});

it("freezes mode and commits one final composition", async () => {
  render(<Fixture initial="中文" />);
  const view = await screen.findByRole("textbox");
  fireEvent.compositionStart(view);
  expect(screen.getByText("源码")).toBeDisabled();
  const paragraph = view.querySelector("p")!;
  paragraph.textContent = "中文pin";
  await act(async () => {});
  paragraph.textContent = "中文拼";
  await act(async () => {});
  expect(changes).not.toHaveBeenCalled();
  fireEvent.compositionEnd(view);
  await waitFor(() => expect(changes).toHaveBeenCalledTimes(1));
  expect(changes.mock.calls[0][0].trim()).toBe("中文拼");
});

it.each(["paste", "drop", "choose"])(
  "archives %s before inserting a relative image",
  async (action) => {
    const { container } = render(<Fixture initial="图片" />);
    const view = await screen.findByRole("textbox");
    const files = [new File(["a"], "示例.png", { type: "image/png" })];
    if (action === "choose")
      fireEvent.change(container.querySelector("input[type=file]")!, {
        target: { files },
      });
    else if (action === "paste")
      fireEvent.paste(view, { clipboardData: { files } });
    else fireEvent.drop(view, { dataTransfer: { files } });
    await waitFor(() => expect(changes).toHaveBeenCalledTimes(1));
    expect(archive).toHaveBeenCalledWith(files[0]);
    expect(changes.mock.calls[0][0]).toContain("![示例](" + path + ")");
    expect(read).toHaveBeenCalledWith(path);
  },
);

it("rejects traversal, remote and transient images", async () => {
  for (const path of [
    "../private.png",
    "a/../x.png",
    "C:/x.png",
    "https://host/x.png",
    "blob:x",
    "a/%2e%2e/x.png",
  ])
    expect(() => imagePath(path)).toThrow();
  archive.mockResolvedValueOnce("blob:temporary");
  render(<Fixture initial="![非法](../x.png)" />);
  fireEvent.paste(await screen.findByRole("textbox"), {
    clipboardData: { files: [new File(["a"], "a.png", { type: "image/png" })] },
  });
  await screen.findByRole("alert");
  expect(changes).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it("isolates offline SVG and drops timed-out and cancelled frames", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const request = renderDiagram("graph LR", controller.signal);
  const frame = document.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  const result = expect(request).rejects.toThrow("渲染超时");
  vi.advanceTimersByTime(8000);
  await result;
  expect(frame.isConnected).toBe(false);
  const next = renderDiagram("invalid", controller.signal);
  controller.abort();
  await expect(next).rejects.toThrow("已取消");
  expect(document.querySelector("iframe")).toBeNull();
});

it("does not echo CRLF or unsafe rich syntax back to the save layer", async () => {
  render(<Fixture initial={"---\r\nname: 例\r\n---\r\n正文\r\n"} />);
  await screen.findByRole("alert");
  expect(screen.getByText("排版编辑")).toBeEnabled();
  expect(changes).not.toHaveBeenCalled();
});

it("uses the workspace archive binding with a fresh base and a verified hash", async () => {
  const { archiveImage } = await import("./archive");
  const workspace = {
    archive: vi.fn(async () => ({
      hash: "a".repeat(64),
      ref: { kind: "document", id: "image", revision: 1 },
      state: "pending_vision",
      entry: "e",
      watermark: 1,
    })),
  };
  expect(
    await archiveImage(workspace)(
      new File(["abc"], "图.png", { type: "image/png" }),
    ),
  ).toBe(path);
  expect(workspace.archive).toHaveBeenCalledWith({
    operationId: expect.stringMatching(/^arch_/),
    name: expect.stringMatching(/^arch_.*\.png$/),
    data: "YWJj",
    base: { kind: "", id: "", revision: 0 },
    folder: "root",
  });
});

it("accepts results only from the current diagram frame and falls back to source on parse error", async () => {
  render(<Fixture initial={"~~~mermaid\nflowchart LR\nA --> B\n~~~"} />);
  const button = await screen.findByTitle("编辑 Mermaid 源码");
  const frame = document.querySelector("iframe")!;
  function respond(source: Window | null, data: unknown) {
    window.dispatchEvent(new MessageEvent("message", { source, data }));
  }
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  respond(window, { svg });
  expect(button.querySelector("img")).toBeNull();
  respond(frame.contentWindow, { svg });
  expect(await screen.findByAltText("Mermaid 图表")).toHaveAttribute(
    "src",
    expect.stringContaining("data:image/svg+xml"),
  );
  expect(frame.isConnected).toBe(false);
  fireEvent.click(screen.getByText("源码"));
  fireEvent.click(screen.getByText("排版编辑"));
  await screen.findByTitle("编辑 Mermaid 源码");
  respond(document.querySelector("iframe")!.contentWindow, {
    error: "Parse error on line 2",
  });
  expect(await screen.findByText(/第 2 行/)).toBeVisible();
  expect(document.querySelector("pre")).toBeVisible();
  expect(changes).not.toHaveBeenCalled();
});

it("routes only validated local entities without exposing a custom href", async () => {
  const open = vi.fn();
  render(
    <MarkdownEditor
      value="[负责人](codesk://entity/demo) [其他](https://example.invalid)"
      mode="rich"
      onModeChange={vi.fn()}
      entities={[]}
      resolvedNames={{ demo: { canonicalId: "current", name: "林晨" } }}
      onClickEntityRef={open}
      images={{ read, archive }}
      onChange={changes}
    />,
  );
  const link = await screen.findByText("负责人");
  expect(link.getAttribute("href")).not.toBe("codesk://entity/demo");
  fireEvent.click(link);
  fireEvent.click(screen.getByText("其他"));
  expect(open).toHaveBeenCalledExactlyOnceWith("current");
  expect(changes).not.toHaveBeenCalled();
});

it("reports rejected plugin cleanup and destroys the old view before remount", async () => {
  const failure = new Error("plugin cleanup");
  const editor = Editor.make().use(() => async () => () => {
    throw failure;
  });
  vi.spyOn(Editor, "make").mockReturnValueOnce(editor);
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  const { container } = render(<Fixture />);
  await screen.findByRole("checkbox");
  const view = editor.action((ctx) => ctx.get(editorViewCtx));
  const host = container.querySelector(".cd-doc-cm-inner")!;
  fireEvent.click(screen.getByText("源码"));
  fireEvent.click(screen.getByText("排版编辑"));
  await screen.findByRole("checkbox");
  expect(editor.status).toBe(EditorStatus.Destroyed);
  expect(view.isDestroyed).toBe(true);
  expect(host.childNodes).toHaveLength(0);
  expect(container.querySelectorAll(".ProseMirror")).toHaveLength(1);
  expect(report).toHaveBeenCalledWith(expect.any(String), failure);
});
