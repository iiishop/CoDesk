// Only the numeric status from restrictedFetch crosses the provider boundary.
export class ModelHTTPError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

// Use the Pi SDK's model adapter for a bounded, tool-free turn.
export async function runModel(ModelRuntime, config, prompt, test, image, authorize, insight = false) {
  if (!config || typeof config.apiKey !== "string" || typeof config.model !== "string") {
    throw new Error("invalid model configuration");
  }
  const expected = new URL(config.baseUrl.replace(/\/+$/, "") + "/chat/completions");
  const signal = AbortSignal.timeout(test ? 12000 : insight ? 14000 : 35000);
  let status, attempted = false, revoked = false;
  const restrictedFetch = async (input, init) => {
    const actual = new URL(input instanceof Request ? input.url : input);
    if (actual.href !== expected.href) throw new Error("unexpected model request destination");
    if (!test) {
      if (attempted) throw new Error("automatic retry disabled");
      attempted = true;
      if (!authorize || !await authorize()) {
        revoked = true;
        throw new Error("stale revision");
      }
    }
    const response = await fetch(input, { ...init, redirect: "error", signal });
    status = response.status;
    return response;
  };
  const provider = "codesk-openai-compatible";
  const runtime = await ModelRuntime.create({
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  runtime.registerProvider(provider, {
    api: "openai-completions", baseUrl: config.baseUrl,
    models: [{
      id: config.model, name: config.model, input: image ? ["text", "image"] : ["text"],
      reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768, maxTokens: 4096,
      compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens", supportsStore: false },
    }],
  });
  const model = runtime.getModel(provider, config.model);
  if (!model) throw new Error("model configuration could not be loaded");
  const message = await runtime.completeSimple(model, {
    systemPrompt: test ? "This is a connection check. Reply with OK." : prompt.system,
    messages: [{ role: "user", content: test ? "OK?" : image ? [
      { type: "text", text: prompt.input }, { type: "image", data: image, mimeType: "image/png" },
    ] : prompt.input, timestamp: Date.now() }],
  }, {
    apiKey: config.apiKey, signal, fetch: restrictedFetch,
    maxTokens: test ? 512 : insight ? 500 : 4096, cacheRetention: "none",
  });
  if (revoked) throw Object.assign(new Error("stale revision"), { code: -32001 });
  if (status >= 400 && status <= 599) throw new ModelHTTPError(status);
  if (message.stopReason !== "stop" && !(test && message.stopReason === "length")) {
    if (signal.aborted) throw new Error("model request timed out");
    if (message.stopReason === "length") throw new Error("model response exceeded the output limit");
    throw new Error("model request failed; check the endpoint, model and network");
  }
  // A reasoning model can exhaust the probe budget before emitting text.
  // Validate the combined content but never return reasoning to the caller.
  const text = message.content.map(part => {
    if (part.type === "text") return part.text;
    if (test && part.type === "thinking") return part.thinking;
    return "";
  }).join("").trim();
  if (!text || Buffer.byteLength(text) > 32000 || text.includes(config.apiKey)) {
    throw new Error("model response was empty or invalid");
  }
  return test ? true : text;
}
