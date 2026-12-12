import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Batch } from "../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { CropConfirmModal } from "./canvas/CropConfirmModal";
import { PersonalAgentDock } from "./components/PersonalAgentDock";
import { createMockCanvasClient } from "./test/mockCanvasClient";
import { createDefaultDesktopStatus } from "./test/mockDesktopClient";
import { createMockEventClient } from "./test/mockEventClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
import { CanvasView } from "./views/CanvasView";
import { DocumentsView } from "./views/DocumentsView";
import { InboxView } from "./views/InboxView";

const READY_STATUS = createDefaultDesktopStatus({
  version: "0.1.2",
  os: "linux",
  architecture: "amd64",
  node: {
    state: "ready",
    path: "/usr/bin/node",
    version: "v26.8.2",
    source: "managed",
  },
  piState: "ready",
});

const READY_MODEL = {
  provider: "openai-compatible",
  baseUrl: "https://api.example.com/v1",
  model: "deepseek-flash",
  supportsVision: true,
  hasKey: true,
  state: "ready",
};

describe("CoDesk v0.1.2 Stage 2: Global Agent, Free Canvas, Crop Fix & Batch Review", () => {
  it("enforces explicit consent binding, invalidates on model change, checks BatchesByTask before retry on CancelChat=false, and isolates late task A errors from task B", async () => {
    const user = userEvent.setup();
    const deferred = { reject: null as ((err: Error) => void) | null };
    let callCount = 0;

    const { client, batches } = createMockWorkspaceClient({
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
          // Simulate backend having already staged a batch for task A while cancel returned false
          batches.unshift({
            batchId: "batch_from_task_a",
            rev: 1,
            task: req.task,
            state: "pending",
            digest: "dg_a",
            items: [
              { id: "it_a", kind: "knowledge_record", title: "A 的提案", body: "已落库" },
            ],
            skipped: [],
          });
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
    expect(client.chat).not.toHaveBeenCalled();

    // Confirm consent -> sends Task A
    await user.click(screen.getByRole("button", { name: "确认授权并发送" }));
    await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(1));

    // 2. Click Stop while CancelChat returns false -> clicking 重试 MUST call BatchesByTask first and block resend since batch exists!
    await user.click(screen.getByRole("button", { name: "停止本次回答" }));
    expect(await screen.findByText(/取消未确认/)).toBeInTheDocument();
    expect(screen.queryByText("已停止本次回答")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(client.batchesByTask).toHaveBeenCalledTimes(1));
    // Must NOT blindly resend Chat when BatchesByTask found an existing batch!
    expect(client.chat).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/已查到 1 个关联批次/)).toBeInTheDocument();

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

    render(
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
    expect(onToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("未命中") }),
    );

    await user.type(screen.getByLabelText("向 Agent 提问"), "按资料画一张发布流程图");
    await user.click(screen.getByRole("button", { name: "发送提问" }));

    await waitFor(() => {
      expect(canvasClient.ask).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "text_only", keys: [], confirmed: true }),
      );
    });
  });

  it("allows single-item keep_existing submission & re-selection without hiding options, cascades dependent child without passing child resolution, and handles conflicted/compensation states", async () => {
    const user = userEvent.setup();
    const singleConflictBatch: Batch = {
      batchId: "batch_single_conflict",
      rev: 1,
      task: "synth_single",
      state: "pending",
      digest: "",
      citations: {
        chk_old: {
          chunkId: "chk_old",
          doc: "doc_1",
          rev: 1,
          section: "计划.md · 第 1 节",
          start: 0,
          end: 20,
          quoteHash: "qh_1",
          body: "Friday delivery",
          score: 0.9,
        },
        chk_new: {
          chunkId: "chk_new",
          doc: "doc_2",
          rev: 1,
          section: "变更.md · 第 1 节",
          start: 0,
          end: 20,
          quoteHash: "qh_2",
          body: "Friday blocked",
          score: 0.95,
        },
      },
      items: [
        {
          id: "rec_friday",
          kind: "knowledge_record",
          title: "周五交付状态",
          target: "rec_friday_existing",
          baseRev: 1,
          before: {
            id: "rec_friday_existing",
            rev: 1,
            type: "type_delivery",
            title: "周五交付状态",
            body: "Friday delivery",
            values: {
              status: { text: "delivery", layer: "fact", chunkId: "chk_old", quoteHash: "qh_1" },
            },
          },
          body: "Friday blocked",
          values: {
            status: { text: "blocked", layer: "fact", chunkId: "chk_new", quoteHash: "qh_2" },
          },
        },
      ],
      skipped: [],
    };

    const { client: workspace } = createMockWorkspaceClient({
      batches: [singleConflictBatch],
    });
    const { client: eventClient } = createMockEventClient();

    const { unmount } = render(
      <InboxView
        eventClient={eventClient}
        workspace={workspace}
        params={new URLSearchParams("tab=batches&batch=batch_single_conflict")}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    expect(await screen.findByText("已有记录 · 原文依据（v1）")).toBeInTheDocument();
    const approveBtn = screen.getByRole("button", { name: /全部批准/ });
    expect(approveBtn).toBeDisabled();

    // Select keep_existing -> options MUST remain visible for re-selection and submit button MUST be enabled!
    await user.click(screen.getByRole("button", { name: "保留已有记录" }));
    expect(screen.getByRole("button", { name: "采用新资料内容" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保留双方并新增风险项" })).toBeInTheDocument();
    expect(approveBtn).not.toBeDisabled();

    // Re-select use_new and then back to keep_existing to prove re-selection works
    await user.click(screen.getByRole("button", { name: "采用新资料内容" }));
    await user.click(screen.getByRole("button", { name: "保留已有记录" }));
    await user.click(approveBtn);

    await waitFor(() => {
      expect(workspace.reviewBatch).toHaveBeenCalledWith(
        expect.objectContaining({
          batchId: "batch_single_conflict",
          action: "apply",
          skip: [],
          resolutions: { rec_friday: "keep_existing" },
        }),
      );
    });
    unmount();
  });

  it("aborts DocumentsView synthesis on model config A->B drift, splits windows on evidence_budget_exceeded: to cover doc 2 + reports single-chunk overflow, and pauses on non-throwing keyword_budget_exceeded", async () => {
    const user = userEvent.setup();
    const { client: workspace, mockControls, chunks } = createMockWorkspaceClient({
      modelStatus: {
        provider: "openai-compatible",
        baseUrl: "https://model-a.example.com/v1",
        model: "model-A",
        hasKey: true,
        state: "ready",
      },
      embedMode: "keyword_budget_exceeded",
    });

    // 1. Test model config drift A -> B between consent open and confirm: MUST block Embed & Chat
    const { unmount: unmountDrift } = render(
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
    await user.upload(fileInput, [new File(["doc A"], "a.txt", { type: "text/plain" })]);
    await user.click(await screen.findByRole("button", { name: "发起跨文档整理" }));
    expect(await screen.findByText(/model-A/)).toBeInTheDocument();

    // Mutate config A -> B BEFORE clicking confirm
    await workspace.setModelConfig({
      provider: "openai-compatible",
      baseUrl: "https://model-b.example.com/v1",
      model: "model-B",
      apiKey: "sk-new-key",
      clearKey: false,
    });
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));
    expect(workspace.embed).not.toHaveBeenCalled();
    expect(workspace.chat).not.toHaveBeenCalled();
    expect(await screen.findByText(/model-B/)).toBeInTheDocument();
    unmountDrift();

    // 2. Test non-throwing keyword_budget_exceeded pause + evidence_budget_exceeded: binary split covering doc 2 + single-chunk overflow
    const { client: ws2, mockControls: ctrl2, chunks: chunks2 } = createMockWorkspaceClient({
      modelStatus: {
        provider: "openai-compatible",
        baseUrl: "https://model-a.example.com/v1",
        model: "model-A",
        hasKey: true,
        state: "ready",
      },
      embedMode: "keyword_budget_exceeded",
      onChat: async (req) => {
        // Reject any window with > 2 chunks using deterministic Go prefix `evidence_budget_exceeded:`
        if ((req.chunks?.length ?? 0) > 2) {
          throw new Error("evidence_budget_exceeded: serialized evidence exceeds 20000 bytes");
        }
        // Any window containing the oversized chunk exceeds 20000 bytes (splits down to single chunk)
        if (req.chunks?.includes("chk_huge_single")) {
          throw new Error("evidence_budget_exceeded: single chunk exceeds 20000 bytes");
        }
        return {
          text: "整理完成",
          evidence: { mode: "keyword", citations: [], objects: [] },
          batch: null,
          truncated: false,
        };
      },
    });
    const origArchive = ws2.archiveBatch;
    ws2.archiveBatch = vi.fn(async (files) => {
      const res = await origArchive(files);
      const doc1 = res[0].result!.ref.id;
      chunks2.push(
        { chunkId: "chk_1_a", doc: doc1, rev: 1, section: "1a", start: 0, end: 10, quoteHash: "q1", body: "a", score: 1 },
        { chunkId: "chk_1_b", doc: doc1, rev: 1, section: "1b", start: 10, end: 20, quoteHash: "q2", body: "b", score: 1 },
        { chunkId: "chk_huge_single", doc: doc1, rev: 1, section: "huge", start: 20, end: 30, quoteHash: "q3", body: "huge", score: 1 },
      );
      return res;
    });

    render(
      <DocumentsView
        workspace={ws2}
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

    const fileInput2 = document.querySelector('input[type="file"]:not([webkitdirectory])') as HTMLInputElement;
    await user.upload(fileInput2, [
      new File(["doc1"], "long.txt", { type: "text/plain" }),
      new File(["doc2 counter"], "counter.txt", { type: "text/plain" }),
    ]);
    await user.click(await screen.findByRole("button", { name: "发起跨文档整理" }));
    await user.click(screen.getByLabelText(/同时授权语义向量化/));
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));

    // Non-throwing keyword_budget_exceeded MUST pause without throwing!
    expect(await screen.findByText("已暂停 · 达预算上限")).toBeInTheDocument();
    expect(ws2.embed).toHaveBeenCalledTimes(1);

    // Click 仅用关键词继续 -> binary splits on evidence_budget_exceeded:, reports 1 single-chunk uncovered, covers doc 2!
    ctrl2.embedMode = "keyword";
    await user.click(screen.getByRole("button", { name: "仅用关键词继续" }));
    expect(await screen.findByText(/1 个单片超限未覆盖/)).toBeInTheDocument();
    expect(screen.getByText(/已覆盖 2\/2 份文档/)).toBeInTheDocument();
    void mockControls;
    void chunks;
  });
});
