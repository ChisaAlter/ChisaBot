import { queryOptions, useQuery } from "@tanstack/react-query";
import { client } from "@/lib/client";

/**
 * What this deployment can do, as the server is willing to say it.
 *
 * A projection, not the runtime. `/api/capabilities` is reachable before anybody has signed in, so
 * only fields somebody may know unauthenticated appear on it; deployment secrets stay on the
 * server. See server/src/app.ts.
 */
export type DeploymentCapabilities = {
  mode?: "local";
  /** 部署运行模式：桌面端本地嵌入式服务端 (`desktop-local`) 或标准服务端 (`server`，默认)。 */
  deploymentMode?: "desktop-local" | "server";
  /** 当前部署已配置内置浏览器、远程执行节点或独立沙箱。 */
  computerAvailable?: boolean;
  /** 当前部署是否支持服务端在线系统更新 (`updaterDir`)。 */
  updaterAvailable?: boolean;
  durableHistory?: boolean;
  learning?: boolean;
  /**
   * Whether a Bot may answer with an interface it wrote itself.
   *
   * Read by the browser because the browser owns half of this capability: the SDK's provider is what
   * offers the model the tool that generates one. A deployment that turned the server half off while
   * the browser kept offering the tool would have Bots writing whole interfaces that nothing draws,
   * so both halves read this one answer.
   */
  generativeUi: boolean;
  /** 设置 → 管理 →「账号」入口（朋友账号，CB-040）。默认隐藏：多用户以后再做（2026-10-15）。 */
  accountsUi?: boolean;
  /** 功能精简（DESIGN.md §74）：默认隐藏、这台部署用 CHISABOT_EXTRAS 重新打开的功能。 */
  extras: string[];
  transcription?: boolean;
};

export const deploymentKeys = {
  all: ["deployment"] as const,
  capabilities: () => ["deployment", "capabilities"] as const,
};

/**
 * What this deployment can do.
 *
 * From the server rather than from the build, like the sign-in options beside it: the container image
 * is built once and knows nothing about the deployment that will run it, so a capability compiled
 * into the bundle can only ever describe the build machine.
 *
 * Absent fields read as off. A server too old to answer, or one that failed to, is a server this app
 * should not assume a capability of — and for generated interfaces the fail-closed direction is the
 * safe one, because claiming it wrongly is what makes a Bot generate something nothing renders.
 */
export function deploymentCapabilitiesQueryOptions() {
  return queryOptions({
    queryKey: deploymentKeys.capabilities(),
    // 远程节点热切换时由管理页主动刷新，聊天页也在回到前台时重新确认。
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async (): Promise<DeploymentCapabilities> => {
      /*
       * The whole body, then one field off it. `/api/capabilities` answers with a bare object rather
       * than the envelope most endpoints use, which is why this reads the Response itself instead of
       * naming a key — the same shape the sign-in query uses.
       */
      const body = (await (
        await client("/api/capabilities", {
          fallback: "此部署的能力无法加载。",
        })
      ).json()) as {
        mode?: "local";
        deploymentMode?: "desktop-local" | "server";
        computerAvailable?: boolean;
        updaterAvailable?: boolean;
        durableHistory?: boolean;
        learning?: boolean;
        generativeUi?: boolean;
        accountsUi?: boolean;
        extras?: unknown;
        transcription?: boolean;
      };

      return {
        mode: body.mode === "local" ? "local" : undefined,
        deploymentMode:
          body.deploymentMode === "desktop-local" ? "desktop-local" : "server",
        ...(typeof body.computerAvailable === "boolean"
          ? { computerAvailable: body.computerAvailable }
          : {}),
        ...(typeof body.updaterAvailable === "boolean"
          ? { updaterAvailable: body.updaterAvailable }
          : {}),
        durableHistory: body.durableHistory === true,
        learning:
          typeof body.learning === "boolean" ? body.learning : undefined,
        generativeUi: body.generativeUi === true,
        accountsUi: body.accountsUi === true,
        extras: Array.isArray(body.extras)
          ? body.extras.filter(
              (extra): extra is string => typeof extra === "string",
            )
          : [],
        transcription: body.transcription === true,
      };
    },
  });
}

/** 旧服务端可能省略该字段。等待首次响应期间不启动接管轮询。 */
export function useComputerAvailable(): boolean {
  const capabilities = useQuery({
    ...deploymentCapabilitiesQueryOptions(),
    staleTime: 30_000,
    refetchOnWindowFocus: "always",
  });
  const { data } = capabilities;
  return data?.computerAvailable ?? data?.deploymentMode === "server";
}
