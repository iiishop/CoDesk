// Offline App with a controlled sequence of model decisions. No external model,
// network or semantic matching. PW points at the installed Playwright module.
import assert from "node:assert/strict";
import { withDockPage } from "../../tests/canvas-dock.cjs";

const external = [];
await withDockPage(
  async (page, completed) => {
    page.setDefaultTimeout(5500);
    await page.goto("http://localhost/documents#/workspace");
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    const input = page.getByLabel("Personal Agent 指令输入");
    await click("会话");
    await click("新建会话");
    await page
      .getByRole("dialog", { name: "切换会话" })
      .waitFor({ state: "detached" });
    await page.evaluate(() => {
      const ws = window.workspace;
      window.plans = [];
      window.sent = [];
      window.searches = 0;
      const plan = ws.planChat;
      const search = ws.searchChat;
      ws.searchChat = (...args) => {
        window.searches++;
        return search(...args);
      };
      ws.planChat = async (q) => {
        const step = window.sent.length;
        const source = { kind: "field", id: "demo", revision: 1, part: "name" };
        const next = await plan({
          ...q,
          sources: step === 1 ? [source] : q.sources,
          lookupOf: undefined,
        });
        const memory = step === 2 ? ["prior"] : undefined;
        const result = {
          ...next,
          request: {
            ...next.request,
            ...(q.lookupOf ? { lookupOf: q.lookupOf } : {}),
            memory,
          },
          context: memory
            ? [
                {
                  kind: "user",
                  sessionId: q.sessionId,
                  id: "prior",
                  text: "合成原话乙",
                  created: 123,
                },
              ]
            : [],
          incomplete: step === 1,
        };
        // Go omits empty request slices and emits null for nil plan slices.
        if (!result.request.sources?.length) delete result.request.sources;
        if (!result.request.excluded?.length) delete result.request.excluded;
        if (!result.request.manualOnly) delete result.request.manualOnly;
        if (!memory) {
          delete result.request.memory;
          delete result.context;
        }
        if (!result.parts?.length) result.parts = null;
        result.blocked = result.reasons = null;
        window.plans.push({ q, result });
        return result;
      };
      ws.chat = async (q) => {
        window.sent.push(q);
        return {
          lookup: window.sent.length < 3,
          text: "合成答复" + window.sent.length,
          evidence: { mode: "keyword", citations: [], objects: [] },
          truncated: false,
        };
      };
    });
    const count = () => page.evaluate(() => window.sent.length);
    const send = async (n) => {
      assert.equal(await count(), n - 1);
      await click("确认授权并发送");
      await page.getByText("合成答复" + n, { exact: true }).waitFor();
      assert.equal(await count(), n);
    };
    await input.fill("上次跟高校聊的联合实验室现在卡在哪，等谁答复？");
    await input.press("Enter");
    assert.equal(await count(), 0);
    await click("确认授权并发送");
    await page.getByText("合成答复3", { exact: true }).waitFor();
    assert.equal(await count(), 3);
    await page.getByText("本轮取材 · 3 次调用").click();
    await page
      .locator(".cd-plan-question")
      .filter({ hasText: "林晨" })
      .waitFor();
    await page.locator(".cd-plan-question").filter({hasText:"林晨"}).getByText(/来源 1/).waitFor();
    await page.getByText("合成原话乙", { exact: true }).waitFor();
    await page.getByText("仅使用了部分资料").waitFor();
    completed.push("partial");
    await page.evaluate(() => {
      location.hash = "#/workitems";
    });
    await page
      .locator('[aria-current="page"]')
      .filter({ hasText: "工作事项" })
      .first()
      .waitFor();
    await input.click();
    assert.equal(await page.getByText("预览模型申请的资料").count(), 0);
    completed.push("workitems");
    await input.fill("那我答应他们什么了？");
    await input.press("Enter");
    await send(4);
    const { plans, sent, searches } = await page.evaluate(() => ({
      plans: window.plans,
      sent: window.sent,
      searches: window.searches,
    }));
    assert.equal(searches, 0);
    assert.equal(plans.length, 4);
    assert.equal(new Set(sent.map((q) => q.task)).size, 4);
    for (const [i, { q, result }] of plans.entries()) {
      assert.equal(q.sessionId, "chat_session_2");
      assert.deepEqual(q.sources, []);
      assert.equal(q.memory, undefined);
      assert.equal(q.reviewOf, undefined);
      assert.equal(
        q.lookupOf,
        i === 1 || i === 2 ? sent[i - 1].task : undefined,
      );
      assert.equal(q.includeHistory, true);
      assert.equal(sent[i].includeHistory, true);
      if (i < 3) assert.equal(q.question, sent[0].question);
      assert.deepEqual(sent[i], { ...result.request, confirmed: true });
      completed.push(`plan-${i}`);
    }
    assert.deepEqual(sent[2].memory, ["prior"]);
    assert.equal(sent[2].sources, undefined);
    assert.equal(sent[0].memory, undefined);
    assert.equal(sent[0].sources, undefined);
    completed.push("memory");
    console.log(JSON.stringify({ plans, sent, searches }));

    // Chromium IME and keyless insertion. Neither simulates microphone start.
    const cdp = await page.context().newCDPSession(page);
    const confirm = page.getByRole("button", { name: "确认授权并发送" });
    await page.evaluate(() => {
      window.workspace.chat = async () =>
        new Promise((resolve) => {
          window.release = resolve;
        });
    });
    await input.fill("整理纪要");
    await input.press("Enter");
    await confirm.click();
    await page.waitForFunction(() => !!window.release);
    assert.ok(
      await input.evaluate(
        (el) => !el.readOnly && el === document.activeElement,
      ),
    );
    for (const scenario of ["ime", "keyless"]) {
      await input.fill("");
      await input.evaluate((el) => {
        window.observed = [];
        for (const type of [
          "compositionstart",
          "beforeinput",
          "input",
          "keydown",
        ])
          el.addEventListener(
            type,
            () => window.observed.push([type, el.value.length]),
            { once: true },
          );
      });
      if (scenario === "ime") {
        await cdp.send("Input.imeSetComposition", {
          text: "bao",
          selectionStart: 3,
          selectionEnd: 3,
        });
        await cdp.send("Input.insertText", { text: "报" });
      } else {
        await page.keyboard.insertText("周五回访");
      }
      await confirm.waitFor({ state: "detached" });
      assert.deepEqual(await page.evaluate(() => window.observed[0]), [
        scenario === "ime" ? "compositionstart" : "beforeinput",
        0,
      ]);
      assert.equal(
        await input.inputValue(),
        scenario === "ime" ? "报" : "周五回访",
      );
      assert.equal(await count(), 4);
      completed.push(scenario);
    }
    await page.reload();
    await page.waitForFunction(() => !!window.workspace);
    await page.evaluate(() => {
      const ws = window.workspace;
      const state = {
        sessionId: "chat_session_2",
        seq: 0,
        epoch: 0,
        inputs: [],
        tasks: [],
        receipts: [],
      };
      const snapshot = () => structuredClone(state);
      const item = {
        goal: "",
        acceptance: "",
        priority: "normal",
        ownerId: "",
        blockedBy: [],
        blocks: [],
        createdAt: "",
        updatedAt: "",
        externalPhase: "",
        providerId: "",
        title: "跟进样品寄送",
        status: "todo",
        ref: { kind: "work_item", id: "sample", revision: 1 },
      };
      ws.listWorkItems = async () => [item];
      window.confirmations = 0;
      window.pauses = [];
      window.calls = [];
      ws.flow = {
        ChatFlow: async () => {
          if (window.failRead) throw Error("offline");
          return snapshot();
        },
        PauseChat: async (...args) => {
          window.pauses.push(args);
          for (const row of state.receipts) {
            if (row.state === "pending") row.state = "stopped";
          }
          state.epoch++;
          state.paused = true;
          return snapshot();
        },
        ResumeChat: async () => {
          state.epoch++;
          state.paused = false;
          return snapshot();
        },
        PreviewChatWork: async (_, epoch, target) => {
          if (epoch !== state.epoch || state.paused) throw Error();
          const row = {
            ticket: "pending" + state.receipts.length,
            target,
            title: item.title,
            before: item.status,
            state: "pending",
            at: 1797296400 + state.receipts.length * 60,
          };
          state.receipts.push(row);
          return structuredClone(row);
        },
        ConfirmChatWork: async (_, ticket) => {
          window.confirmations++;
          state.receipts.find((row) => row.ticket === ticket).state =
            "accepted";
          throw Error("lost");
        },
        SubmitChatInput: async (session, id, seq, text) => {
          state.seq = seq;
          state.epoch++;
          state.inputs.push({ id, seq, text });
          return snapshot();
        },
        DecideChatInput: async () => {
          state.paused = false;
          state.tasks = [
            {
              id: "minutes",
              revision: state.seq,
              audience: "selected",
              question: "整理研发部纪要，周五回访",
              note: "报价仅本人",
              state: "ready",
            },
          ];
          return snapshot();
        },
      };
      const catalog = ws.disclosure.AccessCatalog;
      ws.disclosure.AccessCatalog = async () => ({
        ...(await catalog()),
        identities: [
          { selector: { kind: "person", id: "p" }, label: "林晨" },
          {
            selector: { kind: "team", id: "rd" },
            label: "研发部",
            memberIds: ["p"],
          },
        ],
      });
      ws.chat = async (q) => {
        window.calls.push(q);
        return {
          text:
            "周五回访，确认试用反馈。" + "跟进样品进度，核对安排。".repeat(65),
          evidence: { citations: [], objects: [] },
        };
      };
    });
    await click("会话");
    await click("新建会话");
    await page
      .getByRole("dialog", { name: "切换会话" })
      .waitFor({ state: "detached" });
    for (const line of ["整理研发部纪要", "报价仅本人", "再补周五回访"]) {
      await input.fill(line);
      await input.press("Enter");
      assert.equal(await input.inputValue(), "");
    }
    await page.getByRole("button", { name: /已接收 3 句.*查看/ }).click();
    await click("研发部 · 1 人");
    const article = page.getByRole("article", { name: "部门预览" });
    await article.getByText("周五回访，确认试用反馈。").waitFor();
    assert.ok(!(await article.innerText()).includes("报价"));
    const { calls, pauses } = await page.evaluate(() => ({
      calls: window.calls,
      pauses: window.pauses,
    }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].flowRevision, 3);
    assert.ok(!JSON.stringify(calls).includes("报价"));
    assert.equal(pauses.length, 3);
    assert.ok(
      pauses.every((args) => args.length === 2 && !args[1].includes("报价")),
    );
    for (const [width, height] of [
      [1440, 900],
      [390, 720],
      [320, 360],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      assert.ok(
        await article.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      assert.ok(await input.isEditable());
      if (process.env.SHOTS)
        await page.screenshot({
          path: process.env.SHOTS + "/flow-" + width + ".png",
        });
      completed.push("flow-" + width);
    }
    await page.setViewportSize({ width: 390, height: 720 });
    // Let the 320×360 -> 390×720 resize reach the dock before measuring.
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    const shot = async (name) => {
      if (process.env.SHOTS)
        await page.screenshot({
          path: process.env.SHOTS + "/" + name + ".png",
        });
    };
    const body = page.locator(".cd-dock-chat-body");
    const scroll = () => body.evaluate((el) => el.scrollTop);
    const note = page.getByRole("button", { name: "查看本人备注" });
    await body.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await note.focus();
    await shot("22-note");
    const position = await scroll();
    assert.ok(position > 200);
    await note.press("Enter");
    assert.equal(await article.count(), 0);
    await click("返回当前稿");
    await shot("23-return");
    assert.ok(Math.abs((await scroll()) - position) < 2);
    assert.ok(await note.evaluate((el) => el === document.activeElement));
    await note.press("Enter");
    await page.keyboard.press("Escape");
    assert.ok(await note.evaluate((el) => el === document.activeElement));
    completed.push("flow-note");
    await page.getByText("更换受众", { exact: true }).click();
    await click("林晨 · 1 人");
    const person = page.getByRole("article", { name: "个人预览" });
    await person.waitFor();
    await body.evaluate((el) => {
      el.scrollTop = 0;
    });
    assert.match(await person.innerText(), /林晨/);
    await shot("20-person");
    await page.getByText("更换受众", { exact: true }).click();
    await click("研发部 · 1 人");
    await article.waitFor();
    await body.evaluate((el) => {
      el.scrollTop = 0;
    });
    assert.match(await article.innerText(), /研发部 · 1 人/);
    await shot("21-team");
    assert.deepEqual(
      await page.evaluate(() =>
        window.calls.map((q) => [
          q.audienceTarget.selector.kind,
          q.audienceTarget.label,
          q.audience,
        ]),
      ),
      [
        ["team", "研发部", ["p"]],
        ["person", "林晨", ["p"]],
        ["team", "研发部", ["p"]],
      ],
    );
    completed.push("flow-identity");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /草稿就绪/ }).click();
    await article.waitFor();
    completed.push("flow-reopen");
    await page.setViewportSize({ width: 390, height: 720 });
    const preview = async () => {
      await page.getByText("核对待办事项", { exact: true }).click();
      await click("预览完成「跟进样品寄送」");
      await page.getByText("确认标记完成", { exact: true }).waitFor();
    };
    await preview();
    await input.focus();
    await page.keyboard.insertText("先不要改");
    await page.getByText(/已拦截，事项未修改/).waitFor();
    await input.fill("");
    assert.equal(
      await page.getByText("确认标记完成", { exact: true }).count(),
      0,
    );
    assert.equal(await page.evaluate(() => window.confirmations), 0);
    if (process.env.SHOTS)
      await page.screenshot({ path: process.env.SHOTS + "/stopped-390.png" });
    completed.push("flow-fence");
    await preview();
    await page.evaluate(() => {
      window.failRead = true;
    });
    await shot("14-confirm");
    await page.keyboard.press("Enter");
    const check = page.getByRole("button", { name: "核对回执" });
    await check.waitFor();
    const visibleFocus = async (button) =>
      assert.ok(
        await button.evaluate((el) => {
          const r = el.getBoundingClientRect(),
            b = el.closest(".cd-dock-chat-body").getBoundingClientRect();
          return (
            el === document.activeElement &&
            r.top >= b.top &&
            r.bottom <= b.bottom
          );
        }),
      );
    await visibleFocus(check);
    const card = page.getByRole("region", { name: "本次事项" });
    assert.match(await card.innerText(), /跟进样品寄送/);
    assert.doesNotMatch(await card.innerText(), /已拦截/);
    assert.ok(!(await page.getByText(/已拦截，事项未修改/).isVisible()));
    await shot("15-lost");
    await check.press("Enter");
    await visibleFocus(check);
    await page.evaluate(() => {
      window.failRead = false;
    });
    await check.press("Enter");
    await page.getByText(/已标记完成/).waitFor();
    assert.equal(await page.evaluate(() => window.confirmations), 1);
    if (process.env.SHOTS)
      await page.screenshot({ path: process.env.SHOTS + "/accepted-390.png" });
    await visibleFocus(page.getByRole("button", { name: "打开事项" }));
    completed.push("flow-receipt");
    await page.keyboard.press("Escape");
    const long = "访".repeat(1366);
    await input.fill(long);
    await input.press("Enter");
    assert.equal(await input.inputValue(), long);
    await shot("28-oversize");
    await input.fill(long.slice(1) + "a");
    await input.press("Enter");
    await input.fill("周五回访");
    await input.press("Enter");
    await page.getByRole("button", { name: /已接收 5 句.*查看/ }).waitFor();
    const rows = await page.evaluate(async () =>
      (await window.workspace.flow.ChatFlow()).inputs.slice(3),
    );
    assert.deepEqual(
      rows.map((r) => [r.seq, r.text]),
      [
        [4, long.slice(1) + "a"],
        [5, "周五回访"],
      ],
    );
    completed.push("flow-limit");

    // Reproduce the stale second revision beside an unlinked clarification,
    // then a failed private draft beside a successful independent lookup.
    await page.setViewportSize({ width: 1000, height: 680 });
    await page.evaluate(() => {
      const ws = window.workspace;
      const decide = ws.flow.DecideChatInput;
      ws.flow.DecideChatInput = async (...args) => {
        const state = await decide(...args);
        const minutes = {
          ...state.tasks[0],
          question: "整理南湾走访纪要",
          revision: 2,
        };
        const own = { ...minutes, audience: "private", note: "" };
        state.tasks =
          state.seq === 6
            ? [
                minutes,
                {
                  ...own,
                  id: "conflict",
                  state: "clarify",
                  question:
                    "同一任务有多项冲突的变更，请说明希望保留哪项修改。",
                },
              ]
            : [
                {
                  ...own,
                  revision: 3,
                  question: "只写本人草稿，整份南湾纪要仅我本人可见。",
                },
                { ...own, id: "location", question: "北岸样机归还在哪个区？" },
              ];
        return state;
      };
      window.visitCalls = [];
      ws.chat = async (q) => {
        window.visitCalls.push(q.flowTask);
        if (window.visitCalls.length === 1) throw Error("restricted");
        return {
          text:
            q.flowTask === "location"
              ? "北岸样机归还在仓库 B 区"
              : "南湾试用三台记录仪，周五上午回访问续航、导出速度和电池能否更换。",
          evidence: { citations: [], objects: [] },
        };
      };
    });
    await input.fill("整份先只留给我，撤下部门预览。");
    await input.press("Enter");
    await page.getByRole("button", { name: /需要核对.*查看/ }).click();
    await page.getByText("受众选择已暂停").waitFor();
    assert.equal(await body.getByRole("article").count(), 0);
    assert.equal(
      await page.getByRole("button", { name: "研发部 · 1 人" }).count(),
      0,
    );
    await shot("conflict");
    await click("补充说明");
    await input.fill("周五回访再问一下电池能不能换。");
    await input.press("Enter");
    await body.getByText("北岸样机归还在仓库 B 区").waitFor();
    assert.equal(await body.getByRole("article").count(), 1);
    await shot("missing");
    await click("重试本项");
    await body
      .getByRole("article")
      .filter({ hasText: "南湾试用三台记录仪" })
      .waitFor();
    assert.deepEqual(await page.evaluate(() => window.visitCalls), [
      "minutes",
      "location",
      "minutes",
    ]);
    assert.equal(await body.getByRole("article").count(), 2);
    await shot("recovered");
    completed.push("flow-conflict-retry");
  },
  { offline: true, external },
);
assert.deepEqual(external, []);
