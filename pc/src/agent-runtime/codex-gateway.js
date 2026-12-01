"use strict";
/**
 * Codex 自定义 OpenAI 兼容网关的确定性配置与探活。
 *
 * 关键约束（Codex CLI 0.171+）：
 * - OPENAI_BASE_URL 环境变量本身不再负责路由，必须显式写入 model_providers.*.base_url 并切换 model_provider；
 * - 自定义 provider 只走 Responses API，且声明 supports_websockets=false，启动即使用 HTTPS/SSE，不先试错 WebSocket；
 * - API Key 只通过 env_key 指向的环境变量进入子进程，不写进 argv、config.toml 或用户的真实 auth.json；
 * - 模型名不逐个试错：配置优先；未配置时只查询一次 /models，唯一结果才自动采用，多个结果要求用户明确选择。
 */
const fs = require("node:fs");
const path = require("node:path");
const { resolveChisabotDataDir } = require("./antigravity-managed");

const CODEX_CUSTOM_PROVIDER_ID = "custom";
const CODEX_KEY_NAMES = ["OPENAI_API_KEY", "CODEX_API_KEY"];
const DEFAULT_GATEWAY_TIMEOUT_MS = 3500;
const MAX_GATEWAY_BODY_BYTES = 256 * 1024;
const MAX_REPORTED_MODELS = 20;

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function getOwnEnvCaseInsensitive(envObj, key) {
  if (!envObj || typeof envObj !== "object") return undefined;
  if (Object.hasOwn(envObj, key)) return envObj[key];
  const lower = key.toLowerCase();
  let found;
  let has = false;
  for (const k of Object.keys(envObj)) {
    if (k.toLowerCase() === lower && envObj[k] !== undefined) {
      found = envObj[k];
      has = true;
    }
  }
  return has ? found : undefined;
}

function deleteEnvCaseInsensitive(envObj, key) {
  if (!envObj || typeof envObj !== "object") return;
  const lower = key.toLowerCase();
  for (const k of Object.keys(envObj)) {
    if (k.toLowerCase() === lower) delete envObj[k];
  }
}

function setEnvCanonical(envObj, key, value) {
  deleteEnvCaseInsensitive(envObj, key);
  envObj[key] = value;
}

function normalizeBaseUrl(raw) {
  const trimmed = cleanString(raw);
  if (!trimmed) return null;
  return trimmed.replace(/\/+$/g, "");
}

function firstEnvValue(env, names) {
  for (const name of names) {
    const value = cleanString(getOwnEnvCaseInsensitive(env, name));
    if (value) return { name, value };
  }
  return null;
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

/**
 * 纯函数：把实例配置与实例级 env 转成 Codex `-c` 覆盖、模型参数和子进程 env 增补。
 * 这里的 env 只应传实例显式 env，不传 process.env：自定义网关绝不能把宿主里可能属于
 * 官方 OpenAI 账号的密钥误发到第三方网关。
 */
function planCodexGateway({ baseUrl, model, env } = {}) {
  const instanceEnv = env && typeof env === "object" ? env : {};
  const explicitBase =
    normalizeBaseUrl(baseUrl) ||
    normalizeBaseUrl(getOwnEnvCaseInsensitive(instanceEnv, "CODEX_BASE_URL")) ||
    normalizeBaseUrl(getOwnEnvCaseInsensitive(instanceEnv, "OPENAI_BASE_URL"));
  const key = firstEnvValue(instanceEnv, CODEX_KEY_NAMES);
  const trimmedModel = cleanString(model) || null;
  const customProvider = Boolean(explicitBase);
  const codexConfigArgs = [];

  if (customProvider) {
    codexConfigArgs.push(
      "-c",
      `model_providers.${CODEX_CUSTOM_PROVIDER_ID}.name=${tomlString("ChisaBot custom gateway")}`,
      "-c",
      `model_providers.${CODEX_CUSTOM_PROVIDER_ID}.base_url=${tomlString(explicitBase)}`,
      "-c",
      `model_providers.${CODEX_CUSTOM_PROVIDER_ID}.wire_api=${tomlString("responses")}`,
    );
    if (key) {
      codexConfigArgs.push(
        "-c",
        "preferred_auth_method=\"apikey\"",
        "-c",
        `model_providers.${CODEX_CUSTOM_PROVIDER_ID}.env_key=${tomlString(key.name)}`,
      );
    }
    codexConfigArgs.push(
      "-c",
      `model_providers.${CODEX_CUSTOM_PROVIDER_ID}.supports_websockets=false`,
      "-c",
      `model_provider=${tomlString(CODEX_CUSTOM_PROVIDER_ID)}`,
    );
  }

  return {
    baseUrl: explicitBase,
    customProvider,
    providerId: customProvider ? CODEX_CUSTOM_PROVIDER_ID : null,
    envKey: key ? key.name : null,
    hasApiKey: Boolean(key),
    codexConfigArgs,
    modelArgs: trimmedModel ? ["-m", trimmedModel] : [],
    env: key ? { [key.name]: key.value } : {},
    requiresIsolatedHome: customProvider || Boolean(key),
  };
}

function sanitizeHomeDirKey(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 96);
  return cleaned || "default";
}

function resolveCodexIsolatedHome(instance = {}, customEnv = {}) {
  const rawKey =
    cleanString(instance.id) || cleanString(instance.slug) || "default";
  return path.join(
    resolveChisabotDataDir(customEnv),
    "agent-homes",
    "codex",
    sanitizeHomeDirKey(rawKey),
  );
}

/** 自动隔离 CODEX_HOME：只创建空目录，绝不复制 auth.json 或改写用户真实 ~/.codex。 */
function prepareCodexIsolatedHome({ instance, env } = {}) {
  const homePath = resolveCodexIsolatedHome(instance || {}, env || {});
  fs.mkdirSync(homePath, { recursive: true });
  return {
    env: { CODEX_HOME: homePath },
    effectiveHome: homePath,
    notes: [`已启用自定义网关隔离 CODEX_HOME：${homePath}`],
  };
}

/** 自定义网关 / 实例 API Key 路径下，只保留 env_key 指向的显式密钥，避免宿主密钥误发。 */
function applyCodexCredentialEnv(targetEnv, plan) {
  if (!plan?.requiresIsolatedHome || !targetEnv) return targetEnv;
  for (const name of CODEX_KEY_NAMES) deleteEnvCaseInsensitive(targetEnv, name);
  if (plan.envKey && plan.env[plan.envKey]) {
    setEnvCanonical(targetEnv, plan.envKey, plan.env[plan.envKey]);
  }
  return targetEnv;
}

class CodexGatewayError extends Error {
  constructor(kind, message, options = {}) {
    super(message);
    this.name = "CodexGatewayError";
    this.kind = kind;
    this.status = options.status ?? null;
    this.models = options.models || null;
  }
}

function formatModelIds(models) {
  const ids = Array.isArray(models) ? models : [];
  const shown = ids.slice(0, MAX_REPORTED_MODELS);
  const suffix = ids.length > shown.length ? ` 等 ${ids.length} 个` : "";
  return `${shown.join("、")}${suffix}`;
}

function authError(status) {
  return new CodexGatewayError(
    "auth",
    `自定义网关拒绝 API Key（HTTP ${status}）。请检查密钥是否有效，并保存在实例环境变量 OPENAI_API_KEY（或 CODEX_API_KEY）中。`,
    { status },
  );
}

function timeoutError(timeoutMs) {
  return new CodexGatewayError(
    "timeout",
    `连接自定义网关超时（${Math.round(timeoutMs / 1000)} 秒）。请检查接口地址、网络与网关服务状态。`,
  );
}

function protocolError(detail, options = {}) {
  return new CodexGatewayError(
    "protocol",
    `自定义网关没有正确响应 OpenAI Responses API${detail ? `（${detail}）` : ""}。Codex 0.171+ 只支持 Responses，不能按 Chat Completions 试错。`,
    options,
  );
}

function modelListError(models) {
  return new CodexGatewayError(
    "model-list",
    `自定义网关返回多个模型（${formatModelIds(models)}）。请在实例设置中填写默认模型；ChisaBot 不会逐个试错模型名。`,
    { models },
  );
}

function missingModelError(model, models) {
  return new CodexGatewayError(
    "missing-model",
    `自定义网关模型列表中没有已配置的模型「${model}」。可用模型：${formatModelIds(models) || "（空）"}。`,
    { models },
  );
}

function endpointUrl(baseUrl, leaf) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) throw protocolError("接口地址为空");
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw protocolError("接口地址不是有效 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw protocolError("接口地址必须使用 http 或 https");
  }
  if (parsed.username || parsed.password) {
    throw protocolError("接口地址不能包含用户名或密码");
  }
  return `${normalized}/${leaf}`;
}

async function readLimitedText(response, maxBytes = MAX_GATEWAY_BODY_BYTES) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (text.length > maxBytes) throw protocolError("响应体过大");
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const bytes = value?.byteLength || 0;
    total += bytes;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw protocolError("响应体过大");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function requestGatewayJson(
  url,
  { method = "GET", apiKey, body, timeoutMs, fetchImpl } = {},
) {
  const fetcher = fetchImpl || globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw protocolError("当前运行时没有 fetch");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("gateway-timeout"));
  }, timeoutMs);
  timer.unref?.();
  let response;
  try {
    response = await fetcher(url, {
      method,
      redirect: "error",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    clearTimeout(timer);
    if (controller.signal.aborted) throw timeoutError(timeoutMs);
    throw new CodexGatewayError(
      "connect",
      `无法连接自定义网关：${error?.message || error}`,
    );
  }

  let text = "";
  try {
    text = await readLimitedText(response);
  } catch (error) {
    if (error instanceof CodexGatewayError) throw error;
    if (controller.signal.aborted) throw timeoutError(timeoutMs);
    throw protocolError("读取响应失败");
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status ?? 0, json, text };
}

function parseModelIds(payload) {
  const data = payload?.data;
  if (!Array.isArray(data)) return null;
  const ids = [];
  const seen = new Set();
  for (const item of data) {
    const id = cleanString(item?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= 100) break;
  }
  return ids;
}

/** 查询一次 OpenAI 兼容 /models；不会逐个试探模型名。 */
async function listCodexModels(
  baseUrl,
  apiKey,
  { timeoutMs = DEFAULT_GATEWAY_TIMEOUT_MS, fetchImpl } = {},
) {
  const result = await requestGatewayJson(endpointUrl(baseUrl, "models"), {
    apiKey,
    timeoutMs,
    fetchImpl,
  });
  if (result.status === 401 || result.status === 403) {
    throw authError(result.status);
  }
  if (result.status < 200 || result.status >= 300) {
    throw protocolError(`/models 返回 HTTP ${result.status}`, {
      status: result.status,
    });
  }
  const ids = parseModelIds(result.json);
  if (!ids) {
    throw protocolError("/models 没有返回有效模型列表", {
      status: result.status,
    });
  }
  return ids;
}

/**
 * 启动前解析模型：配置优先；未配置且网关 + 密钥齐全时只查询一次。
 * 只有唯一模型才自动采用；多个模型直接报出 id 并要求用户明确配置。
 */
async function resolveCodexModel(
  { baseUrl, model, apiKey },
  { timeoutMs = DEFAULT_GATEWAY_TIMEOUT_MS, fetchImpl } = {},
) {
  const configured = cleanString(model);
  if (configured) return { model: configured, models: null };
  if (!normalizeBaseUrl(baseUrl) || !cleanString(apiKey)) {
    return { model: null, models: null };
  }
  const models = await listCodexModels(baseUrl, apiKey, {
    timeoutMs,
    fetchImpl,
  });
  if (models.length === 1) return { model: models[0], models };
  if (models.length === 0) {
    throw protocolError("模型列表为空", { models });
  }
  throw modelListError(models);
}

function looksLikeMissingModel(result, model) {
  const pieces = [
    result.json?.error?.code,
    result.json?.error?.type,
    result.json?.error?.message,
    result.text,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (!pieces) return false;
  return (
    pieces.includes(String(model).toLowerCase()) &&
    /model|not.?found|unknown|does not exist|invalid/.test(pieces)
  );
}

/** 探活：先列模型，再用 max_output_tokens=1 做一次最短 Responses 协议检查。 */
async function probeCodexGateway({
  baseUrl,
  model,
  apiKey,
  timeoutMs = DEFAULT_GATEWAY_TIMEOUT_MS,
  fetchImpl,
}) {
  const models = await listCodexModels(baseUrl, apiKey, {
    timeoutMs,
    fetchImpl,
  });
  const configured = cleanString(model);
  let selected = configured;
  if (selected && !models.includes(selected)) {
    throw missingModelError(selected, models);
  }
  if (!selected) {
    if (models.length === 1) selected = models[0];
    else if (models.length === 0) {
      throw protocolError("模型列表为空", { models });
    } else {
      throw modelListError(models);
    }
  }

  const result = await requestGatewayJson(endpointUrl(baseUrl, "responses"), {
    method: "POST",
    apiKey,
    timeoutMs,
    fetchImpl,
    body: {
      model: selected,
      input: "ping",
      max_output_tokens: 1,
      store: false,
      stream: false,
    },
  });
  if (result.status === 401 || result.status === 403) {
    throw authError(result.status);
  }
  if (result.status === 404 && looksLikeMissingModel(result, selected)) {
    throw missingModelError(selected, models);
  }
  if (result.status < 200 || result.status >= 300) {
    throw protocolError(`/responses 返回 HTTP ${result.status}`, {
      status: result.status,
      models,
    });
  }
  if (!result.json || typeof result.json !== "object" || Array.isArray(result.json)) {
    throw protocolError("/responses 返回的不是有效 JSON 对象", {
      status: result.status,
      models,
    });
  }
  return { models, model: selected };
}

module.exports = {
  CODEX_CUSTOM_PROVIDER_ID,
  CODEX_KEY_NAMES,
  DEFAULT_GATEWAY_TIMEOUT_MS,
  CodexGatewayError,
  planCodexGateway,
  prepareCodexIsolatedHome,
  resolveCodexIsolatedHome,
  applyCodexCredentialEnv,
  endpointUrl,
  listCodexModels,
  resolveCodexModel,
  probeCodexGateway,
};
