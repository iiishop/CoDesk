import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { encodeSolidPng } from "./canvas/frameCapture";
import { WidgetLiveManager, widgetQueryKey } from "./canvas/widgetLiveStore";
import {
  BUILTIN_WIDGET_PRESETS,
  validateWidgetTree,
} from "./canvas/widgetTypes";
import {
  base64ToBytes,
  sanitizeDiagnosticError,
  uploadImageBytes,
} from "./services/canvasClient";
import {
  createMockCanvasClient,
  decodeImageFull,
} from "./test/mockCanvasClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { CanvasView } from "./views/CanvasView";

// Valid 1x1 PNG (matching Go & mockCanvasClient strict CRC32/IDAT decoder)
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
  0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeSeedWorkspace() {
  const ws = createMockWorkspaceClient();
  ws.workItems.push(
    {
      ref: { kind: "work_item", id: "wi_m2b_1", revision: 1 },
      title: "完成季度客户汇报材料",
      goal: "整理核心交付数据与结论",
      acceptance: "周五前评审通过",
      status: "in_progress",
      priority: "high",
      ownerId: "ent_1",
      blockedBy: [],
      blocks: [],
      createdAt: "2026-12-12T01:00:00Z",
      updatedAt: "2026-12-12T04:00:00Z",
      externalPhase: "",
    },
    {
      ref: { kind: "work_item", id: "wi_m2b_2", revision: 1 },
      title: "核对下周产品评审议程",
      goal: "同步各团队议题",
      acceptance: "发出正式议程",
      status: "todo",
      priority: "medium",
      ownerId: "ent_1",
      blockedBy: [],
      blocks: [],
      createdAt: "2026-12-12T01:00:00Z",
      updatedAt: "2026-12-12T03:00:00Z",
      externalPhase: "",
    },
  );
  return ws;
}

describe("M2b Tier 1 Widget Validator (Go parity)", () => {
  it("accepts all built-in presets and rejects unsafe/malformed trees", () => {
    for (const preset of BUILTIN_WIDGET_PRESETS) {
      const res = validateWidgetTree(JSON.stringify(preset.tree));
      expect(res).not.toBeNull();
      expect(res!.queries.length).toBeGreaterThan(0);
    }

    // Reject HTML / script / links / expressions
    expect(
      validateWidgetTree(
        JSON.stringify({
          version: "widget.v1",
          theme: "v2-b",
          root: { type: "Text", text: "<script>alert(1)</script>" },
        }),
      ),
    ).toBeNull();
    expect(
      validateWidgetTree(
        JSON.stringify({
          version: "widget.v1",
          theme: "v2-b",
          root: { type: "Text", text: "Visit https://evil.example" },
        }),
      ),
    ).toBeNull();

    // Reject forbidden host-only token
    expect(
      validateWidgetTree(
        JSON.stringify({
          version: "widget.v1",
          theme: "v2-b",
          root: { type: "Text", text: "正常文本", token: "--cd-agent-stroke" },
        }),
      ),
    ).toBeNull();

    // Reject ActionButton without openWork List
    expect(
      validateWidgetTree(
        JSON.stringify({
          version: "widget.v1",
          theme: "v2-b",
          root: {
            type: "Card",
            children: [
              { type: "ActionButton", queryId: "openWork", actionId: "complete" },
            ],
          },
        }),
      ),
    ).toBeNull();

    // Reject duplicate JSON keys
    expect(
      validateWidgetTree(
        '{"version":"widget.v1","theme":"v2-b","root":{"type":"Text","text":"a","text":"b"}}',
      ),
    ).toBeNull();

    // Reject depth > 8
    let deep: Record<string, unknown> = { type: "Text", text: "leaf" };
    for (let i = 0; i < 9; i += 1) {
      deep = { type: "Stack", children: [deep] };
    }
    expect(
      validateWidgetTree(
        JSON.stringify({ version: "widget.v1", theme: "v2-b", root: deep }),
      ),
    ).toBeNull();

    // Reject > 64 nodes
    const many = Array.from({ length: 65 }, (_, i) => ({
      type: "Text",
      text: `item ${i}`,
    }));
    expect(
      validateWidgetTree(
        JSON.stringify({
          version: "widget.v1",
          theme: "v2-b",
          root: { type: "Stack", children: many },
        }),
      ),
    ).toBeNull();
  });
});

describe("M2b WidgetLiveManager State Machine", () => {
  it("handles delta updates, duplicate drop, sequence gap auto-refetch, revocation clear, and board switch clear", async () => {
    const ws = makeSeedWorkspace();
    const openBefore = ws.workItems.filter(
      (w) => w.status !== "done" && w.status !== "cancelled",
    );
    expect(openBefore.length).toBeGreaterThanOrEqual(2);

    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });

    await mock.client.apply({
      opId: "op_init",
      canvasId: "board_live",
      baseRevision: 0,
      action: "create",
      title: "联动画布",
    });
    const rev = await mock.client.placeWidget({
      opId: "op_place",
      canvasId: "board_live",
      baseRevision: 1,
      widgetId: "wgt_1",
      bounds: { x: 40, y: 40, w: 360, h: 320 },
      tree: JSON.stringify(BUILTIN_WIDGET_PRESETS[0].tree),
      restoreRev: 0,
      confirmed: true,
    });
    const epoch = await mock.client.activate("board_live");

    const mgr = new WidgetLiveManager(mock.client);
    mgr.resetSession("board_live", epoch);
    mgr.syncSubscriptions([
      { widgetId: "wgt_1", widgetRev: rev, queryId: "openWork" },
    ]);

    const qKey = widgetQueryKey("wgt_1", rev, "openWork");
    await waitFor(() => {
      const st = mgr.getSnapshot().byKey.get(qKey);
      expect(st?.status).toBe("live");
      expect(st?.rows.length).toBe(openBefore.length);
    });

    const subId = mgr.getSnapshot().byKey.get(qKey)!.subscriptionId;

    // 1. Live incremental delta on source mutation
    openBefore[0].title = "完成季度客户汇报材料（终版）";
    openBefore[0].ref.revision += 1;
    mock.notifyDataChanged();

    await waitFor(() => {
      const st = mgr.getSnapshot().byKey.get(qKey);
      expect(st?.seq).toBe(2);
      expect(st?.rows[0].title).toBe("完成季度客户汇报材料（终版）");
    });

    // 2. Duplicate / stale seq <= 2 is dropped
    mock.emitRawWidgetEvent({
      canvasId: "board_live",
      elementId: "wgt_1",
      subscriptionId: subId,
      epoch,
      seq: 2,
      dataRev: 2,
      rows: [],
      order: [],
      revoked: false,
    });
    expect(mgr.getSnapshot().byKey.get(qKey)?.rows.length).toBe(openBefore.length);

    // 3. Sequence gap (seq jumps 2 -> 5) triggers automatic Snapshot refetch
    openBefore[1].title = "核对下周产品评审议程（已补充）";
    openBefore[1].ref.revision += 1;
    mock.emitRawWidgetEvent({
      canvasId: "board_live",
      elementId: "wgt_1",
      subscriptionId: subId,
      epoch,
      seq: 5,
      dataRev: 5,
      rows: [],
      order: openBefore.map((w) => w.ref.id),
      revoked: false,
    });
    await waitFor(() => {
      expect(mock.client.snapshot).toHaveBeenCalledWith(subId, epoch);
      expect(mgr.getSnapshot().byKey.get(qKey)?.rows[1].title).toBe(
        "核对下周产品评审议程（已补充）",
      );
    });

    // 4. Revocation immediately clears rows and marks revoked
    mock.revokeSubscription(subId);
    await waitFor(() => {
      const st = mgr.getSnapshot().byKey.get(qKey);
      expect(st?.status).toBe("revoked");
      expect(st?.rows.length).toBe(0);
    });

    // 5. Switching board clears all cached state immediately
    mgr.resetSession("board_other", "epoch_new");
    expect(mgr.getSnapshot().byKey.size).toBe(0);

    mgr.dispose();
  });

  it("prevents early revocation or in-flight Snapshot from resurrecting rows and reports cleanup errors", async () => {
    const ws = makeSeedWorkspace();
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });

    await mock.client.apply({
      opId: "op_rev_b",
      canvasId: "board_rev",
      baseRevision: 0,
      action: "create",
      title: "撤权测试画布",
    });
    const rev = await mock.client.placeWidget({
      opId: "op_rev_w",
      canvasId: "board_rev",
      baseRevision: 1,
      widgetId: "wgt_rev",
      bounds: { x: 40, y: 40, w: 360, h: 320 },
      tree: JSON.stringify(BUILTIN_WIDGET_PRESETS[0].tree),
      restoreRev: 0,
      confirmed: true,
    });
    const epoch = await mock.client.activate("board_rev");

    // Delay Subscribe so a revoked event arrives BEFORE Subscribe resolves
    let resolveSub!: (s: Awaited<ReturnType<typeof mock.client.subscribe>>) => void;
    const origSub = mock.client.subscribe;
    mock.client.subscribe = vi.fn(
      () =>
        new Promise((r) => {
          resolveSub = r;
        }),
    ) as typeof mock.client.subscribe;
    mock.client.unsubscribe = vi
      .fn()
      .mockRejectedValueOnce(new Error("unsubscribe_io_fail"))
      .mockResolvedValue(undefined);

    const diags: Array<{ op: string; detail: string }> = [];
    const mgr = new WidgetLiveManager(mock.client, (d) => diags.push(d));
    mgr.resetSession("board_rev", epoch);
    mgr.syncSubscriptions([
      { widgetId: "wgt_rev", widgetRev: rev, queryId: "openWork" },
    ]);

    const qKey = widgetQueryKey("wgt_rev", rev, "openWork");

    // Early revoked event arrives BEFORE Subscribe resolves
    mock.emitRawWidgetEvent({
      canvasId: "board_rev",
      elementId: "wgt_rev",
      subscriptionId: "sub_early_1",
      epoch,
      seq: 1,
      dataRev: 1,
      rows: [],
      revoked: true,
    });

    // Late Subscribe response arrives with rows -> MUST NOT resurrect live or rows
    resolveSub({
      canvasId: "board_rev",
      elementId: "wgt_rev",
      subscriptionId: "sub_early_1",
      epoch,
      seq: 1,
      dataRev: 1,
      rows: [{ ref: { kind: "work_item", id: "wi_m2b_1", revision: 1 }, title: "旧行", status: "todo" }],
      revoked: false,
    });
    await waitFor(() => {
      expect(mock.client.unsubscribe).toHaveBeenCalledWith("sub_early_1");
      expect(diags.some((d) => d.op === "unsubscribe_after_early_revoke")).toBe(true);
    });
    expect(mgr.getSnapshot().byKey.get(qKey)?.status).toBe("revoked");
    expect(mgr.getSnapshot().byKey.get(qKey)?.rows.length).toBe(0);

    // Case B: Legal rollback to new revision (v4) MUST succeed independently even after old sub revoked
    mock.client.subscribe = origSub;
    const revNew = await mock.client.placeWidget({
      opId: "op_rev_rollback",
      canvasId: "board_rev",
      baseRevision: rev,
      widgetId: "wgt_rev",
      bounds: { x: 40, y: 40, w: 360, h: 320 },
      tree: "",
      restoreRev: rev,
      confirmed: true,
    });
    mgr.syncSubscriptions([
      { widgetId: "wgt_rev", widgetRev: revNew, queryId: "openWork" },
    ]);
    const qKeyNew = widgetQueryKey("wgt_rev", revNew, "openWork");
    await waitFor(() => {
      const st = mgr.getSnapshot().byKey.get(qKeyNew);
      expect(st?.status).toBe("live");
      expect(st?.rows.length).toBeGreaterThanOrEqual(2);
    });
    const activeSubId = mgr.getSnapshot().byKey.get(qKeyNew)!.subscriptionId;

    // Late revocation for the OLD subscriptionId MUST NOT kill the new revision's subscription
    mock.emitRawWidgetEvent({
      canvasId: "board_rev",
      elementId: "wgt_rev",
      subscriptionId: "sub_early_1",
      epoch,
      seq: 2,
      dataRev: 2,
      rows: [],
      revoked: true,
    });
    expect(mgr.getSnapshot().byKey.get(qKeyNew)?.status).toBe("live");

    // Case C: In-flight Snapshot resolves AFTER revocation -> MUST NOT resurrect live or rows
    let resolveSnap!: (s: Awaited<ReturnType<typeof mock.client.snapshot>>) => void;
    mock.client.snapshot = vi.fn(
      () =>
        new Promise((r) => {
          resolveSnap = r;
        }),
    ) as typeof mock.client.snapshot;
    const refreshPromise = mgr.refreshWidget("wgt_rev", revNew);
    mock.revokeSubscription(activeSubId);
    expect(mgr.getSnapshot().byKey.get(qKeyNew)?.status).toBe("revoked");
    resolveSnap({
      canvasId: "board_rev",
      elementId: "wgt_rev",
      subscriptionId: activeSubId,
      epoch,
      seq: 3,
      dataRev: 3,
      rows: [{ ref: { kind: "work_item", id: "wi_m2b_1", revision: 1 }, title: "幽灵行", status: "todo" }],
      revoked: false,
    });
    await refreshPromise;
    expect(mgr.getSnapshot().byKey.get(qKeyNew)?.status).toBe("revoked");
    expect(mgr.getSnapshot().byKey.get(qKeyNew)?.rows.length).toBe(0);

    mgr.dispose();
  });

  it("recovers via automatic Snapshot refetch when seq2 delta arrives before Subscribe seq1 resolves", async () => {
    const ws = makeSeedWorkspace();
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });

    await mock.client.apply({
      opId: "op_race_b",
      canvasId: "board_race",
      baseRevision: 0,
      action: "create",
      title: "首包竞态画布",
    });
    const rev = await mock.client.placeWidget({
      opId: "op_race_w",
      canvasId: "board_race",
      baseRevision: 1,
      widgetId: "wgt_race",
      bounds: { x: 40, y: 40, w: 360, h: 320 },
      tree: JSON.stringify(BUILTIN_WIDGET_PRESETS[0].tree),
      restoreRev: 0,
      confirmed: true,
    });
    const epoch = await mock.client.activate("board_race");

    // Capture real Subscribe result, hold it, mutate data & emit seq2 first, then release seq1
    const origSub = mock.client.subscribe;
    let releaseSub!: () => void;
    let realSnap1!: Awaited<ReturnType<typeof mock.client.subscribe>>;
    mock.client.subscribe = vi.fn(async (q) => {
      realSnap1 = await origSub(q);
      await new Promise<void>((r) => {
        releaseSub = r;
      });
      return realSnap1;
    }) as typeof mock.client.subscribe;

    const mgr = new WidgetLiveManager(mock.client);
    mgr.resetSession("board_race", epoch);
    mgr.syncSubscriptions([
      { widgetId: "wgt_race", widgetRev: rev, queryId: "openWork" },
    ]);

    await waitFor(() => {
      expect(realSnap1).toBeDefined();
    });

    // Mutate source data and deliver seq2 delta BEFORE Subscribe seq1 resolves
    ws.workItems[0].title = "首包竞态新增标题";
    ws.workItems[0].ref.revision += 1;
    mock.notifyDataChanged();

    // Now release Subscribe seq1 -> manager MUST detect pending seq2 > seq1 and refetch Snapshot
    releaseSub();
    const qKey = widgetQueryKey("wgt_race", rev, "openWork");
    await waitFor(() => {
      expect(mock.client.snapshot).toHaveBeenCalledWith(realSnap1.subscriptionId, epoch);
      expect(mgr.getSnapshot().byKey.get(qKey)?.rows[0].title).toBe("首包竞态新增标题");
    });

    mgr.dispose();
  });
});

describe("M2b Go-Parity Mock Geometry, Mask Baking & Duplicate Key Guards", () => {
  it("filters occluded hits, re-encodes mask-baked PNG, and rejects duplicate keys or Apply proposal bypass", async () => {
    const ws = makeSeedWorkspace();
    const firstWi = ws.workItems[0];
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });

    await mock.client.apply({
      opId: "op_geo_b",
      canvasId: "board_geo",
      baseRevision: 0,
      action: "create",
      title: "几何校验画布",
    });
    const asset = await uploadImageBytes(mock.client, TINY_PNG);
    await mock.client.apply({
      opId: "op_geo_el",
      canvasId: "board_geo",
      baseRevision: 1,
      action: "edit",
      put: [
        {
          id: "frame_occ",
          kind: "frame",
          bounds: { x: 100, y: 100, w: 300, h: 200 },
          z: 1,
          label: "被遮挡帧",
          frame: {
            mode: "projection",
            source: { ...firstWi.ref },
            viewport: { x: 0, y: 0, w: 300, h: 200 },
            scroll: 0,
            layoutRev: "v1",
            themeRev: "v2b",
            pixelRatio: 1,
            hits: [
              {
                elementKey: "hit_covered",
                entityRef: { ...firstWi.ref },
                role: "title",
                localBounds: { x: 10, y: 10, w: 100, h: 40 },
                rects: [{ x: 10, y: 10, w: 100, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 300, h: 200 },
                excerpt: firstWi.title,
              },
              {
                elementKey: "hit_visible",
                entityRef: { ...firstWi.ref },
                role: "goal",
                localBounds: { x: 10, y: 120, w: 200, h: 40 },
                rects: [{ x: 10, y: 120, w: 200, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 300, h: 200 },
                excerpt: firstWi.goal,
              },
            ],
          },
        },
        {
          id: "cover_shape",
          kind: "shape",
          stencilId: "rect",
          version: 1,
          bounds: { x: 100, y: 100, w: 140, h: 70 },
          z: 5,
          label: "遮挡块",
        },
        {
          id: "img_masked",
          kind: "image",
          bounds: { x: 500, y: 100, w: 200, h: 200 },
          z: 1,
          hash: asset.hash,
          label: "待遮盖截图",
        },
      ],
    });
    const epoch = await mock.client.activate("board_geo");

    // 1. Occluded hit_covered is excluded; only hit_visible returned
    const framePreview = await mock.client.prepare({
      version: "selection.v1",
      workspace: "local",
      canvasId: "board_geo",
      epoch,
      baseRevision: 2,
      frameId: "frame_occ",
      requestId: "req_occ_1",
      intent: "annotate",
      question: "检查可见条目",
      camera: { x: 0, y: 0, zoom: 1 },
      path: [
        { x: 105, y: 105 },
        { x: 380, y: 105 },
        { x: 380, y: 290 },
        { x: 105, y: 290 },
      ],
      width: 12,
      closed: true,
      masks: [],
    });
    expect(framePreview.candidates?.map((c) => c.elementKey)).toEqual(["hit_visible"]);

    // 2. Duplicate keys rejected in Ask
    await expect(
      mock.client.ask({
        ticketId: framePreview.ticket,
        mode: "text_only",
        keys: ["hit_visible", "hit_visible"],
        confirmed: true,
        questionDigest: framePreview.questionDigest,
        cropDigest: framePreview.cropDigest,
      }),
    ).rejects.toThrow("invalid_canvas_input");

    // 3. Real 1x1 red PNG pixel parity: no mask -> red, full mask -> black, 10% wide mask -> black (outward rounding)
    const red1x1 = encodeSolidPng(1, 1, [255, 0, 0]);
    const redAsset = await uploadImageBytes(mock.client, red1x1);
    await mock.client.apply({
      opId: "op_red_img",
      canvasId: "board_geo",
      baseRevision: 2,
      action: "edit",
      put: [
        {
          id: "img_red_1x1",
          kind: "image",
          bounds: { x: 800, y: 100, w: 100, h: 100 },
          z: 1,
          hash: redAsset.hash,
          label: "红点图",
        },
      ],
    });
    const prepRed = (masks: Array<{ x: number; y: number; w: number; h: number }>, reqId: string) =>
      mock.client.prepare({
        version: "selection.v1",
        workspace: "local",
        canvasId: "board_geo",
        epoch,
        baseRevision: 3,
        frameId: "img_red_1x1",
        requestId: reqId,
        intent: "annotate",
        question: "像素校验",
        camera: { x: 0, y: 0, zoom: 1 },
        path: [
          { x: 805, y: 105 },
          { x: 895, y: 105 },
          { x: 895, y: 195 },
          { x: 805, y: 195 },
        ],
        width: 12,
        closed: true,
        masks,
      });
    const decodeFirstPixel = async (dataUrl: string) => {
      const b64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      const dec = await decodeImageFull(base64ToBytes(b64));
      return [dec.rgba[0], dec.rgba[1], dec.rgba[2], dec.rgba[3]];
    };
    const pNone = await prepRed([], "req_red_none");
    const pFull = await prepRed([{ x: 0, y: 0, w: 1, h: 1 }], "req_red_full");
    const p10 = await prepRed([{ x: 0, y: 0, w: 0.1, h: 1 }], "req_red_10");
    expect(await decodeFirstPixel(pNone.png)).toEqual([255, 0, 0, 255]);
    expect(await decodeFirstPixel(pFull.png)).toEqual([0, 0, 0, 255]);
    expect(await decodeFirstPixel(p10.png)).toEqual([0, 0, 0, 255]);
    expect(p10.cropDigest).toMatch(/^[0-9a-f]{64}$/);

    // 4. Diagnostic sanitization strips unprefixed Go tickets & standalone PNG base64
    const unprefixedGoTicket = "ABCDEFGH23456789ABCDEFGH23";
    const standalonePngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const sanitized = sanitizeDiagnosticError(
      new Error(`failed for ${unprefixedGoTicket} payload ${standalonePngB64}`),
    );
    expect(sanitized).not.toContain(unprefixedGoTicket);
    expect(sanitized).not.toContain(standalonePngB64);
    expect(sanitizeDiagnosticError(new Error("revision_conflict"))).toBe("revision_conflict");

    // 5. Direct Apply with reserved agent_proposal_ ID is rejected
    await expect(
      mock.client.apply({
        opId: "op_bypass",
        canvasId: "board_geo",
        baseRevision: 3,
        action: "edit",
        put: [
          {
            id: "agent_proposal_forged",
            kind: "note",
            bounds: { x: 10, y: 10, w: 100, h: 60 },
            z: 2,
            label: "伪造便签",
          },
        ],
      }),
    ).rejects.toThrow("invalid_canvas_input");
  });
});

describe("M2b CanvasView End-to-End Flows", () => {
  it("supports internal selection -> ambiguous candidates -> temporary agent layer -> 1-step Undo Accept", async () => {
    const ws = makeSeedWorkspace();
    const firstWi = ws.workItems[0];
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });

    await mock.client.apply({
      opId: "op_b1",
      canvasId: "board_1",
      baseRevision: 0,
      action: "create",
      title: "协作画布",
    });
    await mock.client.apply({
      opId: "op_f1",
      canvasId: "board_1",
      baseRevision: 1,
      action: "edit",
      put: [
        {
          id: "frame_wi",
          kind: "frame",
          bounds: { x: 100, y: 80, w: 360, h: 240 },
          z: 1,
          label: "工作事项：季度汇报",
          frame: {
            mode: "projection",
            source: { ...firstWi.ref },
            viewport: { x: 0, y: 0, w: 360, h: 240 },
            scroll: 0,
            layoutRev: "v1",
            themeRev: "v2b",
            pixelRatio: 1,
            hits: [
              {
                elementKey: "hit_title",
                entityRef: { ...firstWi.ref },
                role: "title",
                localBounds: { x: 16, y: 16, w: 320, h: 40 },
                rects: [{ x: 16, y: 16, w: 320, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 360, h: 240 },
                excerpt: firstWi.title,
              },
              {
                elementKey: "hit_goal",
                entityRef: { ...firstWi.ref },
                role: "goal",
                localBounds: { x: 16, y: 72, w: 320, h: 48 },
                rects: [{ x: 16, y: 72, w: 320, h: 48 }],
                z: 1,
                clip: { x: 0, y: 0, w: 360, h: 240 },
                excerpt: firstWi.goal,
              },
            ],
          },
        },
      ],
    });

    const user = userEvent.setup();
    render(
      <CanvasView
        canvasClient={mock.client}
        workspaceClient={ws.client}
        params={new URLSearchParams("id=board_1")}
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("工作事项：季度汇报")).toBeInTheDocument();
    });

    await user.click(screen.getByText("工作事项：季度汇报"));
    const askBtn = await screen.findByRole("button", { name: /向 Agent 提问/ });
    await user.click(askBtn);

    await waitFor(() => {
      expect(
        screen.getByText("圈选范围包含多处内容，请勾选要提问的对象"),
      ).toBeInTheDocument();
    });
    const sendBtn = screen.getByRole("button", { name: "发送提问" });
    expect(sendBtn).toBeDisabled();

    const checkboxes = screen.getAllByRole("checkbox");
    await user.click(checkboxes[0]);
    await user.type(screen.getByLabelText("向 Agent 提问"), "标出交付风险");
    expect(sendBtn).not.toBeDisabled();

    await user.click(sendBtn);

    await waitFor(() => {
      expect(
        screen.getByText(/Agent 新增 3 处临时标注（未写入撤销历史）/),
      ).toBeInTheDocument();
    });
    expect(mock.boards.get("board_1")!.revision).toBe(2);

    await user.click(screen.getByRole("button", { name: "接受为持久注释" }));
    await waitFor(() => {
      expect(mock.client.accept).toHaveBeenCalledTimes(1);
      expect(mock.boards.get("board_1")!.revision).toBe(3);
    });
  });

  it("enforces explicit external crop confirmation modal and non-vision Chinese fallback", async () => {
    const ws = makeSeedWorkspace();
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      agent: {
        state: "ready",
        model: "deepseek-chat",
        provider: "custom",
        baseUrl: "https://api.example.com/v1",
        vision: false,
      },
    });

    await mock.client.apply({
      opId: "op_b2",
      canvasId: "board_img",
      baseRevision: 0,
      action: "create",
      title: "截图画布",
    });
    const asset = await uploadImageBytes(mock.client, TINY_PNG);
    await mock.client.apply({
      opId: "op_img1",
      canvasId: "board_img",
      baseRevision: 1,
      action: "edit",
      put: [
        {
          id: "img_1",
          kind: "image",
          bounds: { x: 120, y: 100, w: 300, h: 200 },
          z: 1,
          hash: asset.hash,
          label: "设计截图",
        },
      ],
    });

    const user = userEvent.setup();
    render(
      <CanvasView
        canvasClient={mock.client}
        workspaceClient={ws.client}
        params={new URLSearchParams("id=board_img")}
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(mock.client.activate).toHaveBeenCalledWith("board_img");
    });

    await user.click(screen.getByRole("button", { name: "圈选提问 (Q)" }));
    const stage = screen.getByLabelText("无边画布工作区");
    fireEvent.pointerDown(stage, { button: 0, clientX: 160, clientY: 140, pointerId: 1 });
    fireEvent.pointerMove(stage, { clientX: 280, clientY: 140, pointerId: 1 });
    fireEvent.pointerMove(stage, { clientX: 280, clientY: 220, pointerId: 1 });
    fireEvent.pointerUp(stage, { clientX: 165, clientY: 145, pointerId: 1 });

    const previewSendBtn = await screen.findByRole("button", {
      name: "预览并确认外发",
    });
    await user.type(screen.getByLabelText("向 Agent 提问"), "检查这个界面布局");
    await user.click(previewSendBtn);

    await waitFor(() => {
      expect(screen.getByText("当前模型不支持看图")).toBeInTheDocument();
      expect(
        screen.getByText("当前模型看不到截图，请补一句说明或切换视觉模型。"),
      ).toBeInTheDocument();
      // Displays baseUrl explicitly
      expect(screen.getByText(/https:\/\/api\.example\.com\/v1/)).toBeInTheDocument();
    });
    // Non-vision modal allows adding supplement without mutating frozen question or re-Preparing
    const prepareMock = vi.mocked(mock.client.prepare);
    const askMock = vi.mocked(mock.client.ask);
    const prepareCallsBeforeConfirm = prepareMock.mock.calls.length;
    const fallbackBox = screen.getByLabelText("补充文字说明");
    await user.type(fallbackBox, "重点看顶部间距");
    expect(fallbackBox).toHaveValue("重点看顶部间距");
    expect(mock.client.ask).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "仅发送文字提问" }));
    await waitFor(() => {
      expect(mock.client.ask).toHaveBeenCalledTimes(1);
    });
    // Must NOT re-call Prepare on confirm and must send bound text_only + supplement
    expect(prepareMock.mock.calls.length).toBe(prepareCallsBeforeConfirm);
    const askArg = askMock.mock.calls[0][0];
    expect(askArg.mode).toBe("text_only");
    expect(askArg.supplement).toBe("重点看顶部间距");
    expect(askArg.confirmed).toBe(true);
    expect(askArg.questionDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(askArg.cropDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("supports cross-frame ambiguous candidate selection, single-proposal removal, and 1-step atomic Accept", async () => {
    const ws = makeSeedWorkspace();
    const wi1 = ws.workItems[0];
    const wi2 = ws.workItems[1];
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });

    await mock.client.apply({
      opId: "op_cf_b",
      canvasId: "board_cf",
      baseRevision: 0,
      action: "create",
      title: "跨帧画布",
    });
    await mock.client.apply({
      opId: "op_cf_el",
      canvasId: "board_cf",
      baseRevision: 1,
      action: "edit",
      put: [
        {
          id: "frame_a",
          kind: "frame",
          bounds: { x: 80, y: 80, w: 260, h: 180 },
          z: 1,
          label: "帧A（多义）",
          frame: {
            mode: "projection",
            source: { ...wi1.ref },
            viewport: { x: 0, y: 0, w: 260, h: 180 },
            scroll: 0,
            layoutRev: "v1",
            themeRev: "v2b",
            pixelRatio: 1,
            hits: [
              {
                elementKey: "fa_title",
                entityRef: { ...wi1.ref },
                role: "title",
                localBounds: { x: 10, y: 10, w: 220, h: 40 },
                rects: [{ x: 10, y: 10, w: 220, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 260, h: 180 },
                excerpt: wi1.title,
              },
              {
                elementKey: "fa_goal",
                entityRef: { ...wi1.ref },
                role: "goal",
                localBounds: { x: 10, y: 70, w: 220, h: 40 },
                rects: [{ x: 10, y: 70, w: 220, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 260, h: 180 },
                excerpt: wi1.goal,
              },
            ],
          },
        },
        {
          id: "frame_b",
          kind: "frame",
          bounds: { x: 380, y: 80, w: 260, h: 180 },
          z: 1,
          label: "帧B（单义）",
          frame: {
            mode: "projection",
            source: { ...wi2.ref },
            viewport: { x: 0, y: 0, w: 260, h: 180 },
            scroll: 0,
            layoutRev: "v1",
            themeRev: "v2b",
            pixelRatio: 1,
            hits: [
              {
                elementKey: "fb_title",
                entityRef: { ...wi2.ref },
                role: "title",
                localBounds: { x: 10, y: 10, w: 220, h: 40 },
                rects: [{ x: 10, y: 10, w: 220, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 260, h: 180 },
                excerpt: wi2.title,
              },
            ],
          },
        },
      ],
    });

    const user = userEvent.setup();
    render(
      <CanvasView
        canvasClient={mock.client}
        workspaceClient={ws.client}
        params={new URLSearchParams("id=board_cf")}
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(mock.client.activate).toHaveBeenCalledWith("board_cf");
    });

    // Draw cross-frame lasso covering both frame_a and frame_b
    await user.click(screen.getByRole("button", { name: "圈选提问 (Q)" }));
    const stage = screen.getByLabelText("无边画布工作区");
    fireEvent.pointerDown(stage, { button: 0, clientX: 85, clientY: 85, pointerId: 2 });
    fireEvent.pointerMove(stage, { clientX: 620, clientY: 85, pointerId: 2 });
    fireEvent.pointerMove(stage, { clientX: 620, clientY: 250, pointerId: 2 });
    fireEvent.pointerMove(stage, { clientX: 85, clientY: 250, pointerId: 2 });
    fireEvent.pointerMove(stage, { clientX: 88, clientY: 88, pointerId: 2 });
    fireEvent.pointerUp(stage, { clientX: 88, clientY: 88, pointerId: 2 });

    // Cross-frame composer exposes checkboxes for ambiguous frame_a
    await waitFor(() => {
      expect(screen.getByText("已选中 2 处跨帧内容")).toBeInTheDocument();
    });
    const cbs = screen.getAllByRole("checkbox");
    expect(cbs.length).toBe(2);
    await user.click(cbs[0]);
    await user.type(screen.getByLabelText("向 Agent 提问"), "对比两帧交付范围");
    await user.click(screen.getByRole("button", { name: "发送提问" }));

    // 6 temporary proposals appear (3 per frame)
    await waitFor(() => {
      expect(
        screen.getByText(/Agent 新增 6 处临时标注（未写入撤销历史）/),
      ).toBeInTheDocument();
    });

    // Remove 1 temporary note -> 5 remain
    const removeNoteBtns = screen.getAllByRole("button", { name: "移出此条建议" });
    await user.click(removeNoteBtns[0]);
    await waitFor(() => {
      expect(
        screen.getByText(/Agent 新增 5 处临时标注（未写入撤销历史）/),
      ).toBeInTheDocument();
    });

    // Atomic single Accept call with only 5 retained proposal IDs -> single Undo revision bump (2 -> 3)
    await user.click(screen.getByRole("button", { name: "接受为持久注释" }));
    await waitFor(() => {
      expect(mock.client.accept).toHaveBeenCalledTimes(1);
      expect(mock.boards.get("board_cf")!.revision).toBe(3);
    });
    const acceptMock = vi.mocked(mock.client.accept);
    const acceptPayload = acceptMock.mock.calls[0][0];
    const totalKept = (acceptPayload.items ?? []).reduce(
      (sum: number, it) => sum + (it.keepProposalIds?.length ?? 0),
      0,
    );
    expect(totalKept).toBe(5);
  });

  it("places Tier 1 widget from sample preview -> live sync -> detached proposeAction cancel & confirm -> revision history rollback", async () => {
    const ws = makeSeedWorkspace();
    const openWork = ws.workItems.filter(
      (w) => w.status !== "done" && w.status !== "cancelled",
    );
    const firstOpen = openWork[0];
    const secondOpen = openWork[1];

    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });

    await mock.client.apply({
      opId: "op_b3",
      canvasId: "board_w",
      baseRevision: 0,
      action: "create",
      title: "控件画布",
    });

    const user = userEvent.setup();
    render(
      <CanvasView
        canvasClient={mock.client}
        workspaceClient={ws.client}
        params={new URLSearchParams("id=board_w")}
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(mock.client.activate).toHaveBeenCalledWith("board_w");
    });

    await user.click(screen.getByRole("button", { name: "添加联动控件 (W)" }));
    await user.click(
      screen.getByRole("button", { name: /未完成工作事项（内置实时预设）/ }),
    );

    expect(
      screen.getByText("当前展示样例数据，确认放置后将接入本地真实工作数据"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "确认放置并连接数据" }));

    await waitFor(() => {
      expect(screen.getByText(firstOpen.title)).toBeInTheDocument();
      expect(screen.getByText(secondOpen.title)).toBeInTheDocument();
    });

    // Detached ActionConfirmModal: cancel -> zero write
    await user.click(screen.getAllByRole("button", { name: "标记完成" })[0]);
    await waitFor(() => {
      expect(screen.getByText("将工作事项标记为已完成？")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(screen.queryByText("将工作事项标记为已完成？")).not.toBeInTheDocument();
    });
    expect(firstOpen.status).not.toBe("done");

    // Trigger again and confirm -> workItem marked done & widget auto-refreshes
    await user.click(screen.getAllByRole("button", { name: "标记完成" })[0]);
    await waitFor(() => {
      expect(screen.getByText("将工作事项标记为已完成？")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "确认标记完成" }));

    await waitFor(() => {
      expect(firstOpen.status).toBe("done");
      expect(screen.queryByText(firstOpen.title)).not.toBeInTheDocument();
      expect(screen.getByText(secondOpen.title)).toBeInTheDocument();
    });

    // Open revision history modal
    await user.click(screen.getByRole("button", { name: "历史版本与回滚" }));
    await waitFor(() => {
      expect(screen.getByText("控件修订历史与回滚")).toBeInTheDocument();
      expect(screen.getByText("当前使用")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "取消" }));
  });

  it("closes open ActionConfirmModal on revocation and drops late Ask results after cancel", async () => {
    const ws = makeSeedWorkspace();
    const firstWi = ws.workItems[0];
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });

    await mock.client.apply({
      opId: "op_guard_b",
      canvasId: "board_guard",
      baseRevision: 0,
      action: "create",
      title: "防护画布",
    });
    await mock.client.placeWidget({
      opId: "op_guard_w",
      canvasId: "board_guard",
      baseRevision: 1,
      widgetId: "wgt_guard",
      bounds: { x: 40, y: 40, w: 360, h: 320 },
      tree: JSON.stringify(BUILTIN_WIDGET_PRESETS[0].tree),
      restoreRev: 0,
      confirmed: true,
    });
    await mock.client.apply({
      opId: "op_guard_f",
      canvasId: "board_guard",
      baseRevision: 2,
      action: "edit",
      put: [
        {
          id: "frame_guard",
          kind: "frame",
          bounds: { x: 440, y: 40, w: 320, h: 200 },
          z: 1,
          label: "取消测试帧",
          frame: {
            mode: "projection",
            source: { ...firstWi.ref },
            viewport: { x: 0, y: 0, w: 320, h: 200 },
            scroll: 0,
            layoutRev: "v1",
            themeRev: "v2b",
            pixelRatio: 1,
            hits: [
              {
                elementKey: "hg_title",
                entityRef: { ...firstWi.ref },
                role: "title",
                localBounds: { x: 10, y: 10, w: 280, h: 40 },
                rects: [{ x: 10, y: 10, w: 280, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 320, h: 200 },
                excerpt: firstWi.title,
              },
            ],
          },
        },
      ],
    });

    // Track subscribed ID so we can revoke it while ActionConfirmModal is open
    const origSub = mock.client.subscribe;
    let capturedSubId = "";
    mock.client.subscribe = vi.fn(async (q) => {
      const snap = await origSub(q);
      capturedSubId = snap.subscriptionId;
      return snap;
    }) as typeof mock.client.subscribe;

    // Delay Ask so user can click "取消圈选" before Ask resolves
    const origAsk = mock.client.ask;
    let releaseAsk!: () => void;
    mock.client.ask = vi.fn(async (req) => {
      const ans = await origAsk(req);
      await new Promise<void>((r) => {
        releaseAsk = r;
      });
      return ans;
    }) as typeof mock.client.ask;

    const user = userEvent.setup();
    render(
      <CanvasView
        canvasClient={mock.client}
        workspaceClient={ws.client}
        params={new URLSearchParams("id=board_guard")}
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(firstWi.title)).toBeInTheDocument();
      expect(capturedSubId).not.toBe("");
    });

    // 1. Open ActionConfirmModal, then revoke widget subscription -> modal closes immediately
    await user.click(screen.getAllByRole("button", { name: "标记完成" })[0]);
    await waitFor(() => {
      expect(screen.getByText("将工作事项标记为已完成？")).toBeInTheDocument();
    });
    act(() => {
      mock.revokeSubscription(capturedSubId);
    });
    await waitFor(() => {
      expect(screen.queryByText("将工作事项标记为已完成？")).not.toBeInTheDocument();
    });
    expect(firstWi.status).not.toBe("done");

    // 2. QA cancel delayed Ask: trigger Ask, click "取消圈选", then release Ask -> review bar MUST NOT appear
    await user.click(screen.getByText("取消测试帧"));
    await user.click(await screen.findByRole("button", { name: /向 Agent 提问/ }));
    await user.type(await screen.findByLabelText("向 Agent 提问"), "延迟取消测试");
    await user.click(screen.getByRole("button", { name: "发送提问" }));

    await waitFor(() => {
      expect(releaseAsk).toBeDefined();
    });
    await user.click(screen.getByRole("button", { name: "取消圈选" }));
    expect(mock.client.discard).toHaveBeenCalled();

    // Release delayed Ask -> must NOT mount temporary annotations or "接受为持久注释"
    releaseAsk();
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.queryByRole("button", { name: "接受为持久注释" })).not.toBeInTheDocument();
  });

  it("renders persisted Tier 1 widget offline with p95 <= 1000ms", async () => {
    const ws = makeSeedWorkspace();
    const firstOpen = ws.workItems.find(
      (w) => w.status !== "done" && w.status !== "cancelled",
    )!;
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
      agent: { state: "needs_runtime" },
    });

    await mock.client.apply({
      opId: "op_perf_b",
      canvasId: "board_perf",
      baseRevision: 0,
      action: "create",
      title: "性能画布",
    });
    await mock.client.placeWidget({
      opId: "op_perf_w",
      canvasId: "board_perf",
      baseRevision: 1,
      widgetId: "wgt_perf",
      bounds: { x: 80, y: 80, w: 360, h: 320 },
      tree: JSON.stringify(BUILTIN_WIDGET_PRESETS[0].tree),
      restoreRev: 0,
      confirmed: true,
    });

    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      const { unmount } = render(
        <CanvasView
          canvasClient={mock.client}
          workspaceClient={ws.client}
          params={new URLSearchParams("id=board_perf")}
          onNavigate={vi.fn()}
          onToast={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(screen.getByText(firstOpen.title)).toBeInTheDocument();
      });
      samples.push(performance.now() - t0);
      act(() => {
        unmount();
      });
    }

    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length * 0.5)];
    const p95 = samples[Math.floor(samples.length * 0.95)];
    console.info(
      `[M2b perf] Tier 1 persisted widget render n=${samples.length}: p50=${p50.toFixed(1)}ms, p95=${p95.toFixed(1)}ms`,
    );
    expect(p95).toBeLessThanOrEqual(1000);
  });
});
