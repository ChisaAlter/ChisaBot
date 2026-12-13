import type { McpTransportMode } from "../../../../shared/app-packages";
import type { ApprovalGate } from "../../approvals/types";
import type { AuditStore } from "../../audit";
import type { ActionPolicy } from "../../computer/policy";
import type { ToolImagePart } from "../../conversations/tool-images";
import type {
  CredentialSecretReader,
  CredentialStore,
} from "../../credentials";
import type { Database } from "../../db/client";
import { isQueryFailure, withoutStatement } from "../../db/query-failure";
import type { CheckPrivateShare } from "../../proactive/private-share";
import { type ServerAccess, ServerUnresolvableError } from "../access";
import type {
  BrokerConnection,
  ComposioBroker,
  Decides,
  RecordedScheme,
} from "../broker";
import { type CatalogueEntry, resolveServerUrl } from "../catalogue";
import { type ListedTool, McpServerError } from "../mcp";
import type { McpEnhancementStore } from "../mcp-enhancements";

export type PluginKind = "mcp" | "skill" | "bot";

export function grantTargetType(kind: PluginKind): string {
  if (kind === "mcp") return "mcp_tool";
  if (kind === "bot") return "agent";
  return "skill";
}

export type ToolRecord = {
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** `<serverId>/<name>`. What a grant names and what the model's tool name is derived from. */
  ref: string;
  effect: "read" | "write";
  destructive: boolean;
  grantedTo: string[];
};

export type WithdrawnGrant = {
  ref: string;
  name: string;
  grantedTo: string[];
};

export type ServerRecord = {
  id: string;
  title: string;
  logo: string | null;
  vendor: string;
  url: string;
  summary: string;
  docsUrl: string;
  provenance: string;
  hasCredential: boolean;
  toolsRefreshedAt: string | null;
  lastError: string | null;
  addedBy: string | null;
  dynamicClient: boolean;
  /** Vendor scheme literal recorded when a brokered app was enabled (`OAUTH2`, `API_KEY`, `NO_AUTH`, etc.). */
  authScheme: string | null;
  autoGrantAll?: boolean;
  tools: ToolRecord[];
  withdrawn: WithdrawnGrant[];
};

export type ServerAddress = {
  id: string;
  title: string;
  url: string;
  authScheme: string | null;
};

export type SkillRecord = {
  id: string;
  slug: string;
  ownerUserId: string | null;
  title: string;
  summary: string;
  instructions: string;
  origin: string;
  installedBy: string | null;
  grantedTo: string[];
  tools: string[];
};

export type SkillActor = { id: string; isAdmin: boolean };

export type GrantedPlugins = {
  tools: {
    ref: string;
    effect?: "read" | "write";
    toolName: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }[];
  skills: {
    slug: string;
    title: string;
    summary: string;
    instructions: string;
    tools: string[];
  }[];
  /** 已授权且存在有效工具的连接器专属使用指引（customInstructions）。 */
  customInstructions?: Array<{ serverId: string; customInstructions: string }>;
};

export type PluginDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Outcome of probing a user's brokered account.
 * `probe` is non-null only when an action actually ran against the account;
 * `unreachable` and `nothing` keep `probe: null` so they can never be stored as a failed probe.
 */
export type BrokeredProbe =
  | { outcome: "nothing"; probe: null }
  | { outcome: "answered"; probe: string }
  | { outcome: "complained"; probe: string; sentence: string }
  | {
      outcome: "unreachable";
      probe: null;
      attempted: string;
      sentence: string;
    };

export const BROKERED_PROBE_OUTCOMES = [
  "nothing",
  "answered",
  "complained",
  "unreachable",
] as const satisfies readonly BrokeredProbe["outcome"][];

type _ProbeRosterNamesTheWholeUnion = Decides<
  BrokeredProbe["outcome"],
  Record<(typeof BROKERED_PROBE_OUTCOMES)[number], string>
>;

type RecordedCheck = "unchecked" | "consented" | "checked" | "failed";

type _ProbeOutcomeLeaves = Decides<
  BrokeredProbe["outcome"],
  {
    nothing: "untouched";
    answered: "checked";
    complained: "failed";
    unreachable: "untouched";
  },
  RecordedCheck | "untouched"
>;

export class PluginRefusedError extends Error {
  constructor(
    message: string,
    readonly rule: string | null,
  ) {
    super(message);
    this.name = "PluginRefusedError";
  }
}

export class CatalogueEntryUnknownError extends Error {
  constructor(key: string) {
    super(`${key} is not a server this deployment will connect to.`);
    this.name = "CatalogueEntryUnknownError";
  }
}

export class CustomServerRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomServerRefusedError";
  }
}

export class PluginInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginInvariantError";
  }
}

const NUL = "\u0000";

export class SchemaUnstorableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaUnstorableError";
  }
}

/** Strips literal U+0000 bytes (not escaped `\\u0000`) from keys and strings; rejects cycles. */
function withoutNul(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === "string") return value.replaceAll(NUL, "");
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.has(value)) {
    throw new SchemaUnstorableError(
      "The schema refers back to itself, so it is not a value JSON can hold.",
    );
  }

  ancestors.add(value);
  const stripped: unknown = Array.isArray(value)
    ? value.map((item) => withoutNul(item, ancestors))
    : Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [
          key.replaceAll(NUL, ""),
          withoutNul(nested, ancestors),
        ]),
      );
  ancestors.delete(value);
  return stripped;
}

export function storableSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return withoutNul(schema, new Set()) as Record<string, unknown>;
}

/** Deduplicates by name (first occurrence wins) and strips U+0000 before DB insertion. */
export function storableTools(serverId: string, listed: ListedTool[]) {
  const byName = new Map<
    string,
    {
      serverId: string;
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      effect: "read" | "write" | null;
      destructive: boolean;
      version: string | null;
    }
  >();

  for (const tool of listed) {
    const name = tool.name.replaceAll(NUL, "");
    if (byName.has(name)) continue;
    byName.set(name, {
      serverId,
      name,
      description: (tool.description ?? "").replaceAll(NUL, ""),
      inputSchema: storableSchema(tool.inputSchema ?? {}),
      effect: tool.effect ?? null,
      destructive: tool.destructive ?? false,
      version: tool.version?.replaceAll(NUL, "") ?? null,
    });
  }

  return [...byName.values()];
}

export function isDeploymentFault(error: unknown): error is Error {
  return (
    error instanceof ServerUnresolvableError ||
    error instanceof PluginInvariantError ||
    isQueryFailure(error)
  );
}

export function deploymentFaultSentence(error: Error): string {
  return withoutStatement(error);
}

export class TokenRefusedError extends McpServerError {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "TokenRefusedError";
  }
}

export const INVALID_CLIENT = "invalid_client";

export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export const toolNameFor = (ref: string) => `mcp__${ref.replace("/", "__")}`;

/** Returns sorted advertised tools missing from a scope-less `user-oauth` entry's write list. */
export function unlistedAdvertisedTools(
  entry: CatalogueEntry | null,
  advertised: readonly string[],
): string[] {
  if (!entry || entry.writeTools.length === 0) return [];
  if (entry.auth.kind !== "user-oauth" || entry.auth.scopes.length > 0) {
    return [];
  }
  const writes = new Set(entry.writeTools);
  return advertised.filter((name) => !writes.has(name)).sort();
}

export const iso = (value: Date | string | null): string | null =>
  value === null ? null : value instanceof Date ? value.toISOString() : value;

export const DEPLOYMENT_ACTOR = "deployment";
export const UNATTRIBUTED_ACTOR = "unattributed";

export const reachedAsFor = (access: ServerAccess, actorId: string): string =>
  access.reachedAs === "person"
    ? actorId || UNATTRIBUTED_ACTOR
    : DEPLOYMENT_ACTOR;

/** Uses the catalogue's pinned URL when present, otherwise falls back to the stored row URL. */
export function effectiveUrl(
  row: { id: string; url: string },
  entry: CatalogueEntry | null,
): string {
  if (!entry || entry.host === null) return row.url;
  return resolveServerUrl(row.id)?.url ?? row.url;
}

export const TOKEN_TIMEOUT_MS = 10_000;

export type OAuthClient = { clientId: string; clientSecret: string };

export function isUsableClient(value: unknown): value is OAuthClient {
  if (typeof value !== "object" || value === null) return false;
  const { clientId, clientSecret } = value as Partial<OAuthClient>;
  return (
    typeof clientId === "string" &&
    clientId !== "" &&
    typeof clientSecret === "string"
  );
}

export type StoredClient = { client: OAuthClient; registeredAt: Date | null };

export const CLIENT_REREGISTRATION_BACKOFF_MS = 5 * 60_000;

export const IDENTITY_ACTION =
  /(_GET_ME|_PROFILE|_CURRENT_USER|_USER_INFO|_WHOAMI)$/;

export type AccessToken = {
  accessToken: string;
  expiresInSeconds?: number;
  refreshToken?: string;
};

/** 校验目标配对电脑 ID 是否存在且未撤销（用于本地 stdio MCP 登记门禁）。 */
export type PairedDeviceCheck = (deviceId: string) => Promise<boolean>;

export type PluginStoreOptions = {
  approvalGate?: ApprovalGate;
  privateShareCheck?: CheckPrivateShare;
  verifyPairedDevice?: PairedDeviceCheck;
  database: Database;
  auditStore: AuditStore;
  credentials: CredentialSecretReader & CredentialStore;
  encryptionKey: string;
  policy: () => ActionPolicy;
  callVendor?: (
    connection: {
      url: string;
      token?: string;
      transport?: McpTransportMode;
      extraHeaders?: Record<string, string>;
      actorId?: string;
      botId?: string;
    },
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{ text: string; isError: boolean; images?: ToolImagePart[] }>;
  exchangeRefreshToken?: (input: {
    tokenUrl: string;
    client: OAuthClient;
    refreshToken: string;
  }) => Promise<AccessToken>;
  registerClient?: (input: {
    registrationUrl: string;
    redirectUri: string;
  }) => Promise<OAuthClient | null>;
  broker?: ComposioBroker;
  redirectUri?: string;
  enhancements?: McpEnhancementStore;
};

export function schemeFor(connection: BrokerConnection): RecordedScheme | null {
  switch (connection.kind) {
    case "consent":
      return "OAUTH2";
    case "self-registering":
      return "DCR_OAUTH";
    case "fields":
      return connection.authScheme;
    case "no-auth":
      return "NO_AUTH";
    case "unsupported":
      return null;
  }
}

export type BrokeredAppRow = { id: string; authScheme: string | null };

export type ResolvedServer = {
  row: {
    id: string;
    title: string;
    logo: string | null;
    vendor: string;
    url: string;
    provenance: string;
    credentialId: string | null;
    authScheme: string | null;
    toolsRefreshedAt: Date | null;
    lastError: string | null;
    addedBy: string | null;
  };
  entry: CatalogueEntry | null;
  access: ServerAccess;
};

/** Removes optional arguments filled with empty strings; leaves required fields and non-empty values intact. */
export function withoutEmptyOptionals(
  args: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const required = new Set(
    Array.isArray(schema?.required) ? (schema.required as string[]) : [],
  );
  return Object.fromEntries(
    Object.entries(args).filter(
      ([key, value]) => required.has(key) || value !== "",
    ),
  );
}
