import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Status } from "../bindings/github.com/iiishop/CoDesk/internal/desktop/models";
import type { Batch } from "../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { CropConfirmModal } from "./canvas/CropConfirmModal";
import { PersonalAgentDock } from "./components/PersonalAgentDock";
import { createMockCanvasClient } from "./test/mockCanvasClient";
import { createMockEventClient } from "./test/mockEventClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { CanvasView } from "./views/CanvasView";
import { DocumentsView } from "./views/DocumentsView";
import { InboxView } from "./views/InboxView";

const READY_STATUS: Status = {
  version: "0.1.2",
  os: "linux",
  architecture: "amd64",
  sqliteHealthy: true,
  fts5Healthy: true,
  storageError: "",
  node: {
    state: "ready",
    path: "/usr/bin/node",
    version: "v26.8.2",
    source: "managed",
  },
  nodeInstall: { phase: "idle", receivedBytes: 0, totalBytes: 0, message: "" },
  piState: "ready",
  piError: "",
  previewUpdates: false,
  update: {
    phase: "idle",
    release: null,
    receivedBytes: 0,
    totalBytes: 0,
    message: "",
  },
  lastInstall: "",
};

const READY_MODEL = {
  provider: "openai-compatible",
  baseUrl: "https://api.example.com/v1",
  model: "deepseek-flash",
  supportsVision: true,
  hasKey: true,
  state: "ready",
};

describe("CoDesk v0.1.2 Stage 2: Global Agent, Free Canvas, Crop Fix & Batch Review", () => {
  it("allows global free-chat on blank page with citations, detach/restore pill, batch jump, and cancel", async () => {
    const user = userEvent.setup();
    const { client } = createMockWorkspaceClient({
      chunks: [
        {
          chunkId: "chk_1",
          doc: "doc_1",
          rev: 1,
          section: "Q4复盘.pdf · 第 3 页",
          start: 0,
          end: 42,
          quoteHash: "qh_1",
          body: "发布窗口已调整至 12 月 20 日，需同步更新测试计划。",
          score: 0.95,
        },
      ],
      onChat: async (req) => ({
        text: "根据最新复盘文档，发布窗口已调整至 12 月 20 日 [chk_1]。",
        evidence: {
          mode: "hybrid",
          citations: [
            {
              chunkId: "chk_1",
              doc: "doc_1",
              rev: 1,
              section: "Q4复盘.pdf · 第 3 页",
              start: 0,
              end: 42,
              quoteHash: "qh_1",
              body: "发布窗口已调整至 12 月 20 日，需同步更新测试计划。",
              score: 0.95,
            },
          ],
          objects: [],
        },
        batch: {
          batchId: "batch_chat_1",
          rev: 1,
          task: req.task,
          state: "pending",
          digest: "dg_1",
          items: [
            {
              id: "rec_1",
              kind: "knowledge_record",
              title: "发布窗口调整",
              body: "12 月 20 日",
            },
          ],
          skipped: [],
        },
        truncated: false,
      }),
    });

    const onNavigate = vi.fn();
    const onLocateSource = vi.fn();
    const onToast = vi.fn();

    render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={onNavigate}
        onLocateSource={onLocateSource}
        onMutated={vi.fn()}
        onToast={onToast}
      />,
    );

    // No open object: context pill shows 全库 and input accepts direct natural language
    expect(screen.getByText("全库")).toBeInTheDocument();
    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "最近发布窗口有没有调整？{Enter}");

    // Must NOT show legacy blocking toast
    expect(onToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("请先打开") }),
    );

    // Answer text, citation pill, citation card & batch widget render
    expect((await screen.findAllByText(/发布窗口已调整至 12 月 20 日/)).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Q4复盘.pdf · 第 3 页")).toBeInTheDocument();
    expect(screen.getByText(/已暂存批次提案/)).toBeInTheDocument();

    // Locate citation re-verifies via Source(chunkId)
    await user.click(screen.getByRole("button", { name: "定位原文" }));
    await waitFor(() => {
      expect(client.source).toHaveBeenCalledWith("chk_1");
      expect(onLocateSource).toHaveBeenCalledWith("document", "doc_1", 0, 42);
    });

    // Jump to Inbox batch approval
    await user.click(screen.getByRole("button", { name: "前往审批" }));
    expect(onNavigate).toHaveBeenCalledWith("inbox", {
      params: { tab: "batches", batch: "batch_chat_1" },
    });
  });

  it("enforces CropConfirmModal 3-part layout and vertical/ultra-wide overflow protection + supportsVision=true", async () => {
    const user = userEvent.setup();
    const onConfirmSendImage = vi.fn();

    const { rerender } = render(
      <CropConfirmModal
        items={[
          {
            frameId: "img_tall",
            frameKind: "image",
            frameLabel: "竖屏截图 682x908",
            selectedKeys: [],
            preview: {
              hostEpoch: "ep_1",
              question: "总结这张竖图的关键信息",
              questionDigest: "qd_1",
              cropDigest: "cd_1",
              ticket: "tkt_1",
              state: "ready",
              message: "",
              model: "deepseek-flash",
              provider: "openai-compatible",
              baseUrl: "https://api.example.com/v1",
              vision: true,
              candidates: [],
              paths: [],
              crop: { x: 0, y: 0, w: 0.68, h: 0.91 },
              png: "data:image/png;base64,iVBORw0KGgo=",
            },
          },
        ]}
        question="总结这张竖图的关键信息"
        supplement=""
        onSupplementChange={vi.fn()}
        stale={false}
        submitting={false}
        onConfirmSendImage={onConfirmSendImage}
        onSendTextOnly={vi.fn()}
        onRefreshPreview={vi.fn()}
        onSwitchModel={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("API Base URL：https://api.example.com/v1")).toBeInTheDocument();
    expect(screen.getByText("支持看图")).toBeInTheDocument();
    expect(document.querySelector(".cd-m2b-modal-crop-head")).toBeTruthy();
    expect(document.querySelector(".cd-m2b-modal-crop-body")).toBeTruthy();
    expect(document.querySelector(".cd-m2b-modal-crop-foot")).toBeTruthy();
    expect(document.querySelector(".cd-m2b-crop-stage .cd-m2b-crop-img")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "确认发送裁片" }));
    expect(onConfirmSendImage).toHaveBeenCalledTimes(1);

    // Ultra-wide crop re-render keeps stage structure intact
    rerender(
      <CropConfirmModal
        items={[
          {
            frameId: "img_wide",
            frameKind: "image",
            frameLabel: "超宽截图 2400x200",
            selectedKeys: [],
            preview: {
              hostEpoch: "ep_1",
              question: "识别时间轴",
              questionDigest: "qd_2",
              cropDigest: "cd_2",
              ticket: "tkt_2",
              state: "ready",
              message: "",
              model: "deepseek-flash",
              provider: "openai-compatible",
              baseUrl: "https://api.example.com/v1",
              vision: true,
              candidates: [],
              paths: [],
              crop: { x: 0, y: 0, w: 1, h: 0.08 },
              png: "data:image/png;base64,iVBORw0KGgo=",
            },
          },
        ]}
        question="识别时间轴"
        supplement=""
        onSupplementChange={vi.fn()}
        stale={false}
        submitting={false}
        onConfirmSendImage={onConfirmSendImage}
        onSendTextOnly={vi.fn()}
        onRefreshPreview={vi.fn()}
        onSwitchModel={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByAltText("超宽截图 2400x200 待发送裁片预览")).toHaveClass("cd-m2b-crop-img");
  });

  it("supports blank-canvas free ask without '未命中可识别内容' rejection", async () => {
    const user = userEvent.setup();
    const { client: workspaceClient } = createMockWorkspaceClient();
    const { client: canvasClient } = createMockCanvasClient({
      agent: {
        state: "ready",
        provider: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
        model: "deepseek-flash",
        supportsVision: true,
      },
    });
    const onToast = vi.fn();

    render(
      <CanvasView
        canvasClient={canvasClient}
        workspaceClient={workspaceClient}
        params={new URLSearchParams()}
        onNavigate={vi.fn()}
        onToast={onToast}
      />,
    );

    const blankBtn = await screen.findByRole("button", { name: "空白处自由提问" });
    await user.click(blankBtn);

    expect(await screen.findByText("在画布空白处向 Agent 提问")).toBeInTheDocument();
    expect(screen.getByText("全库检索")).toBeInTheDocument();
    expect(onToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("未命中") }),
    );

    const textarea = screen.getByLabelText("向 Agent 提问");
    await user.type(textarea, "按资料画一张发布流程图");
    await user.click(screen.getByRole("button", { name: "发送提问" }));

    await waitFor(() => {
      expect(canvasClient.ask).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "text_only",
          keys: [],
          confirmed: true,
        }),
      );
    });
  });

  it("supports multi-format batch archive, cross-doc synthesis, cascade skip, inline edit, and rollback with manual-edit protection", async () => {
    const user = userEvent.setup();
    const initialBatch: Batch = {
      batchId: "batch_v012",
      rev: 1,
      task: "synth_1",
      state: "pending",
      digest: "",
      items: [
        {
          id: "type_risk",
          kind: "knowledge_type",
          title: "交付风险",
          body: "跨文档交付风险与冲突类型",
          fields: [
            { key: "severity", kind: "enum", required: true, options: ["高", "中", "低"] },
          ],
        },
        {
          id: "rec_risk_1",
          kind: "knowledge_record",
          title: "上线窗口冲突",
          body: "新资料将上线日期提前至 12 月 18 日。",
          type: "@type_risk",
          depends: ["type_risk"],
          values: {
            severity: { text: "高", layer: "inference", chunkId: "", quoteHash: "" },
          },
        },
        {
          id: "rec_conflict_1",
          kind: "knowledge_record",
          title: "预算上限冲突",
          current: "原方案：Q4 预算上限 10 万",
          body: "新资料：Q4 预算上限 15 万",
          values: {
            amount: { text: "15 万", layer: "conflict", chunkId: "", quoteHash: "" },
          },
        },
      ],
      skipped: [],
    };

    const { client: workspace, mockControls } = createMockWorkspaceClient({
      batches: [initialBatch],
    });
    const { client: eventClient } = createMockEventClient();
    const onNavigate = vi.fn();

    // 1. DocumentsView batch multi-format import (ready + pending_vision + encrypted error)
    const { unmount } = render(
      <DocumentsView
        workspace={workspace}
        params={new URLSearchParams()}
        refreshTick={0}
        canRunAgent={true}
        onContextChange={vi.fn()}
        onTriggerExtract={vi.fn()}
        onNavigate={onNavigate}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = new File(["# 计划\n发布日期 12-18"], "plan.pdf", { type: "application/pdf" });
    const f2 = new File(["pngbytes"], "board.png", { type: "image/png" });
    const f3 = new File(["locked"], "encrypted.pdf", { type: "application/pdf" });
    await user.upload(fileInput, [f1, f2, f3]);

    expect(await screen.findByText(/已归档 1\/3 份 · 2 份需关注/)).toBeInTheDocument();
    expect(screen.getByText("已归档并索引")).toBeInTheDocument();
    expect(screen.getByText("待识图")).toBeInTheDocument();
    expect(screen.getByText("未归档")).toBeInTheDocument();

    // Trigger cross-document synthesis
    await user.click(screen.getByRole("button", { name: "发起跨文档整理" }));
    expect(await screen.findByRole("button", { name: "查看批次审批单" })).toBeInTheDocument();
    unmount();

    // 2. InboxView Batch Approval: conflict side-by-side, cascade skip, inline edit, approve, revert with manual-edit protection
    render(
      <InboxView
        eventClient={eventClient}
        workspace={workspace}
        params={new URLSearchParams("tab=batches&batch=batch_v012")}
        eventsTick={0}
        onNavigate={onNavigate}
        onEventsMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // Side-by-side conflict compare visible inside highlighted batch_v012 card
    const conflictHeading = await screen.findByText("已有记录 · 原文依据");
    const targetCard = conflictHeading.closest("article.cd-batch-card") as HTMLElement;
    expect(within(targetCard).getByText("新入库资料 · 原文依据")).toBeInTheDocument();

    // Unchecking new type cascades skip to dependent record
    const typeCheckbox = within(targetCard).getByLabelText("选择变更项 交付风险");
    await user.click(typeCheckbox);
    expect(within(targetCard).getByText("已随「交付风险」级联剔除")).toBeInTheDocument();
    expect(within(targetCard).getByLabelText("选择变更项 上线窗口冲突")).toBeDisabled();

    // Re-check type, then inline-edit the record
    await user.click(typeCheckbox);
    const recCard = within(targetCard).getByText("上线窗口冲突").closest(".cd-batch-item") as HTMLElement;
    await user.click(within(recCard).getByRole("button", { name: "编辑" }));
    const titleInput = within(recCard).getByLabelText("标题");
    await user.clear(titleInput);
    await user.type(titleInput, "上线窗口冲突（已核实）");
    await user.click(within(recCard).getByRole("button", { name: "保存修改" }));
    expect(await within(targetCard).findByText("上线窗口冲突（已核实）")).toBeInTheDocument();
    expect(workspace.editBatch).toHaveBeenCalledTimes(1);

    // Approve batch using refreshed rev/digest
    await user.click(within(targetCard).getByRole("button", { name: /全部批准/ }));
    await waitFor(() => {
      expect(workspace.reviewBatch).toHaveBeenCalledWith(
        expect.objectContaining({
          batchId: "batch_v012",
          rev: 2,
          action: "apply",
        }),
      );
    });

    // Switch to 已生效 tab, simulate manual edit on rec_risk_1, and revert -> compensation draft protection!
    mockControls.manuallyEditedRecordIds.add("rec_risk_1");
    await user.click(screen.getByRole("tab", { name: /已生效/ }));
    await user.click(await screen.findByRole("button", { name: "撤销此批次" }));
    await user.click(screen.getByRole("button", { name: "确认整批撤销" }));

    expect(await screen.findByText("已保护您的手动修改，未直接覆盖")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "打开补偿草案" }));
    await user.click(await screen.findByRole("button", { name: "确认补偿撤销" }));
    await waitFor(() => {
      expect(workspace.stage).toHaveBeenCalledWith(
        "proposal submit",
        expect.objectContaining({ batchId: expect.stringMatching(/^comp_/) }),
      );
    });
  });
});
