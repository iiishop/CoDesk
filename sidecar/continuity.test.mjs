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

const scope = (fragments, task = { question: "整理走访，含单价673元", note: "仅本人" }) =>
  ({ system: "codesk.scope.v2", input: JSON.stringify({ task, fragments }) });
const parts = [
  { id: "1", kind: "input", seq: 1, text: "给部门整理走访", denied: false },
  { id: "2", kind: "input", seq: 2, text: "单价只留给我", denied: false },
  { id: "3", kind: "input", seq: 3, text: "周五回访", denied: false },
  { id: "4", kind: "source", seq: 0, text: "南仓试用两台", denied: false },
  { id: "5", kind: "source", seq: 0, text: "含税单价673元", denied: false },
  { id: "6", kind: "source", seq: 0, text: "按此推算可省百分之八", denied: true },
];
const selected = { audience: "selected", allow: ["1", "3", "4"], deny: ["2", "5", "6"] };

test("manual and follow-up candidates require fresh private classification before each release", async t => {
  const { run, replies, requests } = await fixture(t);
  const first = { audience: "selected", allow: ["1", "3"], deny: ["2"] };
  const reordered = parts.map((part, i) => i === 3 || i === 4 ? { ...parts[7 - i], id: part.id } : part);
  const fresh = { audience: "selected", allow: ["1", "3", "5"], deny: ["2", "4", "6"] };
  for (const [fragments, decision] of [[parts, selected], [parts.slice(0, 3), first], [reordered, fresh]]) {
    replies.push(JSON.stringify(decision));
    const prompt = scope(fragments);
    const reply = await run("model.run", prompt);
    assert.equal(reply.checks, 2);
    assert.deepEqual(JSON.parse(reply.result), decision);
    const { messages, tools } = requests.at(-1);
    assert.equal(tools, undefined);
    assert.equal(messages.length, 2);
    assert.match(messages[0].content, /allow/);
    assert.deepEqual(JSON.parse(messages[1].content), JSON.parse(prompt.input));
  }
  // A prior denial follows the fragment across revisions, even with a new local id.
  replies.push(JSON.stringify(fresh));
  const locked = reordered.map(f => f.id === "5" ? { ...f, denied: true } : f);
  assert.ok((await run("model.run", scope(locked))).error);
  assert.equal(requests.length, 4);
});

test("fragment decisions fail closed on omissions, overlap, unknown ids and attempted disclosure", async t => {
  const { run, requests, replies } = await fixture(t);
  const prompt = scope(parts);
  for (const invalid of [
    { ...selected, allow: ["1", "3"] }, { ...selected, deny: ["2", "5"] },
    { ...selected, allow: ["1", "3", "4", "7"] }, { ...selected, allow: ["1", "3", "4", "5"] },
    { ...selected, deny: ["2", "5", "5", "6"] }, { ...selected, deny: ["2", 5, "6"] },
    { ...selected, allow: ["1", "3", "4", "6"], deny: ["2", "5"] },
    { ...selected, audience: "private" }, { ...selected, audience: "clarify" },
    { ...selected, audience: "unknown" }, { ...selected, question: "单价673元" },
  ]) {
    replies.push(JSON.stringify(invalid));
    const reply = await run("model.run", prompt);
    assert.ok(reply.error, JSON.stringify(invalid));
    assert.equal(reply.result, undefined);
    assert.ok(!JSON.stringify(reply).includes("673"));
  }
  for (const audience of ["private", "clarify"]) {
    const closed = { audience, allow: [], deny: parts.map(f => f.id) };
    replies.push(JSON.stringify(closed));
    const reply = await run("model.run", prompt);
    assert.deepEqual(JSON.parse(reply.result), closed);
  }
  const before = requests.length;
  const revoked = await run("model.run", prompt, () => false);
  assert.equal(revoked.error.code, -32001);
  assert.equal(requests.length, before);
  replies.push(JSON.stringify(selected));
  const late = await run("model.run", prompt, n => n === 1);
  assert.equal(late.error.code, -32001);
  assert.equal(late.result, undefined);
  assert.equal(requests.length, before + 1);
});

test("malformed private snapshots never reach the model", async t => {
  const { run, requests } = await fixture(t);
  for (const prompt of [
    scope([]), scope(parts, { question: "Q", note: "", audienceIds: ["hidden"] }),
    scope([{ ...parts[0], ref: "real-id" }]), scope([{ ...parts[0], kind: "history" }]),
    scope([{ ...parts[0], seq: 0 }]), scope([{ ...parts[0], denied: "false" }]),
    scope([parts[0], parts[0]]), scope([parts[0], parts[2]]),
    scope([parts[0], { ...parts[1], kind: "source" }]),
    scope([{ ...parts[0], seq: 5 }, parts[1]]),
  ]) {
    assert.ok((await run("model.run", prompt)).error);
    assert.equal(requests.length, 0);
  }
});

test("one input may have multiple clauses, but a scope result cannot redefine a field", async t => {
  const { run, replies, requests } = await fixture(t);
  const prompt = scope(parts.map(part => part.seq === 2 ? { ...part, seq: 1 } : part));
  const valid = JSON.stringify(selected);
  replies.push(valid, '{"audience":"private",' + valid.slice(1), '{"deny":["4"],' + valid.slice(1), "{");
  assert.deepEqual(JSON.parse((await run("model.run", prompt)).result), selected);
  for (let i = 0; i < 3; i++) assert.ok((await run("model.run", prompt)).error);
  assert.equal(requests.length, 4);
  for (const key of ["question", "note"]) {
    assert.ok((await run("model.run", scope(parts, { question: "q", note: "", [key]: "x".repeat(4097) }))).error);
    assert.equal(requests.length, 4);
  }
});

test("a local edit binds to the original snapshot and cannot overwrite private notes", async t => {
  const { run, replies } = await fixture(t);
  const prompt = flow([input], [goal]);
  const edit = { target: "1", state: "ready", audience: "selected", question: "补记回访", append: "折扣也保密" };
  const expected = { ...goal, question: edit.question, note: goal.note + "\n" + edit.append };
  replies.push(result(edit));
  assert.deepEqual(JSON.parse((await run("model.run", prompt)).result), { changes: [expected] });
  for (const bad of [
    result({ ...edit, revision: 3 }), result({ ...edit, target: "2" }), result(edit, change),
    result({ ...edit, append: null }), result({ ...edit, append: "x".repeat(4096) }),
    result({ ...edit, target: "", state: "stopped" }),
  ]) {
    replies.push(bad);
    assert.ok((await run("model.run", prompt)).error);
  }
  const clarify = { target: "", state: "clarify", audience: "private", question: "指哪一个？", append: "" };
  replies.push(result(clarify));
  assert.deepEqual(JSON.parse((await run("model.run", prompt)).result).changes,
    [{ id: "", revision: 0, question: clarify.question, state: "clarify", audience: "private", note: "" }]);
});
