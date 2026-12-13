import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { App } from "./App";
import { createStrictMockDesktopClient } from "./test/mockDesktopClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { createMockEventClient } from "./test/mockEventClient";
import { proposal, reminders } from "./test/workbenchFixture";
import { listPendingBatches } from "./services/pendingBatches";

function setup(conflict = false, hash = "#/workspace") {
  window.history.replaceState(null, "", hash);
  const workspace = createMockWorkspaceClient({ batches: [proposal(conflict)] }).client;
  const events = createMockEventClient(reminders()).client;
  const user = userEvent.setup();
  render(<App client={createStrictMockDesktopClient().client} workspaceClient={workspace} eventClient={events} />);
  const click = async (name: string | RegExp, role = "button") =>
    user.click(await screen.findByRole(role, { name }));
  return { workspace, events, click, user };
}

it("clears today's queue only after both review and read, then reverts from history", async () => {
  const { click, workspace } = setup();
  await screen.findByRole("tab", { name: "待审批与提醒 · 2" });
  await click("全部批准 (1)");
  await screen.findByRole("tab", { name: "待审批与提醒 · 1" });
  await click("标为已读");
  await screen.findByText("暂无待审批批次或未读提醒");
  expect(screen.queryByRole("region", { name: "待你处理" })).toBeNull();
  await click("待审批与提醒 · 0", "tab");
  await click("已生效 (1)", "tab");
  await click("撤销此批次");
  await click("确认整批撤销");
  await waitFor(() => expect(workspace.reviewBatch).toHaveBeenCalledWith(
    expect.objectContaining({ action: "revert", batchId: "meeting", rev: 2 })));
  await screen.findByText("已整批撤销该批次变更");
});

it("requires a resolution before applying a conflict", async () => {
  const { click, workspace } = setup(true);
  expect(await screen.findByRole("button", { name: "全部批准 (1)" })).toBeDisabled();
  await click("展开冲突");
  await click("采用新资料内容");
  await click("全部批准 (1)");
  await screen.findByRole("tab", { name: "待审批与提醒 · 1" });
  expect(workspace.reviewBatch).toHaveBeenCalledWith(expect.objectContaining({
    action: "apply", resolutions: { launch: "use_new" },
  }));
});

it("traces locally and filters read reminders after bulk marking", async () => {
  const { click, events } = setup();
  await click("查看来龙去脉");
  await waitFor(() => expect(events.trace).toHaveBeenCalledWith("due"));
  expect(screen.getByRole("tab", { name: "事件脉络" })).toHaveAttribute("aria-selected", "true");
  await click(/^待审批与提醒/, "tab");
  await click(/待处理提醒/, "tab");
  await click("全部标为已读");
  await click("已读 (1)", "tab");
  await screen.findByText("提醒林晨确认项目计划");
  expect(events.markRead).toHaveBeenCalledWith("notice");
});

it("counts pending pages independently of historical batches", async () => {
  const batches = Array.from({ length: 103 }, (_, i) => ({
    ...proposal(), batchId: String(i), state: i < 52 ? "applied" : "pending",
  }));
  const { client } = createMockWorkspaceClient({ batches });
  expect(await listPendingBatches(client)).toHaveLength(51);
  expect(vi.mocked(client.listBatches)).toHaveBeenCalledWith("pending", 50);
});

it("does not report zero while loading or when batch queries fail, and retries", async () => {
  window.history.replaceState(null, "", "#/workspace");
  const { client } = createMockWorkspaceClient();
  vi.mocked(client.listBatches).mockRejectedValueOnce(new Error("offline"));
  const user = userEvent.setup();
  render(<App client={createStrictMockDesktopClient().client} workspaceClient={client}
    eventClient={createMockEventClient().client} />);
  await screen.findByText(/待处理列表读取失败/);
  expect(screen.queryByText("暂无待审批批次或未读提醒")).toBeNull();
  await user.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("暂无待审批批次或未读提醒");
  screen.getByRole("tab", { name: "今日概览" }).focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(screen.getByRole("tab", { name: "待审批与提醒 · 0" })).toHaveFocus();
});

it.each(["#inbox", "#/inbox"])("normalizes %s without losing the delivery filter", async prefix => {
  const query = "?tab=timeline&event=due&targetType=delivery&targetId=d%2B1";
  const { events } = setup(false, prefix + query);
  await waitFor(() => expect(location.hash).toBe("#/workspace" + query));
  await waitFor(() => expect(events.timeline).toHaveBeenCalledWith(expect.objectContaining({
    targetType: "delivery", targetId: "d+1",
  })));
});

it("shows one combined badge on the six-entry navigation", async () => {
  setup();
  const nav = await screen.findByRole("navigation", { name: "主导航" });
  expect(nav.querySelectorAll(".cd-nav-label")).toHaveLength(6);
  expect(nav).not.toHaveTextContent("收件箱");
  expect(await screen.findByLabelText("2 项待处理")).toHaveTextContent("2");
  expect(nav.querySelector('[href="#/workspace"]')).toHaveTextContent("2");
});

it("keeps an older applied batch highlighted across a first-page refresh", async () => {
  const batches = Array.from({ length: 51 }, (_, i) => ({
    ...proposal(), batchId: String(i), state: "applied",
  }));
  window.history.replaceState(null, "", "#inbox?tab=batches&batch=50");
  const { client } = createMockWorkspaceClient({ batches });
  render(<App client={createStrictMockDesktopClient().client} workspaceClient={client}
    eventClient={createMockEventClient().client} />);
  const refresh = await screen.findByText("刷新批次");
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(location.hash).toBe("#/workspace?tab=batches&batch=50");
  expect(client.showBatch).toHaveBeenCalledWith("50");
  expect(document.querySelectorAll(".cd-batch-card.is-highlighted")).toHaveLength(1);
  await userEvent.click(refresh);
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(document.querySelectorAll(".cd-batch-card.is-highlighted")).toHaveLength(1);
  expect(screen.getByRole("tab", { name: "已生效 (51)" })).toHaveAttribute("aria-selected", "true");
});

it("deduplicates across state reads and refreshes the preview on events", async () => {
  window.history.replaceState(null, "", "#/workspace");
  const { client } = createMockWorkspaceClient({ batches: [proposal()] });
  const events = createMockEventClient(reminders());
  const rows = await client.listBatches("pending", 0);
  vi.mocked(client.listBatches).mockResolvedValue(rows);
  render(<App client={createStrictMockDesktopClient().client} workspaceClient={client}
    eventClient={events.client} />);
  await screen.findByText("全部批准 (1)");
  expect(screen.getByLabelText("2 项待处理")).toBeVisible();
  vi.mocked(client.listBatches).mockResolvedValue([]);
  act(() => events.emitEvents());
  await screen.findByLabelText("1 项待处理");
  expect(screen.queryByText("全部批准 (1)")).toBeNull();
});

it("opens knowledge history by trace target, since the event subject is the batch", async () => {
  const record = proposal().items![0];
  window.history.replaceState(null, "", "#/documents?tab=knowledge");
  const { client } = createMockWorkspaceClient({ records: [record], batches: [proposal()] });
  const seed = reminders();
  const events = createMockEventClient({
    events: [{ ...seed.events![0], kind: "batch.applied", title: "", outcome: "applied",
      subjectType: "proposal_batch", subjectId: "meeting", sourceType: "proposal_batch" }],
    edges: { due: [{ ...seed.edges!.due[0], targetType: "knowledge_record", targetId: record.id }] },
  });
  render(<App client={createStrictMockDesktopClient().client} workspaceClient={client}
    eventClient={events.client} />);
  await userEvent.click(await screen.findByText("查看来源脉络"));
  await screen.findByRole("tab", { name: "事件脉络" });
  expect(events.client.timeline).toHaveBeenCalledWith(expect.objectContaining({
    targetType: "knowledge_record", targetId: record.id, subjectType: "", subjectId: "",
  }));
  await userEvent.click(await screen.findByText("提案批次已生效"));
  await userEvent.click(await screen.findByText("查看审批批次"));
  expect(location.hash).toBe("#/workspace?tab=batches&batch=meeting");
});

it.each(["pending", "applied"])("distinguishes concurrent edits from approved revisions (%s)", async state => {
  const batch = proposal(true);
  batch.state = state;
  if (state === "applied") batch.resolutions = { launch: "use_new" };
  batch.latest = { launch: { ...batch.items![0].before!, rev: 2 } };
  const { client } = createMockWorkspaceClient({ batches: [batch] });
  window.history.replaceState(null, "", "#/workspace?tab=batches&batch=meeting");
  render(<App client={createStrictMockDesktopClient().client} workspaceClient={client}
    eventClient={createMockEventClient().client} />);
  await screen.findByText("已有记录 · 原文依据（v1）");
  if (state === "pending") {
    expect(screen.getByText(/选择处置方式/)).toBeVisible();
    expect(screen.getByText(/并发最新值（v2）/)).toBeVisible();
    return;
  }
  expect(screen.getByText("处置：采用新资料内容")).toBeVisible();
  expect(screen.queryByText(/选择处置方式/)).toBeNull();
  expect(screen.queryByText(/并发最新值/)).toBeNull();
});

it("resets the read filter when reopening unread reminders from today", async () => {
  const { click } = setup();
  await click("未读提醒 · 1");
  await click("已读 (0)", "tab");
  await screen.findByText("没有已读提醒");
  await click("今日概览", "tab");
  await click("未读提醒 · 1");
  expect(await screen.findByRole("tab", { name: "未读 (1)" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText("提醒林晨确认项目计划")).toBeVisible();
});

it("still locates an already read reminder from a legacy item link", async () => {
  const { click } = setup();
  await click("标为已读");
  await screen.findByRole("button", { name: "未读提醒 · 0" });
  window.location.hash = "#inbox?tab=inbox&item=notice";
  const title = await screen.findByText("提醒林晨确认项目计划");
  expect(title.closest("article")).toHaveClass("is-read", "is-flashing");
});
