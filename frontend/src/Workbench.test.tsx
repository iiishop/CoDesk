import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { App } from "./App";
import { createStrictMockDesktopClient } from "./test/mockDesktopClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { createMockEventClient } from "./test/mockEventClient";
import { proposal, reminders } from "./test/workbenchFixture";
import { listPendingBatches } from "./services/pendingBatches";

function setup(conflict = false) {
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
