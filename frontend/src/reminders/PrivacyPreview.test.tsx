import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { PrivacyPreview } from "./PrivacyPreview";

it.each([
  ["permission_denied", "系统权限未开启"],
  ["ready", "通知可用"],
  ["off", "系统通知未开启"],
  ["私人标记", "系统通知未开启"],
])("shows only generic lock-screen copy for %s", (native, label) => {
  const { container } = render(<PrivacyPreview native={native} />);
  expect(container.querySelector("img")).toHaveAttribute("src", "/codesk.png");
  expect(screen.getByText("打开 CoDesk 查看提醒。")).toBeVisible();
  expect(screen.getByText(label + " · 工作台仍可查看")).toBeVisible();
  expect(container.innerHTML).not.toContain("私人标记");
});
