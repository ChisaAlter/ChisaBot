import { queryOptions } from "@tanstack/react-query";
import { z } from "zod";
import { ClientError, client, tryClient } from "@/lib/client";
import type {
  VaultRequestViewV2,
  VaultSecretView,
} from "../../../shared/vault";

/** 密钥保险箱（DESIGN.md §52）。值只往服务器送，从不读回来。 */
export const vaultKeys = {
  all: ["vault"] as const,
  requestById: (requestId: string) => ["vault-request", requestId] as const,
  requestLookup: (callKey: string) =>
    ["vault-request-lookup", callKey] as const,
};

export function vaultQueryOptions() {
  return queryOptions({
    queryKey: vaultKeys.all,
    queryFn: ({ signal }): Promise<VaultSecretView[]> =>
      client("/api/vault", "secrets", {
        fallback: "无法加载保险箱",
        signal,
      }),
    refetchOnWindowFocus: "always",
  });
}

export function saveVaultSecret(input: {
  name: string;
  label: string;
  domains: string[];
  value?: string | null;
}): Promise<VaultSecretView> {
  return client("/api/vault", "secret", {
    method: "POST",
    body: input,
    fallback: "保存失败，请重试",
  });
}

export async function deleteVaultSecret(id: string) {
  await client(`/api/vault/${encodeURIComponent(id)}`, {
    method: "DELETE",
    fallback: "删除失败，请重试",
  });
}

const outcomeSchema = z
  .enum(["filled", "user_cancelled", "stopped", "expired", "invalidated"])
  .nullable()
  .catch(null);

const vaultRequestViewSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  label: z.string(),
  purpose: z.string().nullable().default(null),
  domains: z.array(z.string()).catch([]),
  status: z.enum(["pending", "filled", "cancelled", "expired"]),
  agentId: z.string().default(""),
  createdAt: z.string().default(""),
  service: z.string().default("generic"),
  fields: z.array(z.object({ name: z.string(), label: z.string() })).catch([]),
  outcome: outcomeSchema.optional().default(null),
  summary: z.string().nullable().default(null),
  continuationState: z.string().nullable().default(null),
});

function parseVaultRequestView(raw: unknown): VaultRequestViewV2 | null {
  const parsed = vaultRequestViewSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const ACTIVE_CONTINUATION_STATES = new Set([
  "running",
  "in_progress",
  "resuming",
  "queued",
  "pending",
  "retrying",
]);

export function shouldPollVaultRequest(
  view: VaultRequestViewV2 | null | undefined,
): boolean {
  if (!view) return false;
  if (view.status === "pending") return true;
  return Boolean(
    view.continuationState &&
      ACTIVE_CONTINUATION_STATES.has(view.continuationState),
  );
}

/**
 * 按平台唯一行键 callKey 查凭据请求：
 * 404 返回 null（尚未创建或不存在），且仅在工具未完成（toolComplete === false）时每 1s 重试；
 * 拿到行后立即停止 lookup 轮询（由 vaultRequestByIdQueryOptions 按 :id 查询接管）。
 */
export function vaultRequestLookupQueryOptions(
  callKey: string | undefined,
  toolComplete: boolean,
) {
  return queryOptions<
    VaultRequestViewV2 | null,
    Error,
    VaultRequestViewV2 | null,
    ReturnType<typeof vaultKeys.requestLookup>
  >({
    queryKey: vaultKeys.requestLookup(callKey ?? ""),
    enabled: Boolean(callKey),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchInterval: (query) => {
      if (query.state.data || toolComplete) return false;
      return 1000;
    },
    refetchIntervalInBackground: false,
    queryFn: async ({ signal }): Promise<VaultRequestViewV2 | null> => {
      if (!callKey) return null;
      const response = await tryClient(
        `/api/vault/requests/lookup?callKey=${encodeURIComponent(callKey)}`,
        { signal, timeoutMs: 10_000 },
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
          code?: string;
        } | null;
        throw new ClientError(
          body?.error ?? "无法读取凭据请求，请稍后重试。",
          response.status,
          body?.code ? { code: body.code } : undefined,
        );
      }
      const body = (await response.json()) as { request?: unknown };
      const view = parseVaultRequestView(body.request);
      if (!view) throw new Error("凭据请求数据格式不正确，请刷新重试。");
      return view;
    },
  });
}

/**
 * 拿到 request.id 后只查 GET /api/vault/requests/:id（queryKey ['vault-request', requestId]），
 * 仅在 status==='pending' 或续跑活跃时轮询，供卡片与 save_secret 失效共享同一缓存。
 */
export function vaultRequestByIdQueryOptions(requestId: string) {
  return queryOptions<
    VaultRequestViewV2,
    Error,
    VaultRequestViewV2,
    readonly ["vault-request", string]
  >({
    queryKey: vaultKeys.requestById(requestId),
    enabled: Boolean(requestId),
    retry: false,
    refetchInterval: (query) =>
      shouldPollVaultRequest(query.state.data) ? 1000 : false,
    refetchIntervalInBackground: false,
    queryFn: async ({ signal }): Promise<VaultRequestViewV2> => {
      const result = await client(
        `/api/vault/requests/${encodeURIComponent(requestId)}`,
        "request",
        {
          fallback: "无法读取凭据请求。",
          signal,
          cache: "no-store",
        },
      );
      const view = parseVaultRequestView(result);
      if (!view) throw new Error("凭据请求数据格式不正确，请刷新重试。");
      return view;
    },
  });
}

export type VaultFillInput =
  | {
      intent: "save";
      submissionId: string;
      values: Record<string, string>;
    }
  | { intent: "cancel"; submissionId: string };

/** 提交 POST /api/vault/requests/:id/fill（冻结契约 strict body，cancel 不传 values）。 */
export async function submitVaultRequestFill(
  requestId: string,
  input: VaultFillInput,
): Promise<VaultRequestViewV2> {
  const response = await tryClient(
    `/api/vault/requests/${encodeURIComponent(requestId)}/fill`,
    {
      method: "POST",
      body: input,
      cache: "no-store",
      timeoutMs: 20_000,
    },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: string;
      code?: string;
    } | null;
    throw new ClientError(body?.error ?? "保存失败，请重试", response.status, {
      ...(body?.code ? { code: body.code } : {}),
    });
  }
  const data = (await response.json().catch(() => null)) as {
    request?: unknown;
  } | null;
  const view = parseVaultRequestView(data?.request);
  if (!view) throw new Error("凭据请求响应格式不正确。");
  return view;
}
