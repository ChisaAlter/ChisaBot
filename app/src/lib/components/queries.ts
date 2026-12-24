import { queryOptions } from "@tanstack/react-query";
import { isBotDeleted } from "@/lib/agents/deleted-guard";
import { client, tryClient } from "@/lib/client";
import { pollingInterval } from "@/lib/polling";

/** A component as the Admin surface sees it: its state, its versions and who is held back from it. */
export type ComponentRecord = {
  name: string;
  title: string;
  kind: string;
  draftDescription: string;
  publishedDescription: string | null;
  published: boolean;
  publishedAt: string | null;
  updatedBy: string | null;
  updatedAt: string;
  hasUnpublishedChanges: boolean;
  /** The Bots held back from this. Every other Bot may answer with it. */
  withheldFrom: string[];
  /** The data functions this component may read. Empty means it draws only what the model hands it. */
  functions: string[];
};

/** A component as a Bot holds it: the name to register, and what the model is told about it. */
export type GrantedComponent = {
  name: string;
  description: string;
};

export const componentKeys = {
  all: ["components"] as const,
  list: () => ["components", "list"] as const,
  forAgent: (agentId: string) => ["components", "for-agent", agentId] as const,
};

export function componentListQueryOptions() {
  return queryOptions({
    queryKey: componentKeys.list(),
    queryFn: async (): Promise<ComponentRecord[]> => {
      return (
        (await client("/api/components", "components", {
          fallback: "组件无法加载。",
        })) ?? []
      );
    },
  });
}

/**
 * What one Bot may answer with.
 *
 * Polled so open conversations stop offering revoked components; call-time checks still enforce
 * the grant.
 */
export function agentComponentsQueryOptions(agentId: string | undefined) {
  return queryOptions({
    queryKey: componentKeys.forAgent(agentId ?? ""),
    enabled: Boolean(agentId) && !isBotDeleted(agentId),
    refetchInterval: pollingInterval({ intervalMs: 45_000 }),
    refetchIntervalInBackground: false,
    // 切机器人再切回来不立刻重读（DESIGN.md §83）：低频管理配置，服务端执行期本就强校验授权。
    staleTime: 45_000,
    // Refetched when the tab is looked at again, so a grant changed on another screen is not waiting
    // out an interval before it shows.
    refetchOnWindowFocus: true,
    queryFn: async (): Promise<GrantedComponent[]> => {
      return (
        (await client(
          `/api/components/for-agent/${encodeURIComponent(agentId ?? "")}`,
          "components",
          { fallback: "此机器人的组件无法加载。" },
        )) ?? []
      );
    },
  });
}

/** Announce the compiled gallery catalogue to the server; additive failures do not block UI use. */
export async function announceGallery(
  components: {
    name: string;
    title: string;
    kind: string;
    description: string;
  }[],
): Promise<string[]> {
  try {
    const response = await tryClient("/api/components/catalogue", {
      method: "PUT",
      body: { components },
    });
    if (!response.ok) return [];
    return (await response.json()).added ?? [];
  } catch {
    return [];
  }
}

/** A data function this build ships, as an administrator sees it. */
export type DataFunctionSummary = {
  name: string;
  description: string;
  reads: string;
};

export function dataFunctionsQueryOptions() {
  return queryOptions({
    queryKey: ["components", "functions"] as const,
    queryFn: async (): Promise<DataFunctionSummary[]> => {
      return (
        (await client("/api/components/functions", "functions", {
          fallback: "数据函数无法加载。",
        })) ?? []
      );
    },
  });
}
