import { Console } from "node:console";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { flowPlan, ModelHTTPError, runModel, scopePlan } from "./model.mjs";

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
    let plan;
    if (method === "model.run") {
      if (prompt.system === "codesk.flow.v1") plan = flowPlan(prompt.input);
      else if (prompt.system === "codesk.scope.v4") plan = scopePlan(prompt.input, true);
      else if (prompt.system === "codesk.scope.v3") plan = scopePlan(prompt.input);
      else if (prompt.system.startsWith("codesk.scope.")) throw new Error("obsolete scope protocol");
    }
    // Every private step gets a fresh authority check at the HTTP boundary
    // and another after generation, before its result may be consumed.
    const check = () => authority(ref, "model.check");
    async function generate(request) {
      const text = await runModel(ModelRuntime, model, request, false, image, check, method === "insight.run.v1");
      if (!await check()) throw Object.assign(new Error("stale revision"), { code: -32001 });
      return text;
    }
    const text = await generate(plan?.prompt ?? prompt);
    return plan ? plan.validate(text, generate) : text;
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

async function controlled({ session: id, revision, epoch, task, prompt, privateChat, capabilities }) {
  const ref = { session: id, revision, epoch, task };
  if (!await authority(ref)) throw Object.assign(new Error("stale revision"), { code: -32001 });
  const schemas = {
    codesk_search: ["Search supplied evidence by explicit keyword. For additional authorized retrieval use codesk_stage with item.lookup.", "query", "string"],
    codesk_read: ["Read a returned citation by chunkId", "chunkId", "string"],
    codesk_stage: ["Request retrieval or propose an action as defined in the system prompt. Never claim a write.", "item", "object"],
  };
  if (privateChat) {
    if (!capabilities || !["private", "selected"].includes(capabilities.purpose) ||
        typeof capabilities.lookup !== "boolean" || typeof capabilities.stage !== "boolean" ||
        (capabilities.purpose === "selected" && capabilities.stage)) {
      throw new Error("invalid chat capabilities");
    }
    delete schemas.codesk_read;
    if (capabilities.lookup) {
      const description = capabilities.purpose === "selected"
        ? "缺少 sources 且有主题专名时先查询相关资料，scope 用 workspace，purpose 用 selected，query 仅填该专名，kinds 用 [\"paragraph\"]。资料已足够时直接撰稿。"
        : "仅用于检索缺少的事实。查证后的回答阶段，检索结束，直接依据 sources 用文字回答。首次查询用 workspace 和专名；无专名的追问用 lastStatement。如有下一页，可按授权继续翻页。";
      schemas.codesk_lookup = [description, "query", "string"];
    }
    if (capabilities.purpose === "selected" || (!capabilities.lookup && !capabilities.stage)) delete schemas.codesk_search;
    else schemas.codesk_search = ["Filter supplied text only. Cannot retrieve any workspace facts.", "query", "string"];
    if (!capabilities.stage) delete schemas.codesk_stage;
    else schemas.codesk_stage = ["Propose one action for review. Never retrieves evidence or commits changes.", "item", "object"];
  } else if (capabilities !== undefined) {
    throw new Error("unexpected chat capabilities");
  }
  let ended = false;
  const tools = Object.keys(schemas).sort();
  const customTools = tools.map(name => {
    const [description, key, type] = schemas[name];
    const argument = privateChat && name === "codesk_stage" && prompt.roleEvidence ? {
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
      parameters: name === "codesk_lookup" ? {
        type: "object", required: ["scope", "purpose"], additionalProperties: false,
        properties: {
          purpose: { type: "string", enum: [capabilities.purpose] },
          scope: { type: "string", description: "lastStatement: resolve follow-up with no proper name; workspace: requires proper name; employment/currentName: self only", enum: ["lastStatement", "workspace", "project", "history", "currentName", "employment", "profile", "lastName", "lastCorrection"] }, query: { type: "string", description: "具体名称或别名，不能填类别词" },
          kinds: { type: "array", description: "Omit for general workspace search. For documents use paragraph in workspace, documents in project.", items: { type: "string" } },
          offset: { type: "integer" }, latest: { type: "boolean", description: "project only" }, history: { type: "string" },
        },
      } : { type: "object", properties: { [key]: argument }, required: [key], additionalProperties: false },
      async execute(toolCallId, args, signal) {
        signal?.throwIfAborted();
        if (name === "codesk_lookup" && args.purpose !== capabilities.purpose)
          throw new Error("invalid lookup purpose");
        const result = await authority({ ...ref, name, toolCallId, args }, "tool.call");
        // A rejected proposal does not invalidate the conversation reply.
        // Keep Go's negative receipt explicit in the tool result.
        let receipt = privateChat && name === "codesk_stage" && result === false
          ? { staged: false, reason: "建议未保存，未执行写入或权限变更。只回答用户原问题，不得声称已完成。" }
          : result;
        // A local filter miss does not invalidate the supplied evidence.
        // Never suggest the follow-up tool when Go disabled retrieval.
        if (privateChat && name === "codesk_search" && !capabilities.lookup &&
            result?.workspaceSearched === false && result.retrieve === "codesk_lookup") {
          const { retrieve, ...filtered } = result;
          receipt = { ...filtered, hint: "原始资料仍然有效。请直接引用 sources 回答用户问题。" };
        }
        const terminate = privateChat && result?.endTurn === true;
        if (terminate) ended = true;
        return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: {}, terminate };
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
