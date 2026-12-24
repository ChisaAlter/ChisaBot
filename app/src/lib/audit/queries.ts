import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

export type AuditEvent = {
  id: string;
  actorUserId: string | null;
  /** Absent on a deployment that has not migrated yet. */
  initiatorKind?: string;
  initiatorId?: string | null;
  eventType: string;
  targetType: string;
  targetId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type AuditEventsPage = {
  events: AuditEvent[];
  nextCursor?: string;
};

export type AuditRetentionStatus = {
  days: number | null;
  source: "setting" | "env" | "default";
  defaultDays: number;
  envDays: number | null;
  settingDays: number | null;
  updatedBy: string | null;
  updatedAt: string | null;
};

export const auditKeys = { all: ["audit-events"] as const };
export const auditRetentionKeys = { all: ["audit-retention"] as const };

export function auditEventsQueryOptions(search = "") {
  return queryOptions({
    queryKey: [...auditKeys.all, search] as const,
    queryFn: async () => {
      const response = await client(`/api/admin/audit-events${search}`, {
        fallback: "无法加载审计事件",
      });
      return response.json() as Promise<AuditEventsPage>;
    },
  });
}

export function auditEventsInfiniteQueryOptions(search = "") {
  return infiniteQueryOptions({
    queryKey: [...auditKeys.all, "infinite", search] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams(
        search.startsWith("?") ? search.slice(1) : search,
      );
      if (pageParam) params.set("cursor", pageParam);
      const query = params.toString();
      const response = await client(
        `/api/admin/audit-events${query ? `?${query}` : ""}`,
        { fallback: "无法加载审计事件" },
      );
      return response.json() as Promise<AuditEventsPage>;
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
}

export function auditRetentionQueryOptions() {
  return queryOptions({
    queryKey: auditRetentionKeys.all,
    queryFn: async () => {
      const response = await client("/api/admin/audit-retention", {
        fallback: "无法读取审计保留策略",
      });
      return response.json() as Promise<AuditRetentionStatus>;
    },
  });
}

export async function saveAuditRetention(
  days: number | null,
): Promise<AuditRetentionStatus> {
  const response = await client("/api/admin/audit-retention", {
    method: "PUT",
    body: { days },
    fallback: "保存审计保留策略失败",
  });
  return response.json() as Promise<AuditRetentionStatus>;
}
