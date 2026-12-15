import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { createMockWorkspaceClient } from "../test/mockWorkspaceClient";
import { DocumentsView } from "./DocumentsView";
import { planArchive } from "./documentArchive";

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

it("rejects a bad filename before reading it and archives only the valid sibling", async () => {
  const { client, upload, navigate, fill } = setup();
  const invalid = new File(["中文"], "项目\\计划.md");
  const read = vi.spyOn(invalid, "arrayBuffer");
  await upload(invalid, markdown("正常"));
  await screen.findByText(/已归档 1\/2/);
  expect(screen.getByText(/文件名.*重命名/)).toBeVisible();
  expect(document.body).not.toHaveTextContent(/存储空间|写入权限/);
  expect(screen.queryByRole("button", { name: /^重试/ })).toBeNull();
  expect(fill[0]).toHaveStyle({ transform: "scaleX(0.5)" });
  expect(read).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledTimes(1);
  const archive = vi.mocked(client.archiveBatch);
  expect(archive.mock.calls[0][0].map(f => f.name)).toEqual(["正常.md"]);
  await upload(new File(["中文"], "项目计划.md"));
  await screen.findByText("已归档 1 份资料");
  expect(archive.mock.calls[1][0].map(f => f.name)).toEqual(["项目计划.md"]);
  expect(navigate).toHaveBeenCalledTimes(2);
});

it("does not diagnose storage problems for a generic invalid import receipt", async () => {
  const { client, upload, navigate, fill } = setup();
  vi.mocked(client.archiveBatch).mockImplementationOnce(async ([file]) => [
    { operationId: file.operationId, error: "invalid import" },
  ]);
  await upload(markdown("计划"));
  await screen.findByText("未归档");
  expect(screen.getByText(/文件名.*目录/)).toBeVisible();
  expect(document.body).not.toHaveTextContent(/存储空间|写入权限|invalid import/);
  expect(screen.queryByRole("button", { name: /^重试/ })).toBeNull();
  expect(fill[0]).toHaveStyle({ transform: "scaleX(0)" });
  expect(navigate).not.toHaveBeenCalled();
});

it("applies the Go logical name rules before counting the batch, using UTF-8 bytes", () => {
  const valid = "中".repeat(84) + ".md";
  const invalid = ["", ".", "..", " \u0085", "x/y", "x\\y", "x\0y", "x\ry", "x\ny", "a" + valid];
  const planned = planArchive([...invalid, ...Array(64).fill(valid)].map(name => new File(["中"], name)));
  for (const item of planned.slice(0, invalid.length)) {
    expect(item.status).toBe("error");
    expect(item.error).toMatch(/文件名/);
  }
  expect(planned.filter(item => item.status === "pending")).toHaveLength(64);
});

it("keeps a rejected filename at zero progress until the user selects the renamed file", async () => {
  const { client, upload, navigate, fill } = setup();
  await upload(new File(["中文"], "项目\\计划.md"));
  await screen.findByText(/已归档 0\/1/);
  expect(screen.getByText("未归档")).toBeVisible();
  expect(screen.getByText(/文件名.*重命名/)).toBeVisible();
  expect(document.body).not.toHaveTextContent(/存储空间|写入权限/);
  expect(screen.queryByRole("button", { name: /^重试/ })).toBeNull();
  expect(fill[0]).toHaveStyle({ transform: "scaleX(0)" });
  expect(client.archiveBatch).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  await upload(new File(["中文"], "项目计划.md"));
  await screen.findByText("已归档 1 份资料");
  expect(navigate).toHaveBeenCalledTimes(1);
});
