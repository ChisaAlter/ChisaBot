import { isDeepStrictEqual } from "node:util";
import type { VaultRequestViewV2 } from "../../../shared/vault";

export type VaultFieldMeta = { name: string; label: string };

export const IMA_SERVICE = "ima";
export const GENERIC_SERVICE = "generic";
export const IMA_BUSINESS_TITLE = "配置 ima 知识库访问";
export const IMA_AGENT_INTERFACE_URL = "https://ima.qq.com/agent-interface";
export const IMA_DESCRIPTION =
  "存入 ima 知识库需要 Client ID 和 API Key 两个值。打开 ima.qq.com/agent-interface 登录后一起复制，填在下方不会发到聊天里。";
export const IMA_VAULT_FIELDS: readonly VaultFieldMeta[] = [
  { name: "ima_client_id", label: "ima Client ID" },
  { name: "ima_api_key", label: "ima API Key" },
];
export const IMA_DOMAINS = ["ima.qq.com"];

export type VaultRequestPreset = {
  service: string;
  name: string;
  label: string;
  purpose: string;
  domains: string[];
  fields: VaultFieldMeta[];
  businessTitle: string;
};

export function buildRequestPreset(input: {
  service?: string | undefined;
  name: string;
  label?: string | undefined;
  purpose?: string | undefined;
  domains: string[];
}): VaultRequestPreset {
  if (input.service === IMA_SERVICE) {
    return {
      service: IMA_SERVICE,
      name: IMA_SERVICE,
      label: IMA_BUSINESS_TITLE,
      purpose: IMA_DESCRIPTION,
      domains: [...IMA_DOMAINS],
      fields: IMA_VAULT_FIELDS.map((f) => ({ ...f })),
      businessTitle: IMA_BUSINESS_TITLE,
    };
  }
  const name = input.name;
  const label = (input.label ?? "").trim() || name;
  return {
    service: GENERIC_SERVICE,
    name,
    label,
    purpose:
      input.purpose?.trim() || `机器人需要「${label}」才能继续完成刚才的任务。`,
    domains: [...input.domains],
    fields: [{ name, label }],
    businessTitle: label,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 还原前端 `toVisibleChatItems`（chat-messages.ts）给工具行分配的 `callKey`：
 * 整条消息历史内同一个 `call.id` 第 1 次出现行键为 `id`，第 N 次（N≥2）为 `id#N`。
 * 当前正在执行的工具调用是 `continuation.messages` 中最后一条带该 `toolCallId` 的调用。
 */
export function computeToolCallKey(
  messages: readonly {
    role: string;
    toolCalls?: readonly {
      id: string;
      function?: { arguments?: string };
    }[];
  }[],
  toolCallId: string,
  args?: unknown,
): string {
  const counts = new Map<string, number>();
  let lastPositionalKey: string | null = null;
  let matchedByArgsKey: string | null = null;
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) {
      continue;
    }
    for (const call of message.toolCalls) {
      const id = String(call.id ?? "");
      const seen = (counts.get(id) ?? 0) + 1;
      counts.set(id, seen);
      if (id !== toolCallId) continue;
      const rowKey = seen === 1 ? id : `${id}#${seen}`;
      lastPositionalKey = rowKey;
      if (args !== undefined && call.function?.arguments) {
        try {
          if (isDeepStrictEqual(JSON.parse(call.function.arguments), args)) {
            matchedByArgsKey = rowKey;
          }
        } catch {
          // Ignore malformed historical JSON and rely on positional identity.
        }
      }
    }
  }
  return matchedByArgsKey ?? lastPositionalKey ?? toolCallId;
}

export type StoredRequestShape = {
  id: string;
  name: string;
  label: string;
  purpose: string | null;
  domains: string[];
  status: VaultRequestViewV2["status"];
  agentId: string;
  createdAt: string;
  service?: string | null | undefined;
  fields?: unknown;
  receipt?: unknown;
  continuationState?: string | null;
};

export function parseFieldsMeta(
  raw: unknown,
  fallback: { name: string; label: string },
): VaultFieldMeta[] {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      value = [];
    }
  }
  if (Array.isArray(value)) {
    const out = value
      .filter(
        (item): item is { name: unknown; label?: unknown } =>
          !!item && typeof item === "object" && "name" in item,
      )
      .map((item) => ({
        name: String(item.name),
        label:
          typeof item.label === "string" && item.label
            ? item.label
            : String(item.name),
      }))
      .filter((f) => f.name.length > 0);
    if (out.length > 0) return out;
  }
  return [{ name: fallback.name, label: fallback.label }];
}

export function parseJsonObject(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return isPlainObject(value) ? value : {};
}

export function requestViewV2(row: StoredRequestShape): VaultRequestViewV2 {
  const fields = parseFieldsMeta(row.fields, {
    name: row.name,
    label: row.label,
  });
  const receipt = parseJsonObject(row.receipt);
  const outcome =
    typeof receipt.outcome === "string"
      ? (receipt.outcome as VaultRequestViewV2["outcome"])
      : null;
  const summary = typeof receipt.summary === "string" ? receipt.summary : null;
  const service =
    typeof row.service === "string" && row.service
      ? row.service
      : row.name === IMA_SERVICE ||
          row.name === "ima_client_id" ||
          row.name === "ima_api_key"
        ? IMA_SERVICE
        : GENERIC_SERVICE;
  return {
    id: row.id,
    name: row.name,
    label: row.label,
    purpose: row.purpose,
    domains: row.domains,
    status: row.status,
    agentId: row.agentId,
    createdAt: row.createdAt,
    service,
    fields,
    outcome,
    summary,
    continuationState: row.continuationState ?? null,
  };
}
