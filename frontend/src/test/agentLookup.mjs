// Offline App with a controlled sequence of model decisions. No external model,
// network or semantic matching. PW points at the installed Playwright module.
import assert from "node:assert/strict";
import { withDockPage } from "../../tests/canvas-dock.cjs";

const external = [];
await withDockPage(
  async (page) => {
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
          includeHistory: undefined,
        });
        const memory = step === 2 ? ["prior"] : undefined;
        const result = {
          ...next,
          request: {
            ...next.request,
            ...(q.lookupOf
              ? { lookupOf: q.lookupOf, includeHistory: true }
              : {}),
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
    await input.fill("最近的更正是什么？");
    await input.press("Enter");
    await send(1);
    await click("预览模型申请的资料");
    await page.getByText(/未包含全部相关片段/).waitFor();
    await page.getByText(/查看原片段/).click();
    await page
      .locator(".cd-plan-question")
      .filter({ hasText: "林晨" })
      .waitFor();
    await send(2);
    await page.evaluate(() => {
      location.hash = "#/workitems";
    });
    await page
      .locator('[aria-current="page"]')
      .filter({ hasText: "工作事项" })
      .first()
      .waitFor();
    await input.click();
    await click("预览模型申请的资料");
    await page.getByText("合成原话乙", { exact: true }).waitFor();
    await send(3);
    assert.equal(await page.getByText("预览模型申请的资料").count(), 0);
    await input.fill("那上一项呢？");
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
      assert.equal(!!q.includeHistory, !!q.lookupOf);
      if (i < 3) assert.equal(q.question, sent[0].question);
      assert.deepEqual(sent[i], { ...result.request, confirmed: true });
    }
    assert.deepEqual(sent[2].memory, ["prior"]);
    assert.deepEqual(sent[2].sources, []);
    console.log(JSON.stringify({ plans, sent, searches }));
  },
  { offline: true, external },
);
assert.deepEqual(external, []);
