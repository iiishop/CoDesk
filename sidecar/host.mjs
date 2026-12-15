import { Console } from "node:console";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { ModelHTTPError, runModel } from "./model.mjs";

globalThis.console = new Console(process.stderr);
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import("@earendil-works/pi-coding-agent");

const cwd = await mkdtemp(join(process.cwd(), "host-"));
const sessions = new Map();
const pending = new Map();
const maxFrame = 2 * 1024 * 1024;
async function vision({model: id, supportsVision}) {
  if (supportsVision !== undefined) return supportsVision === true;
  const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  return runtime.getModel("openai", id)?.input.includes("image") === true;
}
let sequence = 0;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

function authority(params, method = "revision.check") {
  return new Promise((resolve, reject) => {
    const id = "node-" + (++sequence);
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Go did not confirm revision"));
    }, method === "model.request" ? 90000 : 5000);
    const done = (result) => {
      clearTimeout(timer);
      resolve(result);
    };
    pending.set(id, { method, done });
    send({ id, method, params });
  });
}

async function handle(method, params) {
  if (method === "ping") return { protocol: 2, sdk: "pi", toolsV1: true };
  if (process.argv[2] === "--tools") {
    if (method !== "tools.run.v1") throw new Error("unsupported worker request");
    return await controlled(params);
  }
  if (method === "model.test") return await runModel(ModelRuntime, params?.model, null, true);
  if (method === "canvas.vision.v1") return vision(params.model);
  if (method === "insight.run.v1" || method === "model.run" || method === "canvas.run.v1") {
    const { session, revision, epoch, prompt, model } = params ?? {};
    const ref = { session, revision, epoch };
    if (!prompt) {
      throw Object.assign(new Error("stale revision"), { code: -32001 });
    }
    const image = params.image;
    if (method === "canvas.run.v1") {
      if (typeof session !== "string" || !Number.isSafeInteger(revision) || revision < 1 ||
          typeof epoch !== "string" || typeof prompt.system !== "string" || typeof prompt.input !== "string" ||
          Buffer.byteLength(prompt.system) + Buffer.byteLength(prompt.input) > 65536 ||
          Object.keys(params).some(k => !["session","revision","epoch","prompt","model","image"].includes(k)) ||
          Object.keys(prompt).some(k => !["input","system"].includes(k))) throw new Error("invalid canvas request");
      if (image !== undefined) {
        if (typeof image !== "string" || !image.startsWith("iVBORw0KGgo") ||
            Buffer.byteLength(image, "base64") > 1048576 || Buffer.from(image, "base64").toString("base64") !== image ||
            !await vision(model)) throw new Error("invalid image");
      }
    } else if (image !== undefined) throw new Error("invalid attachment");
    // Recheck after provider setup, immediately at the HTTP boundary.
    const text = await runModel(ModelRuntime, model, prompt, false, image, () => authority(ref, "model.check"), method === "insight.run.v1");
    if (!await authority(ref, "model.check")) throw Object.assign(new Error("stale revision"), { code: -32001 });
    return text;
  }
  if (!["session.open", "session.abort"].includes(method)) {
    throw Object.assign(new Error("unknown method"), { code: -32601 });
  }
  if (!params || typeof params.session !== "string" || params.session.length > 128 ||
      !Number.isSafeInteger(params.revision) || params.revision < 1) {
    throw Object.assign(new Error("invalid session reference"), { code: -32602 });
  }
  const { session: id, revision } = params;
  if (!await authority(params)) {
    throw Object.assign(new Error("stale revision"), { code: -32001 });
  }
  const active = sessions.get(id);
  if (method === "session.abort") {
    if (active?.revision !== revision) throw new Error("session is unavailable");
    await active.session.abort();
    return true;
  }
  if (active?.revision === revision) return true;
  if (!active && sessions.size >= 16) throw new Error("session limit reached");
  const dir = await mkdtemp(join(cwd, "session-"));
  try {
    const agentDir = join(dir, "agent");
    await mkdir(agentDir);
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
      disabledBuiltinExtensions: ["mcp"], noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: dir, agentDir, settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(dir), noTools: "all",
    });
    if (session.getActiveToolNames().length !== 0) {
      session.dispose();
      throw new Error("session unexpectedly exposes tools");
    }
    sessions.set(id, { revision, session, dir });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  if (active) {
    active.session.dispose();
    await rm(active.dir, { recursive: true, force: true });
  }
  return true;
}

function safeModelError(error) {
  if (error instanceof ModelHTTPError && Number.isInteger(error.status) &&
      error.status >= 400 && error.status <= 599) {
    const status = error.status;
    const reasons = {
      401: "model provider rejected the API key or permissions",
      403: "model provider rejected the API key or permissions",
      404: "model or API endpoint was not found",
      429: "model provider is rate limited or has insufficient quota",
    };
    return `HTTP ${status}: ${reasons[status] ?? "model request failed"}`;
  }
  const message = String(error?.message);
  const allowed = [
    "stale revision", "model request timed out",
    "model response exceeded the output limit", "model response was empty or invalid",
  ];
  return allowed.includes(message) ? message : "model request failed; check the endpoint, model and network";
}

let queue = Promise.resolve();
function dispatch(line) {
  const request = JSON.parse(line);
  const { id, method, params, result } = request;
  const modelReply = !method && pending.get(id)?.method === "model.request";
  if (method !== "canvas.run.v1" && !modelReply && Buffer.byteLength(line) > 262144) throw new Error("oversize frame");
  if (request.jsonrpc !== "2.0") throw new Error("invalid JSON-RPC version");
  if (!method) {
    const callback = pending.get(id);
    if (callback) {
      pending.delete(id);
      callback.done(result);
    }
    return;
  }
  const run = async () => {
    try {
      send({ id, result: await handle(method, params) });
    } catch (error) {
      send({ id, error: { code: error.code ?? -32000, message: (method.startsWith("tools.") || method.startsWith("model.") || method.startsWith("canvas.")) ? safeModelError(error) : String(error.message) } });
    }
  };
  if (method === "ping") void run();
  else queue = queue.then(run);
}

try {
  let buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    buffer = Buffer.concat([buffer, chunk]);
    let boundary;
    while ((boundary = buffer.indexOf(10)) !== -1) {
      if (boundary > maxFrame) throw new Error("JSON-RPC frame too large");
      dispatch(buffer.subarray(0, boundary).toString("utf8"));
      buffer = buffer.subarray(boundary + 1);
    }
    if (buffer.length > maxFrame) throw new Error("JSON-RPC frame too large");
  }
} finally {
  await queue;
  for (const { session } of sessions.values()) session.dispose();
  await rm(cwd, { recursive: true, force: true });
}

// Pi validates this schema before invoking the host. Go still validates
// the requested operation, authorization and page for every call.
function lookupParameters({ purpose, history, workspaceKinds, projectKinds }) {
  const extra = ["currentName", "employment", "profile", "lastName", "lastCorrection"];
  const scopes = history ? ["lastStatement", "workspace", "project", "history", ...extra] : ["workspace", "project"];
  const scopeIs = value => ({ properties: { scope: { const: value } } });
  const term = { type: "string", minLength: 1, maxLength: 256 };
  const filters = (values, minItems, maxItems) => ({ minItems, maxItems, items: { enum: values } });
  const noFilters = { kinds: { maxItems: 0 }, latest: { const: false }, history: { maxLength: 0 } };
  // Keep the common fields together. Some model servers interpret a
  // top-level oneOf as alternatives that replace the common properties.
  return {
    type: "object", required: ["purpose", "scope"], additionalProperties: false,
    properties: {
      purpose: { type: "string", enum: [purpose] },
      scope: { type: "string", enum: scopes, description: history ? "lastStatement: implicit follow-up; workspace: proper name; employment/currentName: self only" : "workspace: name or alias" },
      query: { ...term, description: "workspace 只填名称或别名，不含类别和要求" },
      kinds: { type: "array", description: "workspace 默认省略，已含现任 affiliation。project 必填项目关联类型。", items: { type: "string", enum: [...workspaceKinds, ...projectKinds] } },
      offset: { type: "integer", minimum: 0, maximum: 100000, description: "仅翻页填给出的下一页位置" },
      latest: { type: "boolean", description: "仅 project 可用" },
      ...(history ? { history: { ...term, description: "workspace 或 project 附加的历史检索词" } } : {}),
    },
    if: scopeIs("workspace"),
    then: { required: ["query"], properties: { kinds: filters(workspaceKinds, 0, 16), latest: { const: false } } },
    else: {
      if: scopeIs("project"),
      then: { required: ["query", "kinds"], properties: { kinds: filters(projectKinds, 1, projectKinds.length) } },
      ...(history ? { else: {
        if: scopeIs("history"),
        then: { required: ["query"], properties: noFilters },
        else: { properties: { ...noFilters, query: { maxLength: 0 }, offset: { maximum: 0 } } },
      } } : {}),
    },
  };
}

async function controlled({ session: id, revision, epoch, task, prompt, privateChat }) {
  const ref = { session: id, revision, epoch, task };
  if (!await authority(ref)) throw Object.assign(new Error("stale revision"), { code: -32001 });
  const schemas = {
    codesk_search: ["Search supplied evidence by explicit keyword. For additional authorized retrieval use codesk_stage with item.lookup.", "query", "string"],
    codesk_read: ["Read a returned citation by chunkId", "chunkId", "string"],
    codesk_stage: ["Request retrieval or propose an action as defined in the system prompt. Never claim a write.", "item", "object"],
  };
  if (privateChat) {
    delete schemas.codesk_read;
    if (prompt.lookup) {
      const previous = prompt.lookup.history ? "无专名的追问用 lastStatement，不填 query。" : "";
      schemas.codesk_lookup = ["仅缺少资料时申请授权查证。workspace 默认只填 purpose、scope、query。" + previous, "query", "string"];
    }
    schemas.codesk_search = ["Filter text already supplied in sources. Cannot retrieve any workspace facts.", "query", "string"];
    if (prompt.answerViews?.length) {
      delete schemas.codesk_search;
      schemas.codesk_answer = ["根据当前资料直接答复，系统按所选范围核实并引用。无需另查来源。", "answer", "string"];
    }
    schemas.codesk_stage = ["Propose one action for review. Never retrieves evidence or commits changes.", "item", "object"];
  }
  let ended = false;
  const tools = Object.keys(schemas).sort();
  const customTools = tools.map(name => {
    const [description, key, type] = schemas[name];
    const argument = name === "codesk_answer" ? {
      type: "string", enum: prompt.answerViews,
    } : privateChat && name === "codesk_stage" && prompt.roleEvidence ? {
      type: "object", properties: {
        ...(prompt.rosterEvidence ? {
          clarify: { type: "boolean", description: "需用户先选择或目标不明时只填此项，不生成图" },
          roster: { type: "boolean", description: "仅新建人员图，需明确选择组织并同时给出 organizationSource" },
        } : {}),
        canvas: {
          type: "object", description: "修改已有图中的职务，与 organizationSource 同层",
          properties: {
            target: { type: "string", description: "上一张图填 last，也可填指定的板名" },
            changes: { type: "array", items: {
              type: "object", properties: {
                action: { type: "string", description: "更新现职填 role" },
                label: { type: "string", description: "人员正名" },
                parent: { type: "string", description: "组织正名" },
              },
            } },
          },
        },
        organizationSource: { type: "integer", minimum: 1, description: "仅人员图建议。与 roster 或 canvas 同层，填本页组织正名来源序号" },
      },
    } : { type };
    return {
      name, label: name, description,
      executionMode: privateChat ? "sequential" : undefined,
      parameters: name === "codesk_lookup" ? lookupParameters(prompt.lookup) : { type: "object", properties: { [key]: argument }, required: [key], additionalProperties: false },
      async execute(toolCallId, args, signal) {
        signal?.throwIfAborted();
        const result = await authority({ ...ref, name, toolCallId, args }, "tool.call");
        const terminate = privateChat && result?.endTurn === true;
        if (terminate) ended = true;
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: {}, terminate };
      },
    };
  });
  const agentDir = join(cwd, "agent");
  await mkdir(agentDir);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
    disabledBuiltinExtensions: ["mcp"], noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  // Stop SDK ancestor discovery at the isolated directory.
  await mkdir(join(cwd, ".git"));
  await resourceLoader.reload();
  const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerProvider("local-gateway", {
    api: "openai-completions", baseUrl: "https://gateway.invalid/v1",
    models: [{ id: "codesk", name: "codesk", input: ["text"], reasoning: false,
      contextWindow: 32768, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens", supportsStore: false } }],
  });
  const model = runtime.getModel("local-gateway", "codesk");
  if (!model) throw new Error("missing model");
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, model, modelRuntime: runtime, thinkingLevel: "off",
    sessionManager: SessionManager.inMemory(cwd), noTools: "builtin", tools, customTools,
  });
  try {
    const verify = async () => {
      if (session.getActiveToolNames().sort().join() !== tools.join() || !await authority(ref))
        throw Object.assign(new Error("stale revision"), { code: -32001 });
    };
    const gateway = async (_, init) => {
      await verify();
      const args = JSON.parse(init.body);
      // Pi can rebuild its session instructions after tool execution, adding
      // the host working directory. Keep every round on the supplied policy.
      if (args.messages?.[0]?.role !== "system") throw new Error("invalid model request");
      args.messages[0].content = prompt.system;
      const data = await authority({ ...ref, args }, "model.request");
      return new Response(Buffer.from(data, "base64"), { headers: { "Content-Type": "text/event-stream" } });
    };
    // Use the session's SDK agent loop directly. No slash command expansion,
    // shell input, session summaries, cache warming or automatic compaction.
    session.agent.streamFunction = async (_, context, options) => {
      await verify();
      // A batch containing an earlier filter may request another stream
      // even after a terminal lookup. Never dispatch that continuation.
      if (ended) throw new Error("tool turn ended");
      return runtime.streamSimple(model, { ...context, systemPrompt: prompt.system }, {
        apiKey: "gateway", fetch: gateway, signal: options.signal,
        maxTokens: 2048, maxRetries: 0, cacheRetention: "none",
      });
    };
    await verify();
    await session.agent.prompt(prompt.input);
    await verify();
    // Go owns the pending action and its message. No model-generated
    // completion statement is authoritative for a tool-only turn.
    if (ended) return "待核对";
    const last = session.agent.state.messages.at(-1);
    const text = session.getLastAssistantText()?.trim();
    if (last?.stopReason === "length" || (text && Buffer.byteLength(text) > 32000))
      throw Object.assign(new Error("model response exceeded the output limit"), { code: -32002 });
    if (last?.role !== "assistant" || last.stopReason !== "stop" || !text)
      throw Object.assign(new Error("model response was empty or invalid"), { code: -32003 });
    return text;
  } finally {
    await session.abort();
    session.dispose();
  }
}
