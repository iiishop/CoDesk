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
  if (method === "canvas.vision.v1") return vision(params.model);
  if (method === "model.run" || method === "canvas.run.v1") {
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
    if (!await authority(ref)) throw Object.assign(new Error("stale revision"), { code: -32001 });
    const text = await runModel(ModelRuntime, model, prompt, false, image);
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
  if (method !== "canvas.run.v1" && Buffer.byteLength(line) > 262144) throw new Error("oversize frame");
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
      send({ id, error: { code: error.code ?? -32000, message: (method.startsWith("model.") || method.startsWith("canvas.")) ? safeModelError(error) : String(error.message) } });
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
