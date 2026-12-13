import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { createMockWorkspaceClient } from "../test/mockWorkspaceClient";
import { createMockEventClient } from "../test/mockEventClient";
import type { Board } from "../services/eventClient";
import { ReminderPanel } from "./ReminderPanel";
import { ReminderSettings } from "./ReminderSettings";

const waiting = {
  workId: "plan",
  title: "调研方案",
  revision: 4,
  condition: "waiting",
  reason: "缺少参数",
  next: "核对回复",
  date: "2026-12-16",
  waitIndex: 1,
  eventId: "w",
  evidence: "m",
};
const near = {
  ...waiting,
  condition: "near",
  reason: "周五前交终稿",
  next: "查看截止",
  date: "2026-12-18",
  waitIndex: -1,
  eventId: "n",
};
const board: Board = {
  day: near.date,
  briefDay: near.date,
  items: [waiting, near],
  brief: [waiting],
};
function setup() {
  const user = userEvent.setup();
  const workspace = createMockWorkspaceClient().client;
  const eventClient = createMockEventClient({ board }).client;
  const onNavigate = vi.fn();
  return { user, props: { workspace, eventClient, onNavigate } };
}
it("separates a late wait and today's task, links to the event and fails closed on missing evidence", async () => {
  const { user, props } = setup();
  render(<ReminderPanel {...props} today />);
  const filter = await screen.findByLabelText("筛选提醒");
  await user.selectOptions(filter, "waiting");
  expect(screen.getByText(waiting.reason)).toBeVisible();
  expect(screen.queryByText(near.reason)).toBeNull();
  await user.click(screen.getByText("提醒记录"));
  expect(props.onNavigate).toHaveBeenCalledExactlyOnceWith("workspace", {
    params: { tab: "timeline", event: "w" },
  });
  await user.selectOptions(filter, "today");
  expect(screen.queryByText(waiting.reason)).toBeNull();
  expect(screen.getByText(near.reason)).toBeVisible();
  await user.click(screen.getByText("预览简报"));
  const brief = screen.getByRole("region", { name: "私人简报" });
  expect(within(brief).getByText(waiting.reason)).toBeVisible();
  await user.click(within(brief).getByText("查看依据"));
  await screen.findByRole("alert");
  expect(screen.queryByText(waiting.reason)).toBeNull();
  expect(props.onNavigate).toHaveBeenCalledTimes(1);
});
it("withdraws previews on refresh, ignores old results, and retries without stale data", async () => {
  const { user, props } = setup();
  let resolve!: (value: Board) => void;
  const pending = new Promise<Board>((r) => {
    resolve = r;
  });
  const read = vi.mocked(props.eventClient.reminderBoard);
  const view = (tick: number) => <ReminderPanel {...props} key={tick} today />;
  const { rerender } = render(view(0));
  await user.click(await screen.findByText("预览简报"));
  read
    .mockReturnValueOnce(pending)
    .mockRejectedValueOnce(Error("PRIVATE"))
    .mockResolvedValueOnce({ ...board, items: null, brief: null });
  rerender(view(1));
  expect(screen.queryByText(waiting.reason)).toBeNull();
  rerender(view(2));
  await screen.findByRole("alert");
  await act(async () => resolve(board));
  expect(document.body.innerHTML).not.toMatch(/PRIVATE|缺少参数/);
  await user.click(screen.getByText("重新核对"));
  await screen.findByText("今天没有符合条件的事项。");
  expect(screen.queryByText("预览简报")).toBeNull();
});
it("submits one versioned rule independently, reads back, and recovers from a conflict", async () => {
  const { user, props } = setup();
  const { eventClient } = props;
  const onSaved = vi.fn();
  render(<ReminderSettings {...props} tick={0} onSaved={onSaved} />);
  const save = await screen.findByText("保存提醒规则");
  await user.click(screen.getByLabelText("开启主动提醒"));
  await user.selectOptions(screen.getByLabelText("重复频率"), "weekly");
  await user.click(screen.getByLabelText("待决策"));
  await user.click(save);
  await screen.findByText("提醒设置已保存");
  expect(onSaved).toHaveBeenCalledTimes(1);
  expect(eventClient.saveReminderRules).toHaveBeenCalledExactlyOnceWith({
    version: 1,
    enabled: true,
    brief: true,
    briefTime: "08:30",
    time: "09:30",
    scope: "all",
    repeat: "weekly",
    leadDays: 2,
    conditions: ["near", "waiting", "blocked", "report"],
  });
  expect(eventClient.saveSettings).not.toHaveBeenCalled();
  vi.mocked(eventClient.saveReminderRules).mockRejectedValueOnce(
    Error("revision_conflict PRIVATE"),
  );
  await user.click(screen.getByLabelText("开启主动提醒"));
  await user.click(screen.getByText("保存提醒规则"));
  await screen.findByRole("alert");
  expect(document.body.innerHTML).not.toContain("PRIVATE");
  await user.click(screen.getByText("重新读取"));
  expect(await screen.findByLabelText("开启主动提醒")).toBeChecked();
  expect(screen.getByLabelText("重复频率")).toHaveValue("weekly");
});
