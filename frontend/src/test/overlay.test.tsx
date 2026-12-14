import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { it, expect } from "vitest";
import { dismissOnEscape, modalLayer } from "../components/overlay";

function Example() {
  const [depth, setDepth] = useState(0);
  return (
    <>
      <button onClick={() => setDepth(1)}>目录</button>
      {depth > 0 && (
        <section
          ref={modalLayer}
          role="dialog"
          aria-label="目录列表"
          onKeyDown={dismissOnEscape(() => setDepth(0))}
        >
          <button onClick={() => setDepth(2)}>部门</button>
          {depth === 2 && (
            <section
              ref={modalLayer}
              role="dialog"
              aria-label="部门详情"
              onKeyDown={dismissOnEscape(() => setDepth(1))}
            >
              <button onClick={() => setDepth(1)}>返回</button>
            </section>
          )}
        </section>
      )}
    </>
  );
}

it("suspends the parent, restores one layer per Escape and releases locks on teardown", async () => {
  const user = userEvent.setup();
  const { unmount } = render(<Example />);
  const trigger = screen.getByText("目录");
  const masks = () => document.querySelectorAll(".cd-layer-veil:not([hidden])");
  await user.click(trigger);
  const child = screen.getByText("部门");
  await user.click(child);
  expect(masks()).toHaveLength(1);
  expect(trigger.inert).toBe(true);
  expect(child.inert).toBe(true);
  expect(screen.getByText("返回")).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(child).toHaveFocus();
  expect(child.inert).toBeFalsy();
  expect(trigger.inert).toBe(true);
  expect(masks()).toHaveLength(1);
  await user.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  expect(trigger.inert).toBeFalsy();
  expect(masks()).toHaveLength(0);
  await user.click(trigger);
  await user.click(screen.getByText("部门"));
  unmount();
  expect(document.querySelector(".cd-layer-veil")).toBeNull();
  expect(trigger.inert).toBeFalsy();
});
