// PW=/path/to/playwright SHOTS=/path/to/screenshots node tests/assignment.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { withDockPage } = require("./canvas-dock.cjs");
const external = [];
withDockPage(
  async (page, completed, size) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    async function shot(name) {
      const el = page.locator(".assignment.cd-batch-card").first();
      await el.waitFor();
      await page.evaluate(() => document.fonts.ready);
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
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("http://localhost/documents#/workspace");
    await page
      .getByLabel("Personal Agent 指令输入")
      .fill(
        "CTO 让我周五前提交调研方案并向市场部汇报，李工协作，王工答应周三给我资料，技术总监验收。提交前先核对参数。另帮我安排周末和小林的约会，具体时间再定。",
      );
    await page.evaluate(() => {
      const w = window.workspace;
      const ref = { kind: "conversation_message", id: "source", revision: 1 };
      const person = (role, name) => ({
        role,
        name,
        candidates: [],
        entity: null,
      });
      const row = (id, title, parent = "", kind = "work") => ({
        id,
        title,
        kind,
        parent,
        selected: true,
        quote: title,
        blockedBy: [],
        matches: [],
        distinct: false,
        due: "",
        deliverable: "",
        roles: [],
        waits: [],
      });
      const main = row("main", "提交调研方案");
      Object.assign(main, {
        due: "2026-12-18",
        deliverable: "调研方案",
        roles: [
          person("assignor", "CTO"),
          person("owner", "我"),
          {
            ...person("collaborator", "李工"),
            candidates: [
              { kind: "entity", id: "a", revision: 1 },
              { kind: "entity", id: "b", revision: 1 },
            ],
          },
          person("reporter", "市场部"),
          person("acceptor", "技术总监"),
        ],
        waits: [
          {
            person: person("waiting", "王工"),
            expected: "2026-12-16",
            body: "调研资料",
            status: "waiting",
            promise: { kind: "commitment", id: "p", revision: 1 },
            link: false,
            quote: "王工答应周三给我资料",
          },
        ],
      });
      let batch, source;
      const append = w.appendChatMessage;
      w.appendChatMessage = async (session, m) => {
        await append(session, m);
        source = {
          task: m.task,
          body: m.text,
          messageId: m.id,
          intent: "assignment",
        };
      };
      w.recordAssignment = async (s, id, at, zone) => {
        if (!source || source.messageId !== id) throw Error();
        Object.assign(source, { at, zone });
        return ref;
      };
      let bindings = [],
        preview;
      w.disclosure.PreviewAccess = async (draft) => {
        if (
          draft.version !== "v0" ||
          draft.bindings.length !== 1 ||
          draft.bindings[0].ref.id !== ref.id ||
          draft.bindings[0].ai !== "models" ||
          draft.bindings[0].models[0] !== "test"
        )
          throw Error();
        preview = draft;
        return {
          token: "review",
          changes: [{ ref, before: null, after: null }],
        };
      };
      w.disclosure.ConfirmAccess = async (token) => {
        if (token !== "review" || !preview) throw Error();
        bindings = preview.bindings;
      };
      w.disclosure.AccessCatalog = async () => ({
        model: "合成模型",
        channel: "test",
        items: [{ ref, label: "原话", selectable: true }],
        identities: [],
        draft: {
          version: bindings.length ? "v1" : "v0",
          scopes: [],
          projects: [],
          bindings,
        },
      });
      w.listEntities = async () =>
        ["研发部", "运营部"].map((organizationName, i) => ({
          name: "李工",
          organizationName,
          ref: { kind: "entity", id: i ? "b" : "a", revision: 1 },
        }));
      function update(rows) {
        batch = {
          batchId: "batch",
          task: source.task,
          assignmentSource: source,
          state: "pending",
          rev: (batch?.rev ?? 0) + 1,
          digest: crypto.randomUUID(),
          skipped: [],
          items: rows.map((assignment) => ({
            assignment,
            id: assignment.id,
            title: assignment.title,
            kind: "assignment",
            body: "",
          })),
        };
        return structuredClone(batch);
      }
      w.suggestAssignment = async (req) => {
        window.request = req;
        return update([
          main,
          row("prep", "整理调研资料", "main", "child"),
          {
            ...row("report", "向市场部汇报", "main", "child"),
            blockedBy: ["prep"],
          },
          row("check", "核对调研参数", "main", "check"),
          row("date", "安排和小林的约会"),
        ]);
      };
      w.editAssignment = async (q) => {
        if (
          q.digest !== batch.digest ||
          q.rev !== batch.rev ||
          !q.operationId ||
          q.rows.length !== 5
        )
          throw Error();
        return update(q.rows);
      };
      window.actions = [];
      w.reviewBatch = async (q) => {
        if (
          q.batchId !== batch.batchId ||
          q.digest !== batch.digest ||
          q.rev !== batch.rev ||
          !q.operationId ||
          q.skip?.length !== 0
        )
          throw Error();
        window.actions.push(q.action);
        if (q.action === "apply" && batch.state === "pending") {
          batch.applied = Object.fromEntries(
            batch.items
              .filter(
                (it) =>
                  it.assignment.selected && it.assignment.kind !== "check",
              )
              .map((it) => [
                it.id,
                { id: it.id, kind: "work_item", revision: 1 },
              ]),
          );
          batch.state = "applied";
        } else if (q.action === "revert" && batch.state === "applied")
          batch.state = "reverted";
        else throw Error();
        batch.rev++;
        return structuredClone(batch);
      };
      w.showBatch = async () => structuredClone(batch);
      w.listBatches = async (state) =>
        batch && (!state || state === batch.state)
          ? [
              {
                batchId: "batch",
                rev: batch.rev,
                state: batch.state,
                digest: batch.digest,
                task: batch.task,
                itemCount: 5,
              },
            ]
          : [];
      w.batchesByTask = async (task) =>
        task === batch?.task ? w.listBatches("") : [];
    });
    await click("整理交办");
    const permission = page
      .locator(".cd-dock-chat-body .assignment")
      .getByText("知悉范围", { exact: true });
    await permission.waitFor();
    assert.equal(await page.getByText("确认仅处理这条原话").count(), 0);
    await permission.click();
    await page.getByLabel("AI 处理许可").selectOption("models");
    await click("预览授权变化");
    assert.equal(await page.evaluate(() => window.request), undefined);
    await click("确认应用");
    await page.getByText("已应用，已重新读取当前权限。").waitFor();
    await page
      .locator("dialog.access")
      .getByText("关闭", { exact: true })
      .click();
    await click("确认仅处理这条原话");
    await page
      .locator(".cd-dock-chat-body .assignment")
      .getByRole("button", { name: "待审批与提醒" })
      .click();
    await page.locator(".cd-batch-panel").getByText("确认交办事项").waitFor();
    await shot("wide");
    completed.push(`${size()}-consent`);
    async function checkPeople(scope, labels, name) {
      const expected = labels.join("、");
      async function check() {
        const value = scope
          .locator("dl")
          .first()
          .getByText("协作人", { exact: true })
          .locator("+ dd");
        await scope.getByText(expected, { exact: true }).first().waitFor();
        assert.deepEqual((await value.innerText()).split("、"), labels);
      }
      await check();
      await scope.getByRole("button", { name: "核对所选内容" }).click();
      await scope.locator(".as-preview").waitFor();
      await check();
      if (name) await shot(name);
      await scope.getByRole("button", { name: "返回修改" }).click();
      await scope.locator(".as-columns").waitFor();
      await check();
    }
    const panel = page.locator(".cd-batch-panel .assignment");
    async function both(labels, name) {
      await checkPeople(panel, labels, name);
      completed.push(`panel-${name || "unresolved"}`);
      await click("回到消息");
      const chat = page.locator(".cd-dock-chat-body .assignment");
      await checkPeople(chat, labels);
      completed.push(`chat-${name || "unresolved"}`);
      await chat.getByRole("button", { name: "待审批与提醒" }).click();
      await chat.waitFor({ state: "hidden" });
    }
    await both(["李工 · 身份待确认"]);

    const columns = page.locator(".as-columns");
    const first = page.locator(".as-name").first();
    const edit = page.getByRole("button", { name: "编辑", exact: true });
    const dialog = page.locator("dialog.as-dialog");
    async function layout(width, expected) {
      await page.setViewportSize({ width, height: 900 });
      await first.press("Enter");
      const result = await columns.evaluate((el) => {
        const [left, right] = Array.from(el.children, (c) =>
          c.getBoundingClientRect(),
        );
        return [
          el.clientWidth,
          left.width,
          right.width,
          right.top > left.top ? "stacked" : right.left - left.right,
          document.activeElement === el.lastElementChild,
        ];
      });
      assert.deepEqual(
        result,
        expected <= 760
          ? [expected, expected, expected, "stacked", true]
          : [expected, (expected - 36) / 2, (expected - 36) / 2, 36, false],
      );
      completed.push(`${size()}-${expected}`);
    }
    await layout(1100, 750);
    await shot("single");
    for (const width of [759, 760, 761]) await layout(width + 350, width);
    await page.setViewportSize({ width: 1440, height: 900 });
    const adjust = page.getByRole("button", { name: "调整提交调研方案" });
    const primary = page.getByRole("button", { name: "核对所选内容" });
    for (const button of [adjust, primary]) {
      assert.ok((await button.boundingBox()).height >= 36);
      completed.push(`${size()}-${button === adjust ? "adjust" : "primary"}`);
    }
    const indents = await columns
      .locator(".as-row")
      .evaluateAll((rows) =>
        rows.map((row) => parseFloat(getComputedStyle(row).paddingInlineStart)),
      );
    assert.equal(indents[1] - indents[0], 20);

    await click("调整核对调研参数");
    await page.getByLabel("上级事项").selectOption("prep");
    await click("保存到草稿");
    await click("调整向市场部汇报");
    await page.locator("dialog").getByLabel("类型").selectOption("work");
    await click("保存到草稿");
    await page.getByLabel("采纳安排和小林的约会").uncheck();
    await page.getByText("已勾选 4 / 5").waitFor();
    await page.locator(".as-name").first().click();
    await click("编辑");
    assert.equal((await dialog.boundingBox()).width, 540);
    assert.ok((await dialog.boundingBox()).height <= 810);
    await page.getByLabel("协作人", { exact: true }).first().selectOption("a");
    if (process.env.SHOTS)
      await page.screenshot({ path: path.join(process.env.SHOTS, "edit.png") });
    await click("保存到草稿");
    await page.getByText(/待审批 .*v5/).waitFor();
    await click("回到消息");
    const dock = page.locator(".cd-dock-chat-body .assignment");
    await dock.getByText("已勾选 4 / 5").waitFor();
    assert.equal(
      await dock.getByLabel("采纳安排和小林的约会").isChecked(),
      false,
    );
    await dock.getByRole("button", { name: "待审批与提醒" }).click();
    assert.equal(
      await page.evaluate(
        async () =>
          (await window.workspace.showBatch("batch")).items[0].assignment
            .roles[2].entity.id,
      ),
      "a",
    );
    completed.push(`${size()}-edit`);
    await both(["李工 · 研发部"], "research");
    await click("编辑");
    await dialog.getByLabel("协作人", { exact: true }).selectOption("b");
    await click("保存到草稿");
    await both(["李工 · 运营部"], "operations");
    await click("编辑");
    await click("＋ 添加协作人");
    await dialog.getByLabel("协作人", { exact: true }).last().selectOption("a");
    await click("保存到草稿");
    await both(["李工 · 运营部", "李工 · 研发部"], "both");
    await page.setViewportSize({ width: 760, height: 980 });
    await shot("narrow");
    completed.push(`${size()}-narrow`);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot("compact");
    await page.locator(".as-name").first().click();
    assert.ok(
      await page
        .locator(".as-columns section")
        .last()
        .evaluate((e) => e === document.activeElement),
    );
    for (const button of [adjust, primary]) {
      assert.ok((await button.boundingBox()).height >= 44);
      completed.push(`${size()}-${button === adjust ? "adjust" : "primary"}`);
    }
    await edit.click();
    assert.equal(
      await dialog.evaluate((e) => getComputedStyle(e).paddingTop),
      "16px",
    );
    assert.ok((await dialog.boundingBox()).height <= 844 * 0.9 + 1);
    const body = dialog.getByLabel("等待内容");
    await body.fill("");
    await click("保存到草稿");
    await dialog.getByText("请填写等待内容。").waitFor();
    assert.ok(await body.evaluate((e) => e === document.activeElement));
    completed.push(`${size()}-validation`);
    if (process.env.SHOTS)
      await page.screenshot({
        path: path.join(process.env.SHOTS, "invalid.png"),
      });
    await body.fill("调研资料");
    await body.press("Tab");
    assert.equal(await dialog.getByRole("alert").count(), 0);
    assert.equal(
      await dialog.getByLabel("事项截止").inputValue(),
      "2026-12-18",
    );
    assert.equal(
      await dialog.getByLabel("预计回复").inputValue(),
      "2026-12-16",
    );
    if (process.env.SHOTS)
      await page.screenshot({
        path: path.join(process.env.SHOTS, "corrected.png"),
      });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await edit.evaluate((e) => e === document.activeElement));
    completed.push(`${size()}-cancel`);
    await click("核对所选内容");
    await page.getByText("确认创建 4 项").waitFor();
    assert.equal(await page.locator(".as-preview > section").count(), 4);
    assert.equal(
      await page.locator(".as-preview").getByText("预期交付物").count(),
      3,
    );
    await click("返回修改");
    const result = await page.evaluate(async () => ({
      chat: window.chatRequests,
      request: window.request,
      rows: (await window.workspace.showBatch("batch")).items.map(
        (i) => i.assignment,
      ),
    }));
    assert.deepEqual(result.chat, []);
    assert.deepEqual(result.request, {
      version: "v1",
      channel: "test",
      confirmed: true,
      refs: [{ id: "source", kind: "conversation_message", revision: 1 }],
      audience: [],
    });
    assert.deepEqual(
      result.rows[0].roles
        .filter((r) => r.role === "collaborator")
        .map((r) => r.entity.id),
      ["b", "a"],
    );
    assert.equal(result.rows[3].parent, "prep");
    assert.equal(result.rows[2].parent, "");
    assert.deepEqual(result.rows[2].blockedBy, ["prep"]);
    completed.push(`${size()}-preview`);
    await click("核对所选内容");
    await click("确认创建 4 项");
    await page.getByText("已生效 · v8").waitFor();
    await click("整批撤销");
    await click("取消");
    assert.deepEqual(await page.evaluate(() => window.actions), ["apply"]);
    completed.push(`${size()}-apply`);
    await click("整批撤销");
    await click("确认整批撤销");
    await page.getByText("已撤销 · v9").waitFor();
    assert.deepEqual(await page.evaluate(() => window.actions), [
      "apply",
      "revert",
    ]);
    assert.deepEqual(errors, []);
    completed.push(`${size()}-undo`);
    assert.deepEqual(external, []);
  },
  { external },
).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
