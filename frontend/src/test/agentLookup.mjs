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
            ...(q.lookupOf
              ? { lookupOf: q.lookupOf }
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
  },
  { offline: true, external },
);
assert.deepEqual(external, []);
