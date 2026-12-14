import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { createMockWorkspaceClient } from "../test/mockWorkspaceClient";
import { DocumentsView } from "./DocumentsView";

function setup() {
  const { client } = createMockWorkspaceClient();
  const user = userEvent.setup();
  const navigate = vi.fn();
  const { container } = render(
    <DocumentsView workspace={client} params={new URLSearchParams()} refreshTick={0}
      canRunAgent onContextChange={vi.fn()} onTriggerExtract={vi.fn()}
      onNavigate={navigate} onMutated={vi.fn()} />,
  );
  const input = container.querySelector<HTMLInputElement>('input[type=file][accept]')!;
  return {
    client, navigate, user,
    upload: (...files: File[]) => user.upload(input, files),
    fill: container.getElementsByClassName("cd-archive-fill"),
  };
}

const markdown = (name: string) => new File(["# 中文"], name + ".md");
const encoding = "无法识别文本编码，请另存为 UTF-8 后重试";

it("shows a single failure immediately with zero progress and submits corrected bytes as a new operation", async () => {
  const { client, upload, fill, navigate } = setup();
  const archive = vi.mocked(client.archiveBatch);
  archive.mockImplementationOnce(async ([file]) => [{ operationId: file.operationId, error: encoding }]);
  await upload(new File([new Uint8Array([255])], "甲.md"));
  expect(await screen.findByText(encoding)).toBeVisible();
  expect(fill[0]).toHaveStyle({ transform: "scaleX(0)" });
  expect(navigate).not.toHaveBeenCalled();
  await upload(markdown("甲"));
  await screen.findByText("已归档 1 份资料");
  expect(archive.mock.calls[1][0][0].operationId).not.toBe(archive.mock.calls[0][0][0].operationId);
  expect(navigate).toHaveBeenCalledTimes(1);
});

it("matches reordered receipts, preserves successes and retries only the missing payload", async () => {
  const { client, user, upload, fill } = setup();
  const original = vi.mocked(client.archiveBatch).getMockImplementation()!;
  const archive = vi.mocked(client.archiveBatch);
  archive.mockImplementationOnce(async ([a,b]) => [
    { operationId: b.operationId, error: encoding }, ...await original([a]),
  ]);
  await upload(markdown("甲"), markdown("乙"), markdown("丙"));
  await screen.findByText(encoding);
  const row = screen.getByText("乙.md").closest(".cd-archive-detail-row")!;
  expect(within(row as HTMLElement).getByText(encoding)).toBeVisible();
  expect(fill[0]).toHaveStyle({ transform: "scaleX(" + 1/3 + ")" });
  await user.click(screen.getByRole("button", { name: "重试核对 丙.md" }));
  await screen.findByText(/已归档 2\/3/);
  expect(archive.mock.calls[1][0]).toEqual([archive.mock.calls[0][0][2]]);
  expect(client.embed).not.toHaveBeenCalled();
});

it("redacts transport and storage failures and rechecks the identical request", async () => {
  const { client, user, upload } = setup();
  const archive = vi.mocked(client.archiveBatch);
  archive.mockRejectedValueOnce(new Error("/private/secret"))
    .mockImplementationOnce(async ([file]) => [{ operationId: file.operationId, error: "open /private/secret" }]);
  await upload(markdown("甲"));
  await user.click(await screen.findByRole("button", { name: "重试核对 甲.md" }));
  await screen.findByText("未归档");
  expect(document.body).not.toHaveTextContent("secret");
  await user.click(screen.getByRole("button", { name: "重试 甲.md" }));
  await screen.findByText("已归档 1 份资料");
  expect(archive.mock.calls[2]).toEqual(archive.mock.calls[0]);
});

it("isolates large and unreadable files before sending the remaining batch", async () => {
  const { client, upload } = setup();
  const huge = markdown("超限");
  Object.defineProperty(huge, "size", { value: 100 * 1024 * 1024 + 1 });
  const broken = markdown("无法读取");
  broken.arrayBuffer = vi.fn().mockRejectedValue(new Error("secret"));
  await upload(huge, broken, markdown("正常"));
  await screen.findByText(/已归档 1\/3/);
  expect(screen.getByText(/100 MiB/)).toBeVisible();
  expect(vi.mocked(client.archiveBatch).mock.calls[0][0].map(f => f.name)).toEqual(["正常.md"]);
});

it("keeps an isolation failure separate from file errors and counts stored items awaiting review", async () => {
  const { client, upload, fill } = setup();
  const message = "无法启动文档隔离环境，请重启应用并检查系统安全设置后重试";
  const archive = vi.mocked(client.archiveBatch);
  const original = archive.getMockImplementation()!;
  archive.mockImplementationOnce(async ([a,...rest]) => [
    ...await original(rest), { operationId: a.operationId, error: message },
  ]);
  await upload(markdown("甲"), markdown("lowconf"), new File(["image"], "乙.png"));
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByText(/已归档 2\/3/)).toBeVisible();
  expect(fill[0]).toHaveStyle({ transform: "scaleX(" + 2/3 + ")" });
  expect(client.chat).not.toHaveBeenCalled();
});

it("does not claim success on duplicated or contradictory receipts", async () => {
  const { client, upload, navigate } = setup();
  const archive = vi.mocked(client.archiveBatch);
  const original = archive.getMockImplementation()!;
  archive.mockImplementationOnce(async files => {
    const [a,b] = await original(files);
    return [a, a, { ...b, error: "secret" }];
  });
  await upload(markdown("甲"), markdown("乙"));
  expect(await screen.findAllByText("待核对")).toHaveLength(2);
  expect(navigate).not.toHaveBeenCalled();
  expect(document.body).not.toHaveTextContent("secret");
});

it("enforces the batch limits before reading any files", async () => {
  const { client, upload } = setup();
  const a = markdown("甲");
  Object.defineProperty(a, "size", { value: 100 * 1024 * 1024 });
  const read = vi.spyOn(a, "arrayBuffer");
  await upload(a, markdown("乙"));
  expect(await screen.findAllByText(/每批最多/)).toHaveLength(2);
  expect(read).not.toHaveBeenCalled();
  await upload(...Array.from({length: 65}, (_, i) => markdown(String(i))));
  expect(await screen.findAllByText(/每批最多/)).toHaveLength(65);
  expect(client.archiveBatch).not.toHaveBeenCalled();
});
