import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import * as PiAi from "@deepseek-ai/dsh-llm-pi-ai";

/** 上游模型流默认空闲与请求看门狗：容忍深度长推理，避免 TCP 半开静默挂死 25 分钟。 */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 600_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000;

const ALLOWED_CONNECTION_APIS = new Set([
  "openai-completions",
  "anthropic-messages",
  "openai-responses",
]);

/**
 * 清理旧版本落盘的临时路由密钥日志，并在内存中提供隔离的凭证覆写层与 PiAi Provider 生命周期管理。
 */
export async function createCredentialOverlay(ctx, config) {
  const keyJournal = join(config.home, "route-keys.json");
  let oldRefs;
  try {
    oldRefs = JSON.parse(await readFile(keyJournal, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    oldRefs = undefined;
  }
  if (oldRefs !== undefined) {
    if (!Array.isArray(oldRefs))
      throw new Error("Invalid temporary credential journal.");
    for (const ref of oldRefs) {
      if (typeof ref !== "string" || !ref.startsWith("CHISABOT_ROUTE_"))
        throw new Error("Invalid temporary credential journal.");
      await ctx.credentials.unset(ref);
    }
    await rm(keyJournal, { force: true });
  }

  const ephemeralKeys = new Map();
  const baseCredentials = ctx.credentials;
  const overlayCredentials = {
    resolve: (ref) => {
      if (typeof ref === "string" && ephemeralKeys.has(ref)) {
        return Promise.resolve({
          value: ephemeralKeys.get(ref),
          source: "memory",
        });
      }
      return baseCredentials.resolve(ref);
    },
    describe: (ref) => {
      if (typeof ref === "string" && ephemeralKeys.has(ref)) {
        return Promise.resolve({
          configured: true,
          source: "memory",
          writable: false,
        });
      }
      return baseCredentials.describe(ref);
    },
    set: (ref, value) => baseCredentials.set(ref, value),
    unset: (ref) => baseCredentials.unset(ref),
    readRecord: (key) => baseCredentials.readRecord(key),
    describeRecord: (key) => baseCredentials.describeRecord(key),
    listRecords: () => baseCredentials.listRecords(),
    modifyRecord: (key, mutate) => baseCredentials.modifyRecord(key, mutate),
    deleteRecord: (key) => baseCredentials.deleteRecord(key),
  };

  const piAiCtx =
    typeof ctx.isolate === "function" ? ctx.isolate("credentials") : ctx;
  if (typeof piAiCtx.provide === "function") {
    piAiCtx.provide("credentials", overlayCredentials);
  }

  let providerProfiles = Object.fromEntries(
    Object.entries(config.providers).map(([id, profile]) => [
      id,
      {
        timeoutMs: DEFAULT_PROVIDER_TIMEOUT_MS,
        streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        ...profile,
      },
    ]),
  );
  const providerFiber = piAiCtx.plugin(PiAi, { providers: providerProfiles });
  await providerFiber;

  let providerUpdateCount = 0;
  let providerUpdate = Promise.resolve();
  const updateProvider = (id, profile) => {
    const update = providerUpdate.then(async () => {
      const next = { ...providerProfiles };
      if (profile) next[id] = profile;
      else delete next[id];
      await providerFiber.update({ providers: next });
      providerProfiles = next;
      providerUpdateCount += 1;
    });
    providerUpdate = update.catch(() => {});
    return update;
  };

  /**
   * 校验并注册/复用本次绑定所需的动态模型连接 Provider，并把 breakerKey / provider 写回模型候选表。
   */
  const prepareConnectionProvider = async (binding, rawInput, state) => {
    if (!binding.connection) {
      return {
        routeFiber: undefined,
        keyRef: undefined,
        providerId: undefined,
        connectionFingerprint: undefined,
        reusedProvider: false,
      };
    }

    const connection = binding.connection;
    if (
      !ALLOWED_CONNECTION_APIS.has(connection.api) ||
      !Array.isArray(connection.models)
    ) {
      throw new Error("Invalid model connection.");
    }
    const url = new URL(connection.baseURL);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error("Invalid model endpoint.");
    }

    const connectionFingerprint = JSON.stringify({
      api: connection.api,
      baseURL: connection.baseURL,
      target: connection.target ?? null,
      models: connection.models,
      timeoutMs: connection.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS,
      streamIdleTimeoutMs:
        connection.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      hasKey: Boolean(connection.apiKey),
      modelProxy: rawInput.connection?.modelProxy === true,
    });

    let routeFiber;
    let keyRef;
    let providerId;
    let reusedProvider = false;

    if (
      state?.routeFiber &&
      state.providerId &&
      state.connectionFingerprint === connectionFingerprint &&
      (!connection.apiKey || state.keyRef)
    ) {
      reusedProvider = true;
      providerId = state.providerId;
      routeFiber = state.routeFiber;
      keyRef = state.keyRef;
      if (connection.apiKey && keyRef) {
        ephemeralKeys.set(keyRef, connection.apiKey);
      }
    } else {
      providerId = `chisabot-${randomUUID()}`;
      if (connection.apiKey) {
        keyRef = `CHISABOT_ROUTE_${randomUUID().replaceAll("-", "_")}`;
        ephemeralKeys.set(keyRef, connection.apiKey);
      }
      try {
        await updateProvider(providerId, {
          api: connection.api,
          baseURL: connection.baseURL,
          models: connection.models,
          ...(keyRef ? { apiKeyEnv: keyRef } : {}),
          timeoutMs: connection.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS,
          streamIdleTimeoutMs:
            connection.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        });
        const createdProviderId = providerId;
        routeFiber = {
          dispose: () => updateProvider(createdProviderId, undefined),
        };
      } catch (error) {
        if (keyRef) ephemeralKeys.delete(keyRef);
        throw error;
      }
    }

    for (const candidate of [
      binding.model.primary,
      ...(binding.model.fallbacks ?? []),
    ]) {
      candidate.breakerKey = `${connection.baseURL}\u0000${connection.target ?? ""}\u0000${candidate.model}`;
      candidate.provider = providerId;
    }
    delete binding.connection;

    return {
      routeFiber,
      keyRef,
      providerId,
      connectionFingerprint,
      reusedProvider,
    };
  };

  return {
    setEphemeralKey: (ref, value) => ephemeralKeys.set(ref, value),
    deleteEphemeralKey: (ref) => ephemeralKeys.delete(ref),
    clearEphemeralKeys: () => ephemeralKeys.clear(),
    getEphemeralKeyCount: () => ephemeralKeys.size,
    getProviderUpdateCount: () => providerUpdateCount,
    prepareConnectionProvider,
  };
}
