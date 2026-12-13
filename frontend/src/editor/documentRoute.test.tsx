import { Editor, editorViewCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { App } from "../App";
import { createStrictMockDesktopClient } from "../test/mockDesktopClient";
import { createMockWorkspaceClient } from "../test/mockWorkspaceClient";
import { createMockEventClient } from "../test/mockEventClient";

async function setup(markdown = "- [ ] 确认") {
  window.history.replaceState(null, "", "#/documents?doc=a");
  const documents = ["a", "b"].map((id) => ({
    ref: { kind: "document", id, revision: 1 },
    title: id,
    markdown,
    recordedAt: new Date().toISOString(),
  }));
  const { client } = createMockWorkspaceClient({ documents });
  const view = render(
    <App
      client={createStrictMockDesktopClient().client}
      workspaceClient={client}
      eventClient={createMockEventClient().client}
    />,
  );
  const title = await screen.findByLabelText("文档标题");
  const edit = (value: string) =>
    fireEvent.change(title, { target: { value } });
  return { client, title, edit, ...view };
}

function jump(hash: string) {
  act(() => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

it.each(["#/documents?doc=b", "#/workspace"])(
  "flushes before %s inside the debounce window",
  async (hash) => {
    const { client, edit } = await setup();
    edit("新标题");
    jump(hash);
    await waitFor(() =>
      expect(client.saveDocument).toHaveBeenCalledWith({
        ref: { kind: "document", id: "a", revision: 1 },
        title: "新标题",
        markdown: "- [ ] 确认",
      }),
    );
    if (hash.includes("doc=")) await screen.findByDisplayValue("b");
    else
      await waitFor(() =>
        expect(screen.queryByLabelText("文档标题")).toBeNull(),
      );
    expect(location.hash).toBe(hash);
  },
);

it("keeps the draft on failure and retries before leaving", async () => {
  const { client, edit, title } = await setup();
  vi.mocked(client.saveDocument).mockRejectedValueOnce(new Error("disk full"));
  edit("保留");
  jump("#/documents?doc=b");
  await screen.findByText("保存文档失败");
  expect(title).toHaveValue("保留");
  expect(location.hash).toBe("#/documents?doc=a");
  jump("#/documents?doc=b");
  await screen.findByDisplayValue("b");
  expect((await client.getDocument("a", 0)).title).toBe("保留");
});

it("keeps the newer edit when navigation receives a late receipt", async () => {
  const { client, edit, title } = await setup();
  const original = vi.mocked(client.saveDocument).getMockImplementation()!;
  let finish!: () => void;
  vi.mocked(client.saveDocument).mockImplementationOnce(
    (draft) =>
      new Promise((resolve) => {
        finish = () => resolve(original(draft));
      }),
  );
  edit("第一次");
  jump("#/workspace");
  edit("第二次");
  await act(async () => finish());
  expect(title).toHaveValue("第二次");
  expect(location.hash).toBe("#/documents?doc=a");
  jump("#/workspace");
  await waitFor(() =>
    expect(client.saveDocument).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ref: { kind: "document", id: "a", revision: 2 },
        title: "第二次",
      }),
    ),
  );
});

it("preserves the original deadline across mode switches and saves the latest body", async () => {
  const { client } = await setup();
  const task = await screen.findByLabelText("完成任务");
  vi.useFakeTimers();
  try {
    fireEvent.click(task);
    await act(() => vi.advanceTimersByTimeAsync(900));
    fireEvent.click(screen.getByText("源码"));
    await act(() => vi.advanceTimersByTimeAsync(299));
    expect(client.saveDocument).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(client.saveDocument).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ markdown: "- [x] 确认" }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("submits unsaved changes on non-router unmount", async () => {
  const { client, edit, unmount } = await setup();
  edit("卸载前");
  unmount();
  expect(client.saveDocument).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: "卸载前" }),
  );
});

it("maps UTF-8 ranges to normalized CM offsets without selecting partial characters", async () => {
  const { sourceRange } = await import("./anchor");
  const value = "中文😀\r\n定位";
  expect(sourceRange(value, 12, 18)).toEqual({ from: 5, to: 7 });
  expect(sourceRange(value, 8, 18)).toBeUndefined();
  expect(sourceRange(value, 12, 19)).toBeUndefined();
});

it("does not save or navigate away with a partial title composition", async () => {
  const { title, client, edit } = await setup();
  fireEvent.compositionStart(title);
  edit("zhong");
  jump("#/workspace");
  expect(location.hash).toBe("#/documents?doc=a");
  expect(client.saveDocument).not.toHaveBeenCalled();
  edit("中");
  fireEvent.compositionEnd(title);
  jump("#/workspace");
  await waitFor(() => expect(location.hash).toBe("#/workspace"));
  expect(client.saveDocument).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: "中" }),
  );
});

it.each([
  ["plain", "a\\|b", "replace"],
  ["plain", "甲 `乙`", "replace"],
  ["plain", "  中文  ", "paste"],
  ["plain", "   ", "paste"],
  ["code", "\\|", "paste"],
  ["code", "甲  乙", "paste"],
  ["code", "x`y`", "paste"],
  ["code", "|", "paste"],
  ["code", "  x`y`  ", "pasteAll"],
  ["code", "a\\|b", "replace"],
  ["code", "中文  `a\\|b\\\\|c`", "replace"],
])(
  "keeps table input in %s (%s) through switching and saved reopen",
  async (kind, value, method) => {
    const editor = Editor.make();
    vi.spyOn(Editor, "make").mockReturnValueOnce(editor);
    const fence = kind === "code" ? "`" : "";
    const { client, container } = await setup(
      "|a|b|\n|---|---|\n|中文  示例|" + fence + "a\\|b" + fence + "|\n",
    );
    const selector = kind === "code" ? "td code" : "td:last-child p";
    const cell = () => container.querySelector(selector);
    await waitFor(() => expect(cell()?.textContent).toBe("a|b"));
    const pasteInside = method === "paste" && kind === "code";
    const expected = pasteInside ? "a" + value + "|b" : value;
    await act(async () => {
      if (method === "replace") {
        cell()!.firstChild!.textContent = value;
        return;
      }
      const view = editor.action((ctx) => ctx.get(editorViewCtx));
      const start = view.posAtDOM(cell()!.firstChild!, 0);
      const selection = pasteInside
        ? TextSelection.create(view.state.doc, start + 1)
        : TextSelection.create(view.state.doc, start, start + 3);
      view.dispatch(view.state.tr.setSelection(selection));
      fireEvent.paste(view.dom, {
        clipboardData: {
          files: [],
          types: ["text/plain"],
          getData: (type: string) => (type === "text/plain" ? value : ""),
        },
      });
    });
    expect(cell()?.textContent).toBe(expected);
    await waitFor(() => expect(client.saveDocument).toHaveBeenCalledTimes(1), {
      timeout: 2500,
    });
    expect((await client.getDocument("a", 0)).ref.revision).toBe(2);
    fireEvent.click(screen.getByText("源码"));
    fireEvent.click(screen.getByText("排版编辑"));
    await waitFor(() => expect(cell()?.textContent).toBe(expected));
    jump("#/documents?doc=b");
    await screen.findByDisplayValue("b");
    jump("#/documents?doc=a");
    await screen.findByDisplayValue("a");
    await waitFor(() => expect(cell()?.textContent).toBe(expected));
    expect(client.saveDocument).toHaveBeenCalledTimes(1);
  },
);
