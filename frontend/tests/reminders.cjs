// PW=/path/to/playwright SHOTS=/path/to/screenshots node tests/reminders.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { readFileSync } = require("node:fs");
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
      const logo = page.locator(".reminder-preview img");
      const html = readFileSync(path.resolve(__dirname, "../index.html"), "utf8");
      const favicon = await page.evaluate((source) => {
        const doc = new DOMParser().parseFromString(source, "text/html");
        return doc.querySelector('link[rel="icon"]')?.getAttribute("href");
      }, html);
      assert.equal(favicon, await logo.getAttribute("src"));
      await logo.evaluate((img) => img.decode());
      assert.equal(await logo.evaluate((img) => img.naturalWidth), 128);
      await shot("preview-" + width, page.locator(".reminder-preview"));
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
    await checkInsights(page, shot);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log(
      "reminders 1440x900 and 390x844, insights 320x568, 350x640, 390x720, 1230x800 and 320x360 passed",
    );
  },
  { external },
);
async function checkInsights(page, shot) {
  const panel = page.getByRole("region", { name: "个人工作建议" });
  const select = panel.getByRole("combobox");
  const enter = () => page.keyboard.press("Enter");
  const focused = async (control) => {
    await control.waitFor();
    assert.ok(
      await control.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          document.activeElement === el &&
          el.contains(
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
          )
        );
      }),
      "focused and visible: " + (await control.innerText()),
    );
  };
  for (const [width, height, scaleLabel = false] of [
    [320, 568],
    [350, 640],
    [390, 720],
    [1230, 800, true],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(
      "http://localhost/documents?frequency=" + width + "#/system",
    );
    await select.waitFor();
    await page.evaluate(() => {
      const api = window.workspace.insights;
      let rule = {
        version: 1,
        channel: "",
        enabled: false,
        frequency: "daily",
      };
      api.GetInsightRule = async () => rule;
      api.SaveInsightRule = async (next) => {
        if (next.channel !== "test-channel" || next.version !== rule.version)
          throw Error();
        return (rule = { ...next, version: next.version + 1 });
      };
    });
    // Double the competing label too in the two-column layout, including remounts.
    const controls = scaleLabel
      ? ".reminders .insight-frequency, .reminders select"
      : ".reminders select";
    await page.addStyleTag({
      content: `${controls} { font-size: 28px !important }`,
    });
    const fits = async (name) => {
      await select.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(name + width, select);
      assert.ok(
        await select.evaluate((el, checkLabel) => {
          const style = getComputedStyle(el);
          if (style.fontSize !== "28px") return false;
          if (checkLabel && getComputedStyle(el.labels[0]).fontSize !== "28px")
            return false;
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.font = style.fontSize + " " + style.fontFamily;
          return (
            ctx.measureText(el.selectedOptions[0].text).width + 20 <=
            el.clientWidth -
              parseFloat(style.paddingLeft) -
              parseFloat(style.paddingRight)
          );
        }, scaleLabel),
        name + width + " selected text must fit including the dropdown arrow",
      );
    };
    await fits("daily");
    await select.selectOption("hourly");
    await fits("hourly");
    await panel.getByText("允许并开启").press("Enter");
    await panel.getByText("工作建议已开启").waitFor();
    await focused(select);
    assert.equal(await select.inputValue(), "hourly");
    await fits("enabled");
    await select.selectOption("daily");
    await panel.getByText("保存分析频率").press("Enter");
    await page.waitForFunction(
      () => document.activeElement?.tagName === "SELECT",
    );
    await focused(select);
    assert.equal(await select.inputValue(), "daily");
    await fits("saved");
  }
  for (const [width, height, count] of [
    [390, 720, 2],
    [320, 360, 6],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(
      "http://localhost/documents?sources=" + count + "#/workspace",
    );
    await page.getByText("今日承诺与跟进").waitFor();
    await page.evaluate((n) => {
      const api = window.workspace.insights;
      api.InsightBoard = async () => [
        {
          id: "i",
          kind: "risk",
          reason: "前期走访显示，交付存在延期风险。".repeat(12),
          next: "核对编号" + "A".repeat(145),
          sources: Array.from({ length: n }, (_, i) => ({
            id: String(i),
            kind: "work_deliverable",
            revision: 1,
          })),
        },
      ];
      api.OpenInsightSource = async (id, index) => {
        if (id !== "i" || index !== 1) throw Error();
        return "合成原文";
      };
      window.eventMock.emitEvents();
    }, count);
    const second = panel.getByRole("button").nth(1);
    await second.press("Enter");
    await panel.getByText("合成原文").waitFor();
    await focused(second);
    await enter();
    await panel.getByText("合成原文").waitFor({ state: "detached" });
    await page.evaluate(() => {
      window.workspace.insights.OpenInsightSource = async () => {
        throw Error("restricted");
      };
    });
    await enter();
    const retry = page.getByRole("button", { name: "重新读取" });
    await focused(retry);
    await shot("retry" + width, retry);
    await enter();
    await second.waitFor();
    await focused(panel.getByRole("button").first());
    await page.evaluate(() => {
      window.workspace.insights.OpenInsightSource = () =>
        new Promise((_, reject) => {
          window.rejectRead = () => reject(Error("restricted"));
        });
    });
    await second.press("Enter");
    const filter = page.getByLabel("筛选提醒");
    await filter.focus();
    await page.evaluate(() => window.rejectRead());
    await retry.waitFor();
    assert.ok(await filter.evaluate((el) => document.activeElement === el));
    await retry.click();
    await second.press("Enter");
    await page.locator('nav a[href="#/system"]').click();
    await select.waitFor();
    await select.focus();
    await page.evaluate(() => window.rejectRead());
    await focused(select);
    assert.equal(await retry.count(), 0);
  }
}
