import { act, renderHook, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { it, expect, vi } from "vitest";
import { Choices } from "./Choices";
import { useOperation } from "./useOperation";

it("keeps fixed identities distinct and preserves selections outside a filter", async () => {
  const user = userEvent.setup(),
    onChange = vi.fn();
  render(
    <Choices
      title="人员"
      values={["0"]}
      onChange={onChange}
      options={Array.from({ length: 9 }, (_, i) => ({
        key: String(i),
        label: "林澄",
        detail: "部门" + i,
      }))}
    />,
  );
  await user.type(screen.getByRole("searchbox"), "部门1");
  await user.click(screen.getByRole("checkbox", { name: /林澄.*部门1/ }));
  expect(onChange).toHaveBeenCalledWith(["0", "1"]);
});
it("ignores duplicate starts and late responses after cancellation or close", async () => {
  const { result, unmount } = renderHook(useOperation);
  const accept = vi.fn(),
    reject = vi.fn(),
    duplicate = vi.fn();
  let resolve!: (s: string) => void;
  const delayed = new Promise<string>((r) => {
    resolve = r;
  });
  let first!: Promise<void>, last!: Promise<void>;
  act(() => {
    first = result.current.run("核对", () => delayed, accept, reject);
    void result.current.run("重复", duplicate, accept, reject);
    result.current.cancel();
    last = result.current.run("生成", () => delayed, accept, reject);
  });
  unmount();
  resolve("受限");
  await Promise.all([first, last]);
  expect(duplicate).not.toHaveBeenCalled();
  expect(accept).not.toHaveBeenCalled();
  expect(reject).not.toHaveBeenCalled();
});
