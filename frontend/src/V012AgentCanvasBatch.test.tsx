import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Batch } from "../bindings/github.com/iiishop/CoDesk/internal/workspace/models";
import { App } from "./App";
import { CropConfirmModal } from "./canvas/CropConfirmModal";
import { PersonalAgentDock } from "./components/PersonalAgentDock";
import { createMockCanvasClient } from "./test/mockCanvasClient";
import {
  createDefaultDesktopStatus,
  createStrictMockDesktopClient,
} from "./test/mockDesktopClient";
import { createMockEventClient } from "./test/mockEventClient";
import { createMockWorkspaceClient } from "./test/mockWorkspaceClient";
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
      modelStatus: READY_MODEL,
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

    const input = screen.getByLabelText("Personal Agent 指令输入");
    await user.type(input, "任务 A 提问{Enter}");
    expect(await screen.findByText("确认向远端模型发送本次提问")).toBeInTheDocument();
    expect(client.chat).not.toHaveBeenCalled();

    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole("button", { name: "停止本次回答" }));
    expect(await screen.findByText(/取消未确认/)).toBeInTheDocument();
    expect(screen.queryByText("已停止本次回答")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(client.batchesByTask).toHaveBeenCalledTimes(1));
    expect(client.chat).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/已查到 1 个关联批次/)).toBeInTheDocument();

    await user.type(input, "任务 B 提问{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认授权并发送" }));
    expect(await screen.findByText(/任务 B 正常回答/)).toBeInTheDocument();
    deferred.reject?.(new Error("late_task_a_network_failure"));
    await waitFor(() => {
      expect(screen.queryByText(/late_task_a_network_failure/)).not.toBeInTheDocument();
    });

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
    expect(await screen.findByText("确认向远端模型发送本次提问")).toBeInTheDocument();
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

  it("supports canvas free ask directly through unified PersonalAgentDock without duplicate blank-ask button or popup", async () => {
    const user = userEvent.setup();
    window.location.hash = "#/canvas";
    const { client: desktopClient } = createStrictMockDesktopClient(READY_STATUS);
    const { client: workspaceClient } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
    });
    const { client: canvasClient } = createMockCanvasClient({
      agent: {
        state: "ready",
        provider: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
        model: "deepseek-flash",
        supportsVision: true,
      },
    });
    const { client: eventClient } = createMockEventClient();

    render(
      <App
        client={desktopClient}
        workspaceClient={workspaceClient}
        canvasClient={canvasClient}
        eventClient={eventClient}
        activePollMs={60_000}
        idlePollMs={60_000}
      />,
    );

    const input = await screen.findByLabelText("Personal Agent 指令输入");
    await waitFor(() => {
      expect(screen.queryByText(/附带：当前画布/)).toBeNull();
      expect(screen.getByRole("button", { name: "询问画布" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "空白处自由提问" })).not.toBeInTheDocument();
    expect(screen.queryByText("在画布空白处向 Agent 提问")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "询问画布" }));
    await user.type(input, "按资料画一张发布流程图{Enter}");
    await user.click(await screen.findByRole("button", { name: "确认画布授权" }));

    await waitFor(() => {
      expect(canvasClient.ask).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "text_only", keys: [], confirmed: true }),
      );
    });
    await waitFor(() => {
      expect(workspaceClient.appendChatMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ sender: "user", text: "按资料画一张发布流程图" }),
      );
    });
  });

  it("handles single-item keep_existing with re-selection, dependent child cascade without passing child resolution, conflicted terminal state + latest, and compensation dual-value restores", async () => {
    const user = userEvent.setup();
    const conflictWithChildBatch: Batch = {
      batchId: "batch_conflict_full",
      rev: 1,
      task: "synth_full",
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
          baseRev: 2,
          before: {
            id: "rec_friday_existing",
            rev: 2,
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
        {
          id: "rec_child_followup",
          kind: "knowledge_record",
          title: "阻塞后续动作",
          depends: ["rec_friday"],
          target: "rec_child_existing",
          baseRev: 1,
          before: {
            id: "rec_child_existing",
            rev: 1,
            type: "type_delivery",
            title: "阻塞后续动作",
            body: "无",
            values: {},
          },
          body: "联系客户改期",
          values: {
            action: { text: "联系客户改期", layer: "inference", chunkId: "chk_new", quoteHash: "qh_2" },
          },
        },
      ],
      skipped: [],
    };

    // Part A: keep_existing cascades child & omits child resolution, AND conflicted terminal state shows latest without success toast
    const { client: ws1, mockControls: ctrl1 } = createMockWorkspaceClient({
      batches: [structuredClone(conflictWithChildBatch)],
    });
    const { client: eventClient } = createMockEventClient();
    const toast1 = vi.fn();

    const { unmount: unmount1 } = render(
      <InboxView
        eventClient={eventClient}
        workspace={ws1}
        params={new URLSearchParams("tab=batches&batch=batch_conflict_full")}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
        onToast={toast1}
      />,
    );

    expect(await screen.findByText("已有记录 · 原文依据（v2）")).toBeInTheDocument();
    expect(ws1.showBatch).toHaveBeenCalledWith("batch_conflict_full");

    // Pick keep_existing on parent -> child cascades & checkbox disabled, options stay visible for re-selection
    const keepButtons = screen.getAllByRole("button", { name: "保留已有记录" });
    await user.click(keepButtons[0]);
    expect(screen.getByText("已随「周五交付状态」级联剔除")).toBeInTheDocument();
    expect(screen.getByLabelText("选择变更项 阻塞后续动作")).toBeDisabled();

    // Re-select use_new then back to keep_existing to prove re-selection works
    await user.click(screen.getAllByRole("button", { name: "采用新资料内容" })[0]);
    await user.click(screen.getAllByRole("button", { name: "保留已有记录" })[0]);

    // Trigger conflicted terminal state on apply
    ctrl1.conflictBatchIds.add("batch_conflict_full");
    await user.click(screen.getByRole("button", { name: /批准所选 \(1\/2\)/ }));
    await waitFor(() => {
      // Child MUST NOT be in resolutions!
      expect(ws1.reviewBatch).toHaveBeenCalledWith(
        expect.objectContaining({
          batchId: "batch_conflict_full",
          action: "apply",
          skip: [],
          resolutions: { rec_friday: "keep_existing" },
        }),
      );
    });
    expect(await screen.findByText(/整批未生效/)).toBeInTheDocument();
    expect(screen.getByText(/并发最新值（v3）/)).toBeInTheDocument();
    expect(screen.queryByText(/选择处置方式/)).toBeNull();
    expect(toast1).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "批次变更已生效" }),
    );
    unmount1();

    // Part B: Actually APPLY rec_friday via use_new (not skipped!), then mark applied item edited, then revert -> compensation restores
    const { client: ws2, mockControls: ctrl2 } = createMockWorkspaceClient({
      batches: [structuredClone(conflictWithChildBatch)],
    });
    const { unmount: unmount2 } = render(
      <InboxView
        eventClient={eventClient}
        workspace={ws2}
        params={new URLSearchParams("tab=batches&batch=batch_conflict_full")}
        eventsTick={0}
        onNavigate={vi.fn()}
        onEventsMutated={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    await screen.findByText("已有记录 · 原文依据（v2）");
    await user.click(screen.getAllByRole("button", { name: "采用新资料内容" })[0]);
    await user.click(screen.getAllByRole("button", { name: "采用新资料内容" })[1]);
    await user.click(screen.getByRole("button", { name: /全部批准/ }));
    await waitFor(() => expect(ws2.reviewBatch).toHaveBeenCalledTimes(1));

    ctrl2.manuallyEditedRecordIds.add("rec_friday");
    await user.click(screen.getByRole("tab", { name: /已生效/ }));
    await user.click(await screen.findByRole("button", { name: "撤销此批次" }));
    await user.click(screen.getByRole("button", { name: "确认整批撤销" }));
    expect(await screen.findByText("已暂缓直接覆盖，已生成补偿撤销草案")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "打开补偿草案" }));
    expect((await screen.findAllByText("当前现值")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("拟恢复值").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("相对原批次已手动修改")).toBeInTheDocument();
    expect(screen.getByText(/确认前保留当前值/)).toBeVisible();
    unmount2();
  });

  it("decouples Embed from Chat binary split (zero duplicate Embed / zero OWNER_BUSY), paginates offset=0 & 32 delivering doc 2 counter-evidence chunk ID, clears budget_paused on keyword continue, and reports 0/N overflow honestly", async () => {
    const user = userEvent.setup();

    // 1. Model config A -> B drift blocks Embed & Chat
    const { client: wsDrift } = createMockWorkspaceClient({
      modelStatus: {
        provider: "openai-compatible",
        baseUrl: "https://model-a.example.com/v1",
        model: "model-A",
        hasKey: true,
        state: "ready",
      },
    });
    const { unmount: unmountDrift } = render(
      <DocumentsView
        workspace={wsDrift}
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
    const driftInput = document.querySelector('input[type="file"]:not([webkitdirectory])') as HTMLInputElement;
    await user.upload(driftInput, [new File(["doc A"], "a.txt", { type: "text/plain" })]);
    await user.click(await screen.findByRole("button", { name: "发起跨文档整理" }));
    expect(await screen.findByText(/model-A/)).toBeInTheDocument();
    await workspaceSetB(wsDrift);
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));
    expect(wsDrift.embed).not.toHaveBeenCalled();
    expect(wsDrift.chat).not.toHaveBeenCalled();
    expect(await screen.findByText(/model-B/)).toBeInTheDocument();
    unmountDrift();

    // 2. Embed(hybrid) + OWNER_BUSY 1s guard + Chat pre-send evidence_budget_exceeded: split ->
    //    ZERO duplicate Embed calls for split child windows, ListChunks offset=32, AND doc 2 counter chunk ID reaches Chat!
    const chatChunkIdsSeen: string[] = [];
    const embeddedChunkIdsSeen: string[] = [];
    let counterDocChunkId = "";

    const { client: wsSplit, chunks: splitChunks } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      embedMode: "hybrid",
      enforceEmbedRateLimitMs: 1000,
      onChat: async (req) => {
        if ((req.chunks?.length ?? 0) > 10) {
          throw new Error("evidence_budget_exceeded: serialized evidence exceeds 20000 bytes");
        }
        for (const id of req.chunks ?? []) chatChunkIdsSeen.push(id);
        return {
          text: "整理完成",
          evidence: { mode: "hybrid", citations: [], objects: [] },
          batch: null,
          truncated: false,
        };
      },
    });
    const origEmbedSplit = wsSplit.embed;
    wsSplit.embed = vi.fn(async (req) => {
      for (const id of req.chunks ?? []) embeddedChunkIdsSeen.push(id);
      return origEmbedSplit(req);
    });
    const origArchiveSplit = wsSplit.archiveBatch;
    wsSplit.archiveBatch = vi.fn(async (files) => {
      const res = await origArchiveSplit(files);
      const doc1 = res[0].result!.ref.id;
      const doc2 = res[1].result!.ref.id;
      // Add 35 extra chunks to doc1 (total 36 -> forces ListChunks offset=0 & offset=32)
      for (let i = 1; i <= 35; i += 1) {
        splitChunks.push({
          chunkId: `chk_long_${i}`,
          doc: doc1,
          rev: 1,
          section: `long.txt · #${i}`,
          start: i * 10,
          end: i * 10 + 10,
          quoteHash: `qh_l_${i}`,
          body: `long body ${i}`,
          score: 0.8,
        });
      }
      counterDocChunkId = `chk_${doc2}_1`;
      return res;
    });

    const { unmount: unmountSplit } = render(
      <DocumentsView
        workspace={wsSplit}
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
    const splitInput = document.querySelector('input[type="file"]:not([webkitdirectory])') as HTMLInputElement;
    await user.upload(splitInput, [
      new File(["long doc"], "long.txt", { type: "text/plain" }),
      new File(["counter evidence"], "counter.txt", { type: "text/plain" }),
    ]);
    await user.click(await screen.findByRole("button", { name: "发起跨文档整理" }));
    await user.click(screen.getByLabelText(/同时授权语义向量化/));
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));

    await waitFor(
      () => {
        expect(screen.getByText(/已覆盖 2\/2 份文档 · 37\/37 片段/)).toBeInTheDocument();
      },
      { timeout: 5000 },
    );
    // Paginated ListChunks offset=32 was called
    expect(wsSplit.listChunks).toHaveBeenCalledWith(expect.any(String), 32);
    // Every chunk ID was embedded AT MOST ONCE (zero duplicate Embed on split child windows -> zero OWNER_BUSY!)
    expect(embeddedChunkIdsSeen.length).toBe(new Set(embeddedChunkIdsSeen).size);
    expect(embeddedChunkIdsSeen.length).toBe(37);
    // Doc 2 counter-evidence chunk ID genuinely delivered to Chat!
    expect(chatChunkIdsSeen).toContain(counterDocChunkId);
    unmountSplit();

    // 3. keyword_budget_exceeded pause -> click 仅用关键词继续 -> MUST clear "已暂停 · 达预算上限" & switch to "仅关键词可搜"
    const { client: wsBudget } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      embedMode: "keyword_budget_exceeded",
    });
    const { unmount: unmountBudget } = render(
      <DocumentsView
        workspace={wsBudget}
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
    const budgetInput = document.querySelector('input[type="file"]:not([webkitdirectory])') as HTMLInputElement;
    await user.upload(budgetInput, [new File(["doc"], "b.txt", { type: "text/plain" })]);
    await user.click(await screen.findByRole("button", { name: "发起跨文档整理" }));
    await user.click(screen.getByLabelText(/同时授权语义向量化/));
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));

    expect(await screen.findByText("已暂停 · 达预算上限")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "仅用关键词继续" }));

    await waitFor(() => {
      expect(screen.queryByText("已暂停 · 达预算上限")).not.toBeInTheDocument();
      expect(screen.getByText("仅关键词可搜")).toBeInTheDocument();
      expect(screen.getByText(/已覆盖 1\/1 份文档 · 1\/1 片段/)).toBeInTheDocument();
    });
    unmountBudget();

    // 4. All single chunks rejected with evidence_budget_exceeded: (0/N) -> MUST NOT toast "未发现需要变更的新提案"
    const toastZero = vi.fn();
    const { client: wsZero } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      onChat: async () => {
        throw new Error("evidence_budget_exceeded: single chunk exceeds 20000 bytes");
      },
    });
    render(
      <DocumentsView
        workspace={wsZero}
        params={new URLSearchParams()}
        refreshTick={0}
        canRunAgent={true}
        onContextChange={vi.fn()}
        onTriggerExtract={vi.fn()}
        onNavigate={vi.fn()}
        onMutated={vi.fn()}
        onToast={toastZero}
      />,
    );
    const zeroInput = document.querySelector('input[type="file"]:not([webkitdirectory])') as HTMLInputElement;
    await user.upload(zeroInput, [new File(["oversized"], "huge.txt", { type: "text/plain" })]);
    await user.click(await screen.findByRole("button", { name: "发起跨文档整理" }));
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));

    await waitFor(() => {
      expect(toastZero).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "未能完成整理：全部片段均超出单次证据上限，未执行推理",
          tone: "error",
        }),
      );
    });
    expect(toastZero).not.toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("未发现需要变更的新提案"),
      }),
    );
  });

  it("isolates paused synthesis/embed/consent state when closing or replacing archive batch (Sentinel switch.cjs regression)", async () => {
    const user = userEvent.setup();
    const chatChunksSubmitted: string[] = [];
    let longDocChunkId = "";
    let counterDocChunkId = "";

    const { client: wsSwitch } = createMockWorkspaceClient({
      modelStatus: READY_MODEL,
      embedMode: "keyword_budget_exceeded",
      onChat: async (req) => {
        for (const id of req.chunks ?? []) chatChunksSubmitted.push(id);
        return {
          text: "整理完成",
          evidence: { mode: "keyword", citations: [], objects: [] },
          batch: null,
          truncated: false,
        };
      },
    });
    const origArchive = wsSwitch.archiveBatch;
    wsSwitch.archiveBatch = vi.fn(async (files) => {
      const res = await origArchive(files);
      if (files[0]?.name === "long.txt") {
        longDocChunkId = `chk_${res[0].result!.ref.id}_1`;
      } else if (files[0]?.name === "counter.txt") {
        counterDocChunkId = `chk_${res[0].result!.ref.id}_1`;
      }
      return res;
    });

    render(
      <DocumentsView
        workspace={wsSwitch}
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

    // 1. Batch 1 (long.txt): opt into Embed -> hits keyword_budget_exceeded pause
    const fileInput = document.querySelector('input[type="file"]:not([webkitdirectory])') as HTMLInputElement;
    await user.upload(fileInput, [new File(["long content"], "long.txt", { type: "text/plain" })]);
    await user.click(await screen.findByRole("button", { name: "发起跨文档整理" }));
    await user.click(screen.getByLabelText(/同时授权语义向量化/));
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));
    expect(await screen.findByText("已暂停 · 达预算上限")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "仅用关键词继续" })).toBeInTheDocument();

    // 2. Close progress bar and upload new Batch 2 (counter.txt)
    await user.click(screen.getByRole("button", { name: "关闭归档进度条" }));
    await user.upload(fileInput, [new File(["counter content"], "counter.txt", { type: "text/plain" })]);

    // Old paused state & continue button MUST NOT bleed into Batch 2!
    expect(await screen.findByText(/已归档 1 份资料/)).toBeInTheDocument();
    expect(screen.queryByText("已暂停 · 达预算上限")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "仅用关键词继续" })).not.toBeInTheDocument();

    // 3. Synthesize Batch 2 -> ONLY counter.txt chunk ID sent to Chat, ZERO long.txt chunk IDs!
    await user.click(screen.getByRole("button", { name: "发起跨文档整理" }));
    await user.click(screen.getByRole("button", { name: "确认授权并开始整理" }));

    await waitFor(() => {
      expect(chatChunksSubmitted).toContain(counterDocChunkId);
    });
    expect(chatChunksSubmitted).not.toContain(longDocChunkId);
  });
});

async function workspaceSetB(ws: ReturnType<typeof createMockWorkspaceClient>["client"]) {
  await ws.setModelConfig({
    provider: "openai-compatible",
    baseUrl: "https://model-b.example.com/v1",
    model: "model-B",
    apiKey: "sk-new-key",
    clearKey: false,
  });
}
