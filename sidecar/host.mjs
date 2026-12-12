import { Console } from "node:console";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { runModel } from "./model.mjs";

globalThis.console = new Console(process.stderr);
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import("@earendil-works/pi-coding-agent");

const cwd = await mkdtemp(join(process.cwd(), "host-"));
const sessions = new Map();
const pending = new Map();
const maxFrame = 256 * 1024;
let sequence = 0;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

function authority(params) {
  return new Promise((resolve, reject) => {
    const id = "node-" + (++sequence);
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Go did not confirm revision"));
    }, 4000);
    pending.set(id, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    send({ id, method: "revision.check", params });
  });
}

async function handle(method, params) {
  if (method === "ping") return { protocol: 2, sdk: "pi" };
  if (method === "model.test") return await runModel(ModelRuntime, params?.model, null, true);
  if (method === "model.run") {
    const { session, revision, epoch, prompt, model } = params ?? {};
    const ref = { session, revision, epoch };
    if (!prompt || !await authority(ref)) {
      throw Object.assign(new Error("stale revision"), { code: -32001 });
    }
    const text = await runModel(ModelRuntime, model, prompt, false);
    if (!await authority(ref)) throw Object.assign(new Error("stale revision"), { code: -32001 });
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
  const message = String(error?.message);
  const allowed = [
    "stale revision", "model provider rejected the API key or permissions", "model or API endpoint was not found",
    "model provider is rate limited or has insufficient quota", "model request timed out",
    "model response exceeded the output limit", "model response was empty or invalid",
  ];
  return allowed.includes(message) ? message : "model request failed; check the endpoint, model and network";
}

let queue = Promise.resolve();
function dispatch(line) {
  const request = JSON.parse(line);
  const { id, method, params, result } = request;
  if (request.jsonrpc !== "2.0") throw new Error("invalid JSON-RPC version");
  if (!method) {
    const done = pending.get(id);
    if (done) {
      pending.delete(id);
      done(result);
    }
    return;
  }
  const run = async () => {
    try {
      send({ id, result: await handle(method, params) });
    } catch (error) {
      send({ id, error: { code: error.code ?? -32000, message: method.startsWith("model.") ? safeModelError(error) : String(error.message) } });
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
