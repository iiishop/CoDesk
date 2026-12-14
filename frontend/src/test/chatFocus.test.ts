// @vitest-environment node
import { it, expect, vi } from "vitest";
import { BoardSessionController } from "../canvas/boardSession";
import { chatFocus } from "../canvas/chatFocus";
import { focusCamera, worldToScreen } from "../canvas/geometry";
import type { Board, CanvasElement } from "../services/canvasClient";
import { createMockCanvasClient } from "./mockCanvasClient";

const heading = {
  id: "heading",
  kind: "text",
  bounds: { x: 0, y: -96, w: 640, h: 64 },
  z: 0,
};
const node = (id: string, x: number) => ({
  id,
  kind: "shape",
  bounds: { x, y: 0, w: 210, h: 92 },
  z: 1,
});
const office = node("office", 495);
const project = node("project", 780);
const edge: CanvasElement = {
  id: "link",
  kind: "edge",
  z: 2,
  bounds: { x: 0, y: 0, w: 0, h: 0 },
  edge: {
    from: { x: 705, y: 46, nodeId: "office" },
    to: { x: 780, y: 46, nodeId: "project" },
    bends: null,
  },
};
const target = { task: "chat_1", canvasId: "board", revision: 2 };
const board: Board = {
  canvas: { id: "board", title: "任职图", revision: 2 },
  canUndo: true,
  canRedo: false,
  elements: [
    heading,
    node("company", 260),
    office,
    project,
    edge,
    node("unrelated", 5000),
  ],
};

it.each([
  [320, 282],
  [302, 196],
  [940, 520],
  [1100, 640],
])(
  "fits the receipt including both ends, independent of order at %i × %i",
  async (w, h) => {
    const { client } = createMockCanvasClient();
    vi.mocked(client.chatCanvasFocus).mockResolvedValue([
      "project",
      "link",
      "heading",
      "office",
    ]);
    const { bounds } = await chatFocus(client, target, board);
    expect(bounds).toEqual({ x: 0, y: -96, w: 990, h: 188 });
    const camera = focusCamera(bounds!, { x: 50, y: 100, w, h });
    for (const el of board.elements!.slice(0, 4)) {
      const { x, y, w: width, h: height } = el.bounds;
      const start = worldToScreen(camera, { x, y }),
        end = worldToScreen(camera, { x: x + width, y: y + height });
      expect(
        Math.min(start.x - 50, start.y - 100, 50 + w - end.x, 100 + h - end.y),
      ).toBeGreaterThan(15);
    }
  },
);

it.each([3, 4, 5])(
  "uses the surviving endpoints after delete/undo/redo at v%i",
  async (revision) => {
    const { client } = createMockCanvasClient();
    const ids =
      revision === 4 ? ["office", "link", "project"] : ["project", "office"];
    vi.mocked(client.chatCanvasFocus).mockResolvedValue(ids);
    const { bounds, frame, ids: confirmed } = await chatFocus(
      client,
      { ...target, revision },
      {
        ...board,
        canvas: { ...board.canvas, revision },
        elements: board.elements!.filter((e) => revision === 4 || !e.edge),
      },
    );
    expect(confirmed).toEqual(ids);
    expect(frame).toEqual({ x: 0, y: -96, w: 990, h: 188 });
    expect(bounds).toEqual({ x: 495, y: 0, w: 495, h: 92 });
  },
);

it("stops on rejected, partial or stale receipts, without treating an empty board as a lookup failure", async () => {
  const { client } = createMockCanvasClient();
  const lookup = vi.mocked(client.chatCanvasFocus);
  for (const invalid of [{ canvasId: "other" }, { revision: 1 }])
    await expect(
      chatFocus(client, { ...target, ...invalid }, board),
    ).rejects.toThrow();
  expect(lookup).not.toHaveBeenCalled();
  for (const ids of [null, ["office", "removed"], ["link", "office"]]) {
    lookup.mockResolvedValueOnce(ids);
    await expect(chatFocus(client, target, board)).rejects.toThrow();
  }
  for (const flag of ["stale", "hidden", "missing"]) {
    lookup.mockResolvedValueOnce(["office"]);
    await expect(
      chatFocus(client, target, {
        ...board,
        elements: [{ ...office, [flag]: true }],
      }),
    ).rejects.toThrow();
  }
  lookup.mockResolvedValueOnce([]);
  expect(await chatFocus(client, target, { ...board, elements: [] })).toEqual({
    ids: [],
    bounds: undefined,
  });
});

it("never creates or substitutes another board on a failed receipt route", async () => {
  const { client } = createMockCanvasClient();
  const session = new BoardSessionController(client);
  const verify = vi.fn(async () => {
    throw Error("restricted");
  });
  for (const list of [[], [{ ...board.canvas, id: "other" }]]) {
    vi.mocked(client.list).mockResolvedValueOnce(list);
    await expect(session.initialize("board", verify)).rejects.toThrow();
  }
  expect(client.get).not.toHaveBeenCalled();
  expect(client.apply).not.toHaveBeenCalled();
  vi.mocked(client.list).mockResolvedValueOnce([board.canvas]);
  vi.mocked(client.get).mockResolvedValueOnce(board);
  await expect(session.initialize("board", verify)).rejects.toThrow(
    "restricted",
  );
  expect(session.getSnapshot().visible).toBeNull();
  expect(session.getSnapshot().recoveryError?.message).toContain("版本已变化");
  vi.mocked(client.get).mockResolvedValueOnce(board);
  expect((await session.switchBoard("board")).status).toBe("opened");
  expect(session.getSnapshot().recoveryError).toBeNull();
  expect(client.apply).not.toHaveBeenCalled();
});
