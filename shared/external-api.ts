/**
 * Shared contract for ChisaBot's external REST/SSE API, MCP server and CLI.
 *
 * The external API is off by default (`CHISABOT_EXTERNAL_API=1` enables it). Tokens are scoped,
 * optional-expiry bearer credentials stored hashed on the server; the plaintext is shown once at
 * creation and never again.
 */

export const EXTERNAL_API_VERSION = 1;
export const EXTERNAL_API_BASE_PATH = "/api/v1";
export const EXTERNAL_API_MCP_PATH = "/api/mcp";
export const EXTERNAL_API_TOKEN_PREFIX = "cbt_";
export const EXTERNAL_API_DEFAULT_RATE_LIMIT_PER_MINUTE = 120;
export const EXTERNAL_API_MAX_TOKEN_TTL_DAYS = 3650;
export const EXTERNAL_API_MAX_TOKEN_NAME_LENGTH = 80;

export const EXTERNAL_API_SCOPES = [
  "conversations:read",
  "conversations:write",
  "events:read",
  "bots:read",
] as const;

export type ExternalApiScope = (typeof EXTERNAL_API_SCOPES)[number];

export const EXTERNAL_API_SCOPE_INFO: Record<
  ExternalApiScope,
  { label: string; description: string }
> = {
  "conversations:read": {
    label: "读取会话",
    description: "列出会话、读取消息与导出会话记录",
  },
  "conversations:write": {
    label: "发送消息",
    description: "创建会话并向机器人发送消息",
  },
  "events:read": {
    label: "读取事件流",
    description: "订阅会话的 SSE 事件流（含断线重放）",
  },
  "bots:read": {
    label: "读取机器人",
    description: "列出当前账号可用的机器人",
  },
};

export function isExternalApiScope(value: unknown): value is ExternalApiScope {
  return (
    typeof value === "string" &&
    (EXTERNAL_API_SCOPES as readonly string[]).includes(value)
  );
}

export function parseExternalApiScopes(
  raw: unknown,
): ExternalApiScope[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seen = new Set<ExternalApiScope>();
  for (const item of raw) {
    if (!isExternalApiScope(item)) return null;
    seen.add(item);
  }
  return EXTERNAL_API_SCOPES.filter((scope) => seen.has(scope));
}

export function hasExternalApiScope(
  scopes: readonly string[],
  required: ExternalApiScope,
): boolean {
  return scopes.includes(required);
}

export type ExternalApiTokenStatus = "active" | "expired" | "revoked";

export type ExternalApiTokenView = {
  id: string;
  name: string;
  prefix: string;
  scopes: ExternalApiScope[];
  status: ExternalApiTokenStatus;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type ExternalApiTokenListResponse = {
  enabled: boolean;
  tokens: ExternalApiTokenView[];
};

export type CreateExternalApiTokenRequest = {
  name: string;
  scopes: ExternalApiScope[];
  expiresInDays?: number | null;
};

export type CreateExternalApiTokenResponse = {
  token: ExternalApiTokenView;
  secret: string;
};

export type ExternalApiMeResponse = {
  apiVersion: number;
  user: {
    id: string;
    email: string;
    name: string | null;
    role: "admin" | "user";
  };
  token: ExternalApiTokenView;
  endpoints: {
    rest: string;
    mcp: string;
  };
};

export type ExternalApiBotView = {
  id: string;
  name: string;
  title: string;
  roleDescription: string;
  visibility: string;
  systemOwned: boolean;
  hidden: boolean;
  pinned: boolean;
  endpoint: string | null;
  hasAuth: boolean;
};

export type ExternalApiConversationView = {
  id: string;
  name: string | null;
  agentId: string;
  createdById: string;
  organizationId: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ExternalApiConversationListResponse = {
  conversations: ExternalApiConversationView[];
  nextCursor: string | null;
};

export type ExternalApiConversationResponse = {
  conversation: ExternalApiConversationView;
  messages: unknown[];
};

export type ExternalApiSendMessageRequest = {
  text: string;
  agentId?: string;
  messageId?: string;
};

export type ExternalApiSendMessageResponse = {
  accepted: true;
  threadId: string;
  commandId: string;
  runId: string;
  status: string;
};

export type ExternalApiExportResponse = {
  format: "chisabot-conversation-export";
  version: 1;
  exportedAt: string;
  conversation: ExternalApiConversationView;
  messages: unknown[];
};
