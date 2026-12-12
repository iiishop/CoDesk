import { render, screen, waitFor } from "@testing-library/react";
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
  it("enforces explicit consent binding, invalidates on model change, handles CancelChat=false via BatchesByTask, and isolates late task A errors from task B", async () => {
    const user = userEvent.setup();
    const deferred = { reject: null as ((err: Error) => void) | null };
    let callCount = 0;

    const { client } = createMockWorkspaceClient({
      cancelChatResult: false,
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
      onChat: async (req) => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((_, reject) => {
            deferred.reject = reject;
          });
        }
        return {
          text: `任务 B 正常回答：${req.question} [chk_1]`,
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
          batch: null,
          truncated: false,
        };
      },
    });

    const onNavigate = vi.fn();
    const onLocateSource = vi.fn();

    const { rerender } = render(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={READY_MODEL}
        contextSnapshot={null}
        entities={[]}
        onNavigate={onNavigate}
        onLocateSource={onLocateSource}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // 1. First Enter MUST show explicit consent card and NOT call chat yet
    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "任务 A 提问{Enter}");
    expect(await screen.findByText("确认向远端模型发送工作空间检索请求")).toBeInTheDocument();
    expect(screen.getByText(/API Base URL：https:\/\/api\.example\.com\/v1/)).toBeInTheDocument();
    expect(client.chat).not.toHaveBeenCalled();

    // Confirm consent -> sends Task A
    await user.click(screen.getByRole("button", { name: "确认授权并发送" }));
    await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(1));

    // 2. Click Stop while CancelChat returns false -> MUST report 取消未确认 and allow BatchesByTask reconcile
    await user.click(screen.getByRole("button", { name: "停止本次回答" }));
    expect(await screen.findByText(/取消未确认/)).toBeInTheDocument();
    expect(screen.queryByText("已停止本次回答")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "核查批次状态" }));
    await waitFor(() => expect(client.batchesByTask).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/未查到关联批次（取消状态仍未确认/)).toBeInTheDocument();

    // 3. Start Task B -> late rejection from Task A MUST NOT leak into Task B
    await user.type(input, "任务 B 提问{Enter}");
    expect(await screen.findByText(/任务 B 正常回答/)).toBeInTheDocument();
    deferred.reject?.(new Error("late_task_a_network_failure"));
    await waitFor(() => {
      expect(screen.queryByText(/late_task_a_network_failure/)).not.toBeInTheDocument();
    });

    // 4. Changing model target invalidates consent and requires re-confirmation
    rerender(
      <PersonalAgentDock
        workspace={client}
        status={READY_STATUS}
        modelStatus={{ ...READY_MODEL, model: "gpt-4.1-mini" }}
        contextSnapshot={null}
        entities={[]}
        onNavigate={onNavigate}
        onLocateSource={onLocateSource}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );
    await user.type(input, "切换模型后提问{Enter}");
    expect(await screen.findByText("确认向远端模型发送工作空间检索请求")).toBeInTheDocument();
    expect(client.chat).toHaveBeenCalledTimes(2);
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

  it("loads real ShowBatch details from summary-only ListBatches, enforces conflict resolutions, handles conflicted terminal state, and renders compensation dual-value restores + stale guard", async () => {
    const user = userEvent.setup();
    const realConflictBatch: Batch = {
      batchId: "batch_real_1",
      rev: 1,
      task: "synth_1",
      state: "pending",
      digest: "",
      citations: {
        chk_old: {
          chunkId: "chk_old",
          doc: "doc_plan",
          rev: 1,
          section: "发布计划.docx · 第 1 节",
          start: 0,
          end: 24,
          quoteHash: "qh_old",
          body: "原方案：Q4 预算上限 10 万元",
          score: 0.9,
        },
        chk_new: {
          chunkId: "chk_new",
          doc: "doc_review",
          rev: 1,
          section: "Q4复盘.pdf · 第 3 页",
          start: 0,
          end: 24,
          quoteHash: "qh_new",
          body: "新资料：Q4 预算上限调整为 15 万元",
          score: 0.95,
        },
      },
      items: [
        {
          id: "type_risk",
          kind: "knowledge_type",
          title: "交付风险",
          body: "跨文档交付风险与冲突类型",
          fields: [{ key: "severity", kind: "enum", required: true, options: ["高", "中", "低"] }],
        },
        {
          id: "rec_risk_1",
          kind: "knowledge_record",
          title: "上线窗口冲突",
          body: "新资料将上线日期提前至 12 月 18 日。",
          type: "@type_risk",
          depends: ["type_risk"],
          values: {
            severity: { text: "高", layer: "inference", chunkId: "chk_new", quoteHash: "qh_new" },
          },
        },
        {
          id: "rec_budget_1",
          kind: "knowledge_record",
          title: "Q4 预算上限",
          target: "rec_budget_existing",
          baseRev: 2,
          before: {
            id: "rec_budget_existing",
            rev: 2,
            type: "type_budget",
            title: "Q4 预算上限",
            body: "原方案：Q4 预算上限 10 万元",
            values: {
              amount: { text: "10 万", layer: "fact", chunkId: "chk_old", quoteHash: "qh_old" },
            },
          },
          body: "新资料：Q4 预算上限调整为 15 万元",
          values: {
            amount: { text: "15 万", layer: "fact", chunkId: "chk_new", quoteHash: "qh_new" },
          },
        },
      ],
      skipped: [],
    };

    const { client: workspace, mockControls } = createMockWorkspaceClient({
      batches: [realConflictBatch],
    });
    const { client: eventClient } = createMockEventClient();
    const onToast = vi.fn();

    const { unmount: unmountFirst } = render(
      <InboxView
        eventClient={eventClient}
        workspace={workspace}
        params={new URLSearchParams("tab=batches&batch=batch_real_1")}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
        onToast={onToast}
      />,
    );

    // 1. Verify ListBatches returned summaries and ShowBatch(id) was invoked to hydrate full details
    expect(await screen.findByText("已有记录 · 原文依据（v2）")).toBeInTheDocument();
    expect(workspace.showBatch).toHaveBeenCalledWith("batch_real_1");
    expect(screen.getByText("发布计划.docx · 第 1 节")).toBeInTheDocument();
    expect(screen.getAllByText("Q4复盘.pdf · 第 3 页").length).toBeGreaterThanOrEqual(1);

    // 2. Approve button MUST be disabled until conflict resolution is chosen
    const approveBtn = screen.getByRole("button", { name: /全部批准/ });
    expect(approveBtn).toBeDisabled();

    // Choose `use_new` resolution -> approve enabled
    await user.click(screen.getByRole("button", { name: "采用新资料内容" }));
    expect(approveBtn).not.toBeDisabled();

    // 3. Test conflicted terminal state: MUST NOT toast "批次变更已生效"
    mockControls.conflictBatchIds.add("batch_real_1");
    await user.click(approveBtn);
    expect(await screen.findByText(/整批未生效/)).toBeInTheDocument();
    expect(onToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "批次变更已生效" }),
    );
    expect(screen.getByText(/并发最新值（v3）/)).toBeInTheDocument();
    unmountFirst();

    // 4. Now test successful apply + revert -> compensation dual-value restores + stale guard
    mockControls.conflictBatchIds.delete("batch_real_1");
    const { client: workspace2, mockControls: controls2 } = createMockWorkspaceClient({
      batches: [structuredClone(realConflictBatch)],
    });
    const { unmount } = render(
      <InboxView
        eventClient={eventClient}
        workspace={workspace2}
        params={new URLSearchParams("tab=batches&batch=batch_real_1")}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "采用新资料内容" }));
    await user.click(screen.getByRole("button", { name: /全部批准/ }));
    await waitFor(() => {
      expect(workspace2.reviewBatch).toHaveBeenCalledWith(
        expect.objectContaining({
          batchId: "batch_real_1",
          action: "apply",
          resolutions: { rec_budget_1: "use_new" },
        }),
      );
    });

    // Simulate manual edit & revert -> compensation draft with current vs proposed
    controls2.manuallyEditedRecordIds.add("rec_risk_1");
    await user.click(screen.getByRole("tab", { name: /已生效/ }));
    await user.click(await screen.findByRole("button", { name: "撤销此批次" }));
    await user.click(screen.getByRole("button", { name: "确认整批撤销" }));

    expect(await screen.findByText("已暂缓直接覆盖，已生成补偿撤销草案")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "打开补偿草案" }));
    expect((await screen.findAllByText("当前现值")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("拟恢复值").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("相对原批次已手动修改")).toBeInTheDocument();
    unmount();
  });

  it("paginates ListChunks across >32 chunks in doc 1 + doc 2 across multiple windows and enforces separate Embed consent + budget pause recovery", async () => {
    const user = userEvent.setup();
    const longDocChunks = Array.from({ length: 35 }, (_, idx) => ({
      chunkId: `chk_long_${idx + 1}`,
      doc: "doc_arch_101",
      rev: 1,
      section: `long.pdf · 第 ${idx + 1} 段`,
      start: idx * 20,
      end: idx * 20 + 20,
      quoteHash: `qh_l_${idx + 1}`,
      body: `长文档第 ${idx + 1} 段内容`,
      score: 0.8,
    }));
    const { client: workspace, mockControls, chunks } = createMockWorkspaceClient({
      embedError: "budget_exceeded: 达到单次嵌入预算上限",
    });
    // Inject extra chunks after archiveBatch creates doc_arch_101
    const origArchiveBatch = workspace.archiveBatch;
    workspace.archiveBatch = vi.fn(async (files) => {
      const res = await origArchiveBatch(files);
      for (const c of longDocChunks) {
        chunks.push({ ...c, doc: res[0].result!.ref.id });
      }
      return res;
    });

    render(
      <DocumentsView
        workspace={workspace}
        params={new URLSearchParams()}
        refreshTick={0}
        canRunAgent={true}
        onContextChange={vi.fn()}
        onTriggerExtract={vi.fn()}
        onNavigate={vi.fn()}
        onMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    const fileInput = document.querySelector('input[type="file"]:not([webkitdirectory])') as HTMLInputElement;
    const f1 = new File(["长文档开头"], "long.pdf", { type: "application/pdf" });
    const f2 = new File(["第二份含反证资料"], "counter.pdf", { type: "application/pdf" });
    await user.upload(fileInput, [f1, f2]);

    await user.click(await screen.findByRole("button", { name: "发起跨文档整理" }));
    expect(await screen.findByText("确认授权远端模型整理已归档资料")).toBeInTheDocument();

    // Opt into Embed -> hits budget pause -> click 仅用关键词继续 to cover ALL windows & both docs!
    await user.click(screen.getByLabelText(/同时授权语义向量化/));
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));

    expect(await screen.findByText("已暂停 · 达预算上限")).toBeInTheDocument();
    expect(workspace.embed).toHaveBeenCalledTimes(1);

    mockControls.embedError = "";
    await user.click(screen.getByRole("button", { name: "仅用关键词继续" }));

    await waitFor(() => {
      // 36 chunks in doc 1 (1 default + 35) + 1 chunk in doc 2 = 37 chunks -> 2 windows!
      expect(workspace.chat).toHaveBeenCalledTimes(2);
    });
    expect(workspace.listChunks).toHaveBeenCalledWith(expect.any(String), 32);
    expect(await screen.findByText(/已覆盖全部 2\/2 份文档/)).toBeInTheDocument();
  });
});
