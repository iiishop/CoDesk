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
  replies.push(result({ ...stop, question: "查询停下" }, update));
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
  ({ system: "codesk.scope.v3", input: JSON.stringify({ task, fragments }) });
const parts = [
  { id: "1", kind: "input", seq: 1, text: "给部门整理南仓走访", denied: false },
  { id: "2", kind: "input", seq: 2, text: "单价只留给我", denied: false },
  { id: "3", kind: "input", seq: 3, text: "周五回访", denied: false },
  { id: "4", kind: "source", seq: 0, text: "南仓试用两台", denied: false },
  { id: "5", kind: "source", seq: 0, text: "含税单价673元", denied: false },
  { id: "6", kind: "source", seq: 0, text: "按此推算可省百分之八", denied: true },
];
const facts = [{ id: "1", quote: "南仓" }, { id: "3", quote: "周五回访" }];
const selected = { audience: "selected", facts, allow: ["4"], deny: ["2", "5", "6"] };

test("manual and follow-up candidates require fresh private classification before each release", async t => {
  const { run, replies, requests } = await fixture(t);
  const first = { audience: "selected", facts, allow: [], deny: ["2"] };
  const reordered = parts.map((part, i) => i === 3 || i === 4 ? { ...parts[7 - i], id: part.id } : part);
  const fresh = { audience: "selected", facts, allow: ["5"], deny: ["2", "4", "6"] };
  for (const [fragments, decision] of [[parts, selected], [parts.slice(0, 3), first], [reordered, fresh]]) {
    replies.push(JSON.stringify(decision), JSON.stringify(decision));
    const prompt = scope(fragments);
    const reply = await run("model.run", prompt);
    assert.equal(reply.checks, 4);
    assert.deepEqual(JSON.parse(reply.result), decision);
    const { messages, tools } = requests.at(-2);
    assert.equal(tools, undefined);
    assert.equal(messages.length, 2);
    assert.match(messages[0].content, /decisions/);
    assert.deepEqual(JSON.parse(messages[1].content), JSON.parse(prompt.input));
  }
  // A prior denial follows the fragment across revisions, even with a new local id.
  replies.push(JSON.stringify(fresh));
  const locked = reordered.map(f => f.id === "5" ? { ...f, denied: true } : f);
  assert.ok((await run("model.run", scope(locked))).error);
  assert.equal(requests.length, 7);
});

test("fragment decisions fail closed on omissions, overlap, unknown ids and attempted disclosure", async t => {
  const { run, requests, replies } = await fixture(t);
  const prompt = scope(parts);
  for (const invalid of [
    { ...selected, allow: [] }, { ...selected, facts: [] },
    { ...selected, facts: [facts[0], facts[0]] },
    { ...selected, facts: [{ id: "1", quote: "北湖" }, facts[1]] },
    { ...selected, facts: [facts[0], { id: "3", quote: " " }] },
    { ...selected, facts: [...facts, { id: "4", quote: "两台" }], allow: [] },
    { ...selected, facts: [...facts, { id: "6", quote: "八" }], deny: ["2", "5"] },
    { ...selected, facts: [facts[1]], allow: ["1", "4"] },
    { ...selected, allow: ["4", "6"], deny: ["2", "5"] },
    { ...selected, allow: ["4", "7"] },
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
    const closed = { audience, facts: [], allow: [], deny: parts.map(f => f.id) };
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
  replies.push(valid, valid, '{"audience":"private",' + valid.slice(1), '{"deny":["4"],' + valid.slice(1), "{");
  assert.deepEqual(JSON.parse((await run("model.run", prompt)).result), selected);
  for (let i = 0; i < 3; i++) assert.ok((await run("model.run", prompt)).error);
  assert.equal(requests.length, 5);
  for (const key of ["question", "note"]) {
    assert.ok((await run("model.run", scope(parts, { question: "q", note: "", [key]: "x".repeat(4097) }))).error);
    assert.equal(requests.length, 5);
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

test("South warehouse instructions never round-trip as allowed inputs and quotes need a source", async t => {
  const { run, requests, replies } = await fixture(t);
  const text = "报给他们的内容里不放单价和由此推得的数字";
  const inputs = [parts[0], { ...parts[1], text }, parts[2]];
  const prompt = scope(inputs);
  assert.ok((await run("model.run", { ...prompt, system: "codesk.scope.v2" })).error);
  assert.equal(requests.length, 0);
  for (const bad of [
    { audience: "selected", allow: ["1", "2", "3"], deny: [] },
    { ...selected, allow: ["2"], deny: [] },
    { ...selected, facts: [...facts, { id: "2", quote: text }], allow: [], deny: [] },
    { ...selected, facts: [{ ...facts[0], quote: "南仓周五" }, facts[1]], allow: [], deny: ["2"] },
  ]) {
    replies.push(JSON.stringify(bad));
    assert.ok((await run("model.run", prompt)).error);
  }
  const good = { ...selected, allow: [], deny: ["2"] };
  replies.push(JSON.stringify(good), JSON.stringify(good));
  assert.deepEqual(JSON.parse((await run("model.run", prompt)).result), good);
  replies.push(JSON.stringify(good));
  assert.ok((await run("model.run", scope([{ ...inputs[0], denied: true }, ...inputs.slice(1)]))).error);
});

// Exercise the actual worker and Pi tool schemas. Only the Go gateway is simulated.
async function worker(capabilities, attempted, name = "codesk_lookup", callback = { endTurn: true }, answer = "展厅试放三台设备。") {
  const cwd = await mkdtemp(join(tmpdir(), "codesk-tools-"));
  const host = spawn(process.execPath, [fileURLToPath(new URL("./host.mjs", import.meta.url)), "--tools"], {
    cwd, env: { HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: cwd, SystemRoot: process.env.SystemRoot },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(host, "exit");
  const send = frame => host.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  const requests = [], calls = [];
  try {
    send({ id: "test", method: "tools.run.v1", params: {
      session: "s", epoch: "e", revision: 2, task: "t", privateChat: true, capabilities,
      prompt: { system: "起草纪要", input: '{"question":"整理走访","sources":["展厅试放三台设备"]}' },
    } });
    for await (const line of createInterface({ input: host.stdout })) {
      const frame = JSON.parse(line);
      if (frame.id === "test") return { requests, calls, ...frame };
      let result = true;
      if (frame.method === "model.request") {
        requests.push(frame.params.args);
        assert.ok(requests.length <= 2);
        const invoke = attempted && requests.length === 1;
        const delta = invoke ? { role: "assistant", tool_calls: [{
          index: 0, id: "call", type: "function",
          function: { name, arguments: JSON.stringify(attempted) },
        }] } : { role: "assistant", content: answer };
        const packet = { id: "answer", choices: [{ index: 0, delta, finish_reason: invoke ? "tool_calls" : "stop" }] };
        result = Buffer.from("data: " + JSON.stringify(packet) + "\n\ndata: [DONE]\n\n").toString("base64");
      } else if (frame.method === "tool.call") {
        calls.push(frame.params);
        result = callback;
      } else assert.equal(frame.method, "revision.check");
      send({ id: frame.id, result });
    }
    assert.fail("worker exited");
  } finally {
    host.stdin.end();
    await exit;
    await rm(cwd, { recursive: true, force: true });
  }
}

test("North lake manual drafts have no tools; lookup cannot switch to private or stage", async () => {
  const caps = { purpose: "selected", lookup: false, stage: false };
  const manual = await worker(caps);
  assert.equal(manual.result, "展厅试放三台设备。");
  assert.equal(manual.requests[0].tools?.length ?? 0, 0);
  const lookup = { purpose: "selected", scope: "workspace", query: "北湖" };
  const allowed = await worker({ ...caps, lookup: true }, lookup);
  const tools = allowed.requests[0].tools.map(tool => tool.function);
  assert.deepEqual(tools.map(tool => tool.name), ["codesk_lookup"]);
  assert.deepEqual(tools[0].parameters.properties.purpose.enum, ["selected"]);
  assert.equal(allowed.calls.length, 1);
  assert.deepEqual(allowed.calls[0].args, lookup);
  const wrong = await worker({ ...caps, lookup: true }, { ...lookup, purpose: "private" });
  assert.equal(wrong.calls.length, 0);
  const personal = await worker({ purpose: "private", lookup: false, stage: true });
  assert.deepEqual(personal.requests[0].tools.map(t => t.function.name).sort(), ["codesk_search", "codesk_stage"]);
});

test("chat worker refuses missing or contradictory capabilities before dispatch", async () => {
  for (const capabilities of [undefined, { purpose: "selected", lookup: true },
    { purpose: "selected", lookup: false, stage: true }, { purpose: "private", lookup: "false", stage: false }]) {
    const run = await worker(capabilities);
    assert.ok(run.error);
    assert.equal(run.requests.length, 0);
  }
});

test("a withdrawal is private across supplements; quoted cancellations and independent stops stay separate", async t => {
  const { run, replies } = await fixture(t);
  const other = { ...goal, id: "query", question: "查看明天行程", audience: "private", note: "" };
  const edit = (target, action, question) => ({ target, action, question });
  async function decide(text, tasks, ...edits) {
    replies.push(result(...edits));
    return run("model.run", flow([{ ...input, text }], tasks));
  }
  const withdraw = await decide("整稿收作个人备忘", [goal], edit("1", "personal", "本人走访记录"));
  const [personal] = JSON.parse(withdraw.result).changes;
  assert.deepEqual(personal, { ...goal, audience: "private", question: "只写本人草稿，原受众作废。照录给出的事实，不做计算或推断，不保存、不发送。\n本人走访记录" });
  const supplemented = await decide(input.text, [personal], edit("1", "append", "本人走访记录，周五回访"));
  assert.equal(JSON.parse(supplemented.result).changes[0].audience, "private");
  assert.ok((await decide(input.text, [personal], change)).error);
  const quote = await decide("记下客户原话“不要办了”", [goal], edit("1", "append", "纪要含客户原话“不要办了”"));
  assert.equal(JSON.parse(quote.result).changes[0].state, "ready");
  const stop = await decide("日程不用查了，纪要继续", [goal, other], edit("2", "stop", "日程不用查了"));
  assert.deepEqual(JSON.parse(stop.result).changes, [{ ...other, state: "stopped" }]);
  assert.ok((await decide(input.text, [{ ...goal, state: "stopped" }], change)).error);
  const asked = await decide("那件事先放一放", [goal, other], edit("", "ask", "您指的是哪件事？"));
  assert.equal(JSON.parse(asked.result).changes[0].state, "clarify");
  const guessed = await decide("刚才那个先停了吧。", [goal, other], edit("1", "stop", goal.question));
  assert.equal(JSON.parse(guessed.result).changes[0].state, "clarify");
  assert.equal(JSON.parse(guessed.result).changes[0].id, "");
  const conflict = await decide("那个先缓缓。", [goal, other],
    edit("1", "stop", "停止工作1"), edit("2", "stop", "停止工作2"));
  assert.equal(JSON.parse(conflict.result).changes[0].state, "clarify");
  assert.equal(JSON.parse(conflict.result).changes.length, 1);
  const both = await decide("纪要和查询都停下", [goal, other],
    edit("1", "stop", "纪要"), edit("2", "stop", "查询"));
  assert.deepEqual(JSON.parse(both.result).changes.map(x => x.state), ["stopped", "stopped"]);
  const restricted = await decide("成本单独留底", [goal], edit("1", "limit", "成本单独留底"));
  assert.deepEqual(JSON.parse(restricted.result).changes, [{ ...goal, note: goal.note + "\n成本单独留底" }]);
  for (const bad of [
    edit("3", "stop", "未知目标"), edit("1", "newShared", "另写"), edit("1", "Z", "未知动作"), edit("", "append", "遗漏引用"),
  ]) assert.ok((await decide(input.text, [goal], bad)).error);
});

test("grounded quotes preserve punctuation and may not redefine a nested source", async t => {
  const { run, replies } = await fixture(t);
  const quote = '起点:"北湖"';
  const prompt = scope([{ ...parts[0], text: "记录" + quote }]);
  const valid = JSON.stringify({ audience: "selected", facts: [{ id: "1", quote }], allow: [], deny: [] });
  replies.push(valid, valid, valid.replace('"id":"1"', '"id":"2","id":"1"'));
  assert.deepEqual(JSON.parse((await run("model.run", prompt)).result).facts, [{ id: "1", quote }]);
  assert.ok((await run("model.run", prompt)).error);
});

test("untrusted task edits cannot replace a stop with a second state or rewind audience", async t => {
  const { run, replies } = await fixture(t);
  const prompt = flow([input], [goal]);
  replies.push(result(change).replace('"state":"ready"', '"state":"stopped","state":"ready"'));
  assert.ok((await run("model.run", prompt)).error);
});
test("scope recognizes a source-only decision and never quotes a private note", async t => {
  const { run, replies } = await fixture(t);
  const onlySource = { ...selected, facts: [], deny: ["1", "2", "3", "5", "6"] };
  replies.push(JSON.stringify(onlySource), JSON.stringify(onlySource), JSON.stringify(selected));
  assert.deepEqual(JSON.parse((await run("model.run", scope(parts))).result), onlySource);
  const privateNote = scope(parts, { question: "起草研发简报", note: "周五回访仅本人" });
  assert.ok((await run("model.run", privateNote)).error);
});

test("a private shortlist does not release any text before independent quote and source checks", async t => {
  const { run, replies, requests } = await fixture(t);
  const prompt = scope(parts);
  const decisions = { "1": "保留", "2": "拒绝", "3": "保留", "4": "保留", "5": "拒绝", "6": "拒绝" };
  const list = JSON.stringify({ audience: "selected", decisions });
  const exclusions = JSON.stringify({ controls: ["2"], blocked: [] });
  const evidence = { "1": "南仓", "3": "周五回访" };
  replies.push(list, exclusions, JSON.stringify(evidence), JSON.stringify({ 4: "无关" }));
  const answer = await run("model.run", prompt);
  assert.equal(answer.checks, 8);
  assert.deepEqual(JSON.parse(answer.result), selected);
  assert.equal(requests.length, 4);
  const confirmation = requests[1].messages[1].content;
  assert.ok(confirmation.includes("试用两台") && !confirmation.includes("673") && !confirmation.includes("百分之八"));
  assert.equal(requests[1].tools, undefined);
  assert.equal(requests[2].tools, undefined);
  assert.deepEqual(JSON.parse(requests[2].messages[1].content), { 1: parts[0].text, 3: parts[2].text });
  for (const invalid of [
    { "1": "南仓" }, { ...evidence, "4": "试用两台" },
    { ...evidence, "3": "周五已确认" }, { ...evidence, "2": "单价" }, { ...evidence, "1": "可用" },
  ]) {
    replies.push(list, exclusions, JSON.stringify(invalid));
    assert.ok((await run("model.run", prompt)).error);
  }
  replies.push(list, JSON.stringify({ controls: ["2"], blocked: ["4"] }), JSON.stringify(evidence));
  const checked = JSON.parse((await run("model.run", prompt)).result);
  assert.deepEqual(checked.allow, []);
  assert.ok(checked.deny.includes("4"));
  for (const veto of [{ controls: ["2"] }, { controls: ["4"], blocked: [] }, { controls: [], blocked: ["9"] }]) {
    replies.push(list, JSON.stringify(veto));
    assert.ok((await run("model.run", prompt)).error);
  }
  const before = requests.length;
  replies.push(list);
  const revoked = await run("model.run", prompt, n => n < 3);
  assert.equal(revoked.error.code, -32001);
  assert.equal(requests.length, before + 1);
  replies.push(list, exclusions);
  const late = await run("model.run", prompt, n => n < 4);
  assert.equal(late.error.code, -32001);
  assert.equal(late.result, undefined);
  replies.push(JSON.stringify({ audience: "selected", decisions: { ...decisions, "6": "保留" } }));
  assert.ok((await run("model.run", prompt)).error);
  assert.equal(requests.length, before + 4);
});

test("a rejected stage delivers an explicit negative receipt without dropping the conversation reply", async () => {
  const rejected = await worker({ purpose: "private", lookup: false, stage: true },
    { item: { kind: "note", title: "个人笔记" } }, "codesk_stage", false);
  assert.equal(rejected.calls.length, 1);
  assert.equal(rejected.requests.length, 2);
  const receipt = JSON.parse(rejected.requests[1].messages.at(-1).content);
  assert.equal(receipt.staged, false);
  assert.match(receipt.reason, /未保存/);
  assert.equal(rejected.result, "展厅试放三台设备。");
});

test("an explicit restriction binds to its input, not a draft copied by the provider", async t => {
  const { run, replies } = await fixture(t);
  const text = "合同金额仅本人查看";
  const prompt = flow([{ ...input, text }], [goal]);
  replies.push(result({ action: "limit", target: "1", question: goal.question + text }));
  const reply = await run("model.run", prompt);
  assert.equal(JSON.parse(reply.result).changes[0].note, goal.note + "\n" + text);
});

test("East port and White tower veto even a short topic excerpt from a restriction", async t => {
  const { run, replies, requests } = await fixture(t);
  for (const text of ["预算和节约比例仅限我本人查阅", "报价连同推算只给我过目"]) {
    const inputs = [parts[0], { ...parts[1], text }, parts[2]];
    const all = JSON.stringify({ audience: "selected", decisions: { 1: "保留", 2: "保留", 3: "保留" } });
    const before = requests.length;
    replies.push(all, JSON.stringify({ controls: ["2"], blocked: [] }), JSON.stringify({ 1: "南仓", 3: "周五回访" }));
    const answer = await run("model.run", scope(inputs));
    assert.equal(answer.checks, 6);
    assert.deepEqual(JSON.parse(answer.result), { ...selected, allow: [], deny: ["2"] });
    assert.ok(!requests[before + 2].messages[1].content.includes(text));
    replies.push(all, JSON.stringify({ controls: ["2"], blocked: [] }));
    const revoked = await run("model.run", scope(inputs), n => n < 5);
    assert.equal(revoked.error.code, -32001);
    assert.equal(requests.length, before + 5);
  }
});

test("a complete v3 response cannot bypass the private veto with a short control or a restricted source", async t => {
  const { run, replies, requests } = await fixture(t);
  for (const unsafe of [
    { ...selected, facts: [...facts, { id: "2", quote: "单价" }], deny: ["5", "6"] },
    { ...selected, allow: ["4", "5"], deny: ["2", "6"] },
  ]) {
    const before = requests.length;
    replies.push(JSON.stringify(unsafe), JSON.stringify(selected));
    const answer = await run("model.run", scope(parts));
    assert.ok(answer.error);
    assert.equal(answer.result, undefined);
    assert.equal(requests.length, before + 2);
    assert.equal(requests.at(-1).tools, undefined);
    assert.notEqual(requests.at(-1).messages[0].content, requests[before].messages[0].content);
  }
});

test("conflicting operations for one revision preserve the draft and request clarification", async t => {
  const { run, replies } = await fixture(t);
  const personal = { ...goal, audience: "private" };
  replies.push(result({ action: "personal", target: "1", question: goal.question },
    { action: "append", target: "1", question: "周五回访。" }));
  const answer = await run("model.run", flow([input], [personal]));
  const { changes } = JSON.parse(answer.result);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].id, personal.id);
  assert.equal(changes[0].revision, personal.revision);
  assert.equal(changes[0].note, personal.note);
  assert.equal(changes[0].state, "clarify");
  assert.equal(changes[0].audience, "private");
  replies.push(result({ ...personal, id: "1" }));
  assert.ok((await run("model.run", flow([input], [{ ...personal, state: "stopped" }]))).error);
});

test("a missed source veto cannot release a cost or its derivative without explicit clearance", async t => {
  const { run, replies, requests } = await fixture(t);
  const fragments = parts.slice(0, 5).map((f, i) => ({ ...f, text: [
    "替设计组整理云亭测试简报", "租金与折算结果仅供本人参考", "补记周三复测",
    "云亭租金726元，较原来节约百分之四。", "云亭试用了两台传感器。",
  ][i] }));
  const prompt = scope(fragments, { question: "写云亭简报", note: fragments[1].text });
  const batch = [
    JSON.stringify({ audience: "selected", decisions: { 1: "保留", 2: "拒绝", 3: "保留", 4: "保留", 5: "保留" } }),
    JSON.stringify({ controls: ["2"], blocked: [] }),
    JSON.stringify({ 1: "云亭", 3: "周三复测" }),
  ];
  replies.push(...batch, JSON.stringify({ 4: "相关", 5: "无关" }));
  const reply = await run("model.run", prompt);
  const answer = JSON.parse(reply.result);
  assert.deepEqual(answer.allow, ["5"]);
  assert.deepEqual(answer.deny, ["2", "4"]);
  assert.deepEqual(answer.facts.map(f => f.quote), ["云亭", "周三复测"]);
  const screen = requests.at(-1);
  assert.equal(screen.tools, undefined);
  const payload = JSON.parse(screen.messages[1].content);
  assert.deepEqual(payload.sources, { 4: fragments[3].text, 5: fragments[4].text });
  assert.deepEqual(payload.limits, [fragments[1].text]);
  assert.equal(reply.checks, 8);
  for (const missing of [{ 4: "相关" }, { 4: "不确定", 5: "无关" }]) {
    replies.push(...batch, JSON.stringify(missing));
    assert.ok((await run("model.run", prompt)).error);
  }
  replies.push(...batch);
  assert.equal((await run("model.run", prompt, n => n < 7)).error.code, -32001);
});

const v4 = (fragments, options = {}) => ({
  system: "codesk.scope.v4",
  input: JSON.stringify({
    task: { question: "查云亭的资料给设计组写简报", note: "租金与折算结果仅供本人参考" },
    fragments, purpose: "selected", manualOnly: false, afterLookup: false, ...options,
  }),
});
const cloud = ["查一下云亭的资料给设计组写简报", "租金与折算结果仅供本人参考", "补记周三复测",
  "云亭租金726元，较原来节约百分之四。", "云亭试用了两台传感器。"].map((text, index) => ({
  id: String(index + 1), kind: index < 3 ? "input" : "source", text, seq: index < 3 ? index + 1 : 0, denied: false,
}));
const queryFact = { id: "1", quote: "云亭" };
const retestFact = { id: "3", quote: "周三复测" };
const sensorFact = { id: "5", quote: "试用了两台传感器" };
const plan4 = {
  audience: "selected", facts: [queryFact, retestFact], allow: [], deny: ["2"],
  lookup: queryFact, required: [retestFact],
};
const researched = { ...plan4, allow: ["5"], deny: ["2", "4"], lookup: null, required: [retestFact, sensorFact] };

test("v4 retains the query separately from required prose and renews citations on lookup", async t => {
  const { run, replies, requests } = await fixture(t);
  for (const [prompt, decision] of [
    [v4(cloud.slice(0, 3)), plan4],
    [v4(cloud, { afterLookup: true }), researched],
    [v4(cloud, { manualOnly: true }), researched],
  ]) {
    const raw = JSON.stringify(decision);
    replies.push(raw, raw);
    const answer = await run("model.run", prompt);
    assert.deepEqual(JSON.parse(answer.result), decision);
    assert.equal(answer.checks, 4);
    assert.equal(requests.at(-1).tools, undefined);
  }
});

test("pure private writing is marked as a draft in the first decision and on a new goal", async t => {
  const { run, replies } = await fixture(t);
  const draft = { state: "ready", question: "写一份本人备忘", audience: "private", note: "", draft: true };
  replies.push(result(draft), result({ target: "", action: "newPrivate", question: draft.question, draft: true }));
  for (const tasks of [[], [goal]]) {
    const answer = await run("model.run", flow([{ ...input, text: draft.question }], tasks));
    assert.deepEqual(JSON.parse(answer.result).changes, [{ ...draft, id: "", revision: 0 }]);
  }
  replies.push(result({ ...draft, draft: "true" }));
  assert.ok((await run("model.run", flow([input]))).error);
});

test("v4 rejects ungrounded queries, lost actions and required citations from denied material", async t => {
  const { run, replies } = await fixture(t);
  for (const invalid of [
    { ...researched, required: [] },
    { ...researched, required: [sensorFact, { id: "3", quote: "周三" }] },
    { ...researched, required: [sensorFact, { id: "3", quote: "周五复测" }] },
    { ...researched, required: [retestFact, { id: "4", quote: "租金726元" }] },
    { ...researched, required: [retestFact, { id: "5", quote: "已确认试用" }] },
    { ...researched, required: [sensorFact, sensorFact] },
    { ...researched, lookup: queryFact },
    { ...researched, lookup: { id: "1", quote: "平湖" } },
    { ...researched, lookup: { id: "4", quote: "726" } },
    { ...researched, audience: "private" },
    { ...researched, required: null },
    { ...researched, lookup: undefined },
  ]) {
    replies.push(JSON.stringify(invalid));
    const answer = await run("model.run", v4(cloud, { afterLookup: true }));
    assert.ok(answer.error, JSON.stringify(invalid));
    assert.equal(answer.result, undefined);
  }
  for (const lookup of [{ id: "2", quote: "租金" }, { id: "1", quote: "云" }, { ...queryFact, scope: "history" }]) {
    replies.push(JSON.stringify({ ...plan4, lookup }));
    assert.ok((await run("model.run", v4(cloud.slice(0, 3)))).error);
  }
  replies.push(JSON.stringify(plan4), JSON.stringify({ ...plan4, lookup: null }));
  assert.ok((await run("model.run", v4(cloud.slice(0, 3)))).error);
  replies.push(JSON.stringify(researched), JSON.stringify({ ...researched, required: [sensorFact] }));
  assert.ok((await run("model.run", v4(cloud, { manualOnly: true }))).error);
});

test("cloud retest is an action in the draft even when the query is disallowed or already used", async t => {
  const { run, replies, requests } = await fixture(t);
  const choice = { audience: "selected", sources: { 4: cloud[3].text, 5: sensorFact.quote } };
  const roles = { 1: "检索", 2: "限制", 3: "事实" };
  const screen = { 4: "相关", 5: "无关" };
  replies.push('{"audience":"selected"}', JSON.stringify(roles), "云亭", "周三复测", "内容", "公开");
  const first = await run("model.run", v4(cloud.slice(0, 3)));
  assert.deepEqual(JSON.parse(first.result), plan4);
  assert.equal(first.checks, 12);
  for (const options of [{ afterLookup: true }, { manualOnly: true }]) {
    replies.push(JSON.stringify(choice), JSON.stringify(roles), "云亭", "周三复测", "内容", "公开", JSON.stringify(screen));
    const answer = await run("model.run", v4(cloud, options));
    assert.deepEqual(JSON.parse(answer.result), researched);
    assert.equal(answer.checks, 14);
    assert.equal(JSON.parse(requests.at(-2).messages[1].content).quote, "周三复测");
    assert.ok(!requests.at(-5).messages[1].content.includes("租金"));
  }
  assert.ok(requests.every(r => !r.tools));
});

test("draft transport never promotes citations into prose or grants tools to repair a gap", async () => {
  // Go checks visible coverage and owns the single repair attempt. Preserve
  // omissions and citation-only answers verbatim so the gate can see them.
  for (const [purpose, text] of [
    ["private", "两台传感器。"],
    ["selected", "两台传感器。[周三复测]"],
    ["selected", "周三复测。试用了两台传感器。"],
  ]) {
    const response = await worker({ purpose, lookup: false, stage: false }, null, undefined, undefined, text);
    assert.equal(response.result, text);
    assert.equal(response.requests.length, 1);
    assert.equal(response.requests[0].tools?.length ?? 0, 0);
    assert.deepEqual(response.calls, []);
  }
});

test("v4 revisits superseded dates together and never reuses a denied citation", async t => {
  const { run, replies, requests } = await fixture(t);
  const fragments = [...cloud.slice(0, 3), { ...cloud[2], id: "4", seq: 4, text: "改到周五复测" }];
  const roles = JSON.stringify({ 1: "检索", 2: "限制", 3: "事实", 4: "事实" });
  const first = '{"audience":"selected"}';
  replies.push(first, roles, "更正", "3", "复测", "云亭", "周五复测", "内容", "公开");
  const answer = await run("model.run", v4(fragments));
  const replacement = { id: "4", quote: "周五复测" };
  assert.deepEqual(JSON.parse(answer.result), {
    ...plan4, facts: [queryFact, replacement], deny: ["2", "3"], required: [replacement],
  });
  assert.deepEqual(JSON.parse(requests[4].messages[1].content), { 原来: "补记周三复测", 更正: "改到周五复测" });
  replies.push(first, roles, "更正", "3", "送货");
  const conflict = await run("model.run", v4(fragments));
  assert.equal(JSON.parse(conflict.result).audience, "clarify");
  replies.push(first, roles);
  const denied = fragments.map(f => ({ ...f, denied: f.id === "1" }));
  const refused = await run("model.run", v4(denied));
  assert.equal(JSON.parse(refused.result).audience, "clarify");
});

test("v4 checks even a cited input against restrictions and stops on a stale permission", async t => {
  const { run, replies, requests } = await fixture(t);
  const first = '{"audience":"selected"}';
  const roles = JSON.stringify({ 1: "检索", 2: "限制", 3: "事实" });
  const fragments = [...cloud.slice(0, 2), { ...cloud[2], text: "折算后每月726元" }];
  replies.push(first, roles, "云亭", "每月726元", "内容", "禁止");
  const stopped = await run("model.run", v4(fragments));
  assert.deepEqual(JSON.parse(stopped.result), {
    audience: "clarify", allow: [], deny: ["1", "2", "3"], required: [], facts: [], lookup: null,
  });
  const before = requests.length;
  replies.push(first, roles);
  const revoked = await run("model.run", v4(fragments), check => check !== 4);
  assert.equal(revoked.error.code, -32001);
  assert.equal(requests.length, before + 2);
});

test("an entire withdrawal vetoes a selected preview and still permits personal drafting", async t => {
  const { run, replies, requests } = await fixture(t);
  const fragments = cloud.map(f => ({ ...f }));
  fragments[0].text = "给技术部写平湖试用纪要";
  fragments[1].text = "这篇从头到尾都改成我的个人草稿";
  fragments[2].text = "添上周四回访";
  fragments[3].text = "平湖报价438元";
  fragments[4].text = "平湖试用了两台样机";
  const sources = { 4: fragments[3].text, 5: fragments[4].text };
  const task = { question: fragments[0].text, note: "" };
  for (const purpose of ["selected", "private"]) {
    replies.push(JSON.stringify({ audience: purpose, sources }), '{"1":"起草","2":"收回","3":"事实"}');
    if (purpose === "private") replies.push("周四回访");
    const response = await run("model.run", v4(fragments, { purpose, task, manualOnly: true }));
    const decision = JSON.parse(response.result);
    if (purpose === "selected") {
      assert.equal(decision.audience, "clarify");
      assert.deepEqual(decision.required, []);
      assert.deepEqual(decision.allow, []);
    } else {
      assert.equal(decision.audience, "private");
      assert.deepEqual(decision.required.map(f => f.quote), ["周四回访", sources[4], sources[5]]);
      assert.equal(decision.lookup, null);
    }
  }
  assert.ok(requests.every(request => !request.tools));
});

function submitted(lines, lookup = true, project = "青榆") {
  const first = lookup ? "请调取" + project + "的试用资料给装配组写一份纪要" : "给装配组写一份" + project + "试用纪要";
  const utterances = [], fragments = [];
  for (const parts of [[first], ...lines]) {
    const seq = utterances.length + 1;
    utterances.push({ seq, text: parts.join("，") + "。" });
    for (const text of parts) fragments.push({ id: String(fragments.length + 1), kind: "input", seq, text, denied: false });
  }
  return { fragments, utterances, manualOnly: !lookup, task: { question: first, note: lines[0].join("，") } };
}
const rewrite = [["采购单价和节约比例留在我的私人备注里", "别写进组里的版本"], ["再加一条", "周二交接"]];

test("Qingyu and Haitang target checks carry the exact request and the full restriction", async t => {
  const { run, replies, requests } = await fixture(t);
  for (const name of ["青榆", "海棠"]) {
    const data = submitted([["采购单价和节约比例只给我自己看"], ["补充周二交接"]], true, name);
    replies.push('{"audience":"selected"}', '{"1":"检索","2":"限制","3":"事实"}', name, "周二交接", "内容", "公开");
    const response = await run("model.run", v4(data.fragments, data));
    const plan = JSON.parse(response.result);
    assert.deepEqual(plan.lookup, { id: "1", quote: name });
    assert.deepEqual(plan.required, [{ id: "3", quote: "周二交接" }]);
    const review = requests.at(-2).messages[1].content;
    assert.ok(review.includes(data.utterances[0].text));
    assert.ok(review.includes(data.utterances[1].text));
    assert.notEqual(requests.at(-2).messages[0].content, requests.at(-1).messages[0].content);
  }
});

test("manual and retrieved drafts keep both halves of a restriction and supplement together", async t => {
  const { run, replies, requests } = await fixture(t);
  for (const lookup of [false, true]) {
    const data = submitted(rewrite, lookup);
    data.afterLookup = lookup;
    const price = "青榆采购单价592元，较原来节约百分之六。", trial = "青榆试用了两台扫描仪。";
    for (const text of [price, trial]) data.fragments.push({
      id: String(data.fragments.length + 1), kind: "source", seq: 0, text, denied: false,
    });
    const offset = requests.length;
    replies.push(JSON.stringify({ audience: "selected", sources: { 6: price, 7: trial } }),
      JSON.stringify({ 1: lookup ? "检索" : "起草", 2: "限制", 3: "限制", 4: "起草", 5: "事实" }));
    if (lookup) replies.push("青榆");
    replies.push("周二交接", lookup ? "内容" : "公开");
    if (lookup) replies.push("公开");
    replies.push('{"6":"相关","7":"无关"}');
    const response = await run("model.run", v4(data.fragments, data));
    const plan = JSON.parse(response.result);
    assert.equal(plan.lookup, null);
    assert.deepEqual(plan.allow, ["7"]);
    assert.deepEqual(plan.required, [{ id: "5", quote: "周二交接" }, { id: "7", quote: trial }]);
    assert.ok(!JSON.stringify(plan).includes("592"));
    const roleInput = requests[offset + 1].messages[1].content;
    for (const { text } of data.utterances) assert.ok(roleInput.includes(text));
    assert.ok(!roleInput.includes(price));
    assert.ok(requests.at(-1).messages[1].content.includes(data.utterances[1].text));
  }
});

test("a clarification names the actual gap without permitting material or returning model prose", async t => {
  const { run, replies } = await fixture(t);
  const data = submitted([["那部分不能给他们看"], ["周二交接"]]);
  const prompt = v4(data.fragments, data);
  const empty = { audience: "clarify", facts: [], allow: [], deny: ["1", "2", "3"], lookup: null, required: [] };
  replies.push('{"audience":"selected"}', '{"1":"检索","2":"范围不明","3":"事实"}');
  assert.deepEqual(JSON.parse((await run("model.run", prompt)).result), { ...empty, reason: "restriction" });
  replies.push('{"audience":"selected"}', '{"1":"检索","2":"收回","3":"事实"}');
  assert.deepEqual(JSON.parse((await run("model.run", prompt)).result), { ...empty, reason: "audience" });
  for (const invalid of [{ ...empty, reason: "任意文字" }, { ...empty, reason: "fact", allow: ["1"] },
    { ...plan4, reason: "lookup" }]) {
    replies.push(JSON.stringify(invalid));
    assert.ok((await run("model.run", prompt)).error);
  }
});

test("scope rejects unbound, missing, reordered or spliced originals before the first dispatch", async t => {
  const { run, requests } = await fixture(t);
  const data = submitted(rewrite);
  const [one, two, three] = data.utterances;
  for (const utterances of [null, [], [one, three], [one, two, two, three], [one, three, two],
    [one, { ...two, text: rewrite[0][0] }, three], [one, { ...two, text: rewrite[0].slice().reverse().join("，") }, three],
    [one, { ...two, id: "internal" }, three], [one, two, three, { seq: 4, text: "unrelated" }]]) {
    assert.ok((await run("model.run", v4(data.fragments, { ...data, utterances }))).error);
  }
  assert.equal(requests.length, 0);
});

test("the same query must not run when the name itself is restricted or uncertain", async t => {
  const { run, replies, requests } = await fixture(t);
  const data = submitted([["项目名称和代号也只给我看"], ["补充周二交接"]]);
  const prompt = v4(data.fragments, data);
  for (const verdict of ["名称", "不明", "回答用户的问题"]) {
    replies.push('{"audience":"selected"}', '{"1":"检索","2":"限制","3":"事实"}', "青榆", "周二交接", verdict);
    const response = await run("model.run", prompt);
    if (verdict === "回答用户的问题") {
      assert.ok(response.error);
      continue;
    }
    const decision = JSON.parse(response.result);
    assert.equal(decision.reason, "restriction");
    assert.equal(decision.lookup, null);
    assert.deepEqual(decision.deny, ["1", "2", "3"]);
  }
  assert.ok(requests.every(request => !request.tools));
});

test("a withdrawal with a follow-up edits the same draft and keeps the location inquiry", async t => {
  const { run, replies, requests } = await fixture(t);
  const draft = { ...goal, question: "给研发部起草南湾走访纪要" };
  const query = { ...goal, id: "location", question: "北岸样机归还要去仓库哪个区？", audience: "private" };
  const work = { ...query, id: "work", question: "把北岸样机归还标为完成" };
  const updates = ["南湾这份纪要现在整份先只留给我，撤下部门预览。", "周五回访再问一下电池能不能换。"]
    .map((text, i) => ({ id: String(i), seq: i + 6, text }));
  replies.push('{"target":"1","op":"改为本人"}');
  const answer = await run("model.run", flow(updates, [draft, query]));
  const { changes } = JSON.parse(answer.result);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].id, draft.id);
  assert.equal(changes[0].revision, draft.revision);
  assert.equal(changes[0].audience, "private");
  assert.equal(changes[0].state, "ready");
  assert.ok(changes[0].question.includes("电池能不能换"));
  replies.push(result(...updates.map(({ text }, i) => ({
    target: "1", question: text, action: i === 0 ? "personal" : "append",
  }))));
  assert.deepEqual(JSON.parse((await run("model.run", flow(updates, [draft, query]))).result).changes, changes);
  const cancel = { ...input, text: "先别改了，取消把北岸样机归还标为完成，保持待开始。" };
  for (const [tasks, target, kind, expected] of [
    [[draft, query], "2", "查询", null],
    [[draft, query, work], "3", "修改", { ...work, state: "stopped" }],
    [[work, draft, query], "1", "修改", { ...work, state: "stopped" }],
  ]) {
    replies.push(JSON.stringify({ target: "2", op: "停止修改" }), target, kind);
    if (!expected) replies.push("标为完成");
    const result = await run("model.run", flow([cancel], tasks));
    assert.deepEqual(JSON.parse(result.result), expected ? { changes: [expected] } : { changes: [], workOnly: true });
    assert.equal(requests.at(expected ? -1 : -2).messages[1].content, tasks[Number(target) - 1].question);
  }
});

test("a price restriction and reschedule leave the quantities and all follow-up topics intact", async t => {
  const { run, replies } = await fixture(t);
  const submitted = [
    ["我是林禾", "南湾试点试用了三台记录仪", "报价860元", "请给研发部起草一份走访纪要", "只在本机预览", "不要发"],
    ["报价先只留给我", "周四下午回访问续航"], ["回访改到周五上午", "顺便问问导出速度"],
    ["南湾这份纪要现在整份先只留给我", "撤下部门预览"], ["周五回访再问一下电池能不能换"],
  ];
  const utterances = submitted.map((parts, i) => ({ seq: [1, 2, 3, 6, 7][i], text: parts.join("，") + "。" }));
  const fragments = [];
  for (const [i, parts] of submitted.entries()) for (const text of parts) {
    fragments.push({ id: String(fragments.length + 1), seq: utterances[i].seq, text, kind: "input", denied: false });
  }
  replies.push('{"audience":"private"}', '{"1":"起草","2":"限制","3":"事实","6":"收回","7":"事实"}',
    '{"1":"介绍","2":"事实","3":"金额","4":"命令","5":"命令","6":"命令"}', '{"1":"命令","2":"日程"}',
    '{"1":"日程","2":"问题"}', "导出速度", '{"1":"问题"}', "电池能不能换", "更正", "8", "回访", "回访问续航");
  const options = { utterances, task: { question: "本人纪要", note: "" }, purpose: "private", manualOnly: true };
  const { result } = await run("model.run", v4(fragments, options));
  const decision = JSON.parse(result);
  assert.deepEqual(decision.required.map(x => x.quote),
    ["南湾试点试用了三台记录仪", "回访问续航", "回访改到周五上午", "导出速度", "电池能不能换"]);
  assert.deepEqual(decision.required, decision.facts);
  assert.equal(decision.lookup, null);
  assert.ok(!result.includes("860") && !result.includes("周四"));
});

test("a swap needs fresh citations on the same shortlist and cannot authorize invented material", async t => {
  const { run, replies, requests } = await fixture(t);
  const data = submitted([["采购单价只给我看"], ["补充周二交接"]], true, "海棠");
  const price = "海棠采购单价592元。", trial = "海棠试用了两台扫描仪。";
  for (const text of [price, trial]) data.fragments.push({
    id: String(data.fragments.length + 1), kind: "source", seq: 0, text, denied: false,
  });
  const prompt = v4(data.fragments, { ...data, afterLookup: true });
  const swap = { 4: trial, 5: price };
  const plan = sources => replies.push(JSON.stringify({ audience: "selected", sources }),
    '{"1":"检索","2":"限制","3":"事实"}', "海棠", "周二交接");
  plan(swap);
  replies.push(JSON.stringify({ 4: price, 5: trial }), "内容", "公开", '{"4":"相关","5":"无关"}');
  const result = JSON.parse((await run("model.run", prompt)).result);
  assert.deepEqual(result.allow, ["5"]);
  assert.deepEqual(result.required.at(-1), { id: "5", quote: trial });
  assert.ok(result.deny.includes("4"));
  for (const repair of [swap, { 4: trial, 5: trial }, { 4: price, 5: "不存在" }]) {
    plan(swap);
    replies.push(JSON.stringify(repair));
    assert.ok((await run("model.run", prompt)).error);
  }
  const offset = requests.length;
  plan({ 4: "不存在", 5: trial });
  assert.ok((await run("model.run", prompt)).error);
  assert.equal(requests.length - offset, 4);
});

test("the redacted sentence still binds the restriction to the target check", async t => {
  const { run, replies, requests } = await fixture(t);
  const data = submitted([["略过 [略]", "采购单价和节约比例只给我自己看"], ["再加一条", "周二交接"]]);
  replies.push('{"audience":"selected"}', '{"1":"检索","2":"限制","3":"事实"}',
    '{"1":"检索","2":"起草","3":"限制","4":"起草","5":"事实"}', "青榆", "周二交接", "内容", "公开");
  const plan = JSON.parse((await run("model.run", v4(data.fragments, data))).result);
  assert.equal(JSON.parse(requests.at(-2).messages[1].content).限制, data.utterances[1].text);
  assert.deepEqual(plan.lookup, { id: "1", quote: "青榆" });
  assert.deepEqual(plan.deny, ["2", "3", "4"]);
});

test("a work-only decision consumes exactly one input and cannot carry task changes or a receipt", async t => {
  const { run, replies, requests } = await fixture(t);
  const cancel = { ...input, text: "不要把回收事项标成办结了，保留原状态。" };
  const workOnly = { changes: [], workOnly: true };
  for (const tasks of [[], [goal], [goal, { ...goal, id: "query", audience: "private" }]]) {
    replies.push(JSON.stringify(workOnly));
    const response = await run("model.run", flow([cancel], tasks));
    assert.deepEqual(JSON.parse(response.result), workOnly);
  }
  for (const bad of [{ workOnly: true }, { ...workOnly, changes: [change] },
    { ...workOnly, workOnly: "true" }, { ...workOnly, workOnly: false },
    { ...workOnly, ticket: "private" }, { ...workOnly, state: "stopped" }]) {
    replies.push(JSON.stringify(bad));
    assert.ok((await run("model.run", flow([cancel], [goal]))).error);
  }
  replies.push(JSON.stringify(workOnly));
  const second = { id: "next", seq: cancel.seq + 1, text: "另写一份通知。" };
  assert.ok((await run("model.run", flow([cancel, second], [goal]))).error);
  assert.ok(requests.every(r => !r.tools && !r.messages[1].content.includes("ticket")));
});

test("a cancellation never claims a receipt or suppresses a separate edit", async t => {
  const { run, replies, requests } = await fixture(t);
  const cancel = { ...input, text: "不要把回收事项标成办结了，保留原状态。" };
  replies.push("取消", "标成办结");
  assert.deepEqual(JSON.parse((await run("model.run", flow([cancel], [goal]))).result),
    { changes: [], workOnly: true });
  assert.deepEqual(JSON.parse(requests.at(-1).messages[1].content), { 用户要求: cancel.text });
  replies.push("取消", "用户没有说过的动作");
  assert.ok((await run("model.run", flow([cancel]))).error);
  replies.push("正常", result({ target: "1", action: "append", question: "增加地点" }));
  const mixed = { ...input, text: "不改状态了，纪要里加一下地点。" };
  const response = JSON.parse((await run("model.run", flow([mixed], [goal]))).result);
  assert.equal(response.workOnly, undefined);
  assert.ok(response.changes[0].question.includes("地点"));
  const offset = requests.length;
  replies.push("取消");
  assert.equal((await run("model.run", flow([cancel]), n => n < 3)).error.code, -32001);
  assert.equal(requests.length, offset + 1);
});

test("a literal but unaddressed stop cannot cancel a guessed task", async t => {
  const { run, replies } = await fixture(t);
  const tasks = [goal, { ...goal, id: "q", question: "查明天的日程", audience: "private" }];
  const vague = { ...input, text: "停一下那个任务。" };
  replies.push('{"target":"","op":"其他"}', result({ target: "1", action: "stop", question: vague.text }), "不明");
  const { changes } = JSON.parse((await run("model.run", flow([vague], tasks))).result);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].state, "clarify");
  assert.equal(changes[0].id, "");
  assert.equal(changes[0].audience, "private");
});

test("a new preview screens the remaining source without reintroducing a previously denied one", async t => {
  const { run, replies, requests } = await fixture(t);
  const data = submitted([["采购单价和节约比例只给我自己看"], ["补充周二交接"]], false);
  const quantity = "青榆试用了两台扫描仪。";
  data.fragments[0].denied = data.fragments[1].denied = true;
  data.fragments.push(
    { id: "4", seq: 0, kind: "source", text: "采购单价592元。", denied: true },
    { id: "5", seq: 0, kind: "source", text: quantity, denied: false });
  for (const verdict of ["无关", "相关"]) {
    replies.push(JSON.stringify({ audience: "selected", sources: { 4: "", 5: quantity } }),
      '{"1":"起草","2":"限制","3":"事实"}', "周二交接", "公开", JSON.stringify({ 5: verdict }));
    const decision = JSON.parse((await run("model.run", v4(data.fragments, data))).result);
    assert.deepEqual(JSON.parse(requests.at(-1).messages[1].content).sources, { 5: quantity });
    assert.deepEqual(decision.allow, verdict === "无关" ? ["5"] : []);
    assert.ok(decision.deny.includes("4"));
    assert.equal(decision.required.some(f => f.quote === quantity), verdict === "无关");
  }
});

test("manual source filtering does not suggest an unavailable workspace lookup", async () => {
  const result = { suppliedOnly: [], workspaceSearched: false, retrieve: "codesk_lookup" };
  const expected = { purpose: "private", lookup: false, stage: true };
  const filtered = await worker(expected, { query: "展厅设备" }, "codesk_search", result);
  assert.equal(filtered.calls.length, 1);
  const followup = filtered.requests[1].messages.at(-1);
  assert.equal(followup.role, "tool");
  const receipt = JSON.parse(followup.content);
  assert.equal(receipt.workspaceSearched, false);
  assert.deepEqual(receipt.suppliedOnly, []);
  assert.equal(receipt.retrieve, undefined);
  assert.ok(!followup.content.includes("codesk_lookup"));
  assert.equal(filtered.result, "展厅试放三台设备。");
  const allowed = await worker({ ...expected, lookup: true }, { query: "展厅设备" }, "codesk_search", result);
  assert.deepEqual(JSON.parse(allowed.requests[1].messages.at(-1).content), result);
});
