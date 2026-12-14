// PW=/path/to/playwright SHOTS=/path/to/screenshots node tests/reminders.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { withDockPage } = require("./canvas-dock.cjs");
const external = [];
withDockPage(
  async (page, completed, size) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const button = (name) => page.getByRole("button", { name, exact: true });
    const shot = async (name, el) => {
      await el.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const fits = await el.evaluate(
        (e) =>
          e.scrollWidth <= e.clientWidth + 1 &&
          e.getBoundingClientRect().right <= innerWidth + 1,
      );
      assert.ok(fits, name);
      if (process.env.SHOTS)
        await page.screenshot({
          path: path.join(process.env.SHOTS, name + ".png"),
        });
    };
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto("http://localhost/documents#/workspace");
      await page.getByText("今日承诺与跟进").waitFor();
      await page.evaluate(() => {
        const mock = window.eventMock;
        const waiting = {
          workId: "plan",
          revision: 4,
          title: "提交调研方案",
          condition: "waiting",
          reason: "王工尚未补齐参数，阻塞终稿。",
          next: "核对回复",
          date: "2026-12-16",
          waitIndex: 0,
          eventId: "w",
          evidence: "m",
        };
        const near = {
          ...waiting,
          condition: "near",
          reason: "今天需提交终稿。",
          next: "查看截止",
          date: "2026-12-18",
          waitIndex: -1,
          eventId: "n",
        };
        const board = {
          day: near.date,
          briefDay: near.date,
          items: [waiting, near],
          brief: [waiting, near],
        };
        mock.client.reminderBoard = async () => board;
        mock.setChannelsState({ native: "permission_denied" });
        window.workspace.disclosure.AccessCatalog = async () => ({
          model: "本地模型",
          channel: "test",
          draft: { version: "v", scopes: [], bindings: [], projects: [] },
          items: [
            {
              ref: { kind: "work_item", id: "plan", revision: 4 },
              selectable: true,
              label: "提交调研方案",
            },
          ],
          identities: [
            { selector: { kind: "person", id: "cto" }, label: "沈砚" },
          ],
        });
        window.reports = [];
        const result = {
          token: "r",
          audience: ["cto"],
          body: "调研交流已安排。",
          sources: [],
        };
        window.workspace.disclosure.GenerateBriefReport = async (
          period,
          req,
        ) => {
          window.reports.push({ period, req });
          return result;
        };
        window.workspace.disclosure.ViewReport = async () => result;
        mock.emitEvents();
      });
      const panel = page.getByRole("region", { name: "交办提醒" });
      await button("查看截止").waitFor();
      await shot("today" + width, panel);
      completed.push(`${size()}-today`);
      const filter = page.getByLabel("筛选提醒");
      await filter.selectOption("waiting");
      assert.equal(await button("查看截止").count(), 0);
      completed.push(`${size()}-waiting`);
      await filter.selectOption("blocked");
      assert.equal(await filter.inputValue(), "blocked");
      completed.push(`${size()}-blocked`);
      await button("清除筛选").click();
      await button("预览简报").click();
      const brief = page.getByRole("region", { name: "私人简报" });
      await brief.scrollIntoViewIfNeeded();
      await shot("brief" + width, brief);
      completed.push(`${size()}-brief`);
      await button("收起简报").click();
      await button("准备日报或周报").click();
      await page.getByLabel("报告类型").selectOption("weekly");
      await page.getByRole("checkbox", { name: /提交调研方案/ }).check();
      await page.getByRole("checkbox", { name: /沈砚/ }).check();
      await button("核对受众").click();
      await shot("audience" + width, page.locator("dialog.access"));
      assert.deepEqual(await page.evaluate(() => window.reports), []);
      completed.push(`${size()}-audience`);
      await button("确认并重新生成").click();
      await page.getByText("调研交流已安排。").waitFor();
      assert.deepEqual(await page.evaluate(() => window.reports), [
        {
          period: "weekly",
          req: {
            version: "v",
            channel: "test",
            refs: [{ kind: "work_item", id: "plan", revision: 4 }],
            confirmed: true,
            audience: ["cto"],
          },
        },
      ]);
      completed.push(`${size()}-weekly`);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.locator("dialog.access").waitFor({ state: "detached" });
      await button("提醒设置").click();
      const rules = page.locator("#system-reminders");
      await rules.getByLabel("开启主动提醒").check();
      await rules.getByLabel("每天提醒时间").fill("10:15");
      await rules.getByLabel("重复频率").selectOption("weekly");
      await rules.getByLabel("截止提前天数").fill("3");
      await rules.getByLabel("截止提前天数").scrollIntoViewIfNeeded();
      const lead = rules.getByLabel("截止提前天数");
      const unobstructed = await lead.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          r.bottom <=
            document.querySelector(".access-launch").getBoundingClientRect()
              .top &&
          document.elementFromPoint(
            r.x + r.width * 0.85,
            r.y + r.height / 2,
          ) === el
        );
      });
      assert.ok(unobstructed, "active lead field must clear Personal Agent");
      await shot("rules" + width, rules);
      await button("保存提醒规则").click();
      await page.getByText("提醒设置已保存").waitFor();
      completed.push(`${size()}-rules`);
      await page.goBack();
      await button("预览简报").click();
      await page.evaluate(() => {
        window.eventMock.client.reminderBoard = async () => {
          throw Error("PRIVATE");
        };
        window.eventMock.emitEvents();
      });
      await page.getByText(/交办提醒暂不可用/).waitFor();
      assert.doesNotMatch(
        await page.locator("body").innerHTML(),
        /王工|PRIVATE|沈砚/,
      );
      completed.push(`${size()}-unavailable`);
      await page.goto("http://localhost/documents#/system");
      await rules.getByLabel("每天提醒时间").waitFor();
      assert.equal(
        await rules.getByLabel("每天提醒时间").inputValue(),
        "10:15",
      );
      completed.push(`${size()}-system`);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log("reminders 1440x900 and 390x844 passed");
  },
  { external },
);
