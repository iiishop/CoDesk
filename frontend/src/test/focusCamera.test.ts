import { it, expect } from "vitest";
import { focusCamera, worldToScreen } from "../canvas/geometry";

it.each([
  [352, 376],
  [532, 376],
  [368, 460],
  [960, 690],
])("fits a receipt target between controls at %i × %i", (w, h) => {
  const area = { x: 50, y: 106, w: w - 50, h: h - 106 - 118 };
  const target = { x: 280, y: 348, w: 640, h: 64 };
  const cam = focusCamera(target, area);
  const start = worldToScreen(cam, target);
  const end = worldToScreen(cam, { x: 920, y: 412 });
  expect(start.x).toBeGreaterThanOrEqual(area.x + 15);
  expect(start.y).toBeGreaterThanOrEqual(area.y + 15);
  expect(end.x).toBeLessThanOrEqual(w - 15);
  expect(end.y).toBeLessThanOrEqual(h - 118 - 15);
  expect((start.x + end.x) / 2).toBeCloseTo(area.x + area.w / 2);
  expect((start.y + end.y) / 2).toBeCloseTo(area.y + area.h / 2);
});
