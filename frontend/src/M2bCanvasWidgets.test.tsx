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
      providerId: "",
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
      providerId: "",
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
    await user.click(screen.getByRole("button",{name:"确认发送选区与问题"}));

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
    await user.click(screen.getByRole("button",{name:"确认发送选区与问题"}));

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

    const preview = screen.getByRole("dialog", { name: "控件放置预览" });
    expect(preview).toContainElement(document.activeElement as HTMLElement);
    expect(document.querySelectorAll(".cd-layer-veil:not([hidden])")).toHaveLength(1);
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
    await user.click(screen.getByRole("button",{name:"确认发送选区与问题"}));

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

  it("cancels pending Prepare in both selection and widget flows with zero late Ask calls", async () => {
    const ws = makeSeedWorkspace();
    const firstWi = ws.workItems[0];
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
      agent: { state: "ready", vision: true },
    });

    await mock.client.apply({
      opId: "op_cancel_prep_b",
      canvasId: "board_cancel_prep",
      baseRevision: 0,
      action: "create",
      title: "挂起取消回归画布",
    });
    await mock.client.apply({
      opId: "op_cancel_prep_f",
      canvasId: "board_cancel_prep",
      baseRevision: 1,
      action: "edit",
      put: [
        {
          id: "fr_cancel_prep",
          kind: "frame",
          bounds: { x: 80, y: 80, w: 320, h: 200 },
          z: 1,
          label: "挂起测试帧",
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
                elementKey: "cp_title",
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

    const origPrepare = mock.client.prepare;
    const origAsk = mock.client.ask;
    const origDiscard = mock.client.discard;
    let askCount = 0;
    const discardedTickets: string[] = [];

    mock.client.ask = vi.fn(async (req) => {
      askCount += 1;
      return origAsk(req);
    }) as typeof mock.client.ask;

    mock.client.discard = vi.fn(async (ticketId: string) => {
      discardedTickets.push(ticketId);
      return origDiscard(ticketId);
    }) as typeof mock.client.discard;

    let holdNextSelectionSubmitPrepare = false;
    let releaseSelectionPrepare: (() => void) | null = null;
    let lateSelectionTicket = "";

    let holdNextWidgetPrepare = false;
    let releaseWidgetPrepare: (() => void) | null = null;
    let lateWidgetTicket = "";

    mock.client.prepare = vi.fn(async (req) => {
      const res = await origPrepare(req);
      if (req.intent === "annotate" && holdNextSelectionSubmitPrepare) {
        holdNextSelectionSubmitPrepare = false;
        lateSelectionTicket = res.ticket;
        await new Promise<void>((r) => {
          releaseSelectionPrepare = r;
        });
      } else if (req.intent === "widget" && holdNextWidgetPrepare) {
        holdNextWidgetPrepare = false;
        lateWidgetTicket = res.ticket;
        await new Promise<void>((r) => {
          releaseWidgetPrepare = r;
        });
      }
      return res;
    }) as typeof mock.client.prepare;

    const user = userEvent.setup();
    render(
      <CanvasView
        canvasClient={mock.client}
        workspaceClient={ws.client}
        params={new URLSearchParams("id=board_cancel_prep")}
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // 1. Selection flow: open composer, hold submit Prepare pending, click 取消圈选, then release Prepare
    await user.click(await screen.findByText("挂起测试帧"));
    await user.click(await screen.findByRole("button", { name: /向 Agent 提问/ }));
    await user.type(await screen.findByLabelText("向 Agent 提问"), "挂起期取消选区");

    holdNextSelectionSubmitPrepare = true;
    const askBeforeSelection = askCount;
    await user.click(screen.getByRole("button", { name: "发送提问" }));
    await user.click(screen.getByRole("button",{name:"确认发送选区与问题"}));
    await waitFor(() => {
      expect(releaseSelectionPrepare).not.toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "取消圈选" }));
    releaseSelectionPrepare!();
    await waitFor(() => {
      expect(discardedTickets).toContain(lateSelectionTicket);
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(askCount - askBeforeSelection).toBe(0);
    expect(screen.queryByRole("button", { name: "接受为持久注释" })).not.toBeInTheDocument();

    // 2. Widget generation flow: open W popover, hold widget Prepare pending, click 停止生成, then release Prepare
    await user.click(screen.getByRole("button", { name: "添加联动控件 (W)" }));
    await user.type(
      await screen.findByLabelText("描述要生成的实时联动控件"),
      "挂起期停止生成控件",
    );

    holdNextWidgetPrepare = true;
    const askBeforeWidget = askCount;
    await user.click(screen.getByRole("button", { name: "生成预览" }));
    expect(askCount).toBe(askBeforeWidget);
    await user.click(screen.getByRole("button", { name: "确认发送控件描述" }));
    await waitFor(() => {
      expect(releaseWidgetPrepare).not.toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "停止生成" }));
    releaseWidgetPrepare!();
    await waitFor(() => {
      expect(discardedTickets).toContain(lateWidgetTicket);
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(askCount - askBeforeWidget).toBe(0);
    expect(screen.queryByRole("button", { name: "确认放置" })).not.toBeInTheDocument();
  });

  it("watermark refetch loop catches nested seq3 delta during Snapshot seq2 and stays clear after revoke", async () => {
    const ws = makeSeedWorkspace();
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });
    await mock.client.apply({
      opId: "op_nested_b",
      canvasId: "board_nested_seq",
      baseRevision: 0,
      action: "create",
      title: "嵌套重取画布",
    });
    const rev = await mock.client.placeWidget({
      opId: "op_nested_w",
      canvasId: "board_nested_seq",
      baseRevision: 1,
      widgetId: "wgt_nested",
      bounds: { x: 40, y: 40, w: 360, h: 320 },
      tree: JSON.stringify(BUILTIN_WIDGET_PRESETS[0].tree),
      restoreRev: 0,
      confirmed: true,
    });
    const epoch = await mock.client.activate("board_nested_seq");

    const origSubscribe = mock.client.subscribe;
    const origSnapshot = mock.client.snapshot;

    let releaseSub1!: () => void;
    let capturedSubId = "";
    mock.client.subscribe = vi.fn(async (q) => {
      const snap = await origSubscribe(q);
      capturedSubId = snap.subscriptionId;
      await new Promise<void>((r) => {
        releaseSub1 = r;
      });
      return snap;
    }) as typeof mock.client.subscribe;

    let snapshotCount = 0;
    let releaseSnap2!: () => void;
    mock.client.snapshot = vi.fn(async (subId: string, ep: string) => {
      snapshotCount += 1;
      const callIdx = snapshotCount;
      const snap = await origSnapshot(subId, ep);
      if (callIdx === 1) {
        // Return seq2 snapshot before 工作三 exists, held pending so seq3 can arrive in-flight
        const frozenSnap = {
          ...snap,
          seq: 2,
          rows: [...(snap.rows ?? [])],
        };
        await new Promise<void>((r) => {
          releaseSnap2 = r;
        });
        return frozenSnap;
      }
      return {
        ...snap,
        seq: 3,
      };
    }) as typeof mock.client.snapshot;

    const mgr = new WidgetLiveManager(mock.client);
    const key = widgetQueryKey("wgt_nested", rev, "openWork");
    mgr.resetSession("board_nested_seq", epoch);
    mgr.syncSubscriptions([
      { widgetId: "wgt_nested", widgetRev: rev, queryId: "openWork" },
    ]);

    await waitFor(() => {
      expect(capturedSubId).not.toBe("");
      expect(releaseSub1).toBeDefined();
    });

    // Step 1: seq2 arrives while Subscribe seq1 is still in flight
    mock.emitRawWidgetEvent({
      canvasId: "board_nested_seq",
      elementId: "wgt_nested",
      subscriptionId: capturedSubId,
      epoch,
      seq: 2,
      dataRev: 2,
      rows: [],
      order: [],
      revoked: false,
    });

    // Step 2: release Subscribe seq1 -> triggers Snapshot #1 (seq2, held pending)
    releaseSub1();
    await waitFor(() => {
      expect(snapshotCount).toBe(1);
      expect(releaseSnap2).toBeDefined();
    });

    // Step 3: while Snapshot #1 (seq2) is in flight, add 工作三 and emit seq3
    ws.workItems.push({
      ref: { kind: "work_item", id: "wi_nested_3", revision: 1 },
      title: "工作三",
      goal: "验证嵌套增量不丢失",
      acceptance: "自动追发 Snapshot seq3",
      status: "todo",
      priority: "high",
      ownerId: "ent_1",
      blockedBy: [],
      blocks: [],
      createdAt: "2026-12-12T05:00:00Z",
      updatedAt: "2026-12-12T05:00:00Z",
      externalPhase: "",
      providerId: "",
    });
    mock.emitRawWidgetEvent({
      canvasId: "board_nested_seq",
      elementId: "wgt_nested",
      subscriptionId: capturedSubId,
      epoch,
      seq: 3,
      dataRev: 3,
      rows: [],
      order: [],
      revoked: false,
    });

    // Step 4: release Snapshot #1 -> manager must serially fire Snapshot #2 (seq3) and surface 工作三
    releaseSnap2();
    await waitFor(() => {
      expect(snapshotCount).toBe(2);
      const st = mgr.getSnapshot().byKey.get(key);
      expect(st?.status).toBe("live");
      expect(st?.rows.some((r) => r.title === "工作三")).toBe(true);
    });

    // Step 5: subsequent revocation clears rows and late delta cannot resurrect
    mock.revokeSubscription(capturedSubId);
    await waitFor(() => {
      const st = mgr.getSnapshot().byKey.get(key);
      expect(st?.status).toBe("revoked");
      expect(st?.rows).toEqual([]);
    });
    mock.emitRawWidgetEvent({
      canvasId: "board_nested_seq",
      elementId: "wgt_nested",
      subscriptionId: capturedSubId,
      epoch,
      seq: 4,
      dataRev: 4,
      rows: [],
      order: [],
      revoked: false,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(mgr.getSnapshot().byKey.get(key)?.status).toBe("revoked");
    expect(mgr.getSnapshot().byKey.get(key)?.rows).toEqual([]);
    mgr.dispose();
  });

  it("decodes 16-bit RGBA and Adam7 interlaced red PNGs with exact pixel parity under none, 10%, and full masks", async () => {
    // Minimal spec-compliant PNG builder using zlib stored blocks + CRC32 + Adler32
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
    const crc32 = (bytes: Uint8Array): number => {
      let c = 0xffffffff;
      for (let i = 0; i < bytes.length; i += 1) {
        c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const adler32 = (bytes: Uint8Array): number => {
      let s1 = 1;
      let s2 = 0;
      for (let i = 0; i < bytes.length; i += 1) {
        s1 = (s1 + bytes[i]) % 65521;
        s2 = (s2 + s1) % 65521;
      }
      return ((s2 << 16) | s1) >>> 0;
    };
    const zlibStore = (raw: Uint8Array): Uint8Array => {
      const blocks: Uint8Array[] = [];
      blocks.push(new Uint8Array([0x78, 0x01]));
      let offset = 0;
      while (offset < raw.length || offset === 0) {
        const len = Math.min(65535, raw.length - offset);
        const isFinal = offset + len >= raw.length ? 1 : 0;
        const header = new Uint8Array(5);
        header[0] = isFinal;
        header[1] = len & 0xff;
        header[2] = (len >>> 8) & 0xff;
        const nlen = ~len & 0xffff;
        header[3] = nlen & 0xff;
        header[4] = (nlen >>> 8) & 0xff;
        blocks.push(header);
        blocks.push(raw.subarray(offset, offset + len));
        offset += len;
        if (raw.length === 0) break;
      }
      const adler = adler32(raw);
      const trailer = new Uint8Array([
        (adler >>> 24) & 0xff,
        (adler >>> 16) & 0xff,
        (adler >>> 8) & 0xff,
        adler & 0xff,
      ]);
      blocks.push(trailer);
      const total = blocks.reduce((acc, b) => acc + b.length, 0);
      const out = new Uint8Array(total);
      let pos = 0;
      for (const b of blocks) {
        out.set(b, pos);
        pos += b.length;
      }
      return out;
    };
    const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      const crc = crc32(out.subarray(4, 8 + data.length));
      dv.setUint32(8 + data.length, crc, false);
      return out;
    };
    const buildPng = (
      w: number,
      h: number,
      bitDepth: number,
      colorType: number,
      interlace: number,
      rawScanlines: Uint8Array,
    ): Uint8Array => {
      const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const ihdrData = new Uint8Array(13);
      const dv = new DataView(ihdrData.buffer);
      dv.setUint32(0, w, false);
      dv.setUint32(4, h, false);
      ihdrData[8] = bitDepth;
      ihdrData[9] = colorType;
      ihdrData[10] = 0;
      ihdrData[11] = 0;
      ihdrData[12] = interlace;
      const ihdr = makeChunk("IHDR", ihdrData);
      const idat = makeChunk("IDAT", zlibStore(rawScanlines));
      const iend = makeChunk("IEND", new Uint8Array(0));
      const out = new Uint8Array(sig.length + ihdr.length + idat.length + iend.length);
      out.set(sig, 0);
      out.set(ihdr, sig.length);
      out.set(idat, sig.length + ihdr.length);
      out.set(iend, sig.length + ihdr.length + idat.length);
      return out;
    };

    const encode16BitRgbaRedPng = (w: number, h: number): Uint8Array => {
      const stride = 1 + w * 8;
      const raw = new Uint8Array(h * stride);
      for (let y = 0; y < h; y += 1) {
        const rowOff = y * stride;
        raw[rowOff] = 0; // filter None
        for (let x = 0; x < w; x += 1) {
          const p = rowOff + 1 + x * 8;
          // 16-bit big-endian RGBA: R=65535, G=0, B=0, A=65535
          raw[p] = 0xff;
          raw[p + 1] = 0xff;
          raw[p + 2] = 0x00;
          raw[p + 3] = 0x00;
          raw[p + 4] = 0x00;
          raw[p + 5] = 0x00;
          raw[p + 6] = 0xff;
          raw[p + 7] = 0xff;
        }
      }
      return buildPng(w, h, 16, 6, 0, raw);
    };

    const encodeAdam7RgbaRedPng = (w: number, h: number): Uint8Array => {
      const passes = [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ];
      const chunks: Uint8Array[] = [];
      for (const [x0, y0, xStep, yStep] of passes) {
        if (x0 >= w || y0 >= h) continue;
        const pw = Math.ceil((w - x0) / xStep);
        const ph = Math.ceil((h - y0) / yStep);
        const stride = 1 + pw * 4;
        const passRaw = new Uint8Array(ph * stride);
        for (let py = 0; py < ph; py += 1) {
          const rowOff = py * stride;
          passRaw[rowOff] = 0;
          for (let px = 0; px < pw; px += 1) {
            const p = rowOff + 1 + px * 4;
            passRaw[p] = 255;
            passRaw[p + 1] = 0;
            passRaw[p + 2] = 0;
            passRaw[p + 3] = 255;
          }
        }
        chunks.push(passRaw);
      }
      const total = chunks.reduce((acc, c) => acc + c.length, 0);
      const raw = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        raw.set(c, pos);
        pos += c.length;
      }
      return buildPng(w, h, 8, 6, 1, raw);
    };

    const ws = makeSeedWorkspace();
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
    });
    await mock.client.apply({
      opId: "op_png_b",
      canvasId: "board_png_parity",
      baseRevision: 0,
      action: "create",
      title: "PNG 完整解码画布",
    });
    const epoch = await mock.client.activate("board_png_parity");

    const cases = [
      { id: "img_16bit_1x1", w: 1, h: 1, bytes: encode16BitRgbaRedPng(1, 1) },
      { id: "img_16bit_10x2", w: 10, h: 2, bytes: encode16BitRgbaRedPng(10, 2) },
      { id: "img_adam7_1x1", w: 1, h: 1, bytes: encodeAdam7RgbaRedPng(1, 1) },
      { id: "img_adam7_10x2", w: 10, h: 2, bytes: encodeAdam7RgbaRedPng(10, 2) },
    ];

    let rev = 1;
    const decodePixel = async (dataUrl: string, x: number, y: number) => {
      const b64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      const dec = await decodeImageFull(base64ToBytes(b64));
      const idx = (y * dec.w + x) * 4;
      return [dec.rgba[idx], dec.rgba[idx + 1], dec.rgba[idx + 2], dec.rgba[idx + 3]];
    };

    for (const c of cases) {
      const asset = await uploadImageBytes(mock.client, c.bytes);
      await mock.client.apply({
        opId: `op_${c.id}`,
        canvasId: "board_png_parity",
        baseRevision: rev,
        action: "edit",
        put: [
          {
            id: c.id,
            kind: "image",
            bounds: { x: 100, y: 100, w: 100, h: 100 },
            z: 1,
            hash: asset.hash,
            label: c.id,
          },
        ],
      });
      rev += 1;

      const prep = (masks: Array<{ x: number; y: number; w: number; h: number }>, suffix: string) =>
        mock.client.prepare({
          version: "selection.v1",
          workspace: "local",
          canvasId: "board_png_parity",
          epoch,
          baseRevision: rev,
          frameId: c.id,
          requestId: `req_${c.id}_${suffix}`,
          intent: "annotate",
          question: "像素解码校验",
          camera: { x: 0, y: 0, zoom: 1 },
          path: [
            { x: 100, y: 100 },
            { x: 200, y: 100 },
            { x: 200, y: 200 },
            { x: 100, y: 200 },
          ],
          width: 12,
          closed: true,
          masks,
        });

      const pNone = await prep([], "none");
      const p10 = await prep([{ x: 0, y: 0, w: 0.1, h: 1 }], "mask10");
      const pFull = await prep([{ x: 0, y: 0, w: 1, h: 1 }], "full");

      // No mask -> red
      expect(await decodePixel(pNone.png, 0, 0)).toEqual([255, 0, 0, 255]);
      // Full mask -> black
      expect(await decodePixel(pFull.png, 0, 0)).toEqual([0, 0, 0, 255]);
      // 10% mask -> leftmost pixel black; on 10x2 multi-pixel, unmasked right pixel remains red
      expect(await decodePixel(p10.png, 0, 0)).toEqual([0, 0, 0, 255]);
      if (c.w >= 10) {
        expect(await decodePixel(p10.png, c.w - 1, 0)).toEqual([255, 0, 0, 255]);
        expect(await decodePixel(pFull.png, c.w - 1, 0)).toEqual([0, 0, 0, 255]);
      }
    }

    // Corrupted PNG stream must reject strictly
    const badPng = encode16BitRgbaRedPng(1, 1);
    badPng[badPng.length - 1] ^= 0xff;
    await expect(decodeImageFull(badPng)).rejects.toThrow();

    // Go-parity invalid PNG rejections: IHDR compression=1, IHDR filter=1, and tRNS on RGBA16
    const buildCustomPng = (
      compression: number,
      filterMethod: number,
      extraChunks: Uint8Array[] = [],
    ): Uint8Array => {
      const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const ihdrData = new Uint8Array(13);
      const dv = new DataView(ihdrData.buffer);
      dv.setUint32(0, 1, false);
      dv.setUint32(4, 1, false);
      ihdrData[8] = 16; // bitDepth
      ihdrData[9] = 6; // colorType RGBA
      ihdrData[10] = compression;
      ihdrData[11] = filterMethod;
      ihdrData[12] = 0; // interlace
      const raw = new Uint8Array([0, 0xff, 0xff, 0, 0, 0, 0, 0xff, 0xff]);
      const parts = [
        sig,
        makeChunk("IHDR", ihdrData),
        ...extraChunks,
        makeChunk("IDAT", zlibStore(raw)),
        makeChunk("IEND", new Uint8Array(0)),
      ];
      const total = parts.reduce((acc, p) => acc + p.length, 0);
      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.length;
      }
      return out;
    };

    const badCompressionPng = buildCustomPng(1, 0);
    const badFilterPng = buildCustomPng(0, 1);
    const badTrnsOnRgbaPng = buildCustomPng(0, 0, [
      makeChunk("tRNS", new Uint8Array([0x00, 0x00])),
    ]);
    await expect(uploadImageBytes(mock.client, badCompressionPng)).rejects.toThrow();
    await expect(uploadImageBytes(mock.client, badFilterPng)).rejects.toThrow();
    await expect(uploadImageBytes(mock.client, badTrnsOnRgbaPng)).rejects.toThrow();
    await expect(decodeImageFull(badCompressionPng)).rejects.toThrow();
    await expect(decodeImageFull(badFilterPng)).rejects.toThrow();
    await expect(decodeImageFull(badTrnsOnRgbaPng)).rejects.toThrow();
  });

  it("locks scope removal and candidate checkboxes during pending submit and never sends removed frame", async () => {
    const ws = makeSeedWorkspace();
    const [wi1, wi2] = ws.workItems;
    const mock = createMockCanvasClient({
      workItems: ws.workItems,
      entities: ws.entities,
      commitments: ws.commitments,
      documents: ws.documents,
      agent: { state: "ready", vision: true },
    });

    await mock.client.apply({
      opId: "op_scope_lock_b",
      canvasId: "board_scope_lock",
      baseRevision: 0,
      action: "create",
      title: "范围锁定回归画布",
    });
    await mock.client.apply({
      opId: "op_scope_lock_f",
      canvasId: "board_scope_lock",
      baseRevision: 1,
      action: "edit",
      put: [
        {
          id: "frame_alpha",
          kind: "frame",
          bounds: { x: 80, y: 80, w: 260, h: 180 },
          z: 1,
          label: "工作甲",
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
                elementKey: "alpha_title",
                entityRef: { ...wi1.ref },
                role: "title",
                localBounds: { x: 10, y: 10, w: 220, h: 40 },
                rects: [{ x: 10, y: 10, w: 220, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 260, h: 180 },
                excerpt: wi1.title,
              },
              {
                elementKey: "alpha_goal",
                entityRef: { ...wi1.ref },
                role: "goal",
                localBounds: { x: 10, y: 60, w: 220, h: 40 },
                rects: [{ x: 10, y: 60, w: 220, h: 40 }],
                z: 1,
                clip: { x: 0, y: 0, w: 260, h: 180 },
                excerpt: wi1.goal,
              },
            ],
          },
        },
        {
          id: "frame_beta",
          kind: "frame",
          bounds: { x: 380, y: 80, w: 260, h: 180 },
          z: 2,
          label: "工作乙",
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
                elementKey: "beta_title",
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

    const origPrepare = mock.client.prepare;
    const origAsk = mock.client.ask;
    const askedTickets: string[] = [];
    const ticketToFrame = new Map<string, string>();
    let holdSubmitPrepare = false;
    let releaseSubmitPrepare: (() => void) | null = null;

    mock.client.prepare = vi.fn(async (req) => {
      const res = await origPrepare(req);
      ticketToFrame.set(res.ticket, req.frameId);
      if (holdSubmitPrepare && req.frameId === "frame_alpha") {
        holdSubmitPrepare = false;
        await new Promise<void>((r) => {
          releaseSubmitPrepare = r;
        });
      }
      return res;
    }) as typeof mock.client.prepare;

    mock.client.ask = vi.fn(async (req) => {
      askedTickets.push(req.ticketId);
      return origAsk(req);
    }) as typeof mock.client.ask;

    const user = userEvent.setup();
    render(
      <CanvasView
        canvasClient={mock.client}
        workspaceClient={ws.client}
        params={new URLSearchParams("id=board_scope_lock")}
        onNavigate={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(mock.client.activate).toHaveBeenCalledWith("board_scope_lock");
    });

    await user.click(screen.getByRole("button", { name: "圈选提问 (Q)" }));
    const stage = screen.getByLabelText("无边画布工作区");
    fireEvent.pointerDown(stage, { button: 0, clientX: 85, clientY: 85, pointerId: 3 });
    fireEvent.pointerMove(stage, { clientX: 620, clientY: 85, pointerId: 3 });
    fireEvent.pointerMove(stage, { clientX: 620, clientY: 250, pointerId: 3 });
    fireEvent.pointerMove(stage, { clientX: 85, clientY: 250, pointerId: 3 });
    fireEvent.pointerMove(stage, { clientX: 88, clientY: 88, pointerId: 3 });
    fireEvent.pointerUp(stage, { clientX: 88, clientY: 88, pointerId: 3 });

    await waitFor(() => {
      expect(screen.getByText("已选中 2 处跨帧内容")).toBeInTheDocument();
    });
    const cbs = screen.getAllByRole("checkbox");
    await user.click(cbs[0]);
    await user.type(screen.getByLabelText("向 Agent 提问"), "仅提问范围测试");

    // Hold submit Prepare pending
    holdSubmitPrepare = true;
    await user.click(screen.getByRole("button", { name: "发送提问" }));
    await user.click(screen.getByRole("button",{name:"确认发送选区与问题"}));
    await waitFor(() => {
      expect(releaseSubmitPrepare).not.toBeNull();
    });

    // While submitting: remove-frame buttons and candidate checkboxes MUST be disabled; abort/cancel remain enabled
    for (const btn of screen.getAllByRole("button", { name: "移出本次提问范围" })) {
      expect(btn).toBeDisabled();
    }
    for (const cb of screen.getAllByRole("checkbox")) {
      expect(cb).toBeDisabled();
    }
    expect(screen.getByRole("button", { name: "取消圈选" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "停止生成" })).toBeEnabled();

    // Abort in-flight submit, release delayed Prepare -> 0 Ask calls
    await user.click(screen.getByRole("button", { name: "停止生成" }));
    releaseSubmitPrepare!();
    await new Promise((r) => setTimeout(r, 40));
    expect(askedTickets.length).toBe(0);

    // Now remove frame_beta and re-submit -> ONLY frame_alpha is sent (0 calls for frame_beta)
    const removeBtns = screen.getAllByRole("button", { name: "移出本次提问范围" });
    expect(removeBtns.length).toBe(2);
    await user.click(removeBtns[1]);
    await user.click(screen.getByRole("button", { name: "发送提问" }));
    await user.click(screen.getByRole("button",{name:"确认发送选区与问题"}));

    await waitFor(() => {
      expect(askedTickets.length).toBe(1);
    });
    expect(ticketToFrame.get(askedTickets[0])).toBe("frame_alpha");
    expect(askedTickets.map((t) => ticketToFrame.get(t))).not.toContain("frame_beta");
  });
});
