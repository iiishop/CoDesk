// Uses the App harness and synthetic Wails responses, never a live workspace.
const assert = require("node:assert/strict");
const path = require("node:path");
const { withDockPage } = require("./canvas-dock.cjs");
const external = [];
withDockPage(
  async (page, completed, size) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const button = (name) => page.getByRole("button", { name, exact: true });
    const filter = page.getByLabel("交办筛选");
    const shot = async (name, el) => {
      await el.waitFor();
      assert.ok(
        await el.evaluate(
          (e) =>
            e.scrollWidth <= e.clientWidth + 1 &&
            e.getBoundingClientRect().right <= innerWidth + 1,
        ),
      );
      if (process.env.SHOTS)
        await page.screenshot({
          path: path.join(process.env.SHOTS, name + ".png"),
        });
    };
    await page.goto("http://localhost/documents#/documents");
    await page.getByLabel("Personal Agent 指令输入").waitFor();
    await page.evaluate(() => {
      const w = window.workspace;
      const work = { kind: "work_item", id: "plan", revision: 5 };
      const source = {
        messageId: "m",
        task: "assignment_1",
        body: "CTO 让我周五前提交调研方案并向市场部汇报。",
        zone: "Asia/Shanghai",
        at: "2026-12-14T10:00:00+08:00",
        intent: "assignment",
      };
      const row = {
        id: "main",
        kind: "work",
        title: "提交调研方案",
        due: "2026-12-18",
        parent: "",
        blockedBy: [],
        matches: [],
        distinct: false,
        quote: source.body,
        selected: true,
        roles: [],
        waits: [],
        deliverable: "调研方案",
      };
      const detail = {
        work,
        source,
        row,
        batchId: "origin",
        flags: ["assigned", "report", "completed"],
        checked: false,
        status: "done",
      };
      const item = {
        ref: work,
        title: row.title,
        status: "done",
        priority: "",
        ownerId: "",
        goal: "",
        acceptance: "",
        blockedBy: [],
        blocks: [],
        createdAt: source.at,
        updatedAt: source.at,
        externalPhase: "",
        providerId: "",
      };
      w.listWorkItems = async () => [item];
      w.assignmentDetails = async () => [detail];
      w.queryAssignments = async (q, day) => {
        if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw Error();
        if (q === "waiting") return [];
        if (!["", "report", "哪些做完但未汇报"].includes(q)) throw Error();
        return [detail];
      };
      let batch;
      w.proposeChange = async (op, change, evidence) => {
        if (
          !op ||
          change.kind !== "due" ||
          change.target.id !== "plan" ||
          change.target.revision !== 5 ||
          change.value !== "2026-12-25" ||
          !evidence
        )
          throw Error();
        const assignment = {
          ...row,
          quote: evidence,
          change: { ...change, before: row.due },
          matches: [
            {
              ref: work,
              title: row.title,
              due: row.due,
              assignor: "CTO",
              deliverable: row.deliverable,
              reason: "同一对话",
            },
          ],
        };
        batch = {
          batchId: "followup",
          rev: 1,
          digest: "1",
          state: "pending",
          task: "assignment_2",
          assignmentSource: {
            ...source,
            task: "assignment_2",
            body: evidence,
            at: "2026-12-17T10:00:00+08:00",
          },
          skipped: [],
          items: [
            {
              kind: "assignment",
              assignment,
              title: row.title,
              id: row.id,
              body: "",
            },
          ],
        };
        return batch;
      };
      w.showBatch = async (id) => {
        if (id !== batch?.batchId) throw Error();
        return structuredClone(batch);
      };
      w.listBatches = async (state) =>
        batch && (!state || state === "pending")
          ? [{ ...batch, itemCount: 1 }]
          : [];
      location.hash = "#/workspace";
    });
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await filter.selectOption("waiting");
      await page.getByText("暂无符合条件的交办事项。").waitFor();
      completed.push(`${size()}-waiting`);
      await button("清除筛选").click();
      await filter.selectOption("report");
      await button("提交调研方案").first().waitFor();
      completed.push(`${size()}-report`);
      const input = page.getByLabel("Personal Agent 指令输入");
      await input.fill("哪些做完但未汇报");
      await button("查询交办").click();
      await page.getByText("查看来源", { exact: true }).click();
      await shot("query-" + width, page.getByRole("dialog"));
      await page.keyboard.press("Escape");
      assert.equal(await input.inputValue(), "哪些做完但未汇报");
      await input.fill("");
      completed.push(`${size()}-query`);
    }
    await button("提交调研方案").first().click();
    await page.waitForURL(/workitems/);
    await page.setViewportSize({ width: 1440, height: 900 });
    await filter.selectOption("report");
    await page.getByText("共 1 项", { exact: true }).waitFor();
    await button("记录跟进").click();
    await page.getByLabel("变更字段").selectOption("due");
    await page.getByLabel("新截止日期").fill("2026-12-25");
    await page.getByLabel("依据", { exact: true }).fill("CTO 改为下周五");
    await button("生成待审建议").click();
    await page.getByText("2026-12-25", { exact: true }).waitFor();
    completed.push(`${size()}-due`);
    for (const [width, height] of [
      [1440, 900],
      [760, 980],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await page.locator(".as-name").first().click();
      await shot("diff-" + width, page.locator(".as-diff").first());
      completed.push(`${size()}-diff`);
    }
    assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
  },
  { external },
).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
