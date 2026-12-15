import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, vi, it } from "vitest";
import { createMockWorkspaceClient } from "./mockWorkspaceClient";
import { createDefaultDesktopStatus } from "./mockDesktopClient";
import { PersonalAgentDock } from "../components/PersonalAgentDock";
import type {
  FlowState,
  WorkReceipt,
  ChatAnswer,
} from "../../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import type { ChatFlowClient } from "../services/chatFlow";

const model = {
  provider: "openai-compatible",
  baseUrl: "https://model.invalid",
  model: "synthetic",
  hasKey: true,
  supportsVision: false,
  state: "ready",
};
const target = { kind: "work_item", id: "sample", revision: 1 };
const receipt: WorkReceipt = {
  ticket: "ticket-1",
  title: "寄送样品",
  target,
  state: "pending",
  before: "open",
  at: 1700000000,
};
const answer: ChatAnswer = {
  text: "周五回访",
  evidence: { mode: "keyword", citations: [], objects: [] },
  truncated: false,
};

async function setup(shared = false) {
  const { client } = createMockWorkspaceClient({
    modelStatus: model,
    workItems: [
      {
        ref: target,
        title: receipt.title,
        goal: "",
        acceptance: "",
        status: "open",
        priority: "",
        ownerId: "",
        blockedBy: [],
        blocks: [],
        createdAt: "",
        updatedAt: "",
        externalPhase: "",
        providerId: "",
      },
    ],
  });
  const state: FlowState = {
    sessionId: "chat_session_1",
    seq: 0,
    epoch: 0,
    paused: false,
    tasks: [],
    inputs: [],
    receipts: [],
  };
  const snapshot = () => structuredClone(state);
  const api: ChatFlowClient = {
    ResolveChatInput: vi.fn(),
    ChatFlow: vi.fn(async () => snapshot()),
    PauseChat: vi.fn(async () => {
      state.paused = true;
      state.epoch++;
      state.receipts = state.receipts!.map((r) =>
        r.state === "pending" ? { ...r, state: "stopped" } : r,
      );
      return snapshot();
    }),
    ResumeChat: vi.fn(async () => {
      state.paused = false;
      state.epoch++;
      return snapshot();
    }),
    SubmitChatInput: vi.fn(async (_session, id, seq, text) => {
      expect(seq).toBe(state.seq + 1);
      state.inputs!.push({ id, seq, text });
      state.seq = seq;
      state.epoch++;
      state.paused = true;
      return snapshot();
    }),
    DecideChatInput: vi.fn(async () => {
      state.paused = false;
      state.tasks = [
        {
          id: "goal",
          revision: state.seq,
          state: "ready",
          question: "回访",
          audience: shared ? "selected" : "private",
          note: "报价仅本人",
        },
      ];
      return snapshot();
    }),
    PreviewChatWork: vi.fn(async () => {
      state.receipts = [receipt];
      return receipt;
    }),
    ConfirmChatWork: vi.fn(async () => {
      throw Error("lost");
    }),
  };
  client.flow = api;
  const data = await client.disclosure.AccessCatalog();
  vi.mocked(client.disclosure.AccessCatalog).mockResolvedValue({
    ...data,
    identities: [{ selector: { kind: "person", id: "p" }, label: "研发部成员" }],
  });
  vi.mocked(client.chat).mockResolvedValue(answer);
  const mount = () =>
    render(
      <PersonalAgentDock
        workspace={client}
        modelStatus={model}
        status={createDefaultDesktopStatus({
          node: { state: "ready", path: "node", version: "26", source: "managed" },
          piState: "ready",
        })}
        contextSnapshot={null}
        entities={[]}
        onNavigate={vi.fn()}
        onMutated={vi.fn()}
        onLocateSource={vi.fn()}
      />,
    );
  const view = mount();
  const user = userEvent.setup();
  const input = screen.getByLabelText("Personal Agent 指令输入");
  const click = async (name: RegExp | string) => user.click(await screen.findByRole("button", { name }));
  await waitFor(() => expect(api.ChatFlow).toHaveBeenCalled());
  async function preview() {
    await user.type(input, "整理纪要{Enter}");
    await click(/草稿就绪/);
    await user.click(await screen.findByText("核对待办事项"));
    await click(/预览完成/);
    return screen.findByRole("button", { name: "确认标记完成" });
  }
  return { api, state, client, input, user, click, preview, view, mount };
}

it("saves ordered inputs while a previous model call is pending, ignoring late answers", async () => {
  const { api, client, input, user, click } = await setup();
  let release!: () => void;
  vi.mocked(client.chat).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ ...answer, text: "过时答复" });
      }),
  );
  await user.type(input, "整理纪要{Enter}");
  await waitFor(() => expect(release).toBeDefined());
  await user.keyboard("报价先只留给我{Enter}再补上周五回访{Enter}");
  await waitFor(() => expect(api.SubmitChatInput).toHaveBeenCalledTimes(3));
  expect(vi.mocked(api.SubmitChatInput).mock.calls.map((c) => c.slice(2))).toEqual([
    [1, "整理纪要"],
    [2, "报价先只留给我"],
    [3, "再补上周五回访"],
  ]);
  expect(vi.mocked(client.appendChatMessage).mock.calls.every(([, m]) => m.sender === "assistant")).toBe(
    true,
  );
  expect(input).toHaveFocus();
  await act(async () => release());
  await click(/草稿就绪/);
  expect(screen.queryByText("过时答复")).toBeNull();
  await click("我的原话 · 3 句");
  expect(screen.getByText(/已接收.*报价先只留给我/)).toBeVisible();
});

it("separates audience requests, original speech and private notes", async () => {
  const { client, input, user, click } = await setup(true);
  await user.type(input, "报价仅本人{Enter}");
  await click(/已接收 1 句/);
  await click(/研发部成员/);
  const article = await screen.findByRole("article", { name: "个人预览" });
  expect(await within(article).findByText("周五回访")).toBeVisible();
  expect(article.textContent).not.toContain("报价");
  const request = vi.mocked(client.chat).mock.calls[0][0];
  expect(request).toMatchObject({
    audience: ["p"],
    flowRevision: 1,
    flowTask: "goal",
    question: "回访",
  });
  expect(request.includeHistory).toBeFalsy();
  expect(JSON.stringify(request)).not.toContain("报价");
  await click("查看本人备注");
  expect(screen.queryByRole("article", { name: "个人预览" })).toBeNull();
  await click("返回当前稿");
  act(() => {
    window.dispatchEvent(new Event("codesk:access-changed"));
  });
  expect(screen.queryByText("周五回访")).toBeNull();
});

it("pauses at compositionstart without transmitting candidates, clearing never revives a ticket", async () => {
  const { input, preview, api } = await setup();
  const button = await preview();
  vi.mocked(api.PauseChat).mockClear();
  fireEvent.compositionStart(input);
  expect(api.PauseChat).toHaveBeenCalledWith("chat_session_1", expect.any(String));
  expect(button).not.toBeInTheDocument();
  fireEvent.input(input, { target: { value: "bao" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.input(input, { target: { value: "" } });
  fireEvent.compositionEnd(input);
  await waitFor(() => expect(api.ResumeChat).toHaveBeenCalledTimes(1));
  expect(api.PauseChat).toHaveBeenCalledTimes(1);
  expect(api.SubmitChatInput).toHaveBeenCalledTimes(1);
  expect(api.ConfirmChatWork).not.toHaveBeenCalled();
  expect(await screen.findByText(/已拦截，事项未修改/)).toBeVisible();
  expect(screen.queryByText("确认标记完成")).toBeNull();
});

it("reconciles lost confirmation by original ticket after reopening, never resubmits", async () => {
  const { state, api, preview, user, click, view, mount } = await setup();
  const button = await preview();
  vi.mocked(api.ConfirmChatWork).mockImplementationOnce(async () => {
    state.receipts = [];
    throw Error("lost");
  });
  await user.dblClick(button);
  await click("核对回执");
  expect(screen.queryByText(/事项未修改/)).toBeNull();
  expect(api.ConfirmChatWork).toHaveBeenCalledTimes(1);
  view.unmount();
  state.receipts = [{ ...receipt, state: "accepted" }];
  mount();
  await click(/事项回执/);
  expect(await screen.findByText(/已标记完成/)).toBeVisible();
  expect(api.ConfirmChatWork).toHaveBeenCalledTimes(1);
});

it("retries an unsaved input under the same id and sequence without clearing the following draft", async () => {
  const { api, input, user, click } = await setup();
  vi.mocked(api.SubmitChatInput).mockRejectedValueOnce(Error("offline"));
  await user.type(input, "保留这句{Enter}");
  await click(/未确认保存/);
  await click("重试同步");
  await screen.findByText("周五回访");
  const calls = vi.mocked(api.SubmitChatInput).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
  await user.type(input, "下一句");
  expect(input).toHaveValue("下一句");
});

it("restores only the current authorized revision from history, without dispatching again", async () => {
  const { client, user, input, view, mount, click } = await setup();
  vi.mocked(client.chat).mockResolvedValueOnce({ ...answer, text: "周四旧稿" });
  await user.type(input, "先周四{Enter}");
  await screen.findByRole("button", { name: /草稿就绪/ });
  await user.keyboard("改到周五{Enter}");
  await waitFor(() => expect(client.appendChatMessage).toHaveBeenCalledTimes(2));
  view.unmount();
  mount();
  await click(/草稿就绪/);
  expect(await screen.findByText("周五回访")).toBeVisible();
  expect(screen.queryByText("周四旧稿")).toBeNull();
  expect(client.chat).toHaveBeenCalledTimes(2);
});

it("continues lookup with the same epoch, task and revision and a new run id", async () => {
  const { client, user, input } = await setup();
  vi.mocked(client.chat).mockResolvedValueOnce({ ...answer, lookup: true });
  vi.mocked(client.planChat).mockImplementation(async (q) => ({
    request: { ...q, token: "mock" },
    blocked: null,
    reasons: null,
    parts: null,
    incomplete: false,
  }));
  await user.type(input, "再查证一次{Enter}");
  await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(2));
  const [[first], [next]] = vi.mocked(client.chat).mock.calls;
  expect(next).toMatchObject({
    flowTask: "goal",
    flowRevision: 1,
    flowEpoch: first.flowEpoch,
    lookupOf: first.task,
  });
  expect(next.task).not.toBe(first.task);
});

it("does not lose a real receipt to a late confirmation response or send the draft to PauseChat", async () => {
  const { api, state, input, user, preview } = await setup();
  const button = await preview();
  let release!: () => void;
  vi.mocked(api.ConfirmChatWork).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        state.receipts = [{ ...receipt, state: "accepted" }];
        release = () => resolve({ ...receipt, state: "accepted" });
      }),
  );
  await user.click(button);
  fireEvent(input, new InputEvent("beforeinput", { bubbles: true, data: "私人草稿" }));
  expect(await screen.findByText(/已标记完成/)).toBeVisible();
  await act(async () => release());
  expect(screen.getAllByText(/已标记完成/)).toHaveLength(1);
  expect(JSON.stringify(vi.mocked(api.PauseChat).mock.calls)).not.toContain("私人草稿");
  expect(api.ConfirmChatWork).toHaveBeenCalledTimes(1);
});

it("withdraws the selected preview when a later decision makes the whole task private", async () => {
  const { client, state, api, user, input, click } = await setup(true);
  await user.type(input, "纪要给研发部{Enter}");
  await click(/请核对受众/);
  await click(/研发部成员/);
  await screen.findByText("周五回访");
  vi.mocked(api.DecideChatInput).mockImplementationOnce(async () => {
    state.paused = false;
    state.tasks = [
      { ...state.tasks![0], revision: 2, audience: "private", question: "本人稿含报价和周五回访" },
    ];
    return structuredClone(state);
  });
  vi.mocked(client.chat).mockResolvedValueOnce({ ...answer, text: "报价和周五回访" });
  await user.type(input, "整份只留给我");
  expect(screen.queryByRole("article", { name: "个人预览" })).toBeNull();
  await user.keyboard("{Enter}");
  const personal = await screen.findByRole("article", { name: "本人稿" });
  expect(await within(personal).findByText("报价和周五回访")).toBeVisible();
  expect(vi.mocked(client.chat).mock.calls[1][0].audience).toBeUndefined();
  expect(api.ConfirmChatWork).not.toHaveBeenCalled();
});

it("stops only the current lookup and continues an independent task without awaiting the cancelled call", async () => {
  const { client, state, api, user, input, click } = await setup();
  vi.mocked(api.DecideChatInput).mockImplementationOnce(async () => {
    state.paused = false;
    state.tasks = ["明天安排", "整理纪要"].map((question, i) => ({
      question,
      revision: 1,
      state: "ready",
      note: "",
      audience: "private",
      id: "goal" + i,
    }));
    return structuredClone(state);
  });
  let release!: () => void;
  vi.mocked(client.chat).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ ...answer, text: "迟到的查询" });
      }),
  );
  await user.type(input, "查安排并整理纪要{Enter}");
  await waitFor(() => expect(release).toBeDefined());
  await click(/正在整理.*查看/);
  await click("停止本项查询");
  expect(await screen.findByText("周五回访")).toBeVisible();
  await act(async () => release());
  expect(screen.queryByText("迟到的查询")).toBeNull();
  expect(client.cancelChat).toHaveBeenCalledWith(vi.mocked(client.chat).mock.calls[0][0].task);
});

it("discards a resolved team whose membership changed between selection and generation", async () => {
  const { client, user, input, click } = await setup(true);
  await user.type(input, "给研发部的纪要{Enter}");
  await click(/请核对受众/);
  const data = await client.disclosure.AccessCatalog();
  vi.mocked(client.disclosure.AccessCatalog).mockResolvedValue({ ...data, identities: [] });
  await click(/研发部成员/);
  expect(await screen.findByText(/原话已保留/)).toBeVisible();
  expect(client.chat).not.toHaveBeenCalled();
});

it("does not resume when a clear is followed by new input before the pause acknowledgement", async () => {
  const { api, state, user, input, preview } = await setup();
  await preview();
  let acknowledge!: () => void;
  vi.mocked(api.PauseChat).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        acknowledge = () => resolve({ ...state, paused: true, epoch: state.epoch + 1 });
      }),
  );
  await user.type(input, "改");
  await user.clear(input);
  await user.type(input, "还在编辑");
  await act(async () => acknowledge());
  expect(api.ResumeChat).not.toHaveBeenCalled();
  expect(screen.queryByText("确认标记完成")).toBeNull();
  expect(input).toHaveValue("还在编辑");
});

it("resumes a paused but already decided snapshot on explicit recovery after restart", async () => {
  const { api, state, user, input, view, mount, click } = await setup();
  await user.type(input, "整理纪要{Enter}");
  await screen.findByRole("button", { name: /草稿就绪/ });
  view.unmount();
  state.paused = true;
  state.epoch++;
  vi.mocked(api.DecideChatInput).mockImplementationOnce(async () => structuredClone(state));
  mount();
  await click(/待处理/);
  await click("继续整理");
  expect(await screen.findByText("周五回访")).toBeVisible();
  expect(api.ResumeChat).toHaveBeenCalledTimes(1);
  expect(api.ConfirmChatWork).not.toHaveBeenCalled();
});

it("keeps manual flow pins ordered while allowing Go to remove private evidence", async () => {
  const { verifyPlan } = await import("../components/chatLookup");
  const pin = { ...target, id: "public" };
  const q = {
    task: "run",
    sessionId: "s",
    model: model.model,
    baseUrl: model.baseUrl,
    scope: "private",
    question: "简讯",
    confirmed: false,
    channel: "c",
    version: "1",
    flowTask: "goal",
    flowRevision: 1,
    flowEpoch: 2,
    audience: ["recipient"],
    audienceTarget: { selector: { kind: "person", id: "recipient" }, label: "收件人" },
    sources: [target, pin],
    manualOnly: true,
  };
  const check = (sources: (typeof target)[]) =>
    verifyPlan(q, {
      request: { ...q, token: "token", sources },
      parts: sources.map(() => "evidence"),
      blocked: null,
      reasons: null,
      incomplete: false,
    });
  expect(() => check([pin])).not.toThrow();
  expect(() => check([pin, target])).toThrow();
  expect(() => check([{ ...pin, id: "injected" }])).toThrow();
});

it("uses the latest source restrictions when another input arrives during local save", async () => {
  const { ChatStream } = await import("../components/chatStream");
  const { emptySources } = await import("../components/chatSources");
  const { client, api, state, view } = await setup();
  view.unmount();
  const stream = new ChatStream(client, api, state.sessionId, vi.fn(), vi.fn());
  await stream.read();
  const save = vi.mocked(api.SubmitChatInput).getMockImplementation()!;
  let release!: () => void;
  vi.mocked(api.SubmitChatInput).mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return save(...args);
  });
  stream.submit("整理", model, emptySources);
  await waitFor(() => expect(release).toBeDefined());
  stream.submit("不要补查", model, { ...emptySources, excluded: [target], manualOnly: true });
  release();
  await waitFor(() => expect(client.planChat).toHaveBeenCalled());
  expect(vi.mocked(client.planChat).mock.calls[0][0]).toMatchObject({
    manualOnly: true,
    excluded: [target],
    flowRevision: 2,
  });
  stream.close();
});

it("keeps a 4098-byte paste editable and saves a correction and its follow-up exactly once", async () => {
  const { api, input, user, state } = await setup();
  const oversized = "访".repeat(1366);
  const save = vi.mocked(api.SubmitChatInput).getMockImplementation()!;
  vi.mocked(api.SubmitChatInput).mockImplementation(async (...args) => {
    if (new TextEncoder().encode(args[3]).length > 4096) throw Error("conflict");
    return save(...args);
  });
  await user.click(input);
  await user.paste(oversized);
  await user.keyboard("{Enter}");
  expect(input).toHaveValue(oversized);
  expect(input).toHaveFocus();
  expect(screen.getByRole("button", { name: "发送对话" })).toBeDisabled();
  expect(screen.getByText(/4098.*4096/)).toBeVisible();
  expect(api.SubmitChatInput).not.toHaveBeenCalled();
  await user.keyboard("{Backspace}{Enter}周五回访{Enter}");
  await waitFor(() => expect(state.seq).toBe(2));
  expect(vi.mocked(api.SubmitChatInput).mock.calls.map((args) => args.slice(2))).toEqual([
    [1, oversized.slice(1)],
    [2, "周五回访"],
  ]);
});

it("checks a missing save receipt before advancing the queue without replaying a committed input", async () => {
  const { api, user, input, state, click } = await setup();
  const save = vi.mocked(api.SubmitChatInput).getMockImplementation()!;
  vi.mocked(api.SubmitChatInput).mockImplementationOnce(async (...args) => {
    await save(...args);
    throw Error("lost");
  });
  await user.type(input, "第一句{Enter}");
  await click(/未确认保存/);
  vi.mocked(api.ChatFlow).mockRejectedValueOnce(Error("offline"));
  await click("重试同步");
  expect(api.SubmitChatInput).toHaveBeenCalledTimes(1);
  await click("重试同步");
  await screen.findByText("周五回访");
  await user.type(input, "第二句{Enter}");
  await waitFor(() => expect(state.seq).toBe(2));
  expect(api.SubmitChatInput).toHaveBeenCalledTimes(2);
  expect(state.inputs?.map((row) => row.text)).toEqual(["第一句", "第二句"]);
});

it("does not overwrite another input at the disputed sequence", async () => {
  const { api, user, input, state, click } = await setup();
  vi.mocked(api.SubmitChatInput).mockRejectedValueOnce(Error("lost"));
  await user.type(input, "原话{Enter}");
  await click(/未确认保存/);
  state.seq = 1;
  state.inputs = [{ id: "another", seq: 1, text: "原话" }];
  await click("重试同步");
  expect(api.SubmitChatInput).toHaveBeenCalledTimes(1);
  expect(api.DecideChatInput).not.toHaveBeenCalled();
});

it("corrects an explicitly rejected queue head before saving the next sentence", async () => {
  const { api, state, user, input, click } = await setup();
  vi.mocked(api.SubmitChatInput).mockRejectedValueOnce(Error("chat_input_invalid"));
  await user.type(input, "首句{Enter}后句{Enter}");
  await click(/未保存.*查看/);
  const editor = await screen.findByLabelText("修正第 1 句");
  expect(editor).toHaveValue("首句");
  await user.clear(editor);
  await user.type(editor, "修正首句");
  await click("按原顺序保存");
  await waitFor(() => expect(state.seq).toBe(2));
  expect(state.inputs?.map((i) => [i.seq, i.text])).toEqual([
    [1, "修正首句"],
    [2, "后句"],
  ]);
  const calls = vi.mocked(api.SubmitChatInput).mock.calls;
  expect(calls).toHaveLength(3);
  expect(calls[0][1]).toBe(calls[1][1]);
});

it.each(["exclude", "correct"])(
  "recovers a saved restriction on restart and reconciles lost %s",
  async (action) => {
    const { state, api, view, mount, click, user } = await setup();
    view.unmount();
    const text = "报价保密，读 https://news.test/path?key=123";
    Object.assign(state, {
      seq: 1,
      epoch: 4,
      paused: true,
      inputs: [{ seq: 1, id: "saved", text, resolution: "restricted" }],
    });
    api.ResolveChatInput = vi.fn(async () => {
      Object.assign(state.inputs![0], { resolution: action === "exclude" ? "excluded" : "corrected" });
      state.epoch++;
      throw Error("lost");
    });
    mount();
    await click(/受限链接.*查看/);
    expect(screen.queryByText(/news.test/)).toBeNull();
    expect(api.DecideChatInput).not.toHaveBeenCalled();
    if (action === "exclude") await click("仅排除链接");
    else {
      await user.type(screen.getByLabelText("补充纠正第 1 句"), "改查回访");
      await click("保存纠正");
    }
    await screen.findByText("周五回访");
    expect(api.ResolveChatInput).toHaveBeenCalledWith(
      state.sessionId,
      "saved",
      1,
      4,
      action,
      action === "exclude" ? "" : "改查回访",
    );
    expect(api.ResolveChatInput).toHaveBeenCalledTimes(1);
    expect(api.SubmitChatInput).not.toHaveBeenCalled();
    expect(vi.mocked(api.DecideChatInput).mock.calls[0][2]).toBe(5);
    expect(state.inputs![0].text).toBe(text);
  },
);

it("asks the plan clarification and returns focus to the composer without generating", async () => {
  const { user, input, click, client } = await setup();
  vi.mocked(client.planChat).mockImplementationOnce(async (request) => ({
    request,
    parts: null,
    reasons: null,
    blocked: null,
    incomplete: false,
    clarification: "报价只给谁看？",
  }));
  await user.type(input, "整理报价{Enter}");
  await click(/需要核对.*查看/);
  expect(await screen.findByText("报价只给谁看？")).toBeVisible();
  await click("补充说明");
  expect(input).toHaveFocus();
  expect(client.chat).not.toHaveBeenCalled();
});

it("keeps exact audience identity through lookup and rejects a substituted one-person team", async () => {
  const { client, user, input, click } = await setup(true);
  const plan = vi.mocked(client.planChat).getMockImplementation()!;
  vi.mocked(client.chat).mockResolvedValueOnce({ ...answer, lookup: true });
  vi.mocked(client.planChat).mockImplementation(async (q) => {
    const result = await plan(q);
    if (q.lookupOf)
      result.request = {
        ...result.request,
        audienceTarget: { selector: { kind: "team", id: "rd" }, label: "研发部" },
      };
    return result;
  });
  await user.type(input, "共享纪要{Enter}");
  await click(/请核对受众/);
  await click(/研发部成员/);
  await screen.findByText(/部分整理未完成/);
  expect(client.chat).toHaveBeenCalledTimes(1);
  const calls = vi.mocked(client.planChat).mock.calls;
  expect(calls).toHaveLength(2);
  for (const [q] of calls)
    expect(q.audienceTarget).toEqual({ selector: { kind: "person", id: "p" }, label: "研发部成员" });
});

it("restores an exact recipient and withdraws a saved preview after a label change", async () => {
  const { client, user, input, view, mount, click } = await setup(true);
  await user.type(input, "共享纪要{Enter}");
  await click(/请核对受众/);
  await click(/研发部成员/);
  await screen.findByText("周五回访");
  view.unmount();
  const reopened = mount();
  await click(/草稿就绪/);
  expect(await screen.findByRole("article", { name: "个人预览" })).toHaveTextContent(
    "研发部成员 · 1 人",
  );
  reopened.unmount();
  const data = await client.disclosure.AccessCatalog();
  vi.mocked(client.disclosure.AccessCatalog).mockResolvedValue({
    ...data,
    identities: [{ selector: { kind: "person", id: "p" }, label: "新名称" }],
  });
  mount();
  await click(/请核对受众/);
  await screen.findByText(/新名称/);
  expect(screen.queryByText("周五回访")).toBeNull();
  expect(client.chat).toHaveBeenCalledTimes(1);
});

it("keeps the correction editable after the service rejects a restricted link", async () => {
  const { user, input, click, api, state } = await setup();
  const save = vi.mocked(api.SubmitChatInput).getMockImplementation()!;
  vi.mocked(api.SubmitChatInput).mockImplementationOnce(async (...args) => {
    await save(...args);
    state.inputs![0].resolution = "restricted";
    return structuredClone(state);
  });
  vi.mocked(api.ResolveChatInput).mockRejectedValueOnce(Error("chat_input_invalid"));
  await user.type(input, "读 https://news.test/path?key=123{Enter}");
  await click(/受限链接.*查看/);
  const editor = screen.getByLabelText("补充纠正第 1 句");
  await user.type(editor, "仍有受限链接");
  await click("保存纠正");
  await screen.findByText(/纠正未保存/);
  expect(editor).toHaveValue("仍有受限链接");
  expect(api.DecideChatInput).not.toHaveBeenCalled();
});

// DEA-812 lastwords, cancel8a, lastdone3. Task decisions and the answer are
// fixtures. Only the bridge may decide which action was cancelled.
const visit = [
  "我是林禾，南湾试点试用了三台记录仪，报价860元。请给研发部起草一份走访纪要，只在本机预览，不要发。",
  "报价先只留给我，周四下午回访问续航。",
  "回访改到周五上午，顺便问问导出速度。",
  "研发部的走访纪要只写南湾试用三台记录仪，周五上午回访问续航和导出速度，删掉报价和旧日期。",
  "另外帮我查一下工作事项「北岸样机归还」，要去仓库哪个区？这事和纪要无关。",
  "南湾这份纪要现在整份先只留给我，撤下部门预览。",
  "周五回访再问一下电池能不能换。",
  "先别改了，取消把北岸样机归还标为完成，保持待开始。",
  "保留最新修改：整份南湾纪要仅我本人可见，不再给研发部。",
];
const minutes = {
  id: "minutes",
  revision: 2,
  question: "起草南湾走访纪要",
  state: "ready",
  audience: "selected",
  note: "报价仅本人",
};
const conflict = {
  ...minutes,
  id: "conflict",
  question: "同一任务有多项冲突的变更，请说明希望保留哪项修改。",
  state: "clarify",
  audience: "private",
};
const latest = "南湾试用三台记录仪，周五上午回访问续航、导出速度和电池能否更换。";

it("DEA-812 lastwords suspends an unlinked audience choice during conflict even after restart", async () => {
  const { api, state, view, mount, click, client } = await setup();
  view.unmount();
  Object.assign(state, {
    tasks: [minutes, conflict],
    seq: 7,
    epoch: 7,
    inputs: visit.slice(0, 7).map((text, i) => ({ text, seq: i + 1, id: "u" + i })),
  });
  mount();
  await click(/需要核对/);
  await screen.findByText(conflict.question);
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.queryByRole("button", { name: /研发部成员/ })).toBeNull();
  expect(screen.getByText(/受众选择已暂停/)).toBeVisible();
  await click("查看保留的原话");
  expect(screen.getByText(/周五回访再问一下电池/)).toBeVisible();
  expect(api.DecideChatInput).not.toHaveBeenCalled();
  expect(client.chat).not.toHaveBeenCalled();
});

it("DEA-812 cancel8a and lastdone3 retry only the missing result without restating the visit", async () => {
  const { api, state, client, view, mount, user, input, click } = await setup();
  view.unmount();
  Object.assign(state, {
    seq: 7,
    epoch: 7,
    inputs: visit.slice(0, 7).map((text, i) => ({ text, seq: i + 1, id: "u" + i })),
    receipts: [{ ...receipt, title: "北岸样机归还" }],
  });
  mount();
  await click(/事项结果待核对/);
  vi.mocked(api.DecideChatInput).mockImplementation(async () => {
    state.paused = false;
    state.tasks = [
      {
        ...minutes,
        revision: 3,
        audience: "private",
        question: "只写本人草稿。整份南湾纪要仅我本人可见。",
      },
      { ...minutes, id: "location", audience: "private", question: visit[4] },
    ];
    return structuredClone(state);
  });
  vi.mocked(client.chat).mockImplementation(async (q) => {
    if (q.flowTask === "location") return { ...answer, text: "北岸样机归还在仓库 B 区" };
    return { ...answer, text: "   " };
  });
  await user.click(input);
  await user.paste(visit[7]);
  await user.keyboard("{Enter}");
  await screen.findByText("北岸样机归还在仓库 B 区");
  expect(screen.getAllByText(/已拦截，事项未修改/)).toHaveLength(1);
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(screen.getByText(/未收到正文/)).toBeVisible();
  expect(client.appendChatMessage).toHaveBeenCalledTimes(1);
  vi.mocked(client.chat).mockResolvedValueOnce({ ...answer, text: latest });
  await click("重试本项");
  const draft = await screen.findByText(latest);
  expect(draft.closest("article")).toHaveAccessibleName("本人稿");
  expect(vi.mocked(client.chat).mock.calls.map(([q]) => q.flowTask)).toEqual([
    "minutes",
    "location",
    "minutes",
  ]);
  expect(api.SubmitChatInput).toHaveBeenCalledTimes(1);
  expect(api.ConfirmChatWork).not.toHaveBeenCalled();
  expect(api.PauseChat).toHaveBeenCalledTimes(1);
  expect(state.inputs?.map((i) => i.text)).toEqual(visit.slice(0, 8));
});

it("DEA-812 a denied shared generation keeps the selected identity for explicit recheck without empty previews", async () => {
  const { api, user, client, input, click } = await setup(true);
  vi.mocked(client.planChat).mockRejectedValueOnce(Error("restricted"));
  await user.type(input, "整理南湾纪要{Enter}");
  await click(/请核对受众/);
  await click(/研发部成员/);
  await screen.findByText(/部分整理未完成/);
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.queryByRole("button", { name: /研发部成员/ })).toBeNull();
  expect(screen.getByText(/受众或来源未通过核验/)).toBeVisible();
  await click("重新核验并生成");
  await screen.findByText("周五回访");
  expect(api.SubmitChatInput).toHaveBeenCalledTimes(1);
  expect(vi.mocked(client.planChat).mock.calls[1][0].audienceTarget).toEqual({
    selector: { kind: "person", id: "p" },
    label: "研发部成员",
  });
});

it("DEA-812 lastdone3 keeps a failed instruction out of the draft and retains a separate clarification on retry", async () => {
  const { api, state, client, view, mount, user, input, click } = await setup();
  view.unmount();
  Object.assign(state, {
    seq: 8,
    epoch: 8,
    inputs: visit.slice(0, 8).map((text, i) => ({ text, seq: i + 1, id: "u" + i })),
    receipts: [{ ...receipt, state: "stopped", title: "北岸样机归还" }],
  });
  mount();
  await click(/事项回执/);
  vi.mocked(api.DecideChatInput).mockImplementationOnce(async () => {
    state.paused = false;
    state.tasks = [
      { ...minutes, revision: 3, audience: "private", question: "只写本人草稿。" + visit[8] },
      conflict,
    ];
    return structuredClone(state);
  });
  vi.mocked(client.planChat).mockRejectedValueOnce(Error("restricted"));
  await user.click(input);
  await user.paste(visit[8]);
  await user.keyboard("{Enter}");
  await screen.findByText(/未通过权限核验/);
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.getByText(conflict.question)).toBeVisible();
  vi.mocked(client.chat).mockResolvedValueOnce({ ...answer, text: latest });
  await click("重试本项");
  const article = await screen.findByRole("article", { name: "本人稿" });
  expect(article).toHaveTextContent(latest);
  expect(article).not.toHaveTextContent(visit[8]);
  expect(screen.getByText(conflict.question)).toBeVisible();
  expect(api.SubmitChatInput).toHaveBeenCalledTimes(1);
  expect(state.inputs?.map((i) => i.text)).toEqual(visit);
});
