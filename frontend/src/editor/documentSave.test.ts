import { afterEach, expect, it, vi } from "vitest";
import { documentSave } from "./documentSave";

const initial = {
  ref: { kind: "document", id: "d", revision: 1 },
  title: "旧",
  markdown: "甲",
  recordedAt: "",
};
function setup() {
  vi.useFakeTimers();
  const notify = vi.fn();
  const saveDocument = vi.fn(
    async ({ ref, title, markdown }: Omit<typeof initial, "recordedAt">) => ({
      ref: { ...ref, revision: ref.revision + 1 },
      title,
      markdown,
      recordedAt: "",
    }),
  );
  return {
    saveDocument,
    notify,
    ...documentSave({ saveDocument }, initial, notify),
  };
}
afterEach(() => {
  vi.useRealTimers();
});

it("debounces the latest title and body, ignores duplicate updates and cancels undo", async () => {
  const session = setup();
  session.edit({ title: "新" });
  vi.advanceTimersByTime(800);
  session.edit({ markdown: "乙" });
  vi.advanceTimersByTime(1199);
  session.edit({ markdown: "乙" });
  expect(session.saveDocument).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(session.saveDocument).toHaveBeenCalledWith({
    ref: initial.ref,
    title: "新",
    markdown: "乙",
  });
  session.edit({ markdown: "丙" });
  session.edit({ markdown: "乙" });
  await vi.advanceTimersByTimeAsync(1200);
  expect(session.saveDocument).toHaveBeenCalledTimes(1);
  expect(session.notify).toHaveBeenLastCalledWith("saved");
});

it("serializes writes and preserves undo during an in-flight save", async () => {
  const session = setup();
  const receipt = {
    ...initial,
    markdown: "乙",
    ref: { ...initial.ref, revision: 2 },
  };
  let finish!: () => void;
  session.saveDocument.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(receipt);
      }),
  );
  session.edit({ markdown: "乙" });
  const first = session.flush();
  session.edit({ markdown: "甲" });
  await vi.advanceTimersByTimeAsync(1200);
  expect(session.saveDocument).toHaveBeenCalledTimes(1);
  finish();
  expect(await first).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(session.notify).toHaveBeenCalledWith("dirty", receipt);
  expect(session.saveDocument).toHaveBeenLastCalledWith({
    ref: receipt.ref,
    title: "旧",
    markdown: "甲",
  });
  expect(session.saveDocument).toHaveBeenCalledTimes(2);
});

it("retains failures for retry and ignores foreign and disposed receipts", async () => {
  const session = setup();
  session.edit({ markdown: "乙" });
  session.saveDocument
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({
      ...initial,
      ref: { ...initial.ref, id: "other" },
    });
  expect(await session.flush()).toBe(false);
  expect(await session.flush()).toBe(false);
  expect(await session.flush()).toBe(true);
  expect(session.saveDocument).toHaveBeenLastCalledWith({
    ref: initial.ref,
    title: "旧",
    markdown: "乙",
  });
  session.edit({ markdown: "丙" });
  const last = session.flush();
  session.dispose();
  expect(await last).toBe(false);
  expect(session.notify).toHaveBeenLastCalledWith("saving");
});

it("settles a newer sequence that returned to the in-flight value without a duplicate write", async () => {
  const session = setup();
  session.edit({ markdown: "乙" });
  const stale = session.flush();
  session.edit({ markdown: "丙" });
  session.edit({ markdown: "乙" });
  expect(await stale).toBe(false);
  expect(session.notify).toHaveBeenLastCalledWith("dirty", expect.anything());
  await vi.advanceTimersByTimeAsync(1200);
  expect(session.notify).toHaveBeenLastCalledWith("saved");
  expect(session.saveDocument).toHaveBeenCalledTimes(1);
});
