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
  const article = await screen.findByRole("article", { name: "部门预览" });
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
  expect(screen.queryByRole("article", { name: "部门预览" })).toBeNull();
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
  expect(screen.queryByRole("article", { name: "部门预览" })).toBeNull();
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
    task: "run", sessionId: "s", model: model.model, baseUrl: model.baseUrl,
    scope: "private", question: "简讯", confirmed: false, channel: "c", version: "1",
    flowTask: "goal", flowRevision: 1, flowEpoch: 2, audience: ["recipient"],
    sources: [target, pin], manualOnly: true,
  };
  const check = (sources: typeof target[]) => verifyPlan(q, {
    request: { ...q, token: "token", sources },
    parts: sources.map(() => "evidence"), blocked: null, reasons: null, incomplete: false,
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
    await new Promise<void>((resolve) => { release = resolve; });
    return save(...args);
  });
  stream.submit("整理", model, emptySources);
  await waitFor(() => expect(release).toBeDefined());
  stream.submit("不要补查", model, { ...emptySources, excluded: [target], manualOnly: true });
  release();
  await waitFor(() => expect(client.planChat).toHaveBeenCalled());
  expect(vi.mocked(client.planChat).mock.calls[0][0]).toMatchObject({
    manualOnly: true, excluded: [target], flowRevision: 2,
  });
  stream.close();
});
