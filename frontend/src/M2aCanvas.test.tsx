import { emptyProfile } from "./test/profileFixture";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import jpeg from "jpeg-js";
import { describe, expect, it, vi } from "vitest";
import { BoardSessionController } from "./canvas/boardSession";
import {
  buildFreezeFrameElement,
  createInternalFrameElement,
  encodeSolidPng,
} from "./canvas/frameCapture";
import {
  bindStrokeToFrameOrWorld,
  buildMoveSubtreePatch,
  buildRemovePortPatch,
  defaultFourPorts,
  encodeEdgeToken,
  getElementWorldBounds,
  resolvePortWorld,
  routeOrthogonalEdge,
  worldToScreen,
  zoomAtScreenPoint,
} from "./canvas/geometry";
import { CanvasImageCache } from "./canvas/imageCache";
import {
  applyAndSyncBoard,
  CANVAS_STROKE_ALGORITHM,
  createCanvasKey,
  sanitizeElementForApply,
  uploadImageBytes,
  type CanvasElement,
} from "./services/canvasClient";
import { createMockCanvasClient } from "./test/mockCanvasClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { SendToCanvasPopover } from "./components/SendToCanvasPopover";
import { CanvasView } from "./views/CanvasView";
import { DocumentsView } from "./views/DocumentsView";
import { OrganizationView } from "./views/OrganizationView";
import { WorkItemsView } from "./views/WorkItemsView";

describe("CoDesk M2a Canvas geometry, strict Go-parity mock, and cache", () => {
  it("handles 100 nodes + 150 magnetic orthogonal edges + nested swimlanes + mixed images with <= 1 CSS px error and undo bend restore", async () => {
    const { client } = createMockCanvasClient();
    const canvasId = "stress_board";
    const rev = await client.apply({
      opId: createCanvasKey("op"),
      canvasId,
      baseRevision: 0,
      action: "create",
      title: "压测画布",
    });

    // Upload 5 mixed PNG images
    const imageHashes: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const png = encodeSolidPng(64 + i * 8, 48 + i * 4, [220 - i * 15, 235, 255]);
      const asset = await uploadImageBytes(client, png);
      imageHashes.push(asset.hash);
    }

    const elements: CanvasElement[] = [];

    // Nested swimlanes: outerLane -> innerLane
    const outerLane: CanvasElement = {
      id: "lane_outer",
      kind: "shape",
      stencilId: "lane",
      version: 1,
      bounds: { x: 0, y: 0, w: 2800, h: 1800 },
      z: 0,
      label: "主业务泳道",
      token: "lane",
      ports: defaultFourPorts(),
    };
    const innerLane: CanvasElement = {
      id: "lane_inner",
      kind: "shape",
      stencilId: "lane",
      version: 1,
      parentId: "lane_outer",
      bounds: { x: 40, y: 60, w: 1400, h: 900 },
      z: 1,
      label: "子审批泳道",
      token: "lane",
      ports: defaultFourPorts(),
    };
    elements.push(outerLane, innerLane);

    // 100 nodes (mix of office shapes and uploaded images, nested inside innerLane / outerLane / root)
    const nodes: CanvasElement[] = [];
    const stencils = [
      "rect",
      "rounded",
      "diamond",
      "step",
      "role",
      "team",
      "document",
    ];
    for (let i = 0; i < 100; i += 1) {
      const col = i % 10;
      const row = Math.floor(i / 10);
      const isImage = i % 10 === 9;
      const parentId =
        i < 40 ? "lane_inner" : i < 75 ? "lane_outer" : undefined;
      const node: CanvasElement = isImage
        ? {
            id: `node_${i}`,
            kind: "image",
            bounds: { x: 80 + col * 240, y: 120 + row * 150, w: 160, h: 90 },
            z: 10 + i,
            ...(parentId ? { parentId } : {}),
            label: `截图 ${i}`,
            hash: imageHashes[i % imageHashes.length],
            ports: defaultFourPorts(),
          }
        : {
            id: `node_${i}`,
            kind: "shape",
            stencilId: stencils[i % stencils.length],
            version: 1,
            bounds: { x: 80 + col * 240, y: 120 + row * 150, w: 168, h: 72 },
            z: 10 + i,
            ...(parentId ? { parentId } : {}),
            label: `节点 ${i}`,
            token: i % 2 === 0 ? "white" : "blue",
            ports: defaultFourPorts(),
          };
      nodes.push(node);
      elements.push(node);
    }

    // 150 magnetic orthogonal edges (including manual bends on every 3rd edge)
    const edges: CanvasElement[] = [];
    for (let eIdx = 0; eIdx < 150; eIdx += 1) {
      const fromNode = nodes[eIdx % 100];
      const toNode = nodes[(eIdx * 7 + 13) % 100];
      const fromPort = fromNode.ports![1]; // right
      const toPort = toNode.ports![3]; // left
      const fromPt = resolvePortWorld(fromNode, fromPort);
      const toPt = resolvePortWorld(toNode, toPort);
      const bends =
        eIdx % 3 === 0
          ? [
              {
                x: Math.round((fromPt.x + toPt.x) / 2),
                y: Math.round(fromPt.y + 30),
              },
            ]
          : [];
      const edgeEl: CanvasElement = {
        id: `edge_${eIdx}`,
        kind: "edge",
        bounds: { x: 0, y: 0, w: 0, h: 0 },
        z: 200 + eIdx,
        token: encodeEdgeToken({ color: "slate", arrow: "arrow", line: "solid" }),
        edge: {
          from: {
            nodeId: fromNode.id,
            portId: fromPort.id,
            x: fromPt.x,
            y: fromPt.y,
          },
          to: {
            nodeId: toNode.id,
            portId: toPort.id,
            x: toPt.x,
            y: toPt.y,
          },
          bends,
        },
      };
      edges.push(edgeEl);
      elements.push(edgeEl);
    }

    await client.apply({
      opId: createCanvasKey("op"),
      canvasId,
      baseRevision: rev,
      action: "edit",
      put: elements,
    });

    const beforeMove = await client.get(canvasId);
    expect(beforeMove.elements).toHaveLength(252);

    // Move outer nested swimlane by (+145, +85) atomically with subtree & edges
    const movePatch = buildMoveSubtreePatch(
      beforeMove.elements ?? [],
      ["lane_outer"],
      145,
      85,
    );
    const { board: afterMove } = await applyAndSyncBoard(client, {
      opId: createCanvasKey("op"),
      canvasId,
      baseRevision: beforeMove.canvas.revision,
      action: "edit",
      put: movePatch.map(sanitizeElementForApply),
    });

    const movedById = new Map((afterMove.elements ?? []).map((e) => [e.id, e]));
    expect(movedById.get("lane_inner")!.bounds.x).toBe(40 + 145);
    expect(movedById.get("node_0")!.bounds.y).toBe(120 + 85);
    expect(movedById.get("node_99")!.bounds.x).toBe(80 + 9 * 240); // root node untouched

    // Verify all 150 routed edges have <= 1 CSS px endpoint error across multiple zooms
    for (const zoom of [0.25, 1, 2.5]) {
      const cam = { panX: 40, panY: -20, zoom };
      for (let eIdx = 0; eIdx < 150; eIdx += 1) {
        const edgeEl = movedById.get(`edge_${eIdx}`)!;
        const routed = routeOrthogonalEdge(edgeEl, movedById);
        const fromNode = movedById.get(edgeEl.edge!.from.nodeId!)!;
        const toNode = movedById.get(edgeEl.edge!.to.nodeId!)!;
        const expectedFrom = worldToScreen(
          cam,
          resolvePortWorld(fromNode, fromNode.ports![1]),
        );
        const expectedTo = worldToScreen(
          cam,
          resolvePortWorld(toNode, toNode.ports![3]),
        );
        const actualFrom = worldToScreen(cam, routed.startPoint);
        const actualTo = worldToScreen(cam, routed.endPoint);

        expect(
          Math.hypot(actualFrom.x - expectedFrom.x, actualFrom.y - expectedFrom.y),
        ).toBeLessThanOrEqual(1);
        expect(
          Math.hypot(actualTo.x - expectedTo.x, actualTo.y - expectedTo.y),
        ).toBeLessThanOrEqual(1);
      }
    }

    // Undo restores exact pre-move node positions AND manual bends
    const { board: afterUndo } = await applyAndSyncBoard(client, {
      opId: createCanvasKey("op"),
      canvasId,
      baseRevision: afterMove.canvas.revision,
      action: "undo",
    });
    const undoById = new Map((afterUndo.elements ?? []).map((e) => [e.id, e]));
    expect(undoById.get("lane_inner")!.bounds.x).toBe(40);
    expect(undoById.get("node_0")!.bounds.y).toBe(120);
    expect(undoById.get("edge_0")!.edge!.bends).toEqual(edges[0].edge!.bends);
    expect(afterUndo.canRedo).toBe(true);
  });

  it("enforces Go-parity contract checks on Mock: replay, conflict, port detach, parentId, and image budgets", async () => {
    const { client } = createMockCanvasClient();
    const canvasId = "contract_board";
    const createOp = {
      opId: "op_create_1",
      canvasId,
      baseRevision: 0,
      action: "create",
      title: "契约校验画布",
    };
    expect(await client.apply(createOp)).toBe(1);
    // Exact opId replay returns original revision
    expect(await client.apply(createOp)).toBe(1);
    // Reused opId with different payload fails
    await expect(
      client.apply({ ...createOp, title: "篡改标题" }),
    ).rejects.toThrow("operation_id_reused");

    // Stale baseRevision fails with revision_conflict
    await expect(
      client.apply({
        opId: "op_stale",
        canvasId,
        baseRevision: 0,
        action: "rename",
        title: "新名",
      }),
    ).rejects.toThrow("revision_conflict");

    // Rejects invalid HTML bytes on Upload
    await expect(
      uploadImageBytes(client, new TextEncoder().encode("<html>bad</html>")),
    ).rejects.toThrow(/PNG or JPEG/);

    // Valid node + edge, then port deletion MUST detach edge in same Apply
    const nodeA: CanvasElement = {
      id: "node_a",
      kind: "shape",
      stencilId: "rect",
      version: 1,
      bounds: { x: 100, y: 100, w: 160, h: 80 },
      z: 1,
      ports: defaultFourPorts(),
    };
    const rightPt = resolvePortWorld(nodeA, nodeA.ports![1]);
    const edge1: CanvasElement = {
      id: "edge_1",
      kind: "edge",
      bounds: { x: 0, y: 0, w: 0, h: 0 },
      z: 2,
      edge: {
        from: { nodeId: "node_a", portId: "right", x: rightPt.x, y: rightPt.y },
        to: { x: 400, y: 140 },
        bends: [],
      },
    };

    // Rejects server output flag (stale: true)
    await expect(
      client.apply({
        opId: "op_bad_flag",
        canvasId,
        baseRevision: 1,
        action: "edit",
        put: [{ ...nodeA, stale: true }],
      }),
    ).rejects.toThrow("invalid_canvas_input");

    // Rejects invalid stroke algorithm
    await expect(
      client.apply({
        opId: "op_bad_algo",
        canvasId,
        baseRevision: 1,
        action: "edit",
        put: [
          {
            id: "s1",
            kind: "pen",
            bounds: { x: 0, y: 0, w: 10, h: 10 },
            z: 1,
            stroke: {
              width: 4,
              algorithm: "wrong-algo",
              points: [{ x: 1, y: 1 }],
            },
          },
        ],
      }),
    ).rejects.toThrow("invalid_canvas_input");

    const rev2 = await client.apply({
      opId: "op_add_graph",
      canvasId,
      baseRevision: 1,
      action: "edit",
      put: [nodeA, edge1],
    });

    // Deleting port WITHOUT detaching edge fails
    await expect(
      client.apply({
        opId: "op_port_fail",
        canvasId,
        baseRevision: rev2,
        action: "edit",
        put: [
          {
            ...nodeA,
            ports: nodeA.ports!.filter((p) => p.id !== "right"),
          },
        ],
      }),
    ).rejects.toThrow("invalid_canvas_input");

    // Deleting port WITH buildRemovePortPatch succeeds and keeps endpoint world coords
    const boardBefore = await client.get(canvasId);
    const detachPatch = buildRemovePortPatch(
      boardBefore.elements ?? [],
      "node_a",
      "right",
    );
    await client.apply({
      opId: "op_port_ok",
      canvasId,
      baseRevision: rev2,
      action: "edit",
      put: detachPatch.map(sanitizeElementForApply),
    });
    const boardAfter = await client.get(canvasId);
    const detachedEdge = (boardAfter.elements ?? []).find(
      (e) => e.id === "edge_1",
    )!;
    expect(detachedEdge.edge!.from.nodeId).toBeUndefined();
    expect(detachedEdge.edge!.from.x).toBe(rightPt.x);
    expect(detachedEdge.edge!.from.y).toBe(rightPt.y);
  });

  it.each(["frame", "image"] as const)(
    "binds single-%s strokes to parentId with local points/bounds, moves bound stroke alone without drift, and keeps cross-frame strokes in world space",
    (parentKind) => {
      const parentA: CanvasElement = {
        id: "parent_a",
        kind: parentKind,
        bounds: { x: 830, y: 420, w: 300, h: 200 },
        z: 1,
      };
      const parentB: CanvasElement = {
        id: "parent_b",
        kind: "frame",
        bounds: { x: 1200, y: 420, w: 300, h: 200 },
        z: 2,
      };

      const single = bindStrokeToFrameOrWorld(
        [parentA, parentB],
        [
          { x: 850, y: 475 },
          { x: 890, y: 475 },
        ],
      );
      expect(single.parentId).toBe("parent_a");
      expect(single.points[0]).toEqual({ x: 20, y: 55 });
      expect(single.points[1]).toEqual({ x: 60, y: 55 });
      expect(single.bounds.x).toBe(20);
      expect(single.bounds.y).toBe(55);

      // Moving parent by (+32.25, +10) keeps bound stroke local [bounds, points] unchanged
      const boundStrokeEl: CanvasElement = {
        id: "s_bound",
        kind: "pen",
        parentId: "parent_a",
        bounds: single.bounds,
        z: 3,
        stroke: { width: 4, algorithm: CANVAS_STROKE_ALGORITHM, points: single.points },
      };
      const parentMove = buildMoveSubtreePatch(
        [parentA, boundStrokeEl],
        ["parent_a"],
        32.25,
        10,
      );
      expect(parentMove.find((e) => e.id === "s_bound")).toBeUndefined();
      const movedParent = parentMove.find((e) => e.id === "parent_a")!;
      const afterParentMap = new Map<string, CanvasElement>([
        [movedParent.id, movedParent],
        [boundStrokeEl.id, boundStrokeEl],
      ]);
      expect(getElementWorldBounds(boundStrokeEl, afterParentMap).x).toBeCloseTo(
        882.25,
        6,
      );
      expect(getElementWorldBounds(boundStrokeEl, afterParentMap).y).toBeCloseTo(
        485,
        6,
      );

      // Moving the bound stroke ALONE by (+20, 0) translates BOTH local bounds.x and local points[0].x to [40, 40]
      const soloMove = buildMoveSubtreePatch(
        [parentA, boundStrokeEl],
        ["s_bound"],
        20,
        0,
      );
      const movedSolo = soloMove.find((e) => e.id === "s_bound")!;
      expect(movedSolo.bounds.x).toBe(40);
      expect(movedSolo.stroke!.points![0].x).toBe(40);
      expect(movedSolo.stroke!.points![1].x).toBe(80);

      // Cross-frame stroke stays in world coordinates with both endpoints preserved
      const cross = bindStrokeToFrameOrWorld(
        [parentA, parentB],
        [
          { x: 850, y: 475 },
          { x: 1260, y: 505 },
        ],
      );
      expect(cross.parentId).toBe("");
      expect(cross.points[0]).toEqual({ x: 850, y: 475 });
      expect(cross.points[1]).toEqual({ x: 1260, y: 505 });
      expect(cross.bounds.x).toBe(850);
      expect(cross.bounds.y).toBe(475);
    },
  );

  it("keeps cursor world coordinate stationary on zoom and evicts decoded images under byte budget", async () => {
    const cam0 = { panX: 120, panY: -40, zoom: 1 };
    const anchor = { x: 520, y: 310 };
    const beforeWorld = {
      x: (anchor.x - cam0.panX) / cam0.zoom,
      y: (anchor.y - cam0.panY) / cam0.zoom,
    };
    const cam1 = zoomAtScreenPoint(cam0, anchor, 2.25);
    const afterWorld = {
      x: (anchor.x - cam1.panX) / cam1.zoom,
      y: (anchor.y - cam1.panY) / cam1.zoom,
    };
    expect(Math.hypot(afterWorld.x - beforeWorld.x, afterWorld.y - beforeWorld.y)).toBeLessThan(
      1e-9,
    );

    const { client } = createMockCanvasClient();
    const canvasId = "cache_board";
    const rev = await client.apply({
      opId: createCanvasKey("op"),
      canvasId,
      baseRevision: 0,
      action: "create",
      title: "缓存测试",
    });
    const a1 = await uploadImageBytes(client, encodeSolidPng(40, 40, [255, 0, 0]));
    const a2 = await uploadImageBytes(client, encodeSolidPng(40, 40, [0, 255, 0]));
    await client.apply({
      opId: createCanvasKey("op"),
      canvasId,
      baseRevision: rev,
      action: "edit",
      put: [
        { id: "i1", kind: "image", bounds: { x: 0, y: 0, w: 40, h: 40 }, z: 1, hash: a1.hash },
        { id: "i2", kind: "image", bounds: { x: 60, y: 0, w: 40, h: 40 }, z: 2, hash: a2.hash },
      ],
    });

    // Small byte budget forces eviction of earlier original
    const cache = new CanvasImageCache(6000);
    await cache.request(client, canvasId, "i1", a1.hash, false);
    await cache.request(client, canvasId, "i1", a1.hash, true);
    await cache.request(client, canvasId, "i2", a2.hash, true);
    expect(cache.getTotalBytes()).toBeLessThanOrEqual(8192);
    expect(cache.peek(canvasId, "i2", a2.hash, true)?.status).toBe("ready");
  });

  it("respects port exit/entry normals on orthogonal edges with manual bends", () => {
    const topNode: CanvasElement = {
      id: "n_decide",
      kind: "shape",
      stencilId: "diamond",
      version: 1,
      bounds: { x: 554, y: 203, w: 136, h: 96 },
      z: 1,
      ports: defaultFourPorts(),
    };
    const bottomNode: CanvasElement = {
      id: "n_rework",
      kind: "note",
      bounds: { x: 410, y: 376, w: 220, h: 96 },
      z: 2,
      ports: defaultFourPorts(),
    };
    const edgeEl: CanvasElement = {
      id: "e_bend",
      kind: "edge",
      bounds: { x: 0, y: 0, w: 0, h: 0 },
      z: 3,
      edge: {
        from: { nodeId: "n_decide", portId: "bottom", x: 622, y: 299 },
        to: { nodeId: "n_rework", portId: "right", x: 630, y: 424 },
        bends: [{ x: 660, y: 360 }],
      },
    };
    const byId = new Map<string, CanvasElement>([
      [topNode.id, topNode],
      [bottomNode.id, bottomNode],
      [edgeEl.id, edgeEl],
    ]);
    const routed = routeOrthogonalEdge(edgeEl, byId);
    const pts = routed.points;
    // Exits bottom port vertically downward
    expect(pts[1].x).toBe(pts[0].x);
    expect(pts[1].y).toBeGreaterThan(pts[0].y);
    // Enters right port horizontally from the right (never scraping border)
    const last = pts[pts.length - 1];
    const prev = pts[pts.length - 2];
    expect(prev.y).toBe(last.y);
    expect(prev.x).toBeGreaterThan(last.x);
  });
});

describe("CoDesk M2a UI flows: 4 internal captures, #26 highlighter, office shapes, paste, and reopen recovery", () => {
  it("supports multi-canvas CRUD, office-first shapes, #26 highlighter tray + HSL, paste rejection, and reopen recovery offline", async () => {
    const user = userEvent.setup();
    const { client: wsClient } = createMockWorkspaceClient();
    const { client: cvClient } = createMockCanvasClient();
    const onToast = vi.fn();

    const { unmount } = render(
      <CanvasView
        canvasClient={cvClient}
        workspaceClient={wsClient}
        params={new URLSearchParams()}
        platformOs="darwin"
        onNavigate={vi.fn()}
        onToast={onToast}
      />,
    );

    // Empty guide card shown offline with zero errors
    expect(
      await screen.findByRole("heading", { name: "把资料摆到同一张桌面上" }),
    ).toBeInTheDocument();

    // Open Shape Palette -> office-first default ("常用办公"), add "决策菱形"
    await user.click(screen.getByRole("button", { name: "图形与泳道 (S)" }));
    expect(screen.getByRole("tab", { name: "常用办公" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "决策菱形" }));

    // Empty guide disappears once element exists
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "把资料摆到同一张桌面上" }),
      ).not.toBeInTheDocument();
    });

    // Open KitesMotion #26 Highlighter Tray, select pink pen, open HSL slider & reset
    await user.click(screen.getByRole("button", { name: "荧光笔 (M)" }));
    const pinkPen = screen.getByRole("button", { name: "浅桃粉荧光笔" });
    await user.click(pinkPen);
    expect(pinkPen).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "自定义荧光笔颜色" }));
    expect(screen.getByLabelText("荧光笔色相")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "恢复默认色" }));

    // Paste non-image clipboard (stage MUST be focused first!) -> calm toast with local import fallback
    const stage = screen.getByLabelText("无边画布工作区");
    stage.focus();
    const pasteEvt = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvt, "clipboardData", {
      value: {
        items: [{ kind: "string", type: "text/html", getAsFile: () => null }],
      },
    });
    fireEvent(window, pasteEvt);
    expect(onToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "未能从剪贴板读取图片",
        tone: "warn",
      }),
    );

    // Multi-canvas: create second canvas, then delete with named confirmation
    await user.click(screen.getByRole("button", { name: "新建画布" }));
    await waitFor(() => {
      expect(screen.getByText("未命名画布 2")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByRole("button", { name: "删除画布 未命名画布 2" }));
    expect(
      screen.getByRole("heading", { name: "删除画布「未命名画布 2」？" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除画布" }));

    // Close & reopen restores the first canvas with its persisted shape & undo history
    unmount();
    render(
      <CanvasView
        canvasClient={cvClient}
        workspaceClient={wsClient}
        params={new URLSearchParams()}
        platformOs="darwin"
        onNavigate={vi.fn()}
        onToast={onToast}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("默认画布")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "撤销" })).not.toBeDisabled();
    });
  });

  it("captures all 4 internal pages via SendToCanvasPopover and supports stale refresh + freeze", async () => {
    const user = userEvent.setup();
    const person = {
      ref: { kind: "entity", id: "ent_ada", revision: 1 },
      kind: "person",
      name: "林清",
      ...emptyProfile(),
      aliases: null,
      redirectTo: "",
    };
    const other = {
      ref: { kind: "entity", id: "ent_bob", revision: 1 },
      kind: "person",
      name: "周远",
      ...emptyProfile(),
      aliases: null,
      redirectTo: "",
    };
    const doc = {
      ref: { kind: "document", id: "doc_plan", revision: 1 },
      title: "季度产品复盘",
      markdown: "核心结论：画布支持四类内部页面一键截入与荧光笔透底高亮。",
      recordedAt: "2026-12-12T00:00:00Z",
    };
    const commitment = {
      ref: { kind: "commitment", id: "comm_1", revision: 1 },
      promisorId: person.ref.id,
      promiseeId: other.ref.id,
      exchangeId: "",
      body: "周五前交付 M2a 设计走查清单",
      status: "agreed",
      evidenceId: "",
      evidence: null,
      completion: null,
      completionEvidenceId: "",
      dueAt: "2026-12-18T00:00:00Z",
    };
    const workItem = {
      ref: { kind: "work_item", id: "wi_m2a", revision: 1 },
      title: "完成无边画布 M2a 交付",
      goal: "打通内部截入与轻 Visio 磁吸折线",
      acceptance: "100节点150边误差不超过1px",
      status: "in_progress",
      priority: "high",
      ownerId: person.ref.id,
      blockedBy: null,
      blocks: null,
      createdAt: "2026-12-12T00:00:00Z",
      updatedAt: "2026-12-12T00:00:00Z",
      externalPhase: "",
      providerId: "",
    };

    const ws = createMockWorkspaceClient({
      entities: [person, other],
      documents: [doc],
      commitments: [commitment],
      workItems: [workItem],
    });
    const cv = createMockCanvasClient({
      entities: ws.entities,
      documents: ws.documents,
      commitments: ws.commitments,
      workItems: ws.workItems,
    });
    const onToast = vi.fn();

    // 1. Capture from OrganizationView
    const org = render(
      <OrganizationView
        workspace={ws.client}
        canvasClient={cv.client}
        params={new URLSearchParams({ entity: person.ref.id })}
        refreshTick={0}
        canRunAgent={false}
        onContextChange={vi.fn()}
        onTriggerBriefing={vi.fn()}
        onTriggerExtract={vi.fn()}
        onNavigate={vi.fn()}
        onMutated={vi.fn()}
        onToast={onToast}
      />,
    );
    await screen.findByRole("heading", { name: "林清" });
    await user.click(screen.getByRole("button", { name: "放入画布" }));
    await user.click(screen.getByRole("button", { name: "+ 新建画布并放入" }));
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining("已放入画布") }),
      );
    });
    org.unmount();

    // 2. Capture from DocumentsView
    const docs = render(
      <DocumentsView
        workspace={ws.client}
        canvasClient={cv.client}
        params={new URLSearchParams({ doc: doc.ref.id })}
        refreshTick={0}
        canRunAgent={false}
        onContextChange={vi.fn()}
        onTriggerExtract={vi.fn()}
        onNavigate={vi.fn()}
        onMutated={vi.fn()}
        onToast={onToast}
      />,
    );
    await screen.findByDisplayValue("季度产品复盘");
    await user.click(screen.getByRole("button", { name: "放入画布" }));
    await user.click(screen.getByText("未命名画布 1"));
    await waitFor(() => {
      expect(cv.client.apply).toHaveBeenCalled();
    });
    docs.unmount();

    // 3. Capture from WorkItemsView
    const wi = render(
      <WorkItemsView
        workspace={ws.client}
        canvasClient={cv.client}
        params={new URLSearchParams({ item: workItem.ref.id })}
        refreshTick={0}
        onContextChange={vi.fn()}
        onNavigate={vi.fn()}
        onMutated={vi.fn()}
        onToast={onToast}
      />,
    );
    await screen.findByDisplayValue("完成无边画布 M2a 交付");
    await user.click(screen.getByRole("button", { name: "放入画布" }));
    await user.click(screen.getByText("未命名画布 1"));
    wi.unmount();

    // 4. Verify Commitment capture + Freeze snapshot + Stale refresh contract
    const boards = await cv.client.list();
    const board = await cv.client.get(boards[0].id);
    const commFrame = await createInternalFrameElement(
      cv.client,
      { kind: "commitment", primary: commitment, all: [commitment] },
      "projection",
      { x: 500, y: 120 },
      20,
    );
    await cv.client.apply({
      opId: createCanvasKey("op"),
      canvasId: board.canvas.id,
      baseRevision: board.canvas.revision,
      action: "edit",
      put: [sanitizeElementForApply(commFrame)],
    });

    // Freeze projection frame into immutable snapshot
    const afterComm = await cv.client.get(board.canvas.id);
    expect(afterComm.elements?.filter((e) => e.kind === "frame")).toHaveLength(4);
    const frozen = await buildFreezeFrameElement(cv.client, commFrame, 1);
    await cv.client.apply({
      opId: createCanvasKey("op"),
      canvasId: board.canvas.id,
      baseRevision: afterComm.canvas.revision,
      action: "freeze",
      put: [sanitizeElementForApply(frozen)],
    });

    // Mutate document -> document frame becomes stale in Get()
    await ws.client.saveDocument({
      ...doc,
      markdown: "更新后的文档正文内容。",
    });
    const staleBoard = await cv.client.get(board.canvas.id);
    const docFrame = staleBoard.elements!.find(
      (e) => e.frame?.source.kind === "document",
    )!;
    expect(docFrame.stale).toBe(true);
    expect(docFrame.frame!.hits!.length).toBeGreaterThan(0);
    expect(CANVAS_STROKE_ALGORITHM).toBe("perfect-freehand@1.2.2");
  });

  it("commits highlighter, eraser, image move, and edge on pointerUp, persists across reopen, and supports undo/redo", async () => {
    const user = userEvent.setup();
    const { client: wsClient } = createMockWorkspaceClient();
    const { client: cvClient } = createMockCanvasClient();
    const boardId = "gesture_board";
    const rev1 = await cvClient.apply({
      opId: "op_g_create",
      canvasId: boardId,
      baseRevision: 0,
      action: "create",
      title: "手势提交测试",
    });
    const pngAsset = await uploadImageBytes(
      cvClient,
      encodeSolidPng(80, 60, [200, 220, 255]),
    );
    await cvClient.apply({
      opId: "op_g_seed",
      canvasId: boardId,
      baseRevision: rev1,
      action: "edit",
      put: [
        {
          id: "img_seed",
          kind: "image",
          bounds: { x: 680, y: 420, w: 80, h: 60 },
          z: 1,
          hash: pngAsset.hash,
          ports: defaultFourPorts(),
        },
        {
          id: "pen_seed",
          kind: "pen",
          bounds: { x: 200, y: 325, w: 120, h: 10 },
          z: 2,
          token: "#283354",
          stroke: {
            width: 4,
            algorithm: CANVAS_STROKE_ALGORITHM,
            points: [
              { x: 200, y: 330 },
              { x: 320, y: 330 },
            ],
          },
        },
      ],
    });

    const { unmount } = render(
      <CanvasView
        canvasClient={cvClient}
        workspaceClient={wsClient}
        params={new URLSearchParams({ id: boardId })}
        platformOs="darwin"
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    const stage = await screen.findByLabelText("无边画布工作区");
    await waitFor(() => {
      expect(screen.getByText("手势提交测试")).toBeInTheDocument();
    });

    // 1. Highlighter stroke commits on pointerUp
    await user.click(screen.getByRole("button", { name: "荧光笔 (M)" }));
    fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientX: 620, clientY: 430 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 1, clientX: 870, clientY: 430 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 1, clientX: 870, clientY: 430 });
    await waitFor(async () => {
      const b = await cvClient.get(boardId);
      expect(b.elements?.some((e) => e.kind === "highlighter")).toBe(true);
    });

    // 2. Eraser removes preset pen stroke on pointerUp
    await user.click(screen.getByRole("button", { name: "橡皮擦 (E)" }));
    fireEvent.pointerDown(stage, { button: 0, pointerId: 2, clientX: 210, clientY: 330 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 2, clientX: 310, clientY: 330 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 2, clientX: 310, clientY: 330 });
    await waitFor(async () => {
      const b = await cvClient.get(boardId);
      expect(b.elements?.some((e) => e.id === "pen_seed")).toBe(false);
    });

    // 3. Move image commits new x on pointerUp
    await user.click(screen.getByRole("button", { name: "选择 (V)" }));
    fireEvent.pointerDown(stage, { button: 0, pointerId: 3, clientX: 720, clientY: 450 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 3, clientX: 870, clientY: 450 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 3, clientX: 870, clientY: 450 });
    await waitFor(async () => {
      const b = await cvClient.get(boardId);
      const movedImg = b.elements?.find((e) => e.id === "img_seed");
      expect(movedImg?.bounds.x).toBe(830);
    });

    // 4. Edge tool commits new edge on pointerUp
    await user.click(screen.getByRole("button", { name: "磁吸连线 (L)" }));
    fireEvent.pointerDown(stage, { button: 0, pointerId: 4, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 4, clientX: 220, clientY: 160 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 4, clientX: 220, clientY: 160 });
    await waitFor(async () => {
      const b = await cvClient.get(boardId);
      expect(b.elements?.some((e) => e.kind === "edge")).toBe(true);
    });

    // 5. Undo removes the edge; Redo restores it; Reopen preserves all persisted elements
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(async () => {
      const b = await cvClient.get(boardId);
      expect(b.elements?.some((e) => e.kind === "edge")).toBe(false);
    });
    await user.click(screen.getByRole("button", { name: "重做" }));
    await waitFor(async () => {
      const b = await cvClient.get(boardId);
      expect(b.elements?.some((e) => e.kind === "edge")).toBe(true);
    });

    unmount();
    const finalBoard = await cvClient.get(boardId);
    expect(finalBoard.elements?.find((e) => e.id === "img_seed")?.bounds.x).toBe(830);
    expect(finalBoard.elements?.some((e) => e.kind === "highlighter")).toBe(true);
    expect(finalBoard.elements?.some((e) => e.kind === "edge")).toBe(true);
  });

  it("handles QA counterexamples: conflict toast, stale board A response vs board B, truncated PNG, replay put:[], surrogate pair Markdown, focus-only paste, and cache limits", async () => {
    const user = userEvent.setup();

    // (1) Mock Go-parity: truncated 24-byte PNG rejected; create replay with put:[] returns rev 1
    const { client: cv } = createMockCanvasClient();
    const truncated = encodeSolidPng(32, 16, [44, 88, 112]).subarray(0, 24);
    await expect(uploadImageBytes(cv, truncated)).rejects.toThrow(/PNG or JPEG/);
    const fullPng = encodeSolidPng(32, 16, [44, 88, 112]);
    const uploaded = await uploadImageBytes(cv, fullPng);
    expect(uploaded.hash).toMatch(/^[0-9a-f]{64}$/);

    const createCmd = {
      opId: "op_replay_empty_put",
      canvasId: "board_replay",
      baseRevision: 0,
      action: "create",
      title: "测试",
    };
    expect(await cv.apply(createCmd)).toBe(1);
    expect(await cv.apply({ ...createCmd, put: [] })).toBe(1);
    await expect(
      cv.apply({ ...createCmd, title: "不同标题" }),
    ).rejects.toThrow("operation_id_reused");

    // (2) Surrogate pair at char 239 (239 'a' + 😀) produces valid UTF-8 textRange accepted by Go-parity mock
    const emojiDoc = {
      ref: { kind: "document", id: "doc_emoji", revision: 1 },
      title: "表情文档",
      markdown: `${"a".repeat(239)}😀`,
      recordedAt: "2026-12-12T00:00:00Z",
    };
    const cvEmoji = createMockCanvasClient({ documents: [emojiDoc] });
    const revE = await cvEmoji.client.apply({
      opId: "op_e_create",
      canvasId: "board_emoji",
      baseRevision: 0,
      action: "create",
      title: "表情测试",
    });
    const emojiFrame = await createInternalFrameElement(
      cvEmoji.client,
      { kind: "document", document: emojiDoc },
      "projection",
      { x: 40, y: 40 },
      1,
    );
    await expect(
      cvEmoji.client.apply({
        opId: "op_e_put",
        canvasId: "board_emoji",
        baseRevision: revE,
        action: "edit",
        put: [sanitizeElementForApply(emojiFrame)],
      }),
    ).resolves.toBe(2);

    // (3) SendToCanvasPopover: concurrent rename causes conflict -> MUST NOT report success
    const onToast = vi.fn();
    const conflictBoardId = "board_conflict_pop";
    await cvEmoji.client.apply({
      opId: "op_cp_create",
      canvasId: conflictBoardId,
      baseRevision: 0,
      action: "create",
      title: "冲突测试板",
    });
    let getCount = 0;
    const origGet = vi.mocked(cvEmoji.client.get).getMockImplementation()!;
    vi.mocked(cvEmoji.client.get).mockImplementation(async (id: string) => {
      const b = await origGet(id);
      if (id === conflictBoardId && getCount === 0) {
        getCount += 1;
        // Concurrent rename bumps revision to 2 right after Popover's Get
        await cvEmoji.client.apply({
          opId: "op_concurrent_rename",
          canvasId: conflictBoardId,
          baseRevision: 1,
          action: "rename",
          title: "冲突测试板改名",
        });
      }
      return b;
    });
    const { unmount: unmountPop } = render(
      <SendToCanvasPopover
        canvasClient={cvEmoji.client}
        getPayload={() => ({
          kind: "document",
          document: emojiDoc,
        })}
        onToast={onToast}
      />,
    );
    await user.click(screen.getByRole("button", { name: "放入画布" }));
    await user.click(await screen.findByText("冲突测试板"));
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining("未能放入画布"),
          tone: "warn",
        }),
      );
    });
    expect(onToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("已放入画布") }),
    );
    const conflictBoardAfter = await origGet(conflictBoardId);
    expect(conflictBoardAfter.elements).toHaveLength(0);
    unmountPop();

    // (4) Focus-only paste: focus on document.body must NOT consume PNG paste
    const { client: ws2 } = createMockWorkspaceClient();
    const { client: cv2 } = createMockCanvasClient();
    const { unmount: unmountCv2 } = render(
      <CanvasView
        canvasClient={cv2}
        workspaceClient={ws2}
        params={new URLSearchParams()}
        platformOs="darwin"
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    await screen.findByText("默认画布");
    (document.activeElement as HTMLElement | null)?.blur();
    const fakePngFile = new File([new Uint8Array(fullPng)], "clip.png", {
      type: "image/png",
    });
    const bodyPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(bodyPaste, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => fakePngFile }],
      },
    });
    fireEvent(window, bodyPaste);
    expect(cv2.upload).not.toHaveBeenCalled();

    // (5) Delayed upload on board A must NOT overwrite newly created board B
    let releaseUpload!: () => void;
    const origUpload = cv2.upload;
    vi.mocked(cv2.upload).mockImplementationOnce(async (...args) => {
      await new Promise<void>((r) => {
        releaseUpload = r;
      });
      return origUpload(...args);
    });
    const stage2 = screen.getByLabelText("无边画布工作区");
    stage2.focus();
    const focusedPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(focusedPaste, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => fakePngFile }],
      },
    });
    fireEvent(window, focusedPaste);
    await user.click(screen.getByRole("button", { name: "新建画布" }));
    await screen.findByText("未命名画布 2");
    releaseUpload();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByText("未命名画布 2")).toBeInTheDocument();
    unmountCv2();

    // (6) CanvasImageCache: error cooldown prevents infinite retry + bounded concurrency <= 2
    let inFlight = 0;
    let peakInFlight = 0;
    let failCalls = 0;
    const onUpdate = vi.fn();
    const slowClient = {
      ...cv2,
      readImage: vi.fn(async (_c: string, elId: string) => {
        if (elId === "bad") {
          failCalls += 1;
          throw new Error("canvas_image_missing");
        }
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return "data:image/png;base64,AA==";
      }),
    };
    const cache = new CanvasImageCache(64 * 1024 * 1024, onUpdate, 2, 60_000);
    await cache.request(slowClient, "b", "bad", "h0", false);
    await cache.request(slowClient, "b", "bad", "h0", false);
    expect(failCalls).toBe(1);
    expect(onUpdate).not.toHaveBeenCalled();

    await Promise.all([
      cache.request(slowClient, "b", "e1", "h1", false),
      cache.request(slowClient, "b", "e2", "h2", false),
      cache.request(slowClient, "b", "e3", "h3", false),
      cache.request(slowClient, "b", "e4", "h4", false),
    ]);
    expect(peakInFlight).toBeLessThanOrEqual(2);
  });

  it("handles Round 2 QA vectors: A->B->A revision monotonicity, create failure recovery, bad-IDAT PNG, note ports:[] replay, 16MiB HTML-escaped limit, and Image decode concurrency", async () => {
    const user = userEvent.setup();

    // (1) Mock Go-parity: 1x1 PNG with valid chunk/CRC but invalid zlib IDAT ("bad") MUST be rejected
    const { client: cv } = createMockCanvasClient();
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const makeChunk = (type: string, data: Uint8Array) => {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      let crc = 0xffffffff;
      for (let i = 4; i < 8 + data.length; i += 1) {
        crc = crcTable[(crc ^ out[i]) & 0xff] ^ (crc >>> 8);
      }
      dv.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0, false);
      return out;
    };
    const ihdr1x1 = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    const badIdatPng = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10,
      ...makeChunk("IHDR", ihdr1x1),
      ...makeChunk("IDAT", new TextEncoder().encode("bad")),
      ...makeChunk("IEND", new Uint8Array(0)),
    ]);
    await expect(uploadImageBytes(cv, badIdatPng)).rejects.toThrow(/PNG or JPEG/);

    // (2) Note replay with ports: [] returns original revision 2 (matching Go omitempty)
    const rev1 = await cv.apply({
      opId: "op_r2_c",
      canvasId: "board_r2",
      baseRevision: 0,
      action: "create",
      title: "R2",
    });
    const noteBase: CanvasElement = {
      id: "n1",
      kind: "note",
      bounds: { x: 10, y: 10, w: 100, h: 80 },
      z: 1,
      label: "hi",
    };
    const rev2 = await cv.apply({
      opId: "op_r2_note",
      canvasId: "board_r2",
      baseRevision: rev1,
      action: "edit",
      put: [noteBase],
    });
    expect(rev2).toBe(2);
    expect(
      await cv.apply({
        opId: "op_r2_note",
        canvasId: "board_r2",
        baseRevision: rev1,
        action: "edit",
        put: [{ ...noteBase, ports: [] }],
      }),
    ).toBe(2);

    // (3) 44 notes × 65536 '<' chars exceeds 16 MiB after Go HTML escaping (\u003c) -> rejected, state unchanged
    const bigLabel = "<".repeat(65536);
    const bigNotes: CanvasElement[] = Array.from({ length: 44 }, (_, i) => ({
      id: `big_${i}`,
      kind: "note",
      bounds: { x: i * 10, y: 10, w: 100, h: 80 },
      z: i + 2,
      label: bigLabel,
    }));
    await expect(
      cv.apply({
        opId: "op_r2_too_big",
        canvasId: "board_r2",
        baseRevision: rev2,
        action: "edit",
        put: bigNotes,
      }),
    ).rejects.toThrow("invalid_canvas_input");
    expect((await cv.get("board_r2")).canvas.revision).toBe(2);

    // (4) A -> B -> A stale Get(rev2) must NOT downgrade rev3, and failed create must NOT break editing
    const { client: wsA } = createMockWorkspaceClient();
    const { client: cvA } = createMockCanvasClient();
    const origGetA = vi.mocked(cvA.get).getMockImplementation()!;
    const origApplyA = vi.mocked(cvA.apply).getMockImplementation()!;
    let holdFirstEditGet = false;
    let releaseStaleGet!: () => void;

    vi.mocked(cvA.get).mockImplementation(async (id: string) => {
      const b = await origGetA(id);
      if (holdFirstEditGet && b.canvas.revision === 2) {
        holdFirstEditGet = false;
        await new Promise<void>((r) => {
          releaseStaleGet = r;
        });
      }
      return b;
    });

    const { unmount } = render(
      <CanvasView
        canvasClient={cvA}
        workspaceClient={wsA}
        params={new URLSearchParams()}
        platformOs="darwin"
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    await screen.findByText("默认画布");
    const boardAId = (await cvA.list())[0].id;

    // Draw stroke 1 on A (commits rev 2, sync Get held)
    holdFirstEditGet = true;
    const stage = screen.getByLabelText("无边画布工作区");
    await user.click(screen.getByRole("button", { name: "画笔 (P)" }));
    fireEvent.pointerDown(stage, { button: 0, pointerId: 10, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 10, clientX: 180, clientY: 100 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 10, clientX: 180, clientY: 100 });
    await waitFor(async () => {
      expect((await origGetA(boardAId)).canvas.revision).toBe(2);
    });

    // Create B, then switch back to A, then draw stroke 2 (rev 3)
    await user.click(screen.getByRole("button", { name: "新建画布" }));
    await screen.findByText("未命名画布 2");
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("默认画布"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent("默认画布");
    });
    await user.click(screen.getByRole("button", { name: "画笔 (P)" }));
    fireEvent.pointerDown(stage, { button: 0, pointerId: 11, clientX: 120, clientY: 140 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 11, clientX: 200, clientY: 140 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 11, clientX: 200, clientY: 140 });
    await waitFor(async () => {
      expect((await origGetA(boardAId)).canvas.revision).toBe(3);
    });

    // Release stale rev 2 Get -> UI MUST stay on rev 3, and first Undo click MUST succeed (rev 4)!
    releaseStaleGet();
    await new Promise((r) => setTimeout(r, 25));
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(async () => {
      expect((await origGetA(boardAId)).canvas.revision).toBe(4);
    });

    // Inject create failure -> subsequent pen stroke on A MUST still commit & update UI (rev 5)!
    vi.mocked(cvA.apply).mockImplementationOnce(async (cmd) => {
      if (cmd.action === "create") throw new Error("storage_write_failed");
      return origApplyA(cmd);
    });
    await user.click(screen.getByRole("button", { name: "新建画布" }));
    await user.click(screen.getByRole("button", { name: "画笔 (P)" }));
    fireEvent.pointerDown(stage, { button: 0, pointerId: 12, clientX: 150, clientY: 200 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 12, clientX: 240, clientY: 200 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 12, clientX: 240, clientY: 200 });
    await waitFor(async () => {
      expect((await origGetA(boardAId)).canvas.revision).toBe(5);
    });
    unmount();

    // (5) CanvasImageCache: concurrency cap <= 2 holds through full Image.onload/onerror decode
    let pendingImgDecodes = 0;
    let peakImgDecodes = 0;
    const OrigImage = globalThis.Image;
    class ControlledImage {
      decoding = "async";
      naturalWidth = 64;
      naturalHeight = 64;
      complete = false;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(val: string) {
        pendingImgDecodes += 1;
        peakImgDecodes = Math.max(peakImgDecodes, pendingImgDecodes);
        setTimeout(() => {
          pendingImgDecodes -= 1;
          if (val.includes("fail")) {
            this.onerror?.();
          } else {
            this.complete = true;
            this.onload?.();
          }
        }, 10);
      }
    }
    vi.stubGlobal("Image", ControlledImage);
    try {
      const decodeClient = {
        ...cv,
        readImage: vi.fn(async (_c: string, elId: string) =>
          elId === "img_err" ? "data:image/png;base64,fail" : "data:image/png;base64,ok",
        ),
      };
      const imgCache = new CanvasImageCache(64 * 1024 * 1024, undefined, 2, 60_000, true);
      const ids = ["img_0", "img_err", "img_1", "img_2", "img_3", "img_4", "img_5", "img_6"];
      const entries = await Promise.all(
        ids.map((id) => imgCache.request(decodeClient, "b", id, `h_${id}`, false)),
      );
      expect(peakImgDecodes).toBeLessThanOrEqual(2);
      expect(entries[1].status).toBe("error");
      expect(entries[7].status).toBe("ready");
    } finally {
      vi.stubGlobal("Image", OrigImage);
    }
  });

  it("enforces Orion stop-loss contracts: freeze/refresh cancel on switch, create-open-failed keeps B editable, delete-fallback-failed enters recovery, overlapping switch silent drop, and real JPEG entropy decode", async () => {
    const user = userEvent.setup();

    // (1) Real JPEG entropy decode parity (128x128 valid vs SOS+1byte+EOI vs truncated MCU)
    const { client: cvJpeg } = createMockCanvasClient();
    const rgba128 = new Uint8Array(128 * 128 * 4);
    for (let i = 0; i < rgba128.length; i += 4) {
      rgba128[i] = 60;
      rgba128[i + 1] = 110;
      rgba128[i + 2] = 220;
      rgba128[i + 3] = 255;
    }
    const validJpeg = new Uint8Array(
      jpeg.encode({ data: rgba128, width: 128, height: 128 }, 80).data,
    );
    const okJpegAsset = await uploadImageBytes(cvJpeg, validJpeg);
    expect(okJpegAsset.mime).toBe("image/jpeg");
    expect(okJpegAsset.w).toBe(128);
    expect(okJpegAsset.h).toBe(128);
    expect(okJpegAsset.hash).toMatch(/^[0-9a-f]{64}$/);

    // Locate SOS (FF DA) marker in valid 128x128 JPEG and build:
    // (a) header + SOS + 1 byte + EOI (FF D9)
    // (b) truncated mid-scan MCU + EOI
    let sosOffset = -1;
    for (let i = 2; i < validJpeg.length - 4; i += 1) {
      if (validJpeg[i] === 0xff && validJpeg[i + 1] === 0xda) {
        const segLen = (validJpeg[i + 2] << 8) | validJpeg[i + 3];
        sosOffset = i + 2 + segLen;
        break;
      }
    }
    expect(sosOffset).toBeGreaterThan(20);
    const sosPlusOneEoi = new Uint8Array(sosOffset + 3);
    sosPlusOneEoi.set(validJpeg.subarray(0, sosOffset), 0);
    sosPlusOneEoi[sosOffset] = 0x00;
    sosPlusOneEoi[sosOffset + 1] = 0xff;
    sosPlusOneEoi[sosOffset + 2] = 0xd9;
    await expect(uploadImageBytes(cvJpeg, sosPlusOneEoi)).rejects.toThrow(
      /PNG or JPEG/,
    );

    const truncatedMcu = new Uint8Array(
      sosOffset + Math.floor((validJpeg.length - sosOffset) / 3) + 2,
    );
    truncatedMcu.set(
      validJpeg.subarray(0, truncatedMcu.length - 2),
      0,
    );
    truncatedMcu[truncatedMcu.length - 2] = 0xff;
    truncatedMcu[truncatedMcu.length - 1] = 0xd9;
    await expect(uploadImageBytes(cvJpeg, truncatedMcu)).rejects.toThrow(
      /PNG or JPEG/,
    );

    // (2) A freeze upload hangs -> switch to B -> release upload -> ZERO Apply on B or A & zero success toast
    const doc = {
      ref: { kind: "document", id: "doc_freeze", revision: 1 },
      title: "定格测试文档",
      markdown: "正文内容用于测试切板中止定格提交。",
      recordedAt: "2026-12-12T00:00:00Z",
    };
    const ws = createMockWorkspaceClient({ documents: [doc] });
    const cv = createMockCanvasClient({ documents: ws.documents });
    await cv.client.apply({
      opId: "op_init_a",
      canvasId: "board_a",
      baseRevision: 0,
      action: "create",
      title: "画布 A",
    });
    const frameA = await createInternalFrameElement(
      cv.client,
      { kind: "document", document: doc },
      "projection",
      { x: 60, y: 80 },
      1,
    );
    await cv.client.apply({
      opId: "op_init_a_frame",
      canvasId: "board_a",
      baseRevision: 1,
      action: "edit",
      put: [sanitizeElementForApply(frameA)],
    });
    await cv.client.apply({
      opId: "op_init_b",
      canvasId: "board_b",
      baseRevision: 0,
      action: "create",
      title: "画布 B",
    });

    const onToast = vi.fn();
    let releaseFreezeUpload!: () => void;
    const origUpload = vi.mocked(cv.client.upload).getMockImplementation()!;
    vi.mocked(cv.client.upload).mockImplementationOnce(async (...args) => {
      await new Promise<void>((r) => {
        releaseFreezeUpload = r;
      });
      return origUpload(...args);
    });

    const { unmount } = render(
      <CanvasView
        canvasClient={cv.client}
        workspaceClient={ws.client}
        params={new URLSearchParams({ id: "board_a" })}
        platformOs="darwin"
        onNavigate={vi.fn()}
        onToast={onToast}
      />,
    );
    await screen.findByText("定格测试文档");
    const applyCallsBeforeFreeze = vi.mocked(cv.client.apply).mock.calls.length;

    // Click Freeze on board A (upload hangs), then switch to board B
    await user.click(screen.getByRole("button", { name: "定格为快照" }));
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("画布 B"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 B",
      );
    });

    // Release board A's freeze upload -> MUST cancel before Apply, ZERO cross-board writes!
    releaseFreezeUpload();
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(cv.client.apply).mock.calls.length).toBe(
      applyCallsBeforeFreeze,
    );
    expect((await cv.client.get("board_b")).elements).toHaveLength(0);
    expect(onToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "已定格为静态快照" }),
    );

    // (3) Create Apply+List succeed, Get(C) fails -> C in list, B stays visible & editable, distinct toast!
    const origGet = vi.mocked(cv.client.get).getMockImplementation()!;
    let failCreatedGetOnce = true;
    vi.mocked(cv.client.get).mockImplementation(async (id: string) => {
      if (failCreatedGetOnce && id !== "board_a" && id !== "board_b") {
        failCreatedGetOnce = false;
        throw new Error("transient_get_c_failed");
      }
      return origGet(id);
    });

    await user.click(screen.getByRole("button", { name: "新建画布" }));
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining("但暂时未能打开"),
          tone: "warn",
        }),
      );
    });
    // B is STILL visible and immediately editable!
    expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
      "画布 B",
    );
    const stage = screen.getByLabelText("无边画布工作区");
    await user.click(screen.getByRole("button", { name: "画笔 (P)" }));
    fireEvent.pointerDown(stage, { button: 0, pointerId: 21, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 21, clientX: 180, clientY: 120 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 21, clientX: 180, clientY: 120 });
    await waitFor(async () => {
      expect((await origGet("board_b")).elements).toHaveLength(1);
    });

    // (4) Overlapping switch: B->C slow & fails while B->A succeeds -> A stays visible, ZERO error toast!
    onToast.mockClear();
    const listNow = await cv.client.list();
    const boardC = listNow.find((s) => s.id !== "board_a" && s.id !== "board_b")!;
    let rejectSlowC!: (err: Error) => void;
    vi.mocked(cv.client.get).mockImplementation(async (id: string) => {
      if (id === boardC.id) {
        return await new Promise((_, rej) => {
          rejectSlowC = rej;
        });
      }
      return origGet(id);
    });

    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText(boardC.title));
    // Immediately switch to A before C finishes
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("画布 A"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 A",
      );
    });
    // Now slow C fails -> MUST be silently dropped (no error toast, A remains visible)
    rejectSlowC(new Error("slow_c_failed"));
    await new Promise((r) => setTimeout(r, 25));
    expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
      "画布 A",
    );
    expect(onToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "切换画布失败" }),
    );

    // (5) Delete visible board A when fallback Get fails -> exits A, renders recovery card with 重试打开!
    let failFallbackOnce = true;
    vi.mocked(cv.client.get).mockImplementation(async (id: string) => {
      if (id !== "board_a" && failFallbackOnce) {
        failFallbackOnce = false;
        throw new Error("fallback_get_failed");
      }
      return origGet(id);
    });
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByRole("button", { name: "删除画布 画布 A" }));
    await user.click(screen.getByRole("button", { name: "删除画布" }));

    expect(
      await screen.findByRole("heading", { name: "暂时未能打开画布" }),
    ).toBeInTheDocument();
    // Clicking 重试打开 recovers and loads fallback board cleanly!
    await user.click(screen.getByRole("button", { name: "重试打开" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "暂时未能打开画布" }),
      ).not.toBeInTheDocument();
    });
    unmount();
  });

  it("cancels in-flight doc insert, board delete, non-visible rename (with Enter+blur dedup), and SendToCanvasPopover getPayload on session change/close", async () => {
    const user = userEvent.setup();
    const doc = {
      ref: { kind: "document", id: "doc_defer", revision: 1 },
      title: "异步截入文档",
      markdown: "测试挂起 getDocument 后切板必须零 Apply。",
      recordedAt: "2026-12-12T00:00:00Z",
    };
    const ws = createMockWorkspaceClient({ documents: [doc] });
    const cv = createMockCanvasClient({ documents: ws.documents });
    for (const [id, title] of [
      ["board_a", "画布 A"],
      ["board_b", "画布 B"],
      ["board_c", "画布 C"],
    ] as const) {
      await cv.client.apply({
        opId: `op_seed_${id}`,
        canvasId: id,
        baseRevision: 0,
        action: "create",
        title,
      });
    }

    const origGetDoc = vi.mocked(ws.client.getDocument).getMockImplementation()!;
    const origGetBoard = vi.mocked(cv.client.get).getMockImplementation()!;
    const onToast = vi.fn();

    const { unmount } = render(
      <CanvasView
        canvasClient={cv.client}
        workspaceClient={ws.client}
        params={new URLSearchParams({ id: "board_a" })}
        platformOs="darwin"
        onNavigate={vi.fn()}
        onToast={onToast}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 A",
      );
    });

    // (1) On A, click insert document -> hold getDocument -> click New Board -> release -> ZERO edit Apply on A or new board!
    let releaseDoc!: () => void;
    vi.mocked(ws.client.getDocument).mockImplementationOnce(async (...args) => {
      await new Promise<void>((r) => {
        releaseDoc = r;
      });
      return origGetDoc(...args);
    });
    await user.click(screen.getByRole("button", { name: "插入工作台内容" }));
    await user.click(screen.getByRole("tab", { name: "文档" }));
    const docBtn = await screen.findByRole("button", { name: "异步截入文档" });
    await user.click(docBtn);

    // Immediately create and open a new board while getDocument is pending
    await user.click(screen.getByRole("button", { name: "新建画布" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "未命名画布",
      );
    });
    const applyCallsAfterNew = vi.mocked(cv.client.apply).mock.calls.length;
    releaseDoc();
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(cv.client.apply).mock.calls.length).toBe(applyCallsAfterNew);
    expect((await origGetBoard("board_a")).elements).toHaveLength(0);
    const listAfterNew = await cv.client.list();
    const createdBoard = listAfterNew.find(
      (b) => b.id !== "board_a" && b.id !== "board_b" && b.id !== "board_c",
    )!;
    expect((await origGetBoard(createdBoard.id)).elements).toHaveLength(0);

    // (2) On B, confirm delete B -> hold Get(B) -> switch to A -> release Get(B) -> 0 Apply(delete) & B preserved!
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("画布 B"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 B",
      );
    });
    let releaseDeleteGetB!: () => void;
    let holdDeleteGetB = true;
    vi.mocked(cv.client.get).mockImplementation(async (id: string) => {
      if (id === "board_b" && holdDeleteGetB) {
        holdDeleteGetB = false;
        await new Promise<void>((r) => {
          releaseDeleteGetB = r;
        });
      }
      return origGetBoard(id);
    });
    const applyCountBeforeDelete = vi.mocked(cv.client.apply).mock.calls.length;
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByRole("button", { name: "删除画布 画布 B" }));
    await user.click(screen.getByRole("button", { name: "删除画布" }));
    // Switch to A while delete's Get(B) is still pending
    await user.click(screen.getByText("画布 A"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 A",
      );
    });
    releaseDeleteGetB();
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(cv.client.apply).mock.calls.length).toBe(applyCountBeforeDelete);
    expect((await cv.client.list()).some((b) => b.id === "board_b")).toBe(true);
    vi.mocked(cv.client.get).mockImplementation(origGetBoard);

    // (3a) On C, inline rename non-visible board A with Enter+blur while Get(A) hangs -> switch to B -> 0 Apply!
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("画布 C"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 C",
      );
    });
    let releaseRenameGetA!: () => void;
    let getACallCount = 0;
    vi.mocked(cv.client.get).mockImplementation(async (id: string) => {
      if (id === "board_a") {
        getACallCount += 1;
        await new Promise<void>((r) => {
          releaseRenameGetA = r;
        });
      }
      return origGetBoard(id);
    });
    const applyCountBeforeRenameCancel = vi.mocked(cv.client.apply).mock.calls.length;
    onToast.mockClear();
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByRole("button", { name: "重命名画布 画布 A" }));
    const renameInput1 = screen.getByLabelText("重命名画布");
    fireEvent.change(renameInput1, { target: { value: "被取消的 A" } });
    fireEvent.keyDown(renameInput1, { key: "Enter" });
    fireEvent.blur(renameInput1);
    // Enter + blur must only trigger 1 Get(A)
    expect(getACallCount).toBe(1);
    // Switch to B before Get(A) resolves
    await user.click(screen.getByText("画布 B"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 B",
      );
    });
    releaseRenameGetA();
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(cv.client.apply).mock.calls.length).toBe(
      applyCountBeforeRenameCancel,
    );
    expect((await origGetBoard("board_a")).canvas.title).toBe("画布 A");
    expect(onToast).not.toHaveBeenCalled();
    vi.mocked(cv.client.get).mockImplementation(origGetBoard);

    // (3b) Without switching, Enter + blur sends strictly 1 Apply(rename)!
    const applyCountBeforeSingleRename = vi.mocked(cv.client.apply).mock.calls.length;
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByRole("button", { name: "重命名画布 画布 A" }));
    const renameInput2 = screen.getByLabelText("重命名画布");
    fireEvent.change(renameInput2, { target: { value: "已重命名 A" } });
    fireEvent.keyDown(renameInput2, { key: "Enter" });
    fireEvent.blur(renameInput2);
    await waitFor(async () => {
      expect((await origGetBoard("board_a")).canvas.title).toBe("已重命名 A");
    });
    const renameApplies = vi
      .mocked(cv.client.apply)
      .mock.calls.slice(applyCountBeforeSingleRename)
      .filter((c) => c[0].action === "rename");
    expect(renameApplies).toHaveLength(1);
    unmount();

    // (4) SendToCanvasPopover: hold getPayload -> close popover or unmount -> release -> 0 Apply & no toast!
    const popToast = vi.fn();
    let releasePayloadClose!: (p: { kind: "document"; document: typeof doc }) => void;
    const getPayloadClose = vi.fn(
      () =>
        new Promise<{ kind: "document"; document: typeof doc }>((r) => {
          releasePayloadClose = r;
        }),
    );
    const applyCountBeforePopClose = vi.mocked(cv.client.apply).mock.calls.length;
    const pop1 = render(
      <SendToCanvasPopover
        canvasClient={cv.client}
        getPayload={getPayloadClose}
        onToast={popToast}
      />,
    );
    await user.click(screen.getByRole("button", { name: "放入画布" }));
    const boardBItem = await screen.findByRole("button", { name: /画布 B/ });
    await user.click(boardBItem);
    // Close popover with Escape while getPayload is still pending
    fireEvent.keyDown(window, { key: "Escape" });
    releasePayloadClose({ kind: "document", document: doc });
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(cv.client.apply).mock.calls.length).toBe(
      applyCountBeforePopClose,
    );
    expect(popToast).not.toHaveBeenCalled();
    pop1.unmount();

    // Also verify unmount during pending getPayload -> 0 Apply & no toast
    let releasePayloadUnmount!: (p: { kind: "document"; document: typeof doc }) => void;
    const getPayloadUnmount = vi.fn(
      () =>
        new Promise<{ kind: "document"; document: typeof doc }>((r) => {
          releasePayloadUnmount = r;
        }),
    );
    const applyCountBeforePopUnmount = vi.mocked(cv.client.apply).mock.calls.length;
    const pop2 = render(
      <SendToCanvasPopover
        canvasClient={cv.client}
        getPayload={getPayloadUnmount}
        onToast={popToast}
      />,
    );
    await user.click(screen.getByRole("button", { name: "放入画布" }));
    const boardCItem = await screen.findByRole("button", { name: /画布 C/ });
    await user.click(boardCItem);
    pop2.unmount();
    releasePayloadUnmount({ kind: "document", document: doc });
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(cv.client.apply).mock.calls.length).toBe(
      applyCountBeforePopUnmount,
    );
    expect(popToast).not.toHaveBeenCalled();
  });

  it("aborts in-flight gesture and inline text edit on board switch, allows clean first stroke on new board, and never resurrects deleted board from late Get/undo/rename", async () => {
    const user = userEvent.setup();
    const ws = createMockWorkspaceClient();
    const cv = createMockCanvasClient();
    await cv.client.apply({
      opId: "op_inv_a",
      canvasId: "board_a",
      baseRevision: 0,
      action: "create",
      title: "画布 A",
    });
    await cv.client.apply({
      opId: "op_inv_b",
      canvasId: "board_b",
      baseRevision: 0,
      action: "create",
      title: "画布 B",
    });
    await cv.client.apply({
      opId: "op_inv_b_note",
      canvasId: "board_b",
      baseRevision: 1,
      action: "edit",
      put: [
        {
          id: "note_b1",
          kind: "note",
          bounds: { x: 100, y: 100, w: 200, h: 120 },
          z: 1,
          label: "初始便签",
          token: "amber",
          ports: defaultFourPorts(),
        },
      ],
    });

    const origGet = vi.mocked(cv.client.get).getMockImplementation()!;
    const onToast = vi.fn();

    const { unmount } = render(
      <CanvasView
        canvasClient={cv.client}
        workspaceClient={ws.client}
        params={new URLSearchParams({ id: "board_b" })}
        platformOs="darwin"
        onNavigate={vi.fn()}
        onToast={onToast}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 B",
      );
    });

    // (1a) B pointerDown starts stroke -> held Get(A) resolves & switches to A -> pointerUp -> 0 Apply on both B & A!
    let releaseGetA!: () => void;
    let holdGetA = true;
    vi.mocked(cv.client.get).mockImplementation(async (id: string) => {
      if (id === "board_a" && holdGetA) {
        holdGetA = false;
        await new Promise<void>((r) => {
          releaseGetA = r;
        });
      }
      return origGet(id);
    });

    const stage = screen.getByLabelText("无边画布工作区");
    await user.click(screen.getByRole("button", { name: "画笔 (P)" }));
    // Trigger switch to A (Get(A) hangs while B is still visible)
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("画布 A"));
    expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
      "画布 B",
    );

    const applyCountBeforeGesture = vi.mocked(cv.client.apply).mock.calls.length;
    fireEvent.pointerDown(stage, {
      button: 0,
      pointerId: 41,
      clientX: 120,
      clientY: 120,
    });
    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 41,
      clientX: 220,
      clientY: 160,
    });

    // Release Get(A) -> board switches to A synchronously and resets transient interaction state
    releaseGetA();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 A",
      );
    });

    // Release pointer on A -> MUST NOT commit B's gesture onto A or B!
    fireEvent.pointerUp(stage, {
      button: 0,
      pointerId: 41,
      clientX: 220,
      clientY: 160,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(cv.client.apply).mock.calls.length).toBe(
      applyCountBeforeGesture,
    );
    expect((await origGet("board_a")).elements).toHaveLength(0);
    expect((await origGet("board_b")).elements).toHaveLength(1);

    // Next fresh stroke on A MUST commit cleanly!
    fireEvent.pointerDown(stage, {
      button: 0,
      pointerId: 42,
      clientX: 150,
      clientY: 150,
    });
    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 42,
      clientX: 250,
      clientY: 190,
    });
    fireEvent.pointerUp(stage, {
      button: 0,
      pointerId: 42,
      clientX: 250,
      clientY: 190,
    });
    await waitFor(async () => {
      expect((await origGet("board_a")).elements).toHaveLength(1);
    });

    // (1b) Inline text edit on B while Get(A) is in flight -> Get(A) resolves -> editor clears & blur does NOT commit onto A or B!
    vi.mocked(cv.client.get).mockImplementation(origGet);
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("画布 B"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 B",
      );
    });
    let releaseGetAForText!: () => void;
    let holdGetAForText = true;
    vi.mocked(cv.client.get).mockImplementation(async (id: string) => {
      if (id === "board_a" && holdGetAForText) {
        holdGetAForText = false;
        await new Promise<void>((r) => {
          releaseGetAForText = r;
        });
      }
      return origGet(id);
    });
    // Start switching to A (Get(A) hangs while B is still visible)
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("画布 A"));
    await user.click(screen.getByRole("button", { name: "选择 (V)" }));
    // Enter inline text edit on B while Get(A) is pending
    fireEvent.doubleClick(stage, { clientX: 160, clientY: 140 });
    const inlineEditor = await screen.findByLabelText("编辑元素文字");
    fireEvent.change(inlineEditor, { target: { value: "未提交的文字" } });
    const applyCountBeforeTextSwitch = vi.mocked(cv.client.apply).mock.calls.length;

    // Release Get(A) -> board switches to A and clears inline editor without committing!
    releaseGetAForText();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 A",
      );
    });
    expect(screen.queryByLabelText("编辑元素文字")).not.toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(cv.client.apply).mock.calls.length).toBe(
      applyCountBeforeTextSwitch,
    );
    expect((await origGet("board_b")).elements?.[0]?.label).toBe("初始便签");
    expect((await origGet("board_a")).elements).toHaveLength(1);

    // (2) Late Get(B) from an edit sync after B is deleted MUST NOT resurrect B in boards list,
    //     and creating new board D afterwards MUST appear normally in boards list!
    vi.mocked(cv.client.get).mockImplementation(origGet);
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByText("画布 B"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 B",
      );
    });

    // Draw on B; hold the post-apply sync Get(B) snapshot so it arrives AFTER B is deleted
    const boardBSnapshotBeforeDelete = await origGet("board_b");
    let releaseLateEditGetB!: () => void;
    let holdFirstEditGetB = true;
    vi.mocked(cv.client.get).mockImplementation(async (id: string) => {
      if (id === "board_b" && holdFirstEditGetB) {
        holdFirstEditGetB = false;
        await new Promise<void>((r) => {
          releaseLateEditGetB = r;
        });
        // Simulate stale response arriving with pre-delete Board B payload
        return boardBSnapshotBeforeDelete;
      }
      return origGet(id);
    });

    await user.click(screen.getByRole("button", { name: "画笔 (P)" }));
    fireEvent.pointerDown(stage, {
      button: 0,
      pointerId: 43,
      clientX: 300,
      clientY: 200,
    });
    fireEvent.pointerMove(stage, {
      button: 0,
      pointerId: 43,
      clientX: 360,
      clientY: 220,
    });
    fireEvent.pointerUp(stage, {
      button: 0,
      pointerId: 43,
      clientX: 360,
      clientY: 220,
    });
    // Wait until the held Get(B) has been entered
    await waitFor(() => {
      expect(typeof releaseLateEditGetB).toBe("function");
    });

    // Now delete B normally -> switches to A
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    await user.click(screen.getByRole("button", { name: "删除画布 画布 B" }));
    await user.click(screen.getByRole("button", { name: "删除画布" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "画布 A",
      );
    });

    // Release the late pre-delete Get(B) response -> B MUST NOT reappear in board list!
    releaseLateEditGetB();
    await new Promise((r) => setTimeout(r, 30));
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    expect(screen.queryByText("画布 B")).not.toBeInTheDocument();

    // Create new board D -> MUST appear normally in boards list and open!
    await user.click(screen.getAllByRole("button", { name: "新建画布" })[0]);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换画布" })).toHaveTextContent(
        "未命名画布",
      );
    });
    await user.click(screen.getByRole("button", { name: "切换画布" }));
    expect(screen.queryByText("画布 B")).not.toBeInTheDocument();
    expect(screen.getAllByText(/未命名画布/).length).toBeGreaterThanOrEqual(1);
    unmount();

    // (2b) Direct BoardSessionController check: late undo / rename responses for deleted B NEVER resurrect B
    const cv2 = createMockCanvasClient();
    await cv2.client.apply({
      opId: "op_ctrl_a",
      canvasId: "ctrl_a",
      baseRevision: 0,
      action: "create",
      title: "Ctrl A",
    });
    await cv2.client.apply({
      opId: "op_ctrl_b",
      canvasId: "ctrl_b",
      baseRevision: 0,
      action: "create",
      title: "Ctrl B",
    });
    await cv2.client.apply({
      opId: "op_ctrl_b_e1",
      canvasId: "ctrl_b",
      baseRevision: 1,
      action: "edit",
      put: [
        {
          id: "note_cb",
          kind: "note",
          bounds: { x: 10, y: 10, w: 100, h: 60 },
          z: 1,
          label: "B note",
          token: "amber",
          ports: defaultFourPorts(),
        },
      ],
    });
    const ctrl = new BoardSessionController(cv2.client);
    await ctrl.initialize("ctrl_b");
    const origGet2 = vi.mocked(cv2.client.get).getMockImplementation()!;
    const preDeleteSnapB = await origGet2("ctrl_b");
    let releaseLateUndoGet!: () => void;
    let holdUndoGet = true;
    vi.mocked(cv2.client.get).mockImplementation(async (id: string) => {
      if (id === "ctrl_b" && holdUndoGet) {
        holdUndoGet = false;
        await new Promise<void>((r) => {
          releaseLateUndoGet = r;
        });
        return preDeleteSnapB;
      }
      return origGet2(id);
    });
    const originB = ctrl.captureOrigin()!;
    const pendingUndo = ctrl.undoRedo(originB, "undo");
    await waitFor(() => {
      expect(typeof releaseLateUndoGet).toBe("function");
    });
    const delRes = await ctrl.deleteBoard({
      id: "ctrl_b",
      title: "Ctrl B",
      revision: 2,
    });
    expect(delRes.status).toBe("deleted");
    expect(ctrl.getSnapshot().boards.some((b) => b.id === "ctrl_b")).toBe(false);
    releaseLateUndoGet();
    await pendingUndo;
    expect(ctrl.getSnapshot().boards.some((b) => b.id === "ctrl_b")).toBe(false);
    // Late rename attempt against already-deleted ctrl_b also cancels and never resurrects ctrl_b
    const lateRenameRes = await ctrl.renameBoard(
      { id: "ctrl_b", title: "Ctrl B", revision: 2 },
      "幽灵复活",
    );
    expect(lateRenameRes.status).toBe("cancelled");
    expect(ctrl.getSnapshot().boards.some((b) => b.id === "ctrl_b")).toBe(false);
    // Creating new board D still joins list cleanly
    const createdD = await ctrl.createBoard();
    expect(createdD.status).toBe("opened");
    expect(ctrl.getSnapshot().boards.some((b) => b.id === "ctrl_b")).toBe(false);
    expect(ctrl.getSnapshot().boards).toHaveLength(2);
  });
});
