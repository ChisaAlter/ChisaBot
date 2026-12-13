import { guardedFetchResponse } from "../../../shared/net/guarded-fetch";
import { computerHeaders } from "../../../shared/protocol-headers";
import type { ComputerConfig } from "../config";
import {
  type ActiveExecutionNode,
  assertExecutionNodeDnsSafe,
  type ExecutionNodeDnsResolver,
  ExecutionNodeError,
  validateExecutionNodeUrl,
} from "./execution-node-net";
import {
  createSandboxComputerProvider,
  inClusterConfig,
  readSandboxTemplate,
} from "./sandbox";
import type { ComputerStatus } from "./schema";

/** The address and lifecycle details for one Bot's computer. */
export type ComputerLocation = {
  botId: string;
  status: "running" | "stopped";
  url?: string;
  startedAt?: string;
  egress?: string | null;
  /** Whether this computer runs an older image than a new one would get. Only a sandbox can tell. */
  updateAvailable?: boolean;
};

/** What moving a computer onto the current image did. */
export type ComputerUpdate = {
  /** False when it was already current, or there is no computer. */
  updated: boolean;
  /** Whether it was running, and is therefore restarting on the new image. */
  wasRunning: boolean;
  /** The images it ran and the ones it runs now, for the trail. */
  from?: string;
  to?: string;
};

/** A description of how a provider separates one Bot's computer from another. */
export type IsolationDescription = {
  isolation: "off" | "one computer per Bot" | "one shared computer";
  note: string;
  warning?: string;
};

/** An error from a computer provider. */
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderError";
  }
}

/** Describe the isolation that this provider (or lack of provider) gives to Bots. */
export function describeComputerIsolation(
  provider?: ComputerProvider,
): IsolationDescription {
  if (!provider) {
    return {
      isolation: "off",
      note: "The computer feature is off. No computer provider is configured.",
    };
  }

  if (provider.isolation === "per-bot") {
    return {
      isolation: "one computer per Bot",
      note: "Each Bot gets its own isolated computer with its own /workspace and browser profile.",
    };
  }

  return {
    isolation: "one shared computer",
    // 2026-10-17 核对（审查 P2-16 / CB-098）：没有 supervisor 时所有机器人在同一个 agent-computer 进程里，
    // 但每个机器人有自己的 Chromium 持久配置目录（profiles.ts：一个机器人一个 launchPersistentContext），
    // Cookie、登录、存储、标签各自独立；共享的是进程、/workspace 文件和出口 IP。旧文案说「共用一个浏览器」不对。
    note: "No supervisor is configured: every Bot's browser runs in this one computer process. Each Bot has its own browser profile, so cookies, sign-ins, storage and tabs are separate; the /workspace files, the process and the outbound IP are shared.",
    warning:
      "Bots share one computer process and its /workspace files (browser profiles are per Bot).",
  };
}

/**
 * A backend that gives Bots access to a computer.
 *
 * Implementations can use a computer for each Bot or one computer for all Bots.
 * Callers use this interface and do not need to know which backend is active.
 */
export interface ComputerProvider {
  /** The provider name for logs and status output. */
  readonly name: string;
  /** How the provider separates computers between Bots. */
  readonly isolation: "per-bot" | "shared";
  /** Return the base address of the computer for this Bot. */
  locate(botId: string): Promise<string>;
  /** Return the lifecycle state of the computer for this Bot. */
  status(botId: string): Promise<ComputerStatus>;
  /** Stop the computer for this Bot if it exists. */
  stop(botId: string): Promise<{ wasRunning: boolean }>;
  /** Remove the computer state for this Bot if it exists. */
  reset(botId: string): Promise<{ cleared: boolean }>;
  /**
   * Delete this Bot's computer for good: profile, cookies, handoff history. For a Bot that has been
   * deleted. Absent → the gateway falls back to `reset`.
   */
  forget?(botId: string): Promise<{ cleared: boolean }>;
  /** List the computers that this provider owns. */
  list(): Promise<ComputerLocation[]>;
  /**
   * Move this Bot's computer onto the current image, keeping its files and sign-ins.
   *
   * Only where a computer can be out of date with the deployment and the provider can replace it
   * in place: a Sandbox carries its pod template inline, so it keeps the one it was created with.
   */
  update?(botId: string): Promise<ComputerUpdate>;
  /** Prepare provider resources before the first computer request. */
  warm?(): Promise<void>;
  /**
   * Which run of this Bot's computer is current, if the provider can tell.
   *
   * A snapshot's generation only orders snapshots within one run: a replaced container counts from
   * one again, so a ref from the run before it matches a row nothing has overwritten. This is what
   * tells the two apart.
   *
   * Every provider answers it, and where the answer comes from is the whole of the difference between
   * them: a container per Bot reads it off the container, a sandbox off the moment its browser last
   * became ready, and the one shared computer has to ask the computer, because that process serves
   * every Bot and outlives every reset. Optional in the type only for a provider that genuinely
   * cannot say; undefined then means unknown rather than mismatched, and the comparison is skipped
   * exactly as it was before any of this existed.
   */
  sessionOf?(botId: string): Promise<string | undefined>;
}

const SHARED_PROVIDER_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export type SharedComputerProviderOptions = {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowPrivate?: boolean;
  resolveDns?: ExecutionNodeDnsResolver;
};
type SharedComputerEntry = {
  botId: string;
  running?: boolean;
  status?: string;
  url?: string;
  startedAt?: string | null;
  egress?: string | null;
};
/**
 * Give every Bot the same computer.
 *
 * This adapter keeps shared deployments behind the same provider seam as the
 * Docker supervisor, and is the seam a remote backend plugs into.
 */
export function createSharedComputerProvider(
  options: SharedComputerProviderOptions,
): ComputerProvider {
  const base = options.baseUrl.replace(/\/$/, "");
  const timeoutMs = options.timeoutMs ?? 45_000;
  const allowPrivate = options.allowPrivate ?? true;

  function headers(botId?: string): Record<string, string> {
    return {
      ...computerHeaders(botId, options.token),
    };
  }

  async function call(
    path: string,
    method: "GET" | "POST",
    botId?: string,
  ): Promise<unknown> {
    const targetUrl = `${base}${path}`;
    let response: Response;
    try {
      response = options.fetchImpl
        ? await options.fetchImpl(targetUrl, {
            method,
            headers: headers(botId),
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          })
        : await guardedFetchResponse(targetUrl, {
            method,
            headers: headers(botId),
            redirectMode: "error",
            allowPrivate,
            maxBytes: SHARED_PROVIDER_MAX_RESPONSE_BYTES,
            timeoutMs,
            ...(options.resolveDns ? { resolve: options.resolveDns } : {}),
          });
    } catch (error) {
      throw new ProviderError(
        `The shared computer at ${base} could not be reached (${error instanceof Error ? error.message : String(error)}).`,
      );
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError(
        `The shared computer at ${base} returned an unexpected redirect (${response.status}).`,
      );
    }

    const body = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    if (!response.ok) {
      throw new ProviderError(
        body?.error ?? `The shared computer answered ${response.status}.`,
      );
    }
    return body;
  }

  return {
    name: "shared",
    isolation: "shared",

    async locate(_botId: string): Promise<string> {
      return options.baseUrl;
    },

    /**
     * Which run of this Bot's browser is current, asked of the computer itself.
     *
     * NOTHING ELSE HERE KNOWS. A Bot with its own container gets a run from the container and a
     * sandbox gets one from the moment its browser last became ready; this deployment is one process
     * serving every Bot, and it outlives every reset, so the container says the same thing before and
     * after the browser it was asked about was replaced. The computer is the only party that can tell
     * a session apart from the one before it, so it is the one asked.
     *
     * NOT REMEMBERED, unlike the supervisor's, and the difference is `locate`: there it is an
     * `/ensure` that refreshes the answer before every action, while here it is a string and makes no
     * call at all. A cached run would then be the one this process first saw, for the life of the
     * process, which is exactly the stale answer this exists to stop giving.
     */
    async sessionOf(botId: string): Promise<string | undefined> {
      try {
        const body = (await call("/run", "GET", botId)) as {
          run?: unknown;
        } | null;
        return typeof body?.run === "string" && body.run.length > 0
          ? body.run
          : undefined;
      } catch {
        // Unknown, not mismatched. A computer that cannot be reached, or one from before this
        // endpoint existed, must not turn every ref into a refusal; the comparison goes back to
        // being skipped, which is where it started.
        return undefined;
      }
    },

    async status(botId: string): Promise<ComputerStatus> {
      try {
        await call("/health", "GET", botId);
        return { botId, state: "ready" };
      } catch (error) {
        return {
          botId,
          state: "unreachable",
          reason:
            error instanceof Error && error.message.length > 0
              ? error.message
              : "Unknown failure.",
        };
      }
    },

    async stop(botId: string): Promise<{ wasRunning: boolean }> {
      const body = (await call("/computers/stop", "POST", botId)) as {
        wasRunning?: boolean;
        stopped?: boolean;
      } | null;
      return {
        wasRunning: body?.wasRunning ?? body?.stopped ?? false,
      };
    },

    async reset(botId: string): Promise<{ cleared: boolean }> {
      const body = (await call("/computers/reset", "POST", botId)) as {
        cleared?: boolean;
        reset?: boolean;
      } | null;
      return {
        cleared: body?.cleared ?? body?.reset ?? false,
      };
    },

    async forget(botId: string): Promise<{ cleared: boolean }> {
      const body = (await call("/computers/reset?forget=1", "POST", botId)) as {
        reset?: boolean;
      } | null;
      return { cleared: body?.reset ?? false };
    },

    async list(): Promise<ComputerLocation[]> {
      const body = (await call("/computers", "GET")) as {
        computers?: SharedComputerEntry[];
      };
      return (body?.computers ?? []).map((computer) => ({
        botId: computer.botId,
        status:
          computer.status === "running" || computer.running === true
            ? "running"
            : "stopped",
        url: computer.url ?? base,
        ...(computer.startedAt ? { startedAt: computer.startedAt } : {}),
        ...(computer.egress !== undefined ? { egress: computer.egress } : {}),
      }));
    },
  };
}

/** Build the one computer provider selected by deployment configuration. */
export function createComputerProvider(
  config: ComputerConfig,
): ComputerProvider {
  switch (config.provider) {
    case "shared":
      return createSharedComputerProvider({
        baseUrl: config.baseUrl,
        ...(config.token ? { token: config.token } : {}),
      });
    case "sandbox":
      /*
       * Built lazily, because reading the service account is asynchronous and this factory is not.
       * Every method needs the same credentials, so the promise is created once and awaited by each
       * rather than the file being read on every call.
       */
      return createLazySandboxProvider(config);
  }
}

export type DynamicExecutionNodeProviderOptions = {
  /** 动态读取当前激活的远程执行节点；返回 null 时回退到既有静态环境变量 provider。 */
  resolveActiveNode: () =>
    | ActiveExecutionNode
    | null
    | Promise<ActiveExecutionNode | null>;
  /** 静态环境变量回退 provider（未配置远程热切换节点时无缝接管）。 */
  fallback?: ComputerProvider;
  fetchImpl?: typeof fetch;
  /** 可选自定义 DNS 解析器（测试隔离用；默认走 `resolvePublic` 防云元数据与未授权私网 SSRF）。 */
  resolveDns?: ExecutionNodeDnsResolver;
  timeoutMs?: number;
};

/**
 * 支持可视化热切换远程执行节点的动态 ComputerProvider（Wave 8）：
 * - 每次操作按需解析当前激活的远程执行节点，热切换后立即生效、无需重启；
 * - 连接前先过 DNS 校验（拒绝云元数据/链路本地与未授权私网）；
 * - 未激活远程节点时无缝回退既有环境变量静态模式。
 */
export function createDynamicExecutionNodeProvider(
  options: DynamicExecutionNodeProviderOptions,
): ComputerProvider {
  async function currentProvider(): Promise<ComputerProvider> {
    const active = await options.resolveActiveNode();
    if (active) {
      try {
        validateExecutionNodeUrl(active.baseUrl, active.allowPrivateNetwork);
        if (options.fetchImpl) {
          await assertExecutionNodeDnsSafe(
            active.baseUrl,
            active.allowPrivateNetwork,
            options.resolveDns,
          );
        }
      } catch (error) {
        if (error instanceof ExecutionNodeError) {
          throw new ProviderError(error.message);
        }
        throw error;
      }
      return createSharedComputerProvider({
        baseUrl: active.baseUrl,
        allowPrivate: active.allowPrivateNetwork,
        ...(active.token ? { token: active.token } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      });
    }
    if (options.fallback) {
      return options.fallback;
    }
    throw new ProviderError(
      "未配置激活的远程执行节点，也未设置静态云端电脑环境变量。",
    );
  }

  return {
    name: options.fallback ? options.fallback.name : "shared",
    isolation: options.fallback ? options.fallback.isolation : "shared",
    locate: async (botId) => (await currentProvider()).locate(botId),
    status: async (botId) => {
      try {
        return await (await currentProvider()).status(botId);
      } catch (error) {
        return {
          botId,
          state: "unreachable",
          reason:
            error instanceof Error && error.message
              ? error.message
              : "远程执行节点不可用。",
        };
      }
    },
    stop: async (botId) => (await currentProvider()).stop(botId),
    reset: async (botId) => (await currentProvider()).reset(botId),
    forget: async (botId) => {
      const target = await currentProvider();
      return target.forget ? target.forget(botId) : target.reset(botId);
    },
    list: async () => {
      const active = await options.resolveActiveNode();
      if (!active && !options.fallback) {
        return [];
      }
      return (await currentProvider()).list();
    },
    update: async (botId) => {
      const target = await currentProvider();
      if (!target.update) {
        return { updated: false, wasRunning: false };
      }
      return target.update(botId);
    },
    warm: async () => {
      if (options.fallback?.warm) {
        await options.fallback.warm();
      }
    },
    sessionOf: async (botId) => (await currentProvider()).sessionOf?.(botId),
  };
}

/**
 * The sandbox provider, built on first use.
 *
 * Its credentials come off disk, which is asynchronous, and `createComputerProvider` is not. Rather
 * than make every caller await a factory, the work happens once behind a promise and each method
 * waits on the same one. A failure to read them surfaces on the first computer request, naming what
 * is missing, instead of taking the whole deployment down at boot over a feature it may not use.
 */
function createLazySandboxProvider(
  config: Extract<ComputerConfig, { provider: "sandbox" }>,
): ComputerProvider {
  let built: Promise<ComputerProvider> | undefined;

  const provider = async (): Promise<ComputerProvider> => {
    /*
     * A FAILURE IS NOT REMEMBERED, only a success.
     *
     * `??=` holds whatever the first call produced, and a rejected promise is something. One
     * unreadable token file or one blip reading the template at the wrong moment, and every computer
     * request for the rest of the pod's life failed with that same stale error: no probe notices,
     * because the pod is serving happily, and nothing recovers short of a restart. Clearing the memo
     * on rejection makes the next request try again, which is what a transient failure deserves.
     */
    built ??= (async () => {
      const [cluster, template] = await Promise.all([
        inClusterConfig(),
        readSandboxTemplate(config.templateFile),
      ]);
      return createSandboxComputerProvider({
        namespace: config.namespace,
        idleAfterMs: config.idleAfterMs,
        template,
        apiServer: cluster.apiServer,
        token: cluster.token,
        ca: cluster.ca,
      });
    })().catch((error: unknown) => {
      built = undefined;
      throw error;
    });
    return built;
  };

  return {
    name: "sandbox",
    isolation: "per-bot",
    locate: async (botId) => (await provider()).locate(botId),
    status: async (botId) => (await provider()).status(botId),
    stop: async (botId) => (await provider()).stop(botId),
    reset: async (botId) => (await provider()).reset(botId),
    list: async () => (await provider()).list(),
    // Forwarded like the rest, or the gateway sees no `update` and "Update computer" answers 503.
    update: async (botId) => {
      const built = await provider();
      if (!built.update)
        throw new Error("The sandbox computer provider cannot update.");
      return built.update(botId);
    },
    sessionOf: async (botId) => (await provider()).sessionOf?.(botId),
  };
}
