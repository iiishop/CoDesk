import { canOpen, readSource } from "../components/searchSource";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, vi, it } from "vitest";
import { createMockWorkspaceClient } from "./mockWorkspaceClient";
import { createDefaultDesktopStatus } from "./mockDesktopClient";
import { createMockCanvasClient } from "./mockCanvasClient";
import { PersonalAgentDock } from "../components/PersonalAgentDock";
import { readReview } from "../components/ChatReview";
import { emptyProfile } from "./profileFixture";
import type { ChatPreview } from "../../bindings/github.com/iiishop/CoDesk/internal/canvas/models";

const model = {
  provider: "openai-compatible",
  baseUrl: "https://model.invalid",
  model: "synthetic",
  hasKey: true,
  supportsVision: false,
  state: "ready",
};
const ref = { kind: "entity", id: "demo", revision: 1 };
const source = { ...ref, kind: "field", part: "name" };
const answer = {
  text: "保留原答复",
  evidence: { mode: "keyword", citations: [], objects: [] },
  truncated: false,
};
function setup(
  supportsVision = false,
  documents: (typeof sourceDoc)[] = [],
  restored = false,
) {
  const target = { ...model, supportsVision };
  const user = userEvent.setup();
  const { client, mockControls } = createMockWorkspaceClient({
    modelStatus: target,
    documents,
    chatHistory: restored
      ? {
          sessionId: "sess_restored",
          messages: [
            { id: "q", task: "chat_old", sender: "user", text: "画一张图" },
            {
              id: "a",
              task: "chat_old",
              sender: "assistant",
              text: "历史答复",
            },
          ],
        }
      : undefined,
    entities: [
      {
        ...emptyProfile(),
        ref,
        name: "甲项目",
        kind: "project",
        aliases: [],
        redirectTo: "",
      },
    ],
  });
  vi.mocked(client.openChatHit).mockResolvedValue({
    hit: documentHit,
    body: sourceDoc.markdown,
  });
  const { client: canvas } = createMockCanvasClient();
  const nav = vi.fn();
  render(
    <PersonalAgentDock
      workspace={client}
      canvasClient={canvas}
      modelStatus={target}
      status={createDefaultDesktopStatus({
        node: {
          state: "ready",
          path: "node",
          version: "26",
          source: "managed",
        },
        piState: "ready",
      })}
      contextSnapshot={null}
      entities={[]}
      onNavigate={nav}
      onLocateSource={vi.fn()}
      onMutated={vi.fn()}
    />,
  );
  const input = screen.getByLabelText("Personal Agent 指令输入");
  async function click(name: string | RegExp) {
    const button = await screen.findByRole("button", { name });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
  }
  return { client, canvas, user, input, click, nav, mockControls };
}
it("maps blocked indices, discards forbidden contents, and preserves exclusion on reopening", async () => {
  const { client, user, input, click } = setup();
  vi.mocked(client.planChat).mockImplementationOnce(async (q) => ({
    request: q,
    blocked: [0],
    reasons: ["excluded"],
    parts: null,
    incomplete: false,
  }));
  await user.type(input, "核实 @甲");
  await user.click(await screen.findByRole("option", { name: /甲项目/ }));
  await user.keyboard("{Enter}");
  await screen.findByText(/来源或其依据已排除/);
  expect(screen.getByRole("button", { name: "确认授权并发送" })).toBeDisabled();
  await click("移除 甲项目");
  await click("取消");
  await user.click(input);
  await user.keyboard("{Enter}");
  await click("确认授权并发送");
  expect(client.chat).toHaveBeenCalledTimes(1);
  expect(client.chat).toHaveBeenCalledWith(
    expect.objectContaining({
      sources: [],
      excluded: [source],
      question: "核实",
    }),
  );
});

it("removes a proposed fragment, rejects reintroduction and ignores a superseded plan", async () => {
  const { client, user, input, click, mockControls } = setup();
  mockControls.onChat = (q) =>
    q.lookupOf ? answer : { ...answer, text: "需要取材", lookup: true };
  await user.type(input, "依据{Enter}");
  // Force the recovery-only route. A healthy lookup needs no additional click.
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "确认授权并发送" }),
    ).toBeEnabled(),
  );
  vi.mocked(client.planChat).mockRejectedValueOnce(Error("stale_revision"));
  await click("确认授权并发送");
  await screen.findByText("预览模型申请的资料");

  const initial = vi.mocked(client.chat).mock.calls[0][0];
  expect(initial.includeHistory).toBe(true);
  expect(initial.lookupOf).toBeUndefined();
  expect(initial.sources).toEqual([]);
  expect(initial.memory).toBeUndefined();
  vi.mocked(client.planChat).mockClear();
  vi.mocked(client.chat).mockClear();
  const plan = vi.mocked(client.planChat);
  plan.mockImplementationOnce(async (q) => ({
    request: { ...q, sources: [source], token: "auto" },
    blocked: null,
    reasons: null,
    parts: ["原始依据"],
    incomplete: true,
  }));

  await click("预览模型申请的资料");
  expect(client.chat).not.toHaveBeenCalled();
  await user.click(await screen.findByText(/查看原片段/));
  expect(screen.getByText("原始依据")).toBeVisible();
  let late!: () => void;
  plan.mockImplementationOnce(
    (q) =>
      new Promise((resolve) => {
        late = () =>
          resolve({
            request: { ...q, token: "late" },
            blocked: null,
            reasons: null,
            parts: null,
            incomplete: false,
          });
      }),
  );
  await click("移除 甲项目");
  expect(screen.queryByText("原始依据")).toBeNull();
  await waitFor(() =>
    expect(plan.mock.calls.map(([q]) => q.excluded)).toEqual([[], [source]]),
  );
  expect(screen.getByRole("button", { name: "确认授权并发送" })).toBeDisabled();
  plan.mockImplementationOnce(async (q) => ({
    request: { ...q, sources: [source], token: "wrong" },
    blocked: null,
    reasons: null,
    parts: ["禁止回流"],
    incomplete: false,
  }));
  await user.click(screen.getByRole("checkbox", { name: /自动补充/ }));
  await screen.findByRole("alert");
  late();
  await click("重新预览");
  await click("确认授权并发送");
  expect(client.chat).toHaveBeenCalledTimes(1);
  expect(client.chat).toHaveBeenCalledWith(
    expect.objectContaining({
      manualOnly: true,
      sources: [],
      excluded: [source],
      token: expect.stringMatching(/^preview-/),
    }),
  );
});

it("reconciles a retry chain, sends only a separately approved review, never appends a second reply", async () => {
  const { client, user, input, click, mockControls } = setup();
  mockControls.onChat = (q) =>
    q.reviewOf
      ? { ...answer, text: "不可追加", reviewNote: "整理已完成。" }
      : { ...answer, retryReview: true, reviewNote: "整理未完成" };
  await user.type(input, "核对材料{Enter}");
  await click("确认授权并发送");
  await screen.findByText("保留原答复");
  const first = vi.mocked(client.chat).mock.calls[0][0];
  await click("核对整理结果");
  await click("仅重试整理");
  await waitFor(() => expect(client.planChat).toHaveBeenCalledTimes(2));
  const req = vi.mocked(client.planChat).mock.calls.at(-1)![0];
  expect(req).toMatchObject({
    question: first.question,
    sessionId: first.sessionId,
    reviewOf: first.task,
    confirmed: false,
  });
  expect(req.task).not.toBe(first.task);
  expect(req).not.toHaveProperty("sources");
  expect(req).not.toHaveProperty("excluded");
  expect(client.chat).toHaveBeenCalledTimes(1);
  await click("确认仅整理");
  await screen.findByText("整理已完成。");
  expect(client.chat).toHaveBeenCalledTimes(2);
  expect(client.appendChatMessage).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("不可追加")).toBeNull();
  expect(screen.getAllByText("保留原答复")).toHaveLength(1);
  expect((await readReview(client, first.task)).task).toBe(req.task);
});

it.each(["running", "unknown", "missing", "failed"])(
  "does not retry review when ChatStatus is %s",
  async (state) => {
    const { client } = createMockWorkspaceClient();
    vi.mocked(client.chatStatus).mockResolvedValue(state);
    vi.mocked(client.chatReviewStatus).mockResolvedValue({ state: "retry" });
    expect((await readReview(client, "chat_test")).retry).not.toBe(true);
    expect(client.planChat).not.toHaveBeenCalled();
  },
);

it("keeps board name, previews a same-ID text edit, discards then recovers by task without replaying approval", async () => {
  const { client, user, input, click, mockControls, canvas, nav } = setup();
  const pending = "画布修改尚未生效，请核对后确认。";
  mockControls.onChat = () => ({
    ...answer,
    canvas: true,
    reviewNote: pending,
  });
  await user.type(input, "更新图内标题{Enter}");
  await click("确认授权并发送");
  await screen.findByText("保留原答复");
  const task = vi.mocked(client.chat).mock.calls[0][0].task;
  const title = {
    id: "heading",
    label: "旧标题",
    kind: "text",
    bounds: { x: 10, y: 20, w: 40, h: 30 },
    z: 1,
  };
  const approval = {
    task,
    canvasId: "board",
    baseRevision: 2,
    token: "signed",
    focus: title.id,
  };
  const put = [{ ...title, label: "新版标题" }];
  const preview: ChatPreview = {
    approval,
    previousTitle: "保留板名",
    command: {
      action: "edit",
      opId: "op",
      canvasId: "board",
      baseRevision: 2,
      put,
    },
    before: [title],
    sources: [],
    choices: null,
  };
  vi.mocked(canvas.previewChatCanvas)
    .mockResolvedValueOnce({
      ...preview,
      approval: { ...approval, token: "" },
    })
    .mockResolvedValue(preview);
  await click("预览画布改动");
  expect(await screen.findByText(/请说明目标画布/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "确认写入画布" })).toBeNull();
  expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
  await click("预览画布改动");
  const dialog = within(
    await screen.findByRole("dialog", { name: "画布改动" }),
  );
  expect(dialog.getByText(/保留板名/)).toBeVisible();
  expect(dialog.getByText(/旧标题.*新版标题/)).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "预览画布改动" })).toHaveFocus();
  expect(screen.getByText(pending)).toBeVisible();
  expect(canvas.discardChatCanvas).toHaveBeenCalledWith("signed");
  expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
  expect(canvas.apply).not.toHaveBeenCalled();
  vi.mocked(canvas.previewChatCanvas)
    .mockResolvedValueOnce({
      ...preview,
      approval: { ...approval, token: "conflict" },
    })
    .mockResolvedValue({
      ...preview,
      approval: { ...approval, token: "fresh" },
    });
  vi.mocked(canvas.confirmChatCanvas)
    .mockRejectedValueOnce(Error("revision_conflict"))
    .mockRejectedValueOnce(Error("timeout"))
    .mockResolvedValue({ canvasId: "board", revision: 3, focus: title.id });
  await user.keyboard("{Enter}");
  await click("确认写入画布");
  await screen.findByText(/权限、目标或版本已变更/);
  expect(screen.queryByText(/画布已更新/)).toBeNull();
  await click("预览画布改动");
  await click("确认写入画布");
  await screen.findByText(/写入结果未知/);
  expect(screen.queryByText(pending)).toBeNull();
  const read = vi.mocked(canvas.chatCanvasReceipt);
  read.mockResolvedValueOnce(null).mockResolvedValue({
    canvasId: "board",
    committedRevision: 3,
    revision: 3,
    state: "committed",
    focusIds: [title.id],
  });
  await click("核对写入结果");
  expect(canvas.confirmChatCanvas).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("预览画布改动")).toBeNull();
  await click("核对写入结果");
  expect(read.mock.calls).toEqual([[task], [task]]);
  await screen.findByText("画布已更新 · v3");
  expect(screen.queryByText(pending)).toBeNull();
  expect(vi.mocked(canvas.confirmChatCanvas).mock.calls).toEqual([
    [{ ...approval, token: "conflict" }],
    [{ ...approval, token: "fresh" }],
  ]);
  const board = {
    canvas: { id: "board", title: "保留板名", revision: 3 },
    elements: put,
    canUndo: true,
    canRedo: false,
  };
  vi.mocked(canvas.get).mockResolvedValue(board);
  const focus = vi.mocked(canvas.chatCanvasFocus);
  focus
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(["removed"])
    .mockResolvedValue([title.id]);
  await click("打开并定位");
  await screen.findByText(/画布已变化或当前不可用/);
  await click("撤销元素");
  await waitFor(() => expect(focus).toHaveBeenCalledTimes(2));
  expect(nav).not.toHaveBeenCalled();
  expect(canvas.apply).not.toHaveBeenCalled();
  await click("打开并定位");
  expect(nav).toHaveBeenCalledWith("canvas", {
    params: {
      id: "board",
      focus: "heading",
      chatTask: task,
      chatRevision: "3",
    },
  });
  expect(canvas.apply).not.toHaveBeenCalled();
  await user.click(input);
  expect(await screen.findByText("画布已更新 · v3")).toBeVisible();
  expect(screen.queryByText(pending)).toBeNull();
  vi.mocked(canvas.apply).mockResolvedValueOnce(4).mockResolvedValueOnce(5);
  await click("撤销元素");
  await screen.findByText("已撤销元素改动 · v4");
  expect(screen.queryByText(/画布已更新|尚未生效/)).toBeNull();
  await click("收起对话面板");
  await user.click(input);
  vi.mocked(canvas.get).mockResolvedValueOnce({
    ...board,
    canvas: { ...board.canvas, revision: 4 },
    canRedo: true,
  });
  await click("重做");
  await screen.findByText("画布已更新 · v5");
  expect(screen.queryByText(/已撤销元素改动|尚未生效/)).toBeNull();
  vi.mocked(canvas.get).mockResolvedValueOnce({
    ...board,
    canvas: { ...board.canvas, revision: 5 },
  });
  await click("打开并定位");
  expect(focus.mock.calls).toEqual(
    [3, 3, 3, 3, 4, 5].map((revision) => [task, "board", revision]),
  );
  expect(nav).toHaveBeenLastCalledWith("canvas", {
    params: {
      id: "board",
      focus: "heading",
      chatTask: task,
      chatRevision: "5",
    },
  });
});

it("keeps a revoked selection removable without exposing its old name or ID", async () => {
  const { client, user, input, click } = setup();
  await user.type(input, "核实 @甲");
  await user.click(await screen.findByRole("option", { name: /甲项目/ }));
  vi.mocked(client.planChat).mockImplementation(async (request) => ({
    request,
    blocked: [0],
    reasons: ["unavailable"],
    parts: null,
    incomplete: false,
  }));
  await user.keyboard("{Enter}");
  await screen.findByText(/手选引用 1 · 需处理/);
  await click("取消");
  const chip = screen.getByRole("button", { name: "移除手选引用 1" });
  expect(chip).not.toHaveAttribute("title");
  expect(chip).not.toHaveTextContent(/甲项目|demo/);
  expect(client.planChat).toHaveBeenCalledTimes(1);
  await user.click(chip);
  expect(chip).not.toBeInTheDocument();
  expect(client.chat).not.toHaveBeenCalled();
});

it("isolates drafts by the returned session ID and rechecks the active session", async () => {
  const { client, user, input, click } = setup();
  await user.type(input, "草稿甲");
  await click("会话");
  await click("新建会话");
  await waitFor(() => expect(input).toHaveValue(""));
  await user.type(input, "草稿乙");
  await click("会话");
  await user.click(
    await screen.findByRole("button", { name: /会话 · chat_session_1/ }),
  );
  await waitFor(() => expect(input).toHaveValue("草稿甲"));
  expect(vi.mocked(client.switchChatSession).mock.calls).toEqual([
    ["chat_session_1", ""],
    ["chat_session_2", "chat_session_1"],
  ]);
  expect(client.chat).not.toHaveBeenCalled();
});

it("only sends ready file IDs after showing file text, preserving an empty question", async () => {
  const { client, user, click } = setup();
  await click("临时文件");
  await user.upload(screen.getByLabelText("选择临时文件"), [
    new File(["a"], "broken.pdf"),
    new File(["合成正文"], "sample.md"),
  ]);
  await screen.findByText(/sample.md · 已就绪/);
  await click("返回提问");
  await click("发送对话");
  await screen.findByText(/临时文件未就绪/, { selector: '[role="alert"]' });
  expect(client.planChat).not.toHaveBeenCalled();
  await click("取消");
  await click("临时文件 · 2");
  await click("移除 broken.pdf");
  await click("返回提问");
  await click("发送对话");
  await screen.findByText("合成正文");
  const plan = await vi.mocked(client.planChat).mock.results.at(-1)!.value;
  expect(plan.request.inputIds).toEqual([plan.context[0].id]);
  expect(plan.request.question).toBe("");
  expect(plan.request.includeHistory).toBeFalsy();
  expect(client.chat).not.toHaveBeenCalled();
  await click("确认授权并发送");
  expect(client.chat).toHaveBeenCalledWith({
    ...plan.request,
    confirmed: true,
  });
});

it("previews recalled words before exclusion and never supplies memory IDs on planning", async () => {
  const { client, user, input, click, mockControls } = setup();
  mockControls.onChat = (q) =>
    q.lookupOf ? answer : { ...answer, text: "需要取材", lookup: true };
  await user.type(input, "追问{Enter}");
  // Force the recovery-only route. A healthy lookup needs no additional click.
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "确认授权并发送" }),
    ).toBeEnabled(),
  );
  vi.mocked(client.planChat).mockRejectedValueOnce(Error("stale_revision"));
  await click("确认授权并发送");
  await screen.findByText("预览模型申请的资料");

  const initial = vi.mocked(client.chat).mock.calls[0][0];
  expect(initial.includeHistory).toBe(true);
  expect(initial.lookupOf).toBeUndefined();
  expect(initial.sources).toEqual([]);
  expect(initial.memory).toBeUndefined();
  vi.mocked(client.planChat).mockClear();
  vi.mocked(client.chat).mockClear();
  const plan = vi.mocked(client.planChat);
  plan.mockImplementationOnce(async (q) => ({
    request: { ...q, memory: ["old"], token: "original" },
    parts: null,
    context: [
      {
        kind: "user",
        sessionId: "other",
        id: "old",
        created: 123,
        text: "待核对原话",
      },
    ],
    incomplete: false,
    blocked: null,
    reasons: null,
  }));

  await click("预览模型申请的资料");
  expect(client.chat).not.toHaveBeenCalled();
  await screen.findByText("待核对原话");
  await click("本轮移除原话");
  await click("确认授权并发送");
  expect(
    plan.mock.calls.every(
      ([q]) =>
        q.includeHistory &&
        q.lookupOf === initial.task &&
        !("memory" in q) &&
        !("reviewOf" in q),
    ),
  ).toBe(true);
  expect(vi.mocked(client.chat).mock.calls[0][0].excluded).toEqual([
    { kind: "chat", id: "old", revision: 1 },
  ]);
  expect(screen.queryByText("待核对原话")).toBeNull();
  await user.click(await screen.findByText("记忆设置"));
  await click("跨会话召回");
  expect(client.setChatMemory).not.toHaveBeenCalled();
  await click("确认允许");
  await screen.findByText("已允许该模型跨会话召回");
  await click("忘记这条原话");
  await screen.findByText("已停止自动召回，原文仍保留");
  const id = vi.mocked(client.appendChatMessage).mock.calls[0][1].id;
  expect(vi.mocked(client.setChatMemory).mock.calls).toEqual([
    [id, "test-channel", "allow"],
    [id, "", "forget"],
  ]);
});

it("follows the search cursor, marks incomplete local results and never plans a model call", async () => {
  const { client, user, click } = setup();
  const search = vi.mocked(client.searchChat);
  const item = {
    ref: source,
    label: "本地结果",
    snippet: "合成一",
    state: "local",
    locator: "field/demo",
  };
  search
    .mockResolvedValueOnce({
      items: [item],
      nextCursor: "opaque",
      incomplete: true,
    })
    .mockResolvedValueOnce({
      items: [{ ...item, snippet: "合成二" }],
      incomplete: true,
    });
  await click("快捷搜索 (⌘K)");
  await user.type(screen.getByLabelText("本地全文搜索"), "合成");
  await screen.findByText("合成一");
  await click("下一页");
  await screen.findByText("合成二");
  expect(screen.getByText("搜索未完成")).toBeVisible();
  expect(search.mock.calls[1][0]).toEqual({
    ...search.mock.calls[0][0],
    cursor: "opaque",
  });
  expect(client.planChat).not.toHaveBeenCalled();
});

const documentHit = {
  ref: { kind: "document", id: "doc42", revision: 3 },
  label: "定位文档",
  state: "local",
  locator: "document/doc42",
  snippet: "旧摘要",
};
const sourceDoc = {
  ref: documentHit.ref,
  title: "定位文档",
  markdown: "甲乙定位正文",
  recordedAt: "",
};
it("restores the source filter, cursor and original result focus after a verified keyboard jump", async () => {
  const { client, user, click, nav } = setup();
  const search = vi.mocked(client.searchChat);
  search.mockImplementation(async (q) =>
    q.cursor
      ? { items: [documentHit], incomplete: false }
      : { items: [], nextCursor: "opaque", incomplete: true },
  );
  vi.mocked(client.getDocument).mockResolvedValue(sourceDoc);
  await click("快捷搜索 (⌘K)");
  const input = screen.getByLabelText("本地全文搜索");
  await user.type(input, "定位");
  await user.selectOptions(screen.getByLabelText("筛选来源类型"), "文档");
  await click("下一页");
  await screen.findByText("旧摘要");
  await user.click(input);
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(nav).toHaveBeenCalledWith("documents", {
      params: { doc: "doc42", revision: "3", startByte: "6", endByte: "12" },
    }),
  );
  expect(client.getDocument).toHaveBeenCalledWith("doc42", 0);
  await click("返回搜索结果");
  const row = await screen.findByRole("button", { name: /打开原文/ });
  expect(row).toHaveFocus();
  expect(screen.getByLabelText("筛选来源类型")).toHaveValue("文档");
  expect(search.mock.calls.at(-1)![0]).toMatchObject({
    query: "定位",
    kinds: ["document"],
    cursor: "opaque",
  });
  expect(client.planChat).not.toHaveBeenCalled();
});

it("does not reopen a revoked result when a late document read finishes", async () => {
  const { client, user, click, nav } = setup();
  vi.mocked(client.searchChat).mockResolvedValue({
    items: [documentHit],
    incomplete: false,
  });
  let finish!: (doc: typeof sourceDoc) => void;
  vi.mocked(client.getDocument).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await click("快捷搜索 (⌘K)");
  await user.type(screen.getByLabelText("本地全文搜索"), "定位");
  await user.click(await screen.findByRole("button", { name: /打开原文/ }));
  await waitFor(() => expect(client.getDocument).toHaveBeenCalledTimes(1));
  await act(async () => {
    window.dispatchEvent(new Event("codesk:access-changed"));
    finish(sourceDoc);
  });
  expect(screen.queryByText("旧摘要")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("许可已变化");
  expect(nav).not.toHaveBeenCalled();
  expect(client.chat).not.toHaveBeenCalled();
});

it.each(["revision", "removed", "part"])(
  "clears stale snippets and blocks navigation on %s",
  async (cause) => {
    const { client, user, click, nav } = setup();
    vi.mocked(client.searchChat)
      .mockResolvedValueOnce({ items: [documentHit], incomplete: true })
      .mockResolvedValueOnce({
        items:
          cause === "removed"
            ? []
            : [
                cause === "part"
                  ? {
                      ...documentHit,
                      ref: { ...documentHit.ref, part: "other" },
                    }
                  : documentHit,
              ],
        incomplete: true,
      });
    vi.mocked(client.getDocument).mockResolvedValue({
      ...sourceDoc,
      ref: { ...sourceDoc.ref, revision: 4 },
    });
    await click("快捷搜索 (⌘K)");
    await user.type(screen.getByLabelText("本地全文搜索"), "定位");
    await user.click(await screen.findByRole("button", { name: /打开原文/ }));
    await screen.findByText(/原文已变化/);
    expect(screen.queryByText("旧摘要")).toBeNull();
    expect(client.getDocument).toHaveBeenCalledTimes(
      cause === "revision" ? 1 : 0,
    );
    expect(nav).not.toHaveBeenCalled();
    expect(client.search).not.toHaveBeenCalled();
  },
);

it("rejects a hidden canvas element and a source from another session", async () => {
  const { client, canvas } = setup();
  const hit = {
    ...documentHit,
    ref: { kind: "canvas_element", id: "board", revision: 3, part: "node" },
  };
  vi.mocked(canvas.get).mockResolvedValue({
    canvas: { id: "board", title: "合成图", revision: 3 },
    elements: [
      {
        id: "node",
        kind: "text",
        bounds: { x: 0, y: 0, w: 10, h: 20 },
        z: 1,
        hidden: true,
      },
    ],
    canUndo: false,
    canRedo: false,
  });
  await expect(readSource(client, canvas, hit, "s", "定位")).rejects.toThrow(
    "source_changed",
  );
  expect(
    canOpen(
      {
        ...hit,
        sessionId: "other",
        ref: { kind: "chat", id: "u", revision: 1 },
      },
      "s",
    ),
  ).toBe(false);
  expect(
    canOpen({ ...hit, ref: { kind: "report", id: "r", revision: 1 } }, "s"),
  ).toBe(false);
  expect(client.switchChatSession).not.toHaveBeenCalled();
});

it("rechecks a commitment and includes its owner and exact record in navigation", async () => {
  const { client } = setup();
  const ref = { kind: "commitment", id: "p", revision: 2 };
  vi.mocked(client.getCommitment).mockResolvedValue({
    ref,
    promisorId: "who",
    promiseeId: "other",
    body: "合成承诺",
    status: "agreed",
    exchangeId: "x",
    dueAt: "",
    evidence: null,
    completion: null,
    evidenceId: "",
    completionEvidenceId: "",
  });
  await expect(
    readSource(client, undefined, { ...documentHit, ref }, "s", "承诺"),
  ).resolves.toEqual({
    route: "organization",
    params: { entity: "who", tab: "commitments", commitment: "p" },
  });
});

it("locates a verified knowledge field past the first ListRecords page", async () => {
  const { client } = setup();
  const record = {
    id: "k",
    kind: "knowledge_record",
    baseRev: 3,
    title: "合成记录",
    body: "",
    values: {
      field: { text: "合成", layer: "fact", chunkId: "", quoteHash: "" },
    },
  };
  vi.mocked(client.listRecords)
    .mockResolvedValueOnce(
      Array.from({ length: 50 }, (_, i) => ({ ...record, id: String(i) })),
    )
    .mockResolvedValueOnce([record]);
  const ref = { kind: "knowledge_field", id: "k", revision: 3, part: "field" };
  await expect(
    readSource(client, undefined, { ...documentHit, ref }, "s", "合成"),
  ).resolves.toEqual({
    route: "documents",
    params: {
      tab: "knowledge",
      record: "k",
      revision: "3",
      offset: "50",
      field: "field",
    },
  });
  expect(
    vi.mocked(client.listRecords).mock.calls.map(([q]) => q.offset),
  ).toEqual([0, 50]);
});

it("restores local day and state filters after reading a verified paragraph", async () => {
  const { user, client, click } = setup();
  const hit = {
    ...documentHit,
    ref: { ...documentHit.ref, kind: "paragraph", part: "2" },
    state: "current",
  };
  const search = vi
    .mocked(client.searchChat)
    .mockResolvedValue({ items: [hit], mode: "hybrid", incomplete: true });
  vi.mocked(client.openChatHit).mockResolvedValue({
    hit,
    body: "刚回读的完整段落",
  });
  await click("快捷搜索 (⌘K)");
  await user.type(screen.getByLabelText("本地全文搜索"), "定位");
  await user.type(screen.getByLabelText("开始日期"), "2026-01-01");
  await user.type(screen.getByLabelText("结束日期"), "2026-01-02");
  await user.type(screen.getByLabelText("业务状态"), "当前版本、有效，current");
  await user.click(screen.getByLabelText("语义近似"));
  await screen.findByText("旧摘要");
  expect(search.mock.calls.at(-1)![0]).toMatchObject({
    from: +new Date(2026, 0, 1) / 1000,
    until: +new Date(2026, 0, 3) / 1000,
    states: ["current", "active"],
    semantic: true,
  });
  await click(/打开原文/);
  await screen.findByText("刚回读的完整段落");
  expect(client.openChatHit).toHaveBeenCalledWith(hit.ref, hit.locator);
  expect(screen.queryByText("旧摘要")).toBeNull();
  await click("返回搜索结果");
  await screen.findByText("旧摘要");
  expect(screen.getByLabelText("业务状态")).toHaveValue(
    "当前版本、有效，current",
  );
  expect(screen.getByRole("button", { name: /打开原文/ })).toHaveFocus();
  expect(screen.getByText(/本地向量匹配/)).toBeVisible();
  expect(client.planChat).not.toHaveBeenCalled();
});
it.each(["revoked", "anchor", "locator"])(
  "rejects a stale original for same-name projects: %s",
  async (cause) => {
    const { user, client, click, nav } = setup();
    const hit = {
      ...documentHit,
      anchor: { ...ref, id: "A" },
      ref: { kind: "project_link", id: "work", revision: 2, part: "A" },
      state: "owner",
    };
    vi.mocked(client.searchChat).mockResolvedValue({
      items: [hit],
      incomplete: false,
    });
    if (cause === "revoked")
      vi.mocked(client.openChatHit).mockRejectedValue(Error("restricted"));
    else
      vi.mocked(client.openChatHit).mockResolvedValue({
        hit:
          cause === "anchor"
            ? { ...hit, anchor: { ...ref, id: "B" } }
            : { ...hit, locator: "different" },
        body: "不应出现",
      });
    await click("快捷搜索 (⌘K)");
    await user.type(screen.getByLabelText("本地全文搜索"), "定位");
    await click(/打开原文/);
    await screen.findByText(/原文已变化/);
    expect(screen.queryByText("旧摘要")).toBeNull();
    expect(screen.queryByText("不应出现")).toBeNull();
    expect(client.getWorkItem).not.toHaveBeenCalled();
    expect(nav).not.toHaveBeenCalled();
  },
);

it("reads another session locally without switching and purges the open body on revocation", async () => {
  const { client, user, click } = setup();
  const hit = {
    ...documentHit,
    ref: { kind: "chat", id: "utterance", revision: 1 },
    state: "user",
    sessionId: "previous",
  };
  vi.mocked(client.searchChat).mockResolvedValue({
    items: [hit],
    incomplete: false,
  });
  vi.mocked(client.openChatHit).mockResolvedValue({
    hit,
    body: "其他会话合成原话",
  });
  await click("快捷搜索 (⌘K)");
  await user.type(screen.getByLabelText("本地全文搜索"), "定位");
  await click(/打开原文/);
  await screen.findByText("其他会话合成原话");
  act(() => {
    window.dispatchEvent(new Event("codesk:access-changed"));
  });
  expect(screen.queryByText("其他会话合成原话")).toBeNull();
  expect(screen.queryByText("旧摘要")).toBeNull();
  expect(client.switchChatSession).not.toHaveBeenCalled();
  expect(client.planChat).not.toHaveBeenCalled();
});

const until = Math.floor(Date.now() / 1000) + 300;
const link = {
  state: "confirm_link",
  label: "https://one.invalid/",
  token: "one",
  id: "url",
  expires: until,
};
it("requires a separate explicit read on every hop and drops link text on access changes", async () => {
  const { client, user, click, input } = setup();
  vi.mocked(client.prepareChatInput).mockResolvedValue(link);
  const next = { ...link, token: "two", label: "https://two.invalid/" };
  const read = vi
    .mocked(client.readChatLink)
    .mockResolvedValueOnce(next)
    .mockResolvedValueOnce({
      id: "url",
      label: next.label,
      state: "ready",
      preview: "<b>合成摘录</b>",
      expires: until,
    });
  await user.type(input, "保留草稿");
  await click("临时文件");
  await user.type(
    screen.getByLabelText("公开 HTTPS 链接"),
    "https://one.invalid",
  );
  await click("核对地址");
  await screen.findByText(/网站可见出口 IP/);
  expect(read).not.toHaveBeenCalled();
  await click("确认读取本地址");
  await screen.findByText(/https:\/\/two.invalid\/ · 待确认地址/);
  expect(read).toHaveBeenCalledTimes(1);
  await click("确认读取本地址");
  expect(read.mock.calls.map(([q]) => q)).toEqual(
    [link, next].map((h) => ({
      id: "url",
      token: h.token,
      url: h.label,
      task: vi.mocked(client.prepareChatInput).mock.calls[0][0].task,
      sessionId: "chat_session_1",
      confirmed: true,
    })),
  );
  await user.click(await screen.findByText("核对提取内容"));
  expect(screen.getByText("<b>合成摘录</b>")).toBeVisible();
  act(() => {
    window.dispatchEvent(new Event("codesk:access-changed"));
  });
  expect(screen.queryByText("<b>合成摘录</b>")).toBeNull();
  await click("返回提问");
  expect(input).toHaveValue("保留草稿");
  expect(client.planChat).not.toHaveBeenCalled();
  expect(client.archiveChatInput).not.toHaveBeenCalled();
});
it("requires per-image consent and separately confirms the archive destination", async () => {
  const { client, user, click } = setup(true);
  const photo = {
    id: "photo",
    label: "合成.png",
    state: "pending_vision",
    expires: until,
  };
  vi.mocked(client.prepareChatInput).mockResolvedValue(photo);
  vi.mocked(client.describeChatInput).mockResolvedValue({
    ...photo,
    state: "ready",
    preview: "识图结果（待核实）",
  });
  vi.mocked(client.archiveChatInput)
    .mockRejectedValueOnce(Error())
    .mockResolvedValue({
      entry: "entry",
      ref: { kind: "document", id: "doc", revision: 1 },
      hash: "hash",
      state: "ready",
      watermark: 2,
    });
  await click("临时文件");
  await user.upload(
    screen.getByLabelText("选择临时文件"),
    new File(["fixture"], photo.label, { type: "image/png" }),
  );
  await screen.findByText(/model.invalid/);
  expect(client.describeChatInput).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "确认发图识别" })).toBeDisabled();
  await user.click(screen.getByLabelText("仅允许本次发送这张图"));
  await click("确认发图识别");
  expect(client.describeChatInput).toHaveBeenCalledWith({
    sessionId: "chat_session_1",
    id: "photo",
    channel: "test-channel",
    version: "test-version",
    confirmed: true,
  });
  await screen.findByText(/识图结果（待核实）/);
  expect(client.planChat).not.toHaveBeenCalled();
  await click("另存到资料库");
  await user.selectOptions(await screen.findByLabelText("归档目录"), "root");
  expect(client.archiveChatInput).not.toHaveBeenCalled();
  await click("确认归档原件");
  await screen.findByText(/归档未确认/);
  await click("确认归档原件");
  await screen.findByText(/已归档/);
  expect(vi.mocked(client.archiveChatInput).mock.calls).toEqual(
    Array(2).fill(["chat_session_1", "photo", "root", true]),
  );
  expect(client.chat).not.toHaveBeenCalled();
});

it("discards a link during reading and rejects its late response", async () => {
  const { client, user, click } = setup();
  vi.mocked(client.prepareChatInput).mockResolvedValue(link);
  let finish!: () => void;
  vi.mocked(client.readChatLink).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({ ...link, state: "ready", preview: "迟到网页" });
      }),
  );
  vi.mocked(client.discardChatInput).mockResolvedValue(undefined);
  await click("临时文件");
  await user.type(screen.getByLabelText("公开 HTTPS 链接"), link.label);
  await click("核对地址");
  await click("确认读取本地址");
  await click("移除 " + link.label);
  await act(async () => finish());
  expect(client.discardChatInput).toHaveBeenCalledWith("url");
  expect(screen.queryByText(/迟到网页|核对提取内容|确认读取本地址/)).toBeNull();
  expect(client.chat).not.toHaveBeenCalled();
});
it("keeps scanned PDFs and unavailable vision blocked and replaces only the selected row", async () => {
  const { client, user, click } = setup();
  vi.mocked(client.prepareChatInput)
    .mockResolvedValueOnce({ state: "pending_vision", label: "scan.pdf" })
    .mockResolvedValueOnce({
      id: "pic",
      label: "image.jpg",
      state: "pending_vision",
      expires: until,
    });
  await click("临时文件");
  const picker = screen.getByLabelText("选择临时文件");
  await user.upload(picker, [
    new File(["x"], "scan.pdf"),
    new File(["y"], "image.jpg"),
  ]);
  await screen.findByText(/当前模型不可识图/);
  expect(screen.queryByText("确认发图识别")).toBeNull();
  await click("替换 scan.pdf");
  await user.upload(picker, new File(["甲"], "ok.txt"));
  await screen.findByText(/ok.txt · 已就绪/);
  expect(screen.queryByText(/scan.pdf/)).toBeNull();
  expect(screen.getByText(/image.jpg · 待识图/)).toBeVisible();
  await click("返回提问");
  await click("发送对话");
  await screen.findByText(/临时文件未就绪/, { selector: '[role="alert"]' });
  expect(client.planChat).not.toHaveBeenCalled();
  expect(client.describeChatInput).not.toHaveBeenCalled();
});

it.each([
  ["chat", "assistant", "模型答复（非事实）", "对话记录"],
  ["chat", "user", "我的原话", "对话记录"],
  ["workbench", "conflicted", "有冲突", "工作台"],
  ["inbox", "unread", "未读", "事件与收件箱"],
  ["event", "read", "已读", "事件与收件箱"],
])(
  "reads %s %s in place without adding model context",
  async (kind, state, label, group) => {
    const { client, user, click, nav } = setup();
    const hit = {
      ...documentHit,
      ref: { kind, id: "opaque", revision: 1 },
      state,
      sessionId: kind === "chat" ? "other-session" : undefined,
    };
    vi.mocked(client.searchChat).mockResolvedValue({
      items: [hit],
      incomplete: false,
    });
    vi.mocked(client.openChatHit).mockResolvedValue({ hit, body: "安全回读" });
    await click("快捷搜索 (⌘K)");
    await user.type(screen.getByLabelText("本地全文搜索"), "定位");
    await user.selectOptions(screen.getByLabelText("筛选来源类型"), group);
    const row = await screen.findByRole("button", { name: /打开原文/ });
    expect(row).toHaveTextContent(label);
    expect(vi.mocked(client.searchChat).mock.calls.at(-1)![0].kinds).toContain(
      kind,
    );
    await user.click(row);
    await screen.findByText("安全回读");
    const region = screen.getByRole("region", { name: "本地搜索结果" });
    expect(region).toHaveTextContent(label);
    if (kind === "chat") expect(region).toHaveTextContent("other-session");
    expect(within(region).queryByRole("checkbox")).toBeNull();
    expect(client.planChat).not.toHaveBeenCalled();
    expect(nav).not.toHaveBeenCalled();
  },
);

it("blocks blank paragraphs and renews consent for the remaining selection", async () => {
  const { client, user, input, click } = setup(false, [
    { ...sourceDoc, markdown: "  \n\n# 未命名文档" },
  ]);
  const plan = vi.mocked(client.planChat);
  const original = plan.getMockImplementation()!;
  plan.mockImplementation(async (q) => ({
    ...(await original(q)),
    parts:
      q.sources?.map((r) => (r.part === "1" ? "  " : "# 未命名文档")) ?? [],
  }));
  await user.type(input, "核对两段{Enter}");
  await user.click(await screen.findByText(/选择参考资料/));
  for (const n of [2, 1])
    await user.click(
      await screen.findByRole("checkbox", {
        name: new RegExp("定位文档 · 段落 " + n),
      }),
    );
  await screen.findByText("1 项可用，1 项需处理");
  expect(screen.getByRole("button", { name: "确认授权并发送" })).toBeDisabled();
  expect(client.chat).not.toHaveBeenCalled();
  await click(/移除 定位文档 · 段落 1/);
  await click("确认授权并发送");
  expect(client.chat).toHaveBeenCalledTimes(1);
  const req = vi.mocked(client.chat).mock.calls[0][0];
  expect(req.sources?.map((r) => r.part)).toEqual(["2"]);
  expect(req.excluded?.map((r) => r.part)).toEqual(["1"]);
  expect(req).toEqual({
    ...(await plan.mock.results.at(-1)!.value).request,
    confirmed: true,
  });
});

it("does not infer a pending or applied change from the canvas review kind after restart", async () => {
  const { client, user, input, click, canvas } = setup(false, [], true);
  vi.mocked(client.chatStatus).mockResolvedValue("completed");
  vi.mocked(client.chatReviewStatus).mockResolvedValue({ state: "canvas" });
  await user.click(input);
  await click("核对整理结果");
  expect(await screen.findByText(/写入状态待核对/)).toBeVisible();
  expect(screen.queryByText(/画布已更新|尚未生效|已撤销元素改动/)).toBeNull();
  expect(canvas.previewChatCanvas).not.toHaveBeenCalled();
  expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
});

it("does not authorize an empty automatic source", async () => {
  const { client, user, input, click, mockControls } = setup();
  mockControls.onChat = (q) =>
    q.lookupOf ? answer : { ...answer, text: "需要取材", lookup: true };
  await user.type(input, "核对原文{Enter}");
  // Force the recovery-only route. A healthy lookup needs no additional click.
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "确认授权并发送" }),
    ).toBeEnabled(),
  );
  vi.mocked(client.planChat).mockRejectedValueOnce(Error("stale_revision"));
  await click("确认授权并发送");
  await screen.findByText("预览模型申请的资料");

  const initial = vi.mocked(client.chat).mock.calls[0][0];
  expect(initial.includeHistory).toBe(true);
  expect(initial.lookupOf).toBeUndefined();
  expect(initial.sources).toEqual([]);
  expect(initial.memory).toBeUndefined();
  vi.mocked(client.planChat).mockClear();
  vi.mocked(client.chat).mockClear();
  vi.mocked(client.planChat).mockImplementationOnce(async (q) => ({
    request: { ...q, sources: [source], token: "blank" },
    parts: [""],
    incomplete: false,
    blocked: [],
    reasons: [],
  }));

  await click("预览模型申请的资料");
  expect(client.chat).not.toHaveBeenCalled();
  await screen.findByText("0 项可用，1 项需处理");
  expect(screen.getByRole("button", { name: "确认授权并发送" })).toBeDisabled();
  await click("移除 甲项目");
  await click("确认授权并发送");
  expect(client.chat).toHaveBeenCalledTimes(1);
  expect(client.chat).toHaveBeenCalledWith(
    expect.objectContaining({ sources: [], excluded: [source] }),
  );
});

it.each(["更正姓名", "改名字", "请改下名字"])(
  "continues a model lookup with only the initial approval: %s",
  async (question) => {
    const { client, user, input, click, mockControls, canvas } = setup();
    mockControls.onChat = (q) =>
      q.lookupOf ? { ...answer, text: "请澄清" } : { ...answer, lookup: true };
    await user.type(input, question + "{Enter}");
    await click("确认授权并发送");
    const first = vi.mocked(client.chat).mock.calls[0][0];
    expect(screen.queryByText("预览模型申请的资料")).toBeNull();
    await screen.findByText("请澄清");
    const plan = await vi.mocked(client.planChat).mock.results.at(-1)!.value;
    expect(client.chat).toHaveBeenCalledTimes(2);
    expect(vi.mocked(client.chat).mock.calls[1][0]).toEqual({
      ...plan.request,
      confirmed: true,
    });
    expect(plan.request.task).not.toBe(first.task);
    expect(plan.request).toMatchObject({
      question,
      lookupOf: first.task,
      includeHistory: true,
      sessionId: first.sessionId,
      channel: first.channel,
      version: first.version,
    });
    expect((await readReview(client, first.task)).task).toBe(plan.request.task);
    expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
  },
);
it.each([
  {},
  { canvas: true },
  { assignment: true },
  { canvas: "false", lookup: "true" },
])("does not derive a card from the same prompt %j", async (flags) => {
  const { client, user, input, click, mockControls, canvas } = setup();
  vi.spyOn(client, "suggestAssignment");
  mockControls.onChat = () => ({ ...answer, ...flags }) as typeof answer;
  await user.type(input, "生成实时联动控件，整理交办，画布改名{Enter}");
  await click("确认授权并发送");
  await screen.findByText(answer.text);
  expect(!!screen.queryByText("预览画布改动")).toBe(flags.canvas === true);
  expect(!!screen.queryByText("按原话整理交办")).toBe(
    flags.assignment === true,
  );
  expect(screen.queryByText("预览模型申请的资料")).toBeNull();
  expect(client.planChat).toHaveBeenCalledTimes(1);
  expect(canvas.prepare).not.toHaveBeenCalled();
  expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
  expect(client.suggestAssignment).not.toHaveBeenCalled();
});

it("retains manual items and exclusions on cancel, then reconciles a failed lookup without replaying the original turn", async () => {
  const { client, user, input, click, mockControls } = setup();
  mockControls.onChat = (q) =>
    q.lookupOf ? { ...answer, text: "新答复" } : { ...answer, lookup: true };
  await user.type(input, "核对 @甲");
  await user.click(await screen.findByRole("option", { name: /甲项目/ }));
  await user.keyboard("{Enter}");
  // Force the recovery-only route. A healthy lookup needs no additional click.
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "确认授权并发送" }),
    ).toBeEnabled(),
  );
  vi.mocked(client.planChat).mockRejectedValueOnce(Error("stale_revision"));
  await click("确认授权并发送");
  await screen.findByText("预览模型申请的资料");

  const first = vi.mocked(client.chat).mock.calls[0][0];
  await click("预览模型申请的资料");
  expect(vi.mocked(client.planChat).mock.calls.at(-1)![0].sources).toEqual([
    source,
  ]);
  await click("移除 甲项目");
  await click("取消");
  await click("预览模型申请的资料");
  await screen.findByText(/没有选用资料/);
  expect(vi.mocked(client.planChat).mock.calls.at(-1)![0]).toMatchObject({
    sources: [],
    excluded: [source],
  });
  vi.mocked(client.chat).mockRejectedValueOnce(Error("model_unavailable"));
  await click("确认授权并发送");
  await click("核对整理结果");
  await click("预览模型申请的资料");
  expect(client.chat).toHaveBeenCalledTimes(2);
  await click("确认授权并发送");
  await screen.findByText("新答复");
  const sent = vi.mocked(client.chat).mock.calls.map(([q]) => q);
  expect(sent[2]).toMatchObject({
    lookupOf: first.task,
    question: first.question,
    sources: [],
    excluded: [source],
  });
  expect(sent[2].task).not.toBe(sent[1].task);
  expect(
    vi
      .mocked(client.appendChatMessage)
      .mock.calls.filter(([, m]) => m.sender === "user"),
  ).toHaveLength(1);
});

it("follows a recovered multi-step lookup without starting another model request", async () => {
  const { client, user, input, click } = setup(false, [], true);
  vi.mocked(client.chatStatus).mockResolvedValue("completed");
  vi.mocked(client.chatReviewStatus)
    .mockResolvedValueOnce({ state: "continued", nextTask: "task_2" })
    .mockResolvedValueOnce({ state: "continued", nextTask: "task_3" })
    .mockResolvedValue({ state: "lookup" });
  await user.click(input);
  await click("核对整理结果");
  await click("预览模型申请的资料");
  await waitFor(() =>
    expect(client.planChat).toHaveBeenCalledWith(
      expect.objectContaining({
        question: "画一张图",
        lookupOf: "task_3",
        includeHistory: true,
      }),
    ),
  );
  expect(client.chat).not.toHaveBeenCalled();
});

it("freezes the selected department across lookups and clears prior answers on audience change", async () => {
  const { client, user, input, click, mockControls } = setup();
  const data = await client.disclosure.AccessCatalog();
  vi.mocked(client.disclosure.AccessCatalog).mockResolvedValue({
    ...data,
    identities: [
      { selector: { kind: "person", id: "a" }, label: "甲主管" },
      { selector: { kind: "person", id: "b" }, label: "乙同事" },
      {
        selector: { kind: "team", id: "t" },
        label: "研发部",
        memberIds: ["a", "b"],
      },
      { selector: { kind: "role", id: "unknown" }, label: "未知岗位" },
    ],
  });
  mockControls.onChat = (q) =>
    q.lookupOf
      ? { ...answer, text: "共同可见答复" }
      : { ...answer, lookup: true };
  await user.type(input, "给大家整理{Enter}");
  await user.click(await screen.findByText(/选择受众/));
  expect(screen.getByRole("checkbox", { name: /未知岗位/ })).toBeDisabled();
  await user.click(screen.getByRole("checkbox", { name: /研发部/ }));
  await click("确认授权并发送");
  await screen.findByText("共同可见答复");
  const sent = vi.mocked(client.chat).mock.calls;
  expect(sent).toHaveLength(2);
  expect(sent.map(([q]) => q.audience)).toEqual([
    ["a", "b"],
    ["a", "b"],
  ]);
  await user.type(input, "给大家整理{Enter}");
  await user.click(await screen.findByText(/选择受众/));
  await user.click(screen.getByRole("checkbox", { name: /乙同事/ }));
  expect(screen.queryByText("共同可见答复")).toBeNull();
  await click("确认授权并发送");
  await waitFor(() => expect(sent).toHaveLength(4));
  expect(sent.slice(2).map(([q]) => q.audience)).toEqual([["a"], ["a"]]);
  expect(sent[2][0].lookupOf).toBeUndefined();
  expect(sent[2][0].memory).toBeUndefined();
  for (const [q] of sent) expect(q.includeHistory).toBeFalsy();
});
it.each(["audience", "version", "channel", "model", "lookupOf", "question", "includeHistory"])(
  "does not send a plan with substituted %s",
  async (key) => {
    const { client, user, input, click, mockControls } = setup();
    mockControls.onChat = () => ({ ...answer, lookup: true });
    await user.type(input, "核对{Enter}");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "确认授权并发送" }),
      ).toBeEnabled(),
    );
    vi.mocked(client.planChat).mockImplementationOnce(async (q) => ({
      request: {
        ...q,
        token: "replacement",
        [key]: key === "audience" ? ["third"] : key === "includeHistory" ? false : "other",
      },
      blocked: null,
      reasons: null,
      parts: null,
      incomplete: false,
    }));
    await click("确认授权并发送");
    await screen.findByText(/自动取材已停止/);
    expect(client.chat).toHaveBeenCalledTimes(1);
  },
);
it.each(["draft", "canvas"])(
  "keeps a private temporary %s reversible with zero formal writes",
  async (temporary) => {
    const { client, user, input, click, mockControls, canvas } = setup();
    mockControls.onChat = () => ({
      ...answer,
      text: "未定稿合成内容",
      temporary,
      canvas: temporary === "canvas",
    });
    await user.type(input, "先拟一下{Enter}");
    await click("确认授权并发送");
    await screen.findByText("未定稿合成内容");
    await click("撤销临时内容");
    expect(screen.queryByText("未定稿合成内容")).toBeNull();
    await click("恢复临时内容");
    await screen.findByText("未定稿合成内容");
    await click("撤销临时内容");
    await click("丢弃临时内容");
    expect(await screen.findByText("已丢弃临时内容。")).toBeVisible();
    expect(screen.queryByText("未定稿合成内容")).toBeNull();
    expect(screen.queryByText("恢复临时内容")).toBeNull();
    expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
    expect(canvas.apply).not.toHaveBeenCalled();
    expect(
      JSON.stringify(vi.mocked(client.appendChatMessage).mock.calls),
    ).not.toContain("未定稿合成内容");
  },
);
it.each(["stop", "revoke"])(
  "invalidates a late lookup before it can dispatch: %s",
  async (action) => {
    const { client, user, input, click, mockControls } = setup();
    mockControls.onChat = () => ({ ...answer, lookup: true });
    await user.type(input, "继续核对{Enter}");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "确认授权并发送" }),
      ).toBeEnabled(),
    );
    let release!: () => void;
    vi.mocked(client.planChat).mockImplementationOnce(
      (q) =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              request: { ...q, token: "late" },
              blocked: null,
              reasons: null,
              parts: null,
              incomplete: false,
            });
        }),
    );
    await click("确认授权并发送");
    await waitFor(() => expect(release).toBeDefined());
    if (action === "stop") await click("停止本次回答");
    else
      act(() => {
        window.dispatchEvent(new Event("codesk:access-changed"));
      });
    await act(async () => release());
    expect(client.chat).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("预览模型申请的资料")).toBeNull();
    expect(input).toHaveValue("继续核对");
  },
);
it.each(["committed", "undone", "changed", "restricted"])(
  "recovers %s after restart without issuing a ticket",
  async (state) => {
    const { client, canvas, user, input, click, nav } = setup(false, [], true);
    vi.mocked(client.chatStatus).mockResolvedValue("completed");
    vi.mocked(client.chatReviewStatus).mockResolvedValue({ state: "canvas" });
    const read = vi.mocked(canvas.chatCanvasReceipt);
    if (state === "restricted") read.mockRejectedValue(Error("restricted"));
    else
      read.mockResolvedValue({
        state,
        canvasId: "original",
        revision: state === "committed" ? 1 : 2,
        committedRevision: 1,
        focusIds: state === "committed" ? ["member"] : [],
      });
    await user.click(input);
    await click("核对整理结果");
    await screen.findByText(
      state === "restricted"
        ? /无法核对写入结果/
        : state === "changed"
          ? /后续改动/
          : state === "undone"
            ? /已撤销元素改动/
            : /画布已更新/,
    );
    expect(read.mock.calls).toEqual([["chat_old"]]);
    expect(screen.queryByText("预览画布改动")).toBeNull();
    expect(!!screen.queryByText("撤销元素")).toBe(state === "committed");
    expect(!!screen.queryByText("重做")).toBe(state === "undone");
    if (state === "committed") {
      vi.mocked(canvas.get).mockResolvedValue({
        canvas: { id: "original", title: "原图", revision: 1 },
        elements: [{ id: "member", kind: "shape", z: 1, bounds: { x: 0, y: 0, w: 200, h: 100 } }],
        canUndo: true,
        canRedo: false,
      });
      vi.mocked(canvas.chatCanvasFocus).mockResolvedValue(["member"]);
      await click("打开并定位");
      expect(nav).toHaveBeenCalledWith("canvas", {
        params: { id: "original", focus: "member", chatTask: "chat_old", chatRevision: "1" },
      });
    }
    expect(canvas.apply).not.toHaveBeenCalled();
    expect(canvas.previewChatCanvas).not.toHaveBeenCalled();
    expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
  },
);

it("compares authorized roles on one member, then recognizes a commit returned by preview", async () => {
  const { canvas, user, input, click, mockControls } = setup();
  mockControls.onChat = () => ({
    ...answer,
    canvas: true,
    text: "画布尚未更改。",
  });
  const old = {
    id: "member",
    parentId: "group",
    label: "林晨",
    role: "主管",
    kind: "shape",
    bounds: { x: 100, y: 140, w: 200, h: 100 },
    z: 1,
  };
  vi.mocked(canvas.get).mockResolvedValue({
    canvas: { id: "original", title: "任职", revision: 1 },
    canUndo: true,
    canRedo: false,
    elements: [
      {
        ...old,
        id: "group",
        parentId: "",
        label: "西滩花圃",
        role: "",
        stencilId: "group",
      },
      old,
    ],
  });
  const preview = vi.mocked(canvas.previewChatCanvas);
  preview.mockImplementation(async (task) => ({
    approval: {
      task,
      canvasId: "original",
      token: "ticket",
      baseRevision: 1,
      focus: "member",
    },
    previousTitle: "任职",
    before: [old],
    sources: [],
    choices: null,
    command: {
      canvasId: "original",
      opId: "update",
      action: "edit",
      baseRevision: 1,
      put: [{ ...old, role: "技术总监" }],
    },
  }));
  await user.type(input, "按新任职更新原图{Enter}");
  await click("确认授权并发送");
  await click("预览画布改动");
  const dialog = within(
    await screen.findByRole("dialog", { name: "画布改动" }),
  );
  expect(dialog.getByText("西滩花圃：林晨 · 技术总监")).toBeVisible();
  expect(dialog.getByText(/修改 林晨 · 主管.*→ 林晨 · 技术总监/)).toBeVisible();
  await user.keyboard("{Escape}");
  const prior = await preview.mock.results[0].value;
  preview.mockResolvedValueOnce({
    ...prior,
    approval: { ...prior.approval, token: "" },
    receipt: {
      canvasId: "original",
      state: "committed",
      committedRevision: 2,
      revision: 2,
      focusIds: ["member"],
    },
  });
  await click("预览画布改动");
  expect(await screen.findByText("画布已更新 · v2")).toBeVisible();
  expect(screen.queryByText("画布尚未更改。")).toBeNull();
  expect(screen.queryByText("确认写入画布")).toBeNull();
  expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
  expect(canvas.apply).not.toHaveBeenCalled();
});

it("projects a temporary drawing from a real operation shape and discards its ticket without applying", async () => {
  const { client, user, input, click, mockControls, canvas } = setup();
  mockControls.onChat = () => ({
    ...answer,
    temporary: "canvas",
    canvas: true,
  });
  vi.mocked(canvas.previewChatCanvas).mockImplementation(async (task) => ({
    approval: {
      task,
      canvasId: "board",
      baseRevision: 0,
      token: "draft",
      focus: "node",
    },
    command: {
      canvasId: "board",
      baseRevision: 0,
      opId: "create",
      action: "create",
      title: "临时板",
      put: [
        {
          id: "node",
          kind: "shape",
          label: "合成节点",
          bounds: { x: 0, y: 0, w: 180, h: 80 },
          z: 0,
        },
      ],
    },
    previousTitle: "",
    before: null,
    choices: null,
    sources: null,
  }));
  await user.type(input, "试画{Enter}");
  await click("确认授权并发送");
  expect(
    await screen.findByRole("img", { name: "临时画布预览" }),
  ).toHaveTextContent("合成节点");
  await click("丢弃临时内容");
  expect(screen.queryByRole("img", { name: "临时画布预览" })).toBeNull();
  expect(screen.queryByText("恢复临时内容")).toBeNull();
  expect(canvas.discardChatCanvas).toHaveBeenCalledWith("draft");
  expect(canvas.apply).not.toHaveBeenCalled();
  expect(canvas.confirmChatCanvas).not.toHaveBeenCalled();
  expect(client.chat).toHaveBeenCalledTimes(1);
});

it("never falls back to a private assignment or draft when a shared answer is returned", async () => {
  const { client, user, input, click, mockControls } = setup();
  const data = await client.disclosure.AccessCatalog();
  vi.mocked(client.disclosure.AccessCatalog).mockResolvedValue({
    ...data,
    identities: [{ selector: { kind: "person", id: "p" }, label: "主管" }],
  });
  vi.spyOn(client, "suggestAssignment");
  mockControls.onChat = () => ({ ...answer, assignment: true });
  await user.type(input, "安排一下{Enter}");
  await user.click(await screen.findByText(/选择受众/));
  await user.click(screen.getByRole("checkbox", { name: /主管/ }));
  await click("确认授权并发送");
  await screen.findByText(/共同版未转交/);
  expect(screen.queryByText("按原话整理交办")).toBeNull();
  expect(client.suggestAssignment).not.toHaveBeenCalled();
  mockControls.onChat = () => ({
    ...answer,
    text: "不应显示的私人结果",
    temporary: "draft",
  });
  await user.type(input, "换个写法{Enter}");
  await click("确认授权并发送");
  await screen.findByText(/请重新核对引用/);
  expect(input).toHaveValue("换个写法");
  expect(screen.queryByText("不应显示的私人结果")).toBeNull();
});

it("accepts empty Go slices without silently changing the signed first request", async () => {
  const { client, user, input, click } = setup();
  vi.mocked(client.planChat).mockImplementationOnce(async (q) => {
    const request = { ...q, token: "empty" };
    delete request.sources;
    delete request.excluded;
    delete request.manualOnly;
    return { request, parts: null, blocked: null, reasons: null, incomplete: false };
  });
  vi.mocked(client.chat).mockResolvedValueOnce(answer);
  await user.type(input, "首轮{Enter}");
  await click("确认授权并发送");
  const signed = (await vi.mocked(client.planChat).mock.results[0].value).request;
  expect(signed.includeHistory).toBe(true);
  expect(signed.memory).toBeUndefined();
  expect(client.chat).toHaveBeenCalledWith({ ...signed, confirmed: true });
});

it("does not retain a manual-only question or follow a conflicting lookup", async () => {
  const { client, user, input, click, mockControls } = setup();
  mockControls.onChat = (q) => q.lookupOf ? answer : { ...answer, lookup: true };
  await user.type(input, "手选限定{Enter}");
  await user.click(await screen.findByRole("checkbox", { name: /自动补充/ }));
  await click("确认授权并发送");
  await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(1));
  const first = vi.mocked(client.chat).mock.calls[0][0];
  expect(first.manualOnly).toBe(true);
  expect(first.includeHistory).toBeFalsy();
  expect(
    vi.mocked(client.planChat).mock.calls.some(([q]) => q.lookupOf),
  ).toBe(false);
});

it("rejects unsolicited memory even when the first turn permits later recall", async () => {
  const { client, user, input } = setup();
  vi.mocked(client.planChat).mockImplementationOnce(async (q) => ({
    request: { ...q, token: "injected", memory: ["old"] },
    context: [{ kind: "user", sessionId: "prior", id: "old", created: 1, text: "意外原话" }],
    parts: null, blocked: null, reasons: null, incomplete: false,
  }));
  await user.type(input, "原话{Enter}");
  await screen.findByRole("alert");
  expect(screen.queryByText("意外原话")).toBeNull();
  expect(screen.getByRole("button", {name:"确认授权并发送"})).toBeDisabled();
  expect(client.chat).not.toHaveBeenCalled();
});

it("selects a project by alias and previews only the current name field", async () => {
  const { client, user, input, click } = setup();
  const project = await client.resolveEntity(ref.id);
  const saved = await client.saveEntity({
    ...project, aliases: [{ text: "育苗", scope: "简称", source: "测试", validFrom: "", validTo: "" }],
  });
  await user.type(input, "核实 @育苗");
  await user.click(await screen.findByRole("option", { name: /甲项目/ }));
  await user.keyboard("{Enter}");
  await click("确认授权并发送");
  const sources = [{ ...source, revision: saved.ref.revision }];
  expect(client.planChat).toHaveBeenCalledWith(expect.objectContaining({ sources }));
  expect(client.chat).toHaveBeenCalledWith(expect.objectContaining({ sources }));
});

it("keeps body-only @ hits distinct by kind and ID without selecting any text", async () => {
  const { client, user, input } = setup();
  const hits = ["document", "exchange", "commitment", "work_item"].map(
    (kind) => ({
      ref: { kind, id: "shared", revision: 1 },
      title: "同名记录",
      snippet: "谷雨仅在正文",
    }),
  );
  vi.mocked(client.search).mockResolvedValue([
    ...hits,
    hits[0],
    { ...hits[0], ref: { ...hits[0].ref, id: "other" } },
    { ...hits[0], ref },
  ]);
  await user.type(input, "核对 @谷雨");
  const options = await screen.findAllByRole("option", { name: /同名记录/ });
  expect(options).toHaveLength(5);
  expect(screen.queryByText("谷雨仅在正文")).toBeNull();
  expect(client.planChat).not.toHaveBeenCalled();
  expect(client.chat).not.toHaveBeenCalled();
});

it("requires a fresh paragraph after explicitly reselecting a revised document", async () => {
  const { client, user, input, click } = setup(false, [sourceDoc]);
  await user.type(input, "核对 @定位");
  await user.click(await screen.findByRole("option", { name: /定位文档/ }));
  await user.keyboard("{Enter}");
  await user.click(
    await screen.findByRole("checkbox", { name: /定位文档 · 段落 1/ }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "确认授权并发送" }),
    ).toBeEnabled(),
  );
  await click("取消");
  const saved = await client.saveDocument({
    ...sourceDoc,
    title: "定位新版",
    markdown: "新的正文",
  });
  await user.type(input, " @定位");
  await user.click(await screen.findByRole("option", { name: /定位新版/ }));
  await user.keyboard("{Enter}");
  await screen.findByText("请先选择《定位新版》的段落");
  expect(screen.getByRole("button", { name: "确认授权并发送" })).toBeDisabled();
  expect(client.chat).not.toHaveBeenCalled();
  await user.click(
    await screen.findByRole("checkbox", { name: /定位新版 · 段落 1/ }),
  );
  await click("确认授权并发送");
  expect(client.chat).toHaveBeenCalledTimes(1);
  expect(vi.mocked(client.chat).mock.calls[0][0].sources).toEqual([
    { ...saved.ref, kind: "paragraph", part: "1" },
  ]);
});

it("blocks mixed revisions of one @ hit and allows retry with a single current head", async () => {
  const { client, input, user, click } = setup(false, [sourceDoc]);
  const hit = { ref: sourceDoc.ref, title: sourceDoc.title, snippet: "正文" };
  vi.mocked(client.search).mockResolvedValueOnce([
    hit,
    { ...hit, ref: { ...hit.ref, revision: hit.ref.revision - 1 } },
  ]);
  await user.type(input, "核对 @正文");
  await screen.findByText(/搜索失败/);
  expect(screen.queryByRole("option")).toBeNull();
  await click("重试搜索");
  await screen.findByRole("option", { name: /定位文档/ });
  expect(client.chat).not.toHaveBeenCalled();
});

it.each(["compositionstart", "beforeinput"])(
  "withdraws stale consent at %s before any text is committed",
  async (type) => {
    const { user, input, client } = setup();
    await user.type(input, "整理纪要{Enter}");
    await screen.findByRole("button", { name: "确认授权并发送" });
    fireEvent(
      input,
      type === "compositionstart"
        ? new CompositionEvent(type, { bubbles: true })
        : new InputEvent(type, { bubbles: true, inputType: "insertText" }),
    );
    expect(screen.queryByText("确认授权并发送")).toBeNull();
    expect(input).toHaveValue("整理纪要");
    expect(client.chat).not.toHaveBeenCalled();
  },
);

it("accepts composition during a slow answer without submitting candidates or losing the new draft", async () => {
  const { user, input, client, click } = setup();
  let release!: () => void;
  vi.mocked(client.chat).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(answer);
      }),
  );
  await user.type(input, "整理纪要{Enter}");
  await click("确认授权并发送");
  await waitFor(() => expect(release).toBeDefined());
  expect(input).not.toHaveAttribute("readonly");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "bao" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(client.chat).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("确认授权并发送")).toBeNull();
  fireEvent.compositionEnd(input);
  fireEvent.change(input, { target: { value: "报价先只留给我" } });
  await act(async () => release());
  expect(input).toHaveValue("报价先只留给我");
  expect(input).toHaveFocus();
});
