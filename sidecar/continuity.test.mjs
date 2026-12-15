import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Exercise the shipped host and Pi adapter. Stub only Go's authority and the provider.
async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "codesk-pi-"));
  const requests = [];
  const replies = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const delta = { role: "assistant", content: replies.shift() };
    const packet = { id: "answer", choices: [{ index: 0, delta, finish_reason: "stop" }] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(packet) + "\n\ndata: [DONE]\n\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const model = { baseUrl: "http://127.0.0.1:" + provider.address().port, model: "test", apiKey: "dummy-key" };
  const host = spawn(process.execPath, [fileURLToPath(new URL("./host.mjs", import.meta.url))], {
    cwd, env: { HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: cwd, SystemRoot: process.env.SystemRoot },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(host, "exit");
  t.after(async () => {
    host.stdin.end();
    assert.deepEqual(await exit, [0, null]);
    await rm(cwd, { recursive: true, force: true });
  });
  const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  const send = frame => host.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  let revision = 0;
  async function run(method, prompt, authorize = () => true) {
    const ref = { session: "s", epoch: "e", revision: ++revision };
    const id = String(revision);
    send({ id, method, params: { ...ref, model, prompt } });
    let checks = 0;
    while (true) {
      const frame = JSON.parse((await lines.next()).value);
      if (frame.id === id) return { ...frame, checks };
      assert.equal(frame.method, "model.check");
      assert.deepEqual(frame.params, ref);
      send({ id: frame.id, result: authorize(++checks) });
    }
  }
  return { run, requests, replies };
}

const flow = (inputs, tasks = []) => ({ system: "codesk.flow.v1", input: JSON.stringify({ inputs, tasks }) });
const input = { id: "secret-id", seq: 3, text: "周五再去一趟也记进去。" };
const goal = {
  id: "db-goal", revision: 2, state: "ready", audience: "selected",
  question: "整理南仓试用纪要", note: "单价673元，只给本人",
};
const change = { ...goal, id: "1", question: "整理南仓试用纪要，周五回访" };
const result = (...changes) => JSON.stringify({ changes });

test("private flow edits use local references and never follow the audience request", async t => {
  const { run, requests, replies } = await fixture(t);
  replies.push(result(change), "试用纪要，周五回访");
  const plan = await run("model.run", flow([input], [goal]));
  assert.equal(plan.checks, 2);
  assert.deepEqual(JSON.parse(plan.result), { changes: [{ ...change, id: goal.id }] });
  const [{ messages, tools }] = requests;
  assert.equal(tools, undefined);
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /changes/);
  assert.equal(JSON.stringify(messages).includes("secret-id"), false);
  assert.equal(JSON.stringify(messages).includes(goal.id), false);
  assert.deepEqual(JSON.parse(messages[1].content).tasks, [{ ...goal, id: "1" }]);
  const draft = await run("model.run", { system: "整理", input: change.question });
  assert.equal(draft.result, "试用纪要，周五回访");
  assert.deepEqual(requests[1].messages, [
    { role: "system", content: "整理" }, { role: "user", content: change.question },
  ]);
});

test("invalid inputs and revocation before dispatch send nothing", async t => {
  const { run, requests } = await fixture(t);
  for (const prompt of [
    flow([]), flow([input, { ...input, seq: 5, id: "b" }]), flow([input, { ...input, seq: 4 }]),
    flow([input], [goal, goal]), flow([input], [{ ...goal, revision: 0 }]),
    flow([{ ...input, receipts: ["sensitive"] }]), flow([input], [{ ...goal, history: "sensitive" }]),
    { system: "codesk.flow.v1", input: JSON.stringify({ inputs: [input], tasks: [], page: "hidden" }) },
  ]) {
    assert.ok((await run("model.run", prompt)).error);
    assert.equal(requests.length, 0);
  }
  const denied = await run("model.run", flow([input]), () => false);
  assert.equal(denied.error.code, -32001);
  assert.equal(requests.length, 0);
});

test("a malformed, stale or ambiguous decision cannot partially apply", async t => {
  const { run, requests, replies } = await fixture(t);
  const prompt = flow([input], [goal]);
  const invalid = [
    "已完成", result(), result(change, change), result({ ...change, id: "2" }),
    result({ ...change, revision: 3 }), result({ ...change, audience: "others" }),
    result({ ...change, state: "committed" }), result({ ...change, question: "" }),
    result({ ...change, send: true }), result({ ...change, note: "" }),
    result({ ...change, id: "", revision: 0, state: "stopped" }),
  ];
  replies.push(...invalid, result(change));
  for (const response of invalid) {
    const answer = await run("model.run", prompt);
    assert.ok(answer.error, response);
    assert.equal(answer.result, undefined);
    assert.equal(JSON.stringify(answer).includes("673"), false);
  }
  const late = await run("model.run", prompt, n => n === 1);
  assert.equal(late.error.code, -32001);
  assert.equal(requests.length, invalid.length + 1);
});

test("ordered batches support new goals, corrections, clarifications and selective stops", async t => {
  const { run, replies, requests } = await fixture(t);
  const start = { ...goal, id: "", revision: 0 };
  const lookup = { ...start, audience: "private", question: "查明天的安排", note: "" };
  replies.push(result(start, lookup));
  // A provider may echo the complete task shape even on the first decision.
  const first = await run("model.run", flow([
    { id: "a", seq: 1, text: "给研发部整理南仓试用纪要，单价673元只给本人。" },
    { id: "b", seq: 2, text: "另外查明天的安排。" },
  ], null));
  assert.deepEqual(JSON.parse(first.result), { changes: [start, lookup] });
  const query = { ...lookup, id: "db-query", revision: 4 };
  const stop = { ...query, id: "2", state: "stopped" };
  const update = { ...change, question: "整理南仓试用纪要，周四回访" };
  replies.push(result(stop, update));
  const next = await run("model.run", flow([{ ...input, text: "查询停下，纪要改周四回访。" }], [goal, query]));
  assert.deepEqual(JSON.parse(next.result).changes, [
    { ...stop, id: query.id }, { ...update, id: goal.id },
  ]);
  const clarify = { ...lookup, state: "clarify", question: "要暂停哪一项？" };
  replies.push(result(clarify));
  const last = await run("model.run", flow([{ ...input, text: "那个先别动。" }], [goal, query]));
  assert.deepEqual(JSON.parse(last.result).changes, [clarify]);
  assert.equal(requests.length, 3);
});

test("only a fresh snapshot may omit references, never partially specify or invent them", async t => {
  const { run, replies } = await fixture(t);
  const initial = { state: "ready", audience: "private", note: "", question: "整理走访记录" };
  const first = flow([input]);
  replies.push(result(initial), result({ ...initial, id: "" }), result({ ...initial, id: "1", revision: 0 }), result(initial));
  const created = await run("model.run", first);
  assert.deepEqual(JSON.parse(created.result).changes, [{ ...initial, id: "", revision: 0 }]);
  assert.ok((await run("model.run", first)).error);
  assert.ok((await run("model.run", first)).error);
  assert.ok((await run("model.run", flow([input], [goal]))).error);
});
