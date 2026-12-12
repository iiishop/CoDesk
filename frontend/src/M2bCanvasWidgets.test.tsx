import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { WidgetLiveManager, widgetQueryKey } from "./canvas/widgetLiveStore";
import {
  BUILTIN_WIDGET_PRESETS,
  validateWidgetTree,
} from "./canvas/widgetTypes";
import { uploadImageBytes } from "./services/canvasClient";
import { createMockCanvasClient } from "./test/mockCanvasClient";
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
    });
    // Non-vision modal allows editing explanation in place
    const fallbackBox = screen.getByLabelText("补充文字说明");
    await user.type(fallbackBox, "，重点看顶部间距");
    expect(fallbackBox).toHaveValue("检查这个界面布局，重点看顶部间距");
    expect(mock.client.ask).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "仅发送文字提问" }),
    ).toBeInTheDocument();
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
