/** Runtime storage is chosen explicitly at the boot boundary. */

import { selectedAgentKernel } from "../../shared/agent-kernel";
import { EXTERNAL_API_DEFAULT_RATE_LIMIT_PER_MINUTE } from "../../shared/external-api";
import { useSecureCookies as decideSecureCookies } from "../../shared/secure-cookies";
import { type SpeechConfig, speechConfigFromEnv } from "./audio/speech-service";
import {
  DEFAULT_LOCAL_EVENT_RETENTION_DAYS,
  DEFAULT_LOCAL_EVENT_RETENTION_KEEP_RUNS,
} from "./audit-retention";
import { singleUserEnabled } from "./auth/dev-actor";
import { normalizeDomain } from "./auth/email-domain";
import type { ActionPolicy } from "./computer/policy";
import { parseActionPolicy } from "./computer/policy-store";
import { isPgliteUrl, parsePgliteDataDir } from "./db/pglite-client";
import {
  type TranscriptionConfig,
  transcriptionConfig,
} from "./dictation/config";
import { logger } from "./lib/logger";
import { validateHermeticReplayGate } from "./testing/hermetic-replay-model";
export type RuntimeCapabilities = {
  mode: "local";
  durableHistory: true;
};

export type SharedComputerConfig = {
  provider: "shared";
  baseUrl: string;
  token?: string;
  allowPrivateHosts: boolean;
  policy?: ActionPolicy;
};

/**
 * A computer each, created by the cluster.
 *
 * The namespace is the whole scope: the service account this runs under may manage Sandboxes there
 * and nowhere else, which is a smaller blast radius than the Docker supervisor's, since that one
 * holds a socket that is root-equivalent on its host.
 */
export type SandboxComputerConfig = {
  provider: "sandbox";
  namespace: string;
  idleAfterMs: number;
  /** Where the chart mounted the shape of a computer. */
  templateFile: string;
  token?: string;
  allowPrivateHosts: boolean;
  policy?: ActionPolicy;
};

export type ComputerConfig = SharedComputerConfig | SandboxComputerConfig;

/**
 * Who a deployment lets in, and through which front door.
 *
 * One identity provider is a product decision somebody else already made. A company running this
 * has Google or Entra or Okta and is not going to acquire another, so the shape here is a set of
 * optional providers rather than one required one, and the deployment turns on whichever it has.
 */
export type AuthProviderId = "google" | "microsoft" | "okta";

/** An OAuth client, as every provider here needs one. */
export type OAuthClient = { clientId: string; clientSecret: string };

/** Outbound SMTP used for local-account verification and password-reset mail. */
export type SmtpConfig = {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
};

/**
 * Local email/password accounts on the main service, alongside any OIDC providers.
 *
 * Off unless CHISABOT_LOCAL_AUTH=1. Without SMTP, reset and verification links are captured for an
 * administrator to hand out instead of being mailed.
 */
export type LocalAuthConfig = {
  signupEnabled: boolean;
  requireEmailVerification: boolean;
  smtp?: SmtpConfig;
  resetPasswordTokenExpiresIn: number;
  verificationTokenExpiresIn: number;
};

export type AuthConfig = {
  baseUrl: string;
  secret: string;
  trustedOrigins: string[];
  initialAdminEmails: string[];
  /**
   * Email domains this deployment admits, on top of whatever the provider decided.
   *
   * Empty means no opinion, which is what every deployment running today already does. See
   * `auth/email-domain.ts` for why the provider's own answer is not this question.
   */
  allowedEmailDomains: string[];
  google?: OAuthClient;
  /**
   * `tenantId` decides who may sign in at all, so it is not a detail. `common` admits any Microsoft
   * account including personal ones, `organizations` any work or school account anywhere, and a GUID
   * admits one directory. A deployment that wants only its own company needs the GUID.
   */
  microsoft?: OAuthClient & { tenantId: string };
  /** Okta is an OIDC provider rather than a named one, so it is identified by its issuer. */
  okta?: OAuthClient & { issuer: string };
  /** Local email/password accounts, when CHISABOT_LOCAL_AUTH=1. */
  localAuth?: LocalAuthConfig;
  /**
   * Better Auth session cookies carry Secure when this is true (Track D / PRD-P2-04).
   * Derived from https public/auth URLs or CHISABOT_SECURE_COOKIES; see shared/secure-cookies.ts.
   */
  useSecureCookies: boolean;
};

/**
 * The providers this deployment can actually sign somebody in with.
 *
 * Ordered, and deliberately not alphabetically: this is the order the buttons appear in, and it is
 * fixed here rather than left to object key order so the sign-in screen cannot change shape because
 * of how a configuration happened to be written.
 */
export function configuredAuthProviders(
  auth: AuthConfig | undefined,
): AuthProviderId[] {
  if (!auth) return [];
  const providers: AuthProviderId[] = [];
  if (auth.google) providers.push("google");
  if (auth.microsoft) providers.push("microsoft");
  if (auth.okta) providers.push("okta");
  return providers;
}

/** What the sign-in screen and settings UI may know about local accounts. */
export type LocalAuthCapabilities = {
  enabled: boolean;
  signupEnabled?: boolean;
  requireEmailVerification?: boolean;
  passwordResetEnabled?: boolean;
  smtpConfigured?: boolean;
};

export function localAuthCapabilities(
  auth: AuthConfig | undefined,
): LocalAuthCapabilities {
  const local = auth?.localAuth;
  if (!local) return { enabled: false };
  return {
    enabled: true,
    signupEnabled: local.signupEnabled,
    requireEmailVerification: local.requireEmailVerification,
    passwordResetEnabled: true,
    smtpConfigured: Boolean(local.smtp),
  };
}

export type ManagedAgentConfig = {
  /** The bundled Bot, absent when this deployment's provider cannot run it. */
  endpoint?: URL;
  /** Secret sent only to endpoints this deployment runs. Never stored in an agent row. */
  token: string;
  /**
   * The harness picked during setup, when there is one.
   *
   * Also an endpoint this deployment runs: its container was started by this deployment, on a port
   * it chose, holding this token. It gets the same header for the same reason.
   */
  alsoRun?: URL;
};

/**
 * How far one Bot handing work to another may go.
 *
 * NUMBERS A DEPLOYMENT CHOOSES, not constants. A small team and a company running this across
 * departments want different answers, and neither should have to edit code to get one.
 *
 * Both defaults are deliberately mean. A hop costs a whole agent turn at the other end, fan-out
 * shapes cost several times a single run because each Bot spends its own full budget, and on a
 * cluster a hop to a Bot whose computer is asleep also pays a pod resume. One level of delegation is
 * what most systems allow by default, and a deployment that wants more can say so.
 */
export type HandoffCaps = {
  /** How many Bots deep a chain may go. `0` switches the whole capability off. */
  maxDepth: number;
  /** How many other Bots one run may address. */
  maxPerRun: number;
  /**
   * How many relays deep an answer chain may go before the relaying run must speak itself.
   * Defaults to `maxDepth` when unset or zero — the same question asked of the answer path.
   */
  maxChain?: number;
};

/**
 * How far a Bot may go in creating other Bots.
 *
 * Independent of {@link HandoffCaps} on purpose: handing work to a Bot and minting one are different
 * risks, and a deployment that wants one without the other should not have to say so twice.
 *
 * The defaults are small for the same reason the handoff ones are: every Bot-made Bot spends the
 * owner's own model budget, and a chain that can re-mint itself is the recursive version of a
 * handoff loop.
 */
export type BotFactoryCaps = {
  /**
   * How deep the creation chain may go. A person-made Bot has depth 0; `1` means Bots may create
   * Bots but the ones they create may not. `0` switches the capability off.
   */
  maxDepth: number;
  /**
   * How many live Bot-made coworkers one person may have at once, across every Bot they own.
   * `0` switches the capability off. Administrators are not exempt — this is a recursion guard,
   * not a permission.
   */
  maxPerUser: number;
};

export type DeploymentConfig = {
  /** Audio configuration is independent of agent model providers. */
  transcription?: TranscriptionConfig;
  speech?: SpeechConfig;
  /** The port the API listens on. Named `PORT` or `SERVER_PORT`; see `serverPort`. */
  port: number;
  databaseUrl: string;
  /** Maximum connections held by the PostgreSQL SQL pool (`DATABASE_POOL_MAX`, default 20). */
  databasePoolMax: number;
  /** Per-query PostgreSQL statement timeout (`DATABASE_STATEMENT_TIMEOUT_MS`, default 25000). */
  databaseStatementTimeoutMs: number;
  /** Per-query PostgreSQL lock timeout (`DATABASE_LOCK_TIMEOUT_MS`, default 5000). */
  databaseLockTimeoutMs: number;
  keyEncryptionKey: string;
  /**
   * Authentication for the bundled Bot and/or the installed picked harness.
   *
   * The bundled endpoint is optional: plan credentials can run a picked harness without it.
   * Its presence, not this auth configuration, determines whether a bundled Bot is available.
   */
  managedAgent?: ManagedAgentConfig;
  /**
   * Private addresses an agent may be registered at, named one at a time.
   *
   * WHY THIS EXISTS. `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS` is a floor, not a permission: it opens this
   * deployment's whole network, to browsing and to agent endpoints alike, which is why a production
   * deployment refuses to start with it on. That left bring-your-own-agent — a headline capability —
   * unusable in the image people are told to deploy, because a company's own agent legitimately lives
   * at an internal address and the only way to reach it was to drop the floor.
   *
   * So the address is named instead. Nothing else is opened, browsing is not widened, and the
   * never-allowed list is still checked first, so the metadata address cannot be named back in.
   * Empty by default, which is the same posture as before for anybody who does not set it.
   */
  agentEndpointAllowedHosts: ReadonlySet<string>;
  /**
   * What this deployment calls itself, when more than one shares an Intelligence project.
   *
   * Absent, the tenant package's id stands in, which separates deployments running different
   * packages but not a copy of one running alongside the original. See channels/thread-identity.ts.
   */
  deploymentId: string | undefined;
  /**
   * The key this deployment talks to Composio with, the broker that holds people's accounts for a
   * few hundred apps so a Bot can act in Gmail or Slack without an OAuth client of this
   * deployment's own registered with each of them.
   *
   * Optional, and undefined is the ordinary state rather than a degraded one. A deployment that has
   * not bought Composio is not a deployment missing something: there is nothing to connect, nothing
   * to grant and no Composio tool for a Bot to call, what remains on screen is one row that goes
   * nowhere under More apps on the admin Plugins page naming this variable, and nothing else it does
   * is any worse for that.
   *
   * Nothing here validates the key. There is no shape to check it against and no call worth making
   * at boot to find out, so the first real request is what says whether it works — which is also
   * where a key that was revoked last week would have surfaced regardless.
   */
  composioApiKey: string | undefined;
  dshKernel?: { targetsFile?: string; root?: string; gatewayUrl?: string };
  /**
   * Where this deployment is reached from outside, with no trailing slash.
   *
   * Needed because an OAuth redirect URI has to match what an administrator registered with the
   * vendor character for character, and it is shown on the Plugins page for them to copy. Built from
   * configuration rather than from the incoming request: a redirect URI assembled out of a Host
   * header is one an attacker has a say in.
   *
   * `CHISABOT_PUBLIC_URL` when set, otherwise `BETTER_AUTH_URL`, which is the same public address for
   * every deployment that has real sign-in. Undefined only where neither exists, which is a local
   * deployment running without authentication — and there is nothing to connect there anyway.
   */
  publicUrl: string | undefined;
  /**
   * Where the browser app is served from, with no trailing slash.
   *
   * Separate from {@link DeploymentConfig.publicUrl} because they are genuinely two addresses: the
   * app is a Vite process on its own port locally, and the API is another. An OAuth callback lands on
   * the API and has to send the person back to a page, so a relative redirect would put them on the
   * API's origin, where no page exists.
   *
   * `CHISABOT_APP_URL` when set, otherwise the first `TRUSTED_ORIGINS` entry, which is already defined
   * as where the app is served from. Falls back to the API's own public URL, which is right for a
   * deployment serving both from one origin.
   */
  appUrl: string | undefined;
  tenantPackageDirectory: string;
  runtime: RuntimeCapabilities;
  /**
   * How long a Bot's stream may say nothing before this deployment ends the turn, in milliseconds.
   *
   * Zero means no watchdog, and an unset variable means zero. A turn that is ended is a turn
   * somebody loses, so a deployment that has not said it wants that gets the behaviour it already
   * had. `.env.example` ships a value, so a new clone starts with the watch on and an upgraded
   * deployment does not acquire it without being asked.
   */
  agentStallTimeoutMs: number;
  /**
   * How many days of audit trail this deployment keeps, or undefined to keep everything.
   *
   * Undefined by default. Deleting somebody's audit trail because a default said so is the worse of
   * the two failures, and a deployment that has not thought about retention should keep everything
   * until it has.
   */
  auditRetentionDays: number | undefined;
  /**
   * 本地对话流式中间事件（`chisabot_local_events`）保留天数，或 `undefined` 表示显式关闭裁剪。
   * 默认 `14` 天（`LOCAL_EVENT_RETENTION_DAYS`）；设 `0` / `off` / `false` 关闭，非法值启动报错。
   */
  localEventRetentionDays: number | undefined;
  /**
   * 每个会话线程至少完整保留最近多少次运行的全部中间事件（`LOCAL_EVENT_RETENTION_KEEP_RUNS`，默认 `2`，整数 `>= 1`）。
   */
  localEventRetentionKeepRuns: number;
  /** PERF-03：原始用量事件保留天数（`USAGE_EVENT_RETENTION_DAYS`，默认 90；0/off 关闭）。 */
  usageEventRetentionDays: number | undefined;
  /** PERF-03：已终态会话执行产物（commands/dsh_runs/tool_operations/interactions）保留天数（默认 30；0/off 关闭）。 */
  conversationArtifactRetentionDays: number | undefined;
  /** PERF-03：聊天文件与已发送附件保留天数（`CHAT_FILE_RETENTION_DAYS`，默认 90；0/off 关闭）。 */
  chatFileRetentionDays: number | undefined;
  /** PERF-03：DSH 会话目录保留天数（`DSH_SESSION_RETENTION_DAYS`，默认 30；0/off 关闭）。 */
  dshSessionRetentionDays: number | undefined;
  /** PERF-09：每个用户聊天文件总字节配额（`CHAT_FILES_USER_QUOTA_BYTES`，默认 512 MB；0 关闭）。 */
  chatFilesUserQuotaBytes: number;
  /** PERF-09：每个用户频道附件总字节配额（`ATTACHMENTS_USER_QUOTA_BYTES`，默认 512 MB；0 关闭）。 */
  attachmentsUserQuotaBytes: number;
  oauth: {
    google?: { clientId: string; clientSecret: string };
  };
  auth?: AuthConfig;
  /**
   * Admit everybody as one fixed administrator instead of requiring sign-in.
   *
   * True only when no identity provider is configured. See auth/dev-actor.ts for what stops this
   * reaching somewhere other people can get to.
   */
  singleUser: boolean;
  /** Names ChisaBot on the analytics the runtime already sends. Off with CHISABOT_ACCESSIBILITY_DISABLED. */
  accessibility: boolean;
  /**
   * 生成式界面开关（CHISABOT_GENERATIVE_UI）：Bot 能否用 json-render 画界面。
   *
   * 打开时每个机器人都有 `render_ui` 服务器工具（server/src/generative-ui/render-ui.ts），浏览器
   * 注册它的渲染器（app/src/lib/chat/render-ui-tool.tsx）；关闭时两边都没有。界面只能由共享
   * 目录里的 Skyglass 组件拼成，规格在服务器上校验，不运行 Bot 写的脚本。
   *
   * 这不是组件库（编译进来或在 playground 里写、由管理员授权给 Bot 的组件），那是另一套机制。
   *
   * 早先的 Open Generative UI（`generateSandboxedUi`，Bot 在沙箱 iframe 里自写 HTML/CSS/JS）已停用，
   * 这个开关不再打开它；运行时和浏览器都不再声明该能力。
   *
   * 默认打开。显式设为 CHISABOT_GENERATIVE_UI=false 或 0 即关闭。
   */
  generativeUi: boolean;
  /**
   * 结构化回复来源（CHISABOT_REPLY_SOURCES，默认关）：打开后网页聊天里的 Bot 不再在正文写「来源：」行，
   * 由界面按 shared/reply-sources.ts 从这一轮的 web_fetch 里读出来源画成卡片。前端画好卡片之前别打开，
   * 否则来源就看不到了。/api/capabilities 的 replySources 与它一致。
   */
  replySources?: boolean;
  /**
   * 设置 → 管理 →「账号」（朋友账号 / 邀请，CB-040）的入口是否显示。默认开（2026-10-21 起默认开启，方便邀请家人朋友）。
   * CHISABOT_ACCOUNTS_UI=0（或 false）关闭。只管界面入口；网关多账号、签名身份、按人隔离都不受影响。
   */
  accountsUi?: boolean;
  /**
   * 默认隐藏的「额外」功能里重新打开的那些（功能精简，2026-10-16，DESIGN.md §74）。
   * CHISABOT_EXTRAS=workflows,plugins,boundaries,components（或 all）。没列的：入口不显示、旧地址回设置，
   * 工作流也不再给机器人工具。代码、接口和数据都保留，打开即恢复。
   */
  extras?: readonly ChisabotExtra[];
  /**
   * External REST/SSE API, MCP server and CLI access (CHISABOT_EXTERNAL_API=1).
   *
   * Off by default. When off, `/api/v1/*` and `/api/mcp` answer 404 and no token can be used;
   * token management in Settings stays available so tokens can be prepared in advance.
   */
  externalApi: {
    enabled: boolean;
    rateLimitPerMinute: number;
  };
  /**
   * Where the built app is, when this process serves it.
   *
   * Set in a container image that carries both. Unset in development, where Vite serves the app and
   * proxies the API here, so the server stays an API and nothing shadows a route.
   */
  appDistDir?: string;
  /**
   * The Bot computer. Absent means the feature is off and its routes are not mounted, rather than
   * mounted and failing: a capability that is not configured should be missing, not broken.
   */
  computer?: ComputerConfig;
  /** How far one Bot handing work to another may go. */
  handoff: HandoffCaps;
  /** How far one Bot creating another may go. */
  botFactory: BotFactoryCaps;
  /**
   * The secret a Bot presents when it calls a tool back through this server.
   *
   * A framework Bot runs its own tool loop, in its own process, which is what makes it a real
   * harness rather than a shape the browser drives. It still may not reach a vendor directly: it
   * calls here, and here is where the grant, the policy and the audit row are. This is what tells
   * that call apart from anybody else on the network.
   *
   * Absent means no Bot may call tools back, and a deployment that wanted them gets a refusal rather
   * than an open door.
   */
  agentToolToken?: string;
  rawPublicUrl?: string;
  bindHost: string;
  isTestRuntime: boolean;
  updaterDir?: string;
  sourceDir?: string;
  /** PC 客户端更新源（latest.yml 地址，CHISABOT_PC_UPDATE_FEED_URL；设为 off 禁用自动监听）。 */
  pcUpdateFeedUrl?: string;
  /**
   * 移动推送策略：UnifiedPush 默认关闭，需 CHISABOT_PUSH_UNIFIEDPUSH_ENABLED=1 才允许注册/投递；
   * 无内容推送默认开启（只发类型与路由，不含回复正文），CHISABOT_PUSH_CONTENT_FREE=0 可关闭。
   */
  push: {
    unifiedPushEnabled: boolean;
    contentFree: boolean;
  };
  /** 服务端监听 PC latest.yml 的轮询间隔毫秒（CHISABOT_PC_UPDATE_WATCH_INTERVAL_MS，默认 120000；0 关闭）。 */
  pcUpdateWatchIntervalMs: number;
  modelCatalogRefreshMinutes: number;
  deviceAskDefaultsEnabled: boolean;
  githubApiBase?: string;
  workerOrphanSweepEnabled: boolean;
  /** 开机异步幂等清理 chisabot_bot_threads 孤儿指针行（CB-026；CHISABOT_BOT_THREAD_ORPHAN_SWEEP=0 关闭）。 */
  botThreadOrphanSweepEnabled: boolean;
  schedulesSweepEnabled: boolean;
  taskCenterRootsRaw?: string;
  taskCenterEnabled: boolean;
  linkPreviewShotsEnabled: boolean;
  livePanelSweepEnabled: boolean;
  desktopHostToken?: string;
  /** 内部静默排空与健康探针令牌（CHISABOT_INTERNAL_TOKEN / CHISABOT_QUIESCE_TOKEN）。 */
  internalQuiesceToken?: string;
  /** 是否显式信任反代写入的 X-Forwarded-For / X-Real-IP（CHISABOT_TRUST_PROXY=1）。 */
  trustForwardedHeaders?: boolean;
  modelOauthFile?: string;
  imEnabled: boolean;
  releaseLocksOnStart: boolean;
  maxOutputTokens: number;
  profilesDir: string;
  kubernetesCluster?: { host: string; port: string };
  nodeBundlePath: string | null;
  orphanSweepEnabled: boolean;
  modelFallback: {
    firstOutputMsRaw?: string;
    cooldownMsRaw?: string;
    maxCooldownMsRaw?: string;
  };
  providerBaseUrls: {
    anthropic?: string;
    openai?: string;
  };
  managedAgentFlags: {
    hasToken: boolean;
    hasPickedHarnessUrl: boolean;
    hasAgUiUrl: boolean;
  };
  livePanels: {
    commandsEnabled: boolean;
    orphanSweep: boolean;
  };
  workers: {
    perUserLimit: number;
    globalLimit: number;
  };
  localAgents: {
    acpRegistryUrl?: string;
    serverAgentRootsRaw?: string;
    timeoutMs: number;
    llmCalls: number;
  };
  /** Embedded Electron desktop local mode (PGlite + Node HTTP + loopback session token). */
  desktopLocal?: boolean;
  /** Per-launch loopback session token (>= 32 chars) required when `desktopLocal` is true. */
  desktopLocalToken?: string;
  /** Optional override path to Drizzle SQL migrations folder (`CHISABOT_MIGRATIONS_DIR`). */
  migrationsDir?: string;
  /** Optional override path for ops budget metrics file (`CHISABOT_OPS_METRICS_PATH`). */
  opsMetricsPath?: string;
  /** Loopback-only deterministic OpenAI-SSE replay model fixture (`CHISABOT_HERMETIC_REPLAY=1`). */
  hermeticReplay?: { readonly enabled: true };
  environment: Readonly<Record<string, string | undefined>>;
};

export function readOpsMetricsPath(
  env: Environment = process.env,
): string | undefined {
  const raw = env.CHISABOT_OPS_METRICS_PATH?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

export function hasDesktopLocalSecretsInEnv(
  env: Environment = process.env,
): boolean {
  return Boolean(
    env.KEY_ENCRYPTION_KEY?.trim() && env.CHISABOT_DESKTOP_LOCAL_TOKEN?.trim(),
  );
}

const DESKTOP_LOCAL_PRESERVED_OS_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "NODE_ENV",
  "ELECTRON_RUN_AS_NODE",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_USE_ENV_PROXY",
  "CHISABOT_ALLOW_FAKE_IP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

const DESKTOP_LOCAL_CANONICAL_APP_ENV_KEYS = new Set([
  "PORT",
  "KEY_ENCRYPTION_KEY",
  "CHISABOT_DESKTOP_LOCAL_TOKEN",
  "PROFILES_DIR",
  "TENANT_PACKAGE_DIR",
  "APP_DIST_DIR",
  "CHISABOT_MIGRATIONS_DIR",
  "CHISABOT_OPS_METRICS_PATH",
  "CHISABOT_HERMETIC_REPLAY",
  // Injected by the desktop local-server manager so managed DSH Host/probe use Electron's Node mode.
  "CHISABOT_DSH_NODE",
]);

/**
 * Sanitizes host `process.env` for embedded Desktop Local Mode using a strict allowlist
 * (case-insensitive to defend against Windows mixed-case collisions).
 *
 * Strips all cloud/model/provider/DB/gateway/auth/DSH host variables (`OPENAI_*`, `ANTHROPIC_*`,
 * `DEEPSEEK_*`, `GEMINI_*`, `GOOGLE_*`, `AZURE_OPENAI_*`, `BOT_PROVIDER`, `BOT_MODEL`,
 * `MAGPIE_*`, `CHISABOT_PUBLIC_URL`, `CHISABOT_APP_URL`, `TRUSTED_ORIGINS`, `AGENT_COMPUTER_*`,
 * `CHISABOT_GATEWAY_SECRET`, `CHISABOT_DSH_*` (except `CHISABOT_DSH_NODE`, the Electron binary path
 * injected by the desktop local-server manager for managed DSH Host/probe), `CHISABOT_AGENT_KERNEL`,
 * `PG*`, etc.).
 * Inherited `DATABASE_URL` is kept ONLY when it uses the embedded `pglite://` scheme.
 */
export function sanitizeDesktopLocalEnvironment(
  baseEnv: Environment = process.env,
): Environment {
  const sanitized: Environment = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper === "DATABASE_URL") {
      if (isPgliteUrl(value)) {
        sanitized.DATABASE_URL = value;
      }
      continue;
    }
    if (DESKTOP_LOCAL_CANONICAL_APP_ENV_KEYS.has(upper)) {
      sanitized[upper] = value;
      continue;
    }
    if (DESKTOP_LOCAL_PRESERVED_OS_ENV_KEYS.has(upper)) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export function buildDesktopLocalConfig(
  overrides: {
    keyEncryptionKey?: string;
    localSessionToken?: string;
    port?: number;
    databaseUrl?: string;
    migrationsDir?: string;
    opsMetricsPath?: string;
    dshRoot?: string;
    agentKernel?: "builtin" | "dsh";
  } = {},
  baseEnv: Environment = process.env,
): DeploymentConfig {
  const merged: Environment = {
    ...sanitizeDesktopLocalEnvironment(baseEnv),
    CHISABOT_DESKTOP_LOCAL: "true",
    CHISABOT_SINGLE_USER: "true",
    CHISABOT_BIND_HOST: "127.0.0.1",
    CHISABOT_AGENT_KERNEL: overrides.agentKernel ?? "builtin",
  };
  if (overrides.keyEncryptionKey !== undefined) {
    merged.KEY_ENCRYPTION_KEY = overrides.keyEncryptionKey;
  }
  if (overrides.localSessionToken !== undefined) {
    merged.CHISABOT_DESKTOP_LOCAL_TOKEN = overrides.localSessionToken;
  }
  if (overrides.port !== undefined) {
    merged.PORT = String(overrides.port);
    delete merged.SERVER_PORT;
  }
  if (overrides.databaseUrl !== undefined) {
    merged.DATABASE_URL = overrides.databaseUrl;
  }
  if (overrides.migrationsDir !== undefined) {
    merged.CHISABOT_MIGRATIONS_DIR = overrides.migrationsDir;
  }
  if (overrides.opsMetricsPath !== undefined) {
    merged.CHISABOT_OPS_METRICS_PATH = overrides.opsMetricsPath;
  }
  if (overrides.dshRoot !== undefined) {
    merged.CHISABOT_DSH_ROOT = overrides.dshRoot;
  }
  return loadConfig(merged);
}

export function defaultRuntimeEnvironment(): NodeJS.ProcessEnv {
  return process.env;
}

export function buildSubprocessEnvironment(
  overrides: Record<string, string | undefined>,
  stripKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of stripKeys) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

export function pickSubprocessEnvironment(
  keys: readonly string[],
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function scrubInheritedDatabaseUrlFromProcessEnv(): void {
  delete process.env.DATABASE_URL;
}

export function readDshMaintenanceRoot(
  env: Environment = process.env,
): string | undefined {
  return (
    env.CHISABOT_DSH_ROOT?.trim() ||
    (selectedAgentKernel(env) === "dsh" ? ".data/dsh" : undefined)
  );
}

export function readModelFallbackEnvTuning(env: Environment = process.env): {
  firstOutputMsRaw?: string;
  cooldownMsRaw?: string;
  maxCooldownMsRaw?: string;
} {
  return {
    firstOutputMsRaw: env.CHISABOT_MODEL_FIRST_OUTPUT_MS,
    cooldownMsRaw: env.CHISABOT_MODEL_COOLDOWN_MS,
    maxCooldownMsRaw: env.CHISABOT_MODEL_MAX_COOLDOWN_MS,
  };
}

export function readProfilesDir(env: Environment = process.env): string {
  return env.PROFILES_DIR ?? "/profiles";
}

export function readKubernetesClusterFromEnv(
  env: Environment = process.env,
): { host: string; port: string } | undefined {
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host) return undefined;
  return { host, port: env.KUBERNETES_SERVICE_PORT ?? "443" };
}

export function readMaxOutputTokens(env: Environment = process.env): number {
  return Number(env.CHISABOT_MAX_OUTPUT_TOKENS) || 32_000;
}

export function readConversationRuntimeEnvDefaults(
  env: Environment = process.env,
): {
  anthropicBaseUrl?: string;
  openaiBaseUrl?: string;
  managedAgentToken?: string;
  pickedHarnessUrl?: string;
  managedAgentAgUiUrl?: string;
} {
  return {
    anthropicBaseUrl: env.ANTHROPIC_BASE_URL,
    openaiBaseUrl: env.OPENAI_BASE_URL,
    managedAgentToken: env.MANAGED_AGENT_TOKEN,
    pickedHarnessUrl: env.PICKED_HARNESS_URL,
    managedAgentAgUiUrl: env.MANAGED_AGENT_AG_UI_URL,
  };
}

export function readNodeBundlePath(
  env: Environment = process.env,
): string | null {
  return env.CHISABOT_NODE_BUNDLE || null;
}

export function livePanelsSubprocessEnv(): NodeJS.ProcessEnv {
  return buildSubprocessEnvironment({
    CHISABOT_PANEL_COMMANDS: process.env.CHISABOT_PANEL_COMMANDS ?? "1",
  });
}

export function readLivePanelEnvFlags(env: Environment = process.env): {
  commandsEnabled: boolean;
  orphanSweep: boolean;
} {
  return {
    commandsEnabled: env.CHISABOT_PANEL_COMMANDS === "1",
    orphanSweep: env.CHISABOT_PANEL_ORPHAN_SWEEP !== "0",
  };
}

export function readAcpRegistryUrl(
  env: Environment = process.env,
): string | undefined {
  return env.CHISABOT_ACP_REGISTRY_URL || undefined;
}

export function readServerAgentRootsRaw(
  env: Environment = process.env,
): string | undefined {
  return env.CHISABOT_SERVER_AGENT_ROOTS;
}

export function readLocalAgentLimits(env: Environment = process.env): {
  timeoutMs: number;
  llmCalls: number;
} {
  return {
    timeoutMs: Number(env.CHISABOT_LOCAL_AGENT_TIMEOUT_MS) || 45 * 60_000,
    llmCalls: Number(env.CHISABOT_LOCAL_AGENT_LLM_CALLS) || 80,
  };
}

/**
 * 为 AI 微应用沙箱子进程提取严格最小白名单宿主基础环境变量：
 * 仅提取 PATH（及 Windows 平台启动 Node 所需的 SYSTEMROOT/COMSPEC），
 * 严禁透传 HOME、USERPROFILE、DATABASE_URL、API Key、NODE_OPTIONS 等任何宿主状态或凭据。
 */
export function readAppSandboxBaseEnv(
  env: Environment = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  const pathVal = env.PATH ?? env.Path;
  if (pathVal) out.PATH = pathVal;
  if (process.platform === "win32") {
    const sysRoot = env.SYSTEMROOT ?? env.SystemRoot;
    if (sysRoot) out.SYSTEMROOT = sysRoot;
    const comSpec = env.COMSPEC ?? env.ComSpec;
    if (comSpec) out.COMSPEC = comSpec;
  }
  return out;
}

export function readReleaseLocksOnStart(
  env: Environment = process.env,
): boolean {
  return env.CHISABOT_RELEASE_LOCKS_ON_START !== "0";
}

export function readOrphanSweepEnabled(
  env: Environment = process.env,
): boolean {
  return env.CHISABOT_ORPHAN_SWEEP !== "0";
}

export function readWorkerCaps(env: Environment = process.env): {
  perUserLimit: number;
  globalLimit: number;
} {
  return {
    perUserLimit: Number(env.CHISABOT_WORKERS_PER_USER) || 5,
    globalLimit: Number(env.CHISABOT_WORKERS_GLOBAL) || 10,
  };
}

type Environment = Record<string, string | undefined>;

/**
 * The caps, read from the environment, refusing anything that is not a whole number at least zero.
 *
 * Refused rather than coerced. A cap is a safety number, and a deployment that typed `two` and got
 * the default would believe it had set one: the failure has to be at start-up where somebody is
 * looking, not at the first loop.
 */
function wholeNumber(
  environment: Environment,
  name: string,
  fallback: number,
): number {
  const raw = optional(environment, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a whole number of zero or more`);
  }
  return value;
}

function handoffCaps(environment: Environment): HandoffCaps {
  return {
    // Default depth is 6 (bounded by GROUP_RELAY_MAX_DEPTH and loop guards); BOT_HANDOFF_MAX_DEPTH=0 disables handoffs.
    maxDepth: wholeNumber(environment, "BOT_HANDOFF_MAX_DEPTH", 6),
    maxPerRun: wholeNumber(environment, "BOT_HANDOFF_MAX_PER_RUN", 3),
    maxChain: wholeNumber(environment, "BOT_HANDOFF_MAX_CHAIN", 6),
  };
}

/** The bot factory's caps: one generation deep and twenty Bot-made coworkers per person by default. */
function botFactoryCaps(environment: Environment): BotFactoryCaps {
  return {
    maxDepth: wholeNumber(environment, "BOT_FACTORY_MAX_DEPTH", 1),
    maxPerUser: wholeNumber(environment, "BOT_FACTORY_MAX_PER_USER", 20),
  };
}

function required(environment: Environment, name: string): string {
  const value = environment[name]?.trim();
  if (!value) {
    throw new Error(`${name} must be configured`);
  }
  return value;
}

function optional(environment: Environment, name: string): string | undefined {
  return environment[name]?.trim() || undefined;
}

/**
 * Whether this deployment says it is in production, which is what the two hard refusals turn on.
 *
 * ONE PLACE, BECAUSE THE TWO GATES DID NOT AGREE. Both refuse a local-only setting on a deployed
 * server — the example encryption key, and private-host browsing — and both compare `NODE_ENV`
 * against `"production"`. The private-hosts gate read it through `optional`, so the comparison
 * trimmed; the key gate compared `environment.NODE_ENV` raw.
 *
 * Both sides of that comparison come out of the same file. `NODE_ENV=production ` with a trailing
 * space — invisible in an env file, and preserved verbatim by Docker's `env_file` and by every
 * hosting dashboard with a text box — therefore tripped one refusal and slipped past the other. The
 * one it slipped past is the one that decides whether the credential vault may be encrypted with a
 * key printed in this repository.
 *
 * A helper rather than a second `optional` call, so the next gate that needs this question cannot
 * pick the wrong way to ask it.
 */
function isProduction(environment: Environment): boolean {
  return optional(environment, "NODE_ENV") === "production";
}

/**
 * The key in `.env.example`, which every clone of this repository starts with.
 *
 * It is a valid key, which is the whole problem: it is the right length and the right encoding, so
 * nothing about it fails a check. A deployment that never changed it encrypts its credential vault
 * with a key printed in a public repository, and looks exactly like one that did.
 */
const PLACEHOLDER_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

function keyEncryptionKey(environment: Environment): string {
  const value = required(environment, "KEY_ENCRYPTION_KEY");
  const decoded = Buffer.from(value, "base64");

  if (decoded.byteLength !== 32 || decoded.toString("base64") !== value) {
    throw new Error("KEY_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }

  /**
   * Refused in production, warned everywhere else. The placeholder is convenient locally and public
   * in any deployment.
   */
  if (value === PLACEHOLDER_KEY) {
    if (isProduction(environment)) {
      throw new Error(
        "KEY_ENCRYPTION_KEY is still the example key from .env.example, which is public. Generate one with: openssl rand -base64 32",
      );
    }
    logger.warn(
      "KEY_ENCRYPTION_KEY is the example key from .env.example, which is public. Fine locally. Generate a real one before deploying: openssl rand -base64 32",
    );
  }

  return value;
}

/**
 * Whether this deployment may run with no sign-in at all.
 *
 * {@link singleUserEnabled} answers whether somebody ASKED for it, and the flag is how they say so.
 * This second check determines who can reach the instance.
 *
 * NOT `NODE_ENV`. It looks like the signal and is not one here: `Dockerfile` sets
 * `NODE_ENV=production` for every container and `chisabot.commonEnv` sets it for every chart
 * install, including the local trial the chart's own `validation.yaml` offers. Gating on it would
 * refuse a mode the chart advertises and would fail the image-boot job in CI, which runs exactly
 * this combination on purpose.
 *
 * The chart already asks the right question twice, and this is the same question moved to where a
 * deployment that never goes near Helm is also asked it:
 *
 *   config.singleUser + a LoadBalancer with no source ranges -> refused
 *   config.singleUser + config.publicUrl                     -> refused
 *
 * So: one administrator and no sign-in is a thing you run where only you can reach it. A public
 * URL, or a trusted origin that is not loopback, says somebody else can. `.env.example` ships the
 * flag on so a clone runs, and README's "Deploy it" hands that same `.env` to `docker run`; what
 * separates those two is an address, which is what this reads.
 */
function singleUserAllowed(
  environment: Environment,
  hasProvider: boolean,
): boolean {
  if (!singleUserEnabled(environment, hasProvider)) return false;

  const reachable = [
    optional(environment, "CHISABOT_PUBLIC_URL"),
    optional(environment, "CHISABOT_APP_URL"),
    ...commaSeparated(environment, "TRUSTED_ORIGINS"),
  ].filter((value): value is string => value !== undefined);

  const published = reachable.filter((value) => reachOf(value) === "public");
  if (published.length > 0) {
    throw new Error(
      `CHISABOT_SINGLE_USER admits every request as one administrator with no sign-in, so it cannot be combined with an address the public internet reaches: ${published.join(", ")}. Configure GOOGLE_OAUTH_*, MICROSOFT_OAUTH_* or OKTA_OAUTH_* with BETTER_AUTH_SECRET and BETTER_AUTH_URL, or serve it somewhere only you reach.`,
    );
  }

  /*
   * A private address is allowed and said out loud. index.ts already warns every boot that there is
   * no sign-in; what it cannot say, because it never reads an address, is that this one is carried
   * beyond the machine. Whoever is on that network is an administrator here.
   */
  const shared = reachable.filter((value) => reachOf(value) === "private");
  if (shared.length > 0) {
    logger.warn(
      `CHISABOT_SINGLE_USER admits every request as one administrator with no sign-in, and this deployment answers on an address beyond this machine: ${shared.join(", ")}. Anybody on that network is that administrator. Configure a sign-in provider before anybody else is on it.`,
    );
  }

  return true;
}

/**
 * How far an address reaches, which is the question `CHISABOT_SINGLE_USER` actually turns on.
 *
 * Not two answers but three, because the middle one is most of the deployments this flag exists
 * for. "No sign-in, one administrator" is a thing people run on a home server at `192.168.1.10`,
 * over Tailscale at `100.something`, on a VPN, or at `chisabot.local`. None of those is loopback and
 * none of them is a stranger's to reach, so refusing them would refuse the feature's own audience
 * while the operator's only recourse is to turn off the flag that describes what they are doing.
 *
 * A routable public address is the different thing, and it is the one that refuses.
 *
 * UNPARSEABLE COUNTS AS PUBLIC, and so does an unrecognised name. A value nobody could read is not
 * a value anybody checked, and the safe reading of "I cannot tell" is never "it is fine".
 */
type Reach = "loopback" | "private" | "public";

function reachOf(raw: string): Reach {
  let bare: string;
  try {
    bare = new URL(raw).hostname.toLowerCase();
  } catch {
    return "public";
  }
  bare = bare.replace(/^\[|\]$/g, "").replace(/\.+$/, "");

  if (
    bare === "localhost" ||
    bare === "::1" ||
    bare === "0:0:0:0:0:0:0:1" ||
    /^127(\.\d{1,3}){3}$/.test(bare)
  ) {
    return "loopback";
  }

  if (bare.includes(":")) {
    // fc00::/7 is the unique local range and fe80::/10 the link-local one. Both are unroutable on
    // the public internet, which is the only property being asked about here.
    return /^f[cd]/.test(bare) || /^fe[89ab]/.test(bare) ? "private" : "public";
  }

  const octets = bare.split(".");
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part))) {
    const [a, b] = octets.map(Number) as [number, number, number, number];
    const privateV4 =
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      // 169.254/16 is link-local, and 100.64/10 is the carrier-grade NAT range Tailscale hands out.
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127);
    return privateV4 ? "private" : "public";
  }

  // A name rather than an address. `.local` is mDNS, `.internal` and `.home.arpa` are reserved for
  // exactly this, and a single label with no dot at all is a LAN name that no public resolver
  // answers. Anything else is a name somebody could look up.
  const privateName =
    !bare.includes(".") ||
    bare.endsWith(".local") ||
    bare.endsWith(".internal") ||
    bare.endsWith(".lan") ||
    bare.endsWith(".home.arpa");
  return privateName ? "private" : "public";
}

/** Local HTTP origins can serve the app but cannot be advertised to federation peers. */
export function federationHostUrl(publicUrl?: string): string | undefined {
  if (publicUrl && /^http:/i.test(publicUrl) && reachOf(publicUrl) !== "public") {
    return undefined;
  }
  return publicUrl;
}

function url(environment: Environment, name: string): string | undefined {
  const value = optional(environment, name);
  if (!value) {
    return undefined;
  }

  try {
    new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  return value;
}

function optionalHttpUrl(
  environment: Environment,
  name: string,
): URL | undefined {
  const value = optional(environment, name);
  if (!value) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must be a valid HTTP(S) URL`);
  }

  return parsed;
}

/**
 * The Bot in the box, if this deployment has one.
 *
 * A URL with no token would send unauthenticated calls to a Bot that refuses them, so that half
 * alone refuses to start. A token with no URL is the leftover `scripts/start.sh` writes into
 * `.env`; it names nothing and is ignored, so a one-container image can boot from that file.
 */
function managedAgentConfig(
  environment: Environment,
): ManagedAgentConfig | undefined {
  const endpoint = optionalHttpUrl(environment, "MANAGED_AGENT_AG_UI_URL");
  // BYO writes a URL too, but does not run our image or hold our deployment token.
  const alsoRun = optional(environment, "PICKED_HARNESS_IMAGE")
    ? optionalHttpUrl(environment, "PICKED_HARNESS_URL")
    : undefined;
  const token = optional(environment, "MANAGED_AGENT_TOKEN");
  if (endpoint && !token) {
    throw new Error(
      "MANAGED_AGENT_TOKEN must be set when MANAGED_AGENT_AG_UI_URL is set",
    );
  }
  if (alsoRun && !token) {
    throw new Error(
      "MANAGED_AGENT_TOKEN must be set when an installed PICKED_HARNESS_URL is set",
    );
  }
  if ((!endpoint && !alsoRun) || !token) {
    return undefined;
  }
  /*
   * The harness somebody picked during setup is also an endpoint this deployment runs.
   *
   * It is a container this deployment started, on a port this deployment chose, holding the token
   * this deployment generated — the same relationship the Bot in the box has. It was not getting
   * the token because that was attached by matching one endpoint exactly, so the picked Bot was
   * registered, addressable, routed to, and answered every call with 401. Only visible by asking it
   * something in the window.
   */
  return {
    ...(endpoint ? { endpoint } : {}),
    token,
    ...(alsoRun ? { alsoRun } : {}),
  };
}

function oauthClient(
  environment: Environment,
  provider: "GOOGLE" | "MICROSOFT" | "OKTA",
): OAuthClient | undefined {
  const clientId = optional(environment, `${provider}_OAUTH_CLIENT_ID`);
  const clientSecret = optional(environment, `${provider}_OAUTH_CLIENT_SECRET`);

  // Both or neither. One alone is a half-configured sign-in that fails at the first attempt rather
  // than at start-up, which is the worst moment to discover it.
  if (Boolean(clientId) !== Boolean(clientSecret)) {
    throw new Error(
      `${provider}_OAUTH_CLIENT_ID and ${provider}_OAUTH_CLIENT_SECRET must be set together`,
    );
  }

  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

function commaSeparated(environment: Environment, name: string): string[] {
  return (optional(environment, name) ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/**
 * Microsoft's three multi-tenant audiences, which name no directory.
 *
 * Anything else is a directory this deployment's administrators control, named by GUID or by a
 * verified domain. `organizations` matters as much as `common` here and is the one a hand-written
 * check forgets: Microsoft's own description is that it admits any work or school account in any
 * directory, so a domain allowlist is no more enforceable under it than under `common`.
 *
 * Compared folded, because these arrive from an environment variable and `Common` is the same
 * audience as `common` to Microsoft.
 */
const MULTI_TENANT_AUDIENCES = new Set([
  "common",
  "organizations",
  "consumers",
]);

function namesNoDirectory(tenantId: string | undefined): boolean {
  return (
    tenantId !== undefined &&
    MULTI_TENANT_AUDIENCES.has(tenantId.trim().toLowerCase())
  );
}

/**
 * Sign-in, if this deployment has an identity provider to sign people in with.
 *
 * Any one of the three turns authentication on. More than one is allowed and is the normal shape
 * for a company mid-migration, where some people are on Entra and some are still on Okta.
 *
 * Every combination that cannot work refuses at start-up rather than at somebody's first attempt to
 * sign in, which is the worst moment to discover it: a provider with half its credentials, a
 * provider with no session secret to mint against, or a session secret configured with no provider
 * to use it.
 */
function authConfig(
  environment: Environment,
  google: OAuthClient | undefined,
): AuthConfig | undefined {
  const microsoft = microsoftAuth(environment);
  const okta = oktaAuth(environment);
  const localAuth = localAuthConfig(environment);

  const secret = optional(environment, "BETTER_AUTH_SECRET");
  const baseUrl = url(environment, "BETTER_AUTH_URL");

  if (!google && !microsoft && !okta && !localAuth) {
    if (secret || baseUrl) {
      throw new Error(
        "BETTER_AUTH_SECRET or BETTER_AUTH_URL is set but no identity provider is. Configure GOOGLE_OAUTH_*, MICROSOFT_OAUTH_* or OKTA_OAUTH_*, enable CHISABOT_LOCAL_AUTH=1, or unset both",
      );
    }
    return undefined;
  }
  if (!secret) {
    throw new Error("Sign-in requires BETTER_AUTH_SECRET");
  }
  if (secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  }
  if (!baseUrl) {
    throw new Error("Sign-in requires BETTER_AUTH_URL");
  }

  /*
   * Somebody has to be an administrator, and only this says who.
   *
   * The role is written from this list and there is no route anywhere that changes one, so a
   * deployment that configures sign-in without it admits everybody as a plain user, shows nobody
   * the admin screens, and offers no way to promote anyone. Refusing at start-up is the only cheap
   * moment to catch that; the expensive one is after the first person has signed in.
   */
  const initialAdminEmails = commaSeparated(
    environment,
    "INITIAL_ADMIN_EMAILS",
  );
  if (initialAdminEmails.length === 0) {
    throw new Error(
      "Sign-in requires INITIAL_ADMIN_EMAILS naming at least one administrator. Nothing else grants the role, and no screen can promote somebody once the deployment is running",
    );
  }

  /**
   * Who may sign in, as distinct from who is an administrator once they have.
   *
   * Normalised through the same function the matcher uses, so a rule cannot mean one thing when
   * written and another when matched.
   */
  const namedDomains = commaSeparated(
    environment,
    "SIGNIN_ALLOWED_EMAIL_DOMAINS",
  );
  const allowedEmailDomains = namedDomains
    .map(normalizeDomain)
    .filter((domain): domain is string => domain !== undefined);

  /*
   * A list that names nothing is not an empty list, and the difference is every sign-in.
   *
   * `commaSeparated` drops blank entries BEFORE this normalisation rather than after it, so `@`,
   * `.` and `@.` each survive it and then normalise to nothing. That leaves a non-empty list no
   * address can ever match, every visitor refused at the door, and nothing said at boot. The same
   * reasoning INITIAL_ADMIN_EMAILS gives three lines up applies: start-up is the cheap moment to
   * catch it, and somebody's sign-in is the expensive one.
   */
  if (namedDomains.length > 0 && allowedEmailDomains.length === 0) {
    throw new Error(
      "SIGNIN_ALLOWED_EMAIL_DOMAINS is set but names no domain, so every sign-in would be refused. Write it as example.com,example.co.uk",
    );
  }

  /*
   * A list this deployment cannot enforce is worse than no list.
   *
   * `common` is multi-tenant, and ChisaBot never sets `requireEmailVerification` or reads
   * `users.emailVerified`, so the address a rule is applied to is one the signing-in tenant's own
   * administrator wrote. Anybody may create a tenant. So an allowlist under `common` refuses the
   * honest and admits the rest, while reading on the Boundaries page as though it were a control.
   *
   * Refused rather than warned BECAUSE the operator has said what they want: they named domains.
   * The warning below is for the deployment that has said nothing, where multi-tenant may well be
   * the intent.
   */
  if (allowedEmailDomains.length > 0 && namesNoDirectory(microsoft?.tenantId)) {
    throw new Error(
      `SIGNIN_ALLOWED_EMAIL_DOMAINS names domains, but MICROSOFT_OAUTH_TENANT_ID is \`${microsoft?.tenantId}\`, which names no directory and admits accounts from any of them: the address the list is checked against is one the signing-in tenant writes for itself, so the list cannot hold. Set your directory GUID.`,
    );
  }

  /*
   * Nothing at all deciding who may sign in, on a deployment that is deployed. A warning rather
   * than a refusal, because a genuinely multi-tenant deployment is a real thing; arriving there by
   * setting nothing is the case worth naming.
   */
  if (
    isProduction(environment) &&
    allowedEmailDomains.length === 0 &&
    namesNoDirectory(microsoft?.tenantId)
  ) {
    logger.warn(
      "MICROSOFT_OAUTH_TENANT_ID is unset, so it is `common` and any Microsoft account may sign in, including personal ones, and SIGNIN_ALLOWED_EMAIL_DOMAINS names no domain either. Set your directory GUID, or name the domains you admit.",
    );
  }

  return {
    baseUrl,
    secret,
    trustedOrigins: commaSeparated(environment, "TRUSTED_ORIGINS").length
      ? commaSeparated(environment, "TRUSTED_ORIGINS")
      : /*
         * All three spellings of the same place, because this is an allowlist of what a browser
         * sends and not an address anything dials. `localhost` alone refused a browser pointed at
         * `127.0.0.1:3010`, which is the address the rest of this deployment hands out.
         */
        ["http://127.0.0.1:3010", "http://[::1]:3010", "http://localhost:3010"],
    initialAdminEmails,
    allowedEmailDomains,
    useSecureCookies: decideSecureCookies({
      authBaseUrl: baseUrl,
      publicUrl: optional(environment, "CHISABOT_PUBLIC_URL"),
      appUrl: optional(environment, "CHISABOT_APP_URL"),
      force: optional(environment, "CHISABOT_SECURE_COOKIES"),
    }),
    ...(google ? { google } : {}),
    ...(microsoft ? { microsoft } : {}),
    ...(okta ? { okta } : {}),
    ...(localAuth ? { localAuth } : {}),
  };
}

function booleanFlag(
  environment: Environment,
  name: string,
  fallback: boolean,
): boolean {
  const raw = optional(environment, name);
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} must be true/false or 1/0`);
}

function positiveSeconds(
  environment: Environment,
  name: string,
  fallback: number,
): number {
  const raw = optional(environment, name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 60 || parsed > 7 * 24 * 3600) {
    throw new Error(`${name} must be an integer between 60 and 604800 seconds`);
  }
  return parsed;
}

function smtpConfig(environment: Environment): SmtpConfig | undefined {
  const host = optional(environment, "CHISABOT_SMTP_HOST");
  if (!host) {
    if (
      optional(environment, "CHISABOT_SMTP_FROM") ||
      optional(environment, "CHISABOT_SMTP_USER") ||
      optional(environment, "CHISABOT_SMTP_PASS")
    ) {
      throw new Error(
        "CHISABOT_SMTP_HOST is required when any other CHISABOT_SMTP_* variable is set",
      );
    }
    return undefined;
  }
  const from = optional(environment, "CHISABOT_SMTP_FROM");
  if (!from) {
    throw new Error(
      "CHISABOT_SMTP_FROM is required when CHISABOT_SMTP_HOST is set (for example ChisaBot <no-reply@example.com>)",
    );
  }
  const rawPort = optional(environment, "CHISABOT_SMTP_PORT");
  const port = rawPort === undefined ? 587 : Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("CHISABOT_SMTP_PORT must be a TCP port between 1 and 65535");
  }
  const secure = booleanFlag(environment, "CHISABOT_SMTP_SECURE", port === 465);
  const user = optional(environment, "CHISABOT_SMTP_USER");
  const pass = optional(environment, "CHISABOT_SMTP_PASS");
  if (Boolean(user) !== Boolean(pass)) {
    throw new Error(
      "CHISABOT_SMTP_USER and CHISABOT_SMTP_PASS must be set together",
    );
  }
  return {
    host,
    port,
    secure,
    from,
    ...(user && pass ? { user, pass } : {}),
  };
}

function localAuthConfig(environment: Environment): LocalAuthConfig | undefined {
  if (!booleanFlag(environment, "CHISABOT_LOCAL_AUTH", false)) return undefined;
  const smtp = smtpConfig(environment);
  const requireEmailVerification = booleanFlag(
    environment,
    "CHISABOT_LOCAL_REQUIRE_EMAIL_VERIFICATION",
    false,
  );
  if (requireEmailVerification && !smtp) {
    logger.warn(
      "CHISABOT_LOCAL_REQUIRE_EMAIL_VERIFICATION=1 without CHISABOT_SMTP_HOST: new accounts stay unverified until an administrator generates a verification link from the admin API.",
    );
  }
  return {
    signupEnabled: booleanFlag(environment, "CHISABOT_LOCAL_SIGNUP", true),
    requireEmailVerification,
    ...(smtp ? { smtp } : {}),
    resetPasswordTokenExpiresIn: positiveSeconds(
      environment,
      "CHISABOT_LOCAL_RESET_TTL_SECONDS",
      3600,
    ),
    verificationTokenExpiresIn: positiveSeconds(
      environment,
      "CHISABOT_LOCAL_VERIFY_TTL_SECONDS",
      3600,
    ),
  };
}

/**
 * Entra ID, and which directory it admits.
 *
 * `common` by default, matching Microsoft's own default, and said out loud in `.env.example` because
 * it admits personal Microsoft accounts as well as work ones. A company that means "our staff"
 * wants its directory GUID here.
 */
function microsoftAuth(
  environment: Environment,
): (OAuthClient & { tenantId: string }) | undefined {
  const client = oauthClient(environment, "MICROSOFT");
  if (!client) return undefined;
  return {
    ...client,
    tenantId: optional(environment, "MICROSOFT_OAUTH_TENANT_ID") ?? "common",
  };
}

/**
 * Okta, which is an OIDC provider rather than a named one.
 *
 * The issuer is what makes it a particular Okta rather than Okta in general, so it is required
 * alongside the credentials rather than defaulted to anything.
 */
function oktaAuth(
  environment: Environment,
): (OAuthClient & { issuer: string }) | undefined {
  const client = oauthClient(environment, "OKTA");
  const issuer = url(environment, "OKTA_OAUTH_ISSUER");
  if (!client) {
    if (issuer) {
      throw new Error(
        "OKTA_OAUTH_ISSUER is set but OKTA_OAUTH_CLIENT_ID and OKTA_OAUTH_CLIENT_SECRET are not",
      );
    }
    return undefined;
  }
  if (!issuer) {
    throw new Error(
      "Okta sign-in requires OKTA_OAUTH_ISSUER, such as https://example.okta.com/oauth2/default",
    );
  }
  return { ...client, issuer };
}

/** Local PostgreSQL owns conversation execution and durable history. */
function runtimeCapabilities(environment: Environment): RuntimeCapabilities {
  const configured = optional(environment, "CHISABOT_RUNTIME_MODE");
  if (configured && configured !== "local")
    throw new Error("CHISABOT_RUNTIME_MODE must be local.");
  return { mode: "local", durableHistory: true };
}
/**
 * Whether a Bot may reach addresses inside this deployment's own network.
 *
 * Off unless asked for, and the asking is only allowed on a laptop. The switch exists so that a
 * local deployment can browse the services running beside it; what it turns off is not one rule but
 * the whole private-address floor, in navigation and in the endpoint a Bot may be registered
 * against, so with it on a signed-in person can point a Bot at a link-local address.
 *
 * Refused in production for the reason the example encryption key is: the way a deployment ends up
 * with it is not forgetting to set something, it is copying `.env.example`, which shipped it on. The
 * cloud metadata addresses are refused underneath this either way — see `computer/target.ts` — but
 * that floor is the last one, not the only one worth keeping.
 */
/**
 * The private addresses this deployment will let an agent be registered at.
 *
 * A comma-separated list of hosts, each optionally with a port: `agents.internal`,
 * `10.0.0.42:9000`. Matching is exact, so a name with a port pins that port and a name without one
 * covers any port on that host. No suffixes and no wildcards, because a pattern that widens by
 * accident is the usual way a host check fails, and naming three addresses is not onerous.
 *
 * A scheme or a path is a mistake worth catching here rather than at the first registration that
 * silently never matches, so both are refused with the offending entry named.
 */
function agentEndpointAllowedHosts(
  environment: NodeJS.ProcessEnv,
): ReadonlySet<string> {
  const named = commaSeparated(environment, "AGENT_ENDPOINT_ALLOWED_HOSTS");
  const hosts = new Set<string>();
  for (const entry of named) {
    const host = entry.trim().toLowerCase();
    if (!host) continue;
    if (host.includes("/") || host.includes("://")) {
      throw new Error(
        `AGENT_ENDPOINT_ALLOWED_HOSTS entry "${entry}" must be a host, optionally with a port, and not a URL.`,
      );
    }
    if (host.includes("*")) {
      throw new Error(
        `AGENT_ENDPOINT_ALLOWED_HOSTS entry "${entry}" must name one host. Patterns are not accepted: list each address instead.`,
      );
    }
    hosts.add(normalizeAllowedHost(entry, host));
  }
  return hosts;
}

/**
 * An IPv6 entry, spelled the way the endpoint check will see it.
 *
 * `namedAsAllowed` compares against `URL.hostname`, which the parser canonicalises: compressed,
 * lower-case, in brackets. An entry kept as written matched only when the operator happened to
 * write it that way, so `[0:0:0:0:0:0:0:1]:8443` was a line that silently never matched, which is
 * the failure the URL and wildcard refusals above exist to prevent. Stripping the brackets instead
 * folded two different names into one: `[::1]:8443`, an address and a port, and `[::1:8443]`, an
 * address, both became `::1:8443`, so naming either admitted the other.
 *
 * The address goes through the URL parser rather than a hand-written normaliser, so the spelling
 * here is the parser's own and cannot drift from it. The port is kept as written, since the parser
 * drops a scheme's default port and an operator who wrote `:80` meant that port. A bracketed entry
 * the parser refuses is not an address, and is refused the way a URL is: at boot, naming the entry.
 */
function normalizeAllowedHost(entry: string, host: string): string {
  if (!host.startsWith("[")) return host;
  const close = host.indexOf("]");
  const address = close === -1 ? host : host.slice(0, close + 1);
  const port = close === -1 ? "" : host.slice(close + 1);
  const refusal = () =>
    new Error(
      `AGENT_ENDPOINT_ALLOWED_HOSTS entry "${entry}" must be a host, optionally with a port, and not a URL.`,
    );
  if (port && !/^:\d{1,5}$/.test(port)) throw refusal();
  let hostname: string;
  try {
    hostname = new URL(`http://${address}`).hostname;
  } catch {
    throw refusal();
  }
  return `${hostname}${port}`;
}

function privateHostsAllowed(environment: Environment): boolean {
  if (optional(environment, "AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS") !== "true") {
    return false;
  }

  // Through `isProduction`, so the comparison trims. Read raw, `NODE_ENV="production "` out of an
  // env file would slip past a gate that the switch beside it, which does trim, would still trip.
  if (isProduction(environment)) {
    throw new Error(
      "AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS=true is for local development only: it lets a Bot reach this deployment's own network. Remove it from this deployment's environment.",
    );
  }
  logger.warn(
    "AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS=true lets a Bot reach this machine's own services. Fine locally, and for local development only. Remove it before deploying.",
  );

  return true;
}

/**
 * A duration a person would write, as milliseconds.
 *
 * `30m` rather than `1800000`, because this one is read and edited by whoever is deciding how long a
 * computer may sit idle, and a wrong number of zeroes there is either a computer that never sleeps
 * or one that vanishes mid-task. Plain digits are still milliseconds, so anything already set keeps
 * its meaning.
 */
export function durationMs(value: string): number {
  const match = /^(\d+)\s*(ms|s|m|h)?$/i.exec(value.trim());
  if (!match) {
    throw new Error(
      `"${value}" is not a duration. Write it as 30s, 30m, 2h, or a plain number of milliseconds.`,
    );
  }
  const amount = Number(match[1]);
  switch (match[2]?.toLowerCase()) {
    case "h":
      return amount * 3_600_000;
    case "m":
      return amount * 60_000;
    case "s":
      return amount * 1_000;
    default:
      return amount;
  }
}

function computerConfig(environment: Environment): ComputerConfig | undefined {
  // 个人部署共享同一台 agent-computer。
  const sharedAddress = optional(environment, "AGENT_COMPUTER_URL");
  const sandboxNamespace = optional(environment, "COMPUTER_SANDBOX_NAMESPACE");
  if (!sharedAddress && !sandboxNamespace) {
    return undefined;
  }
  // s6 skips the embedded browser when this switch is off. The image still
  // supplies its loopback URL, including in installations that used the updater.
  if (
    !sandboxNamespace &&
    (environment.EMBEDDED_COMPUTER || "on") !== "on" &&
    /^http:\/\/(?:127\.0\.0\.1|localhost):4100\/?$/i.test(sharedAddress ?? "")
  ) {
    return undefined;
  }

  /*
   * The secret the computers require. Without it every call to a computer is refused, and that is the
   * intended failure: `agent-computer` drives a browser holding real logins and must not answer
   * unauthenticated callers that can reach its port.
   */
  const computerToken = optional(environment, "COMPUTER_TOKEN");

  const allowPrivateHosts = privateHostsAllowed(environment);
  const policy = actionPolicy(environment);

  /*
   * Checked before the other two, because a deployment that named a namespace means the cluster to
   * make the computers, and a stray `AGENT_COMPUTER_URL` left in an environment would otherwise
   * quietly put every Bot back on one shared browser.
   */
  if (sandboxNamespace) {
    return {
      provider: "sandbox",
      namespace: sandboxNamespace,
      idleAfterMs: durationMs(
        optional(environment, "COMPUTER_SANDBOX_IDLE_AFTER") ?? "30m",
      ),
      templateFile:
        optional(environment, "COMPUTER_SANDBOX_TEMPLATE_FILE") ??
        "/etc/chisabot/sandbox-template.json",
      allowPrivateHosts,
      ...(computerToken ? { token: computerToken } : {}),
      ...(policy ? { policy } : {}),
    };
  }

  const baseUrl = url(environment, "AGENT_COMPUTER_URL");
  if (!baseUrl) {
    return undefined;
  }

  return {
    provider: "shared",
    baseUrl,
    allowPrivateHosts,
    ...(computerToken ? { token: computerToken } : {}),
    ...(policy ? { policy } : {}),
  };
}

/**
 * The action policy, as JSON in one variable.
 *
 * Refuses to start on malformed JSON or a policy of the wrong shape, rather than falling back to the
 * default. An operator who wrote a rule and mistyped it would otherwise get a running deployment that
 * silently permits what they had just tried to forbid, and no indication that anything was wrong.
 * Configuration the product cannot honour belongs at the boot boundary; see the note at the top.
 */
function actionPolicy(environment: Environment): ActionPolicy | undefined {
  const raw = optional(environment, "AGENT_COMPUTER_POLICY");
  if (!raw) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("AGENT_COMPUTER_POLICY must be valid JSON");
  }

  const result = parseActionPolicy(parsed);
  if (!result.ok) {
    throw new Error(`AGENT_COMPUTER_POLICY is invalid: ${result.error}`);
  }
  return result.policy;
}

/**
 * How long silence on a Bot's stream is allowed to last.
 *
 * Refuses to start on anything that is not a whole number of milliseconds, rather than falling back
 * to the default. Same reasoning as the action policy above it: an operator who meant to write a
 * two-minute timeout and typed something else would otherwise get a running deployment with a
 * silently different boundary, and no indication that anything was wrong.
 *
 * Zero is a legitimate value and means off. It is not the same as a malformed one.
 */
function accessibilityEnabled(environment: Environment): boolean {
  const off = optional(environment, "CHISABOT_ACCESSIBILITY_DISABLED");
  return off !== "true" && off !== "1";
}

/**
 * 生成式界面（json-render `render_ui`）是否打开。
 *
 * 默认打开；`false` 是文档写法，`0` 作为常见的关闭值一并接受。其他任何值都保持打开，拼写错误不应
 * 悄悄变成关闭。结果同时用于服务器（是否提供 `render_ui`）和 /api/capabilities（浏览器是否注册
 * 渲染器），两边必须一致。见 DeploymentConfig.generativeUi。
 */
function generativeUiEnabled(environment: Environment): boolean {
  const value = optional(environment, "CHISABOT_GENERATIVE_UI");
  return value !== "false" && value !== "0";
}

/**
 * How long the audit trail is kept.
 *
 * Refused rather than coerced, like everything else here. "We accepted your retention policy but not
 * the one you wrote" is a bad answer about a control an auditor will ask to see, and a typo that
 * silently became 0 would delete the trail rather than keep it.
 */
function auditRetentionDays(environment: Environment): number | undefined {
  const raw = optional(environment, "AUDIT_RETENTION_DAYS");
  if (!raw) return undefined;

  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(
      "AUDIT_RETENTION_DAYS must be a whole number of days, at least 1. Leave it unset to use the default 365 days (administrators can change it in the admin UI).",
    );
  }
  return days;
}

/**
 * 本地对话中间事件（`chisabot_local_events`）保留天数（CB-031）。
 * 未设置或空白默认 `14` 天；`0` / `off` / `false` 显式关闭；非法值在启动边界拒绝。
 */
function localEventRetentionDays(environment: Environment): number | undefined {
  const raw = optional(environment, "LOCAL_EVENT_RETENTION_DAYS");
  if (raw === undefined) return DEFAULT_LOCAL_EVENT_RETENTION_DAYS;

  const lowered = raw.toLowerCase();
  if (lowered === "0" || lowered === "off" || lowered === "false") {
    return undefined;
  }

  if (!/^\d+$/.test(raw)) {
    throw new Error(
      "LOCAL_EVENT_RETENTION_DAYS must be a whole number of days, at least 1, or 0 / off / false to disable pruning.",
    );
  }
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days < 1) {
    throw new Error(
      "LOCAL_EVENT_RETENTION_DAYS must be a whole number of days, at least 1, or 0 / off / false to disable pruning.",
    );
  }
  return days;
}

/**
 * 每个会话线程至少完整保留最近多少次运行的全部中间事件（CB-031）。
 * 未设置或空白默认 `2` 次；必须为 `>= 1` 的整数，非法值在启动边界拒绝。
 */
function optionalRetentionDays(
  environment: Environment,
  name: string,
  defaultValue: number,
): number | undefined {
  const raw = optional(environment, name);
  if (raw === undefined) return defaultValue;
  const lowered = raw.toLowerCase();
  if (lowered === "0" || lowered === "off" || lowered === "false") {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `${name} must be a whole number of days, at least 1, or 0 / off / false to disable pruning.`,
    );
  }
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days < 1) {
    throw new Error(
      `${name} must be a whole number of days, at least 1, or 0 / off / false to disable pruning.`,
    );
  }
  return days;
}

function localEventRetentionKeepRuns(environment: Environment): number {
  const raw = optional(environment, "LOCAL_EVENT_RETENTION_KEEP_RUNS");
  if (raw === undefined) return DEFAULT_LOCAL_EVENT_RETENTION_KEEP_RUNS;

  if (!/^\d+$/.test(raw)) {
    throw new Error(
      "LOCAL_EVENT_RETENTION_KEEP_RUNS must be a whole number of runs, at least 1.",
    );
  }
  const runs = Number(raw);
  if (!Number.isSafeInteger(runs) || runs < 1) {
    throw new Error(
      "LOCAL_EVENT_RETENTION_KEEP_RUNS must be a whole number of runs, at least 1.",
    );
  }
  return runs;
}

function agentStallTimeoutMs(environment: Environment): number {
  const raw = optional(environment, "AGENT_STALL_TIMEOUT_MS");
  if (!raw) {
    return 0;
  }

  const milliseconds = Number(raw);
  if (!Number.isInteger(milliseconds) || milliseconds < 0) {
    throw new Error(
      "AGENT_STALL_TIMEOUT_MS must be a whole number of milliseconds, or 0 to switch the watchdog off",
    );
  }
  return milliseconds;
}

/** Where the API listens when nothing says otherwise: what `.env.example` and the image ship. */
const DEFAULT_PORT = 3001;

/**
 * Default upper bound for the PostgreSQL connection pool.
 *
 * Bun SQL's implicit default is tuned small; under concurrent SSE turns, 2s `/sync` polls and
 * periodic recovery sweeps an explicit default of 20 avoids unnecessary pool queueing while
 * staying comfortably within PostgreSQL's default `max_connections = 100`.
 */
export const DEFAULT_DATABASE_POOL_MAX = 20;

const MAX_DATABASE_POOL_MAX = 200;

function databasePoolMax(environment: Environment): number {
  const raw = optional(environment, "DATABASE_POOL_MAX");
  if (raw === undefined) return DEFAULT_DATABASE_POOL_MAX;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_DATABASE_POOL_MAX) {
    throw new Error(
      `DATABASE_POOL_MAX must be a whole number between 1 and ${MAX_DATABASE_POOL_MAX}`,
    );
  }
  return value;
}

function chatFilesUserQuotaBytes(environment: Environment): number {
  const raw = optional(environment, "CHAT_FILES_USER_QUOTA_BYTES");
  if (raw === undefined) return 512 * 1024 * 1024;
  if (["0", "off", "false"].includes(raw.toLowerCase())) return 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      "CHAT_FILES_USER_QUOTA_BYTES must be a positive whole number of bytes, or 0/off/false to disable.",
    );
  }
  return value;
}

function attachmentsUserQuotaBytes(environment: Environment): number {
  const raw = optional(environment, "ATTACHMENTS_USER_QUOTA_BYTES");
  if (raw === undefined) return 512 * 1024 * 1024;
  if (["0", "off", "false"].includes(raw.toLowerCase())) return 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      "ATTACHMENTS_USER_QUOTA_BYTES must be a positive whole number of bytes, or 0/off/false to disable.",
    );
  }
  return value;
}

function databaseTimeoutMs(
  environment: Environment,
  name: string,
  fallback: number,
): number {
  const raw = optional(environment, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 600_000) {
    throw new Error(`${name} must be a whole number between 1 and 600000`);
  }
  return value;
}

/**
 * The port the API listens on, from either of its two names.
 *
 * `PORT` and `SERVER_PORT` name one number: either moves the server, and two that disagree are
 * refused at boot rather than half-applied. Read through `optional` like every other setting here,
 * and that is the point. An unset variable declared in a compose file, or left as `PORT=` in a
 * `.env`, arrives as an empty string rather than as absent, so `process.env.PORT ??
 * process.env.SERVER_PORT` never fell through to the second name, and `Number.parseInt("")` is
 * `NaN`. Given `NaN`, `Bun.serve` binds an ephemeral port: the server came up somewhere nobody had
 * asked for, `SERVER_PORT` ignored, and the script polling it reported a server that never
 * started — the failure #312 set out to remove, back through the other name.
 *
 * A value that is not a whole port number is refused for the reason the caps above are: `30o1`
 * used to start the server on port 30, and a typo has to fail where somebody is looking.
 */
function serverPort(environment: Environment): number {
  const read = (name: string): number | undefined => {
    const raw = optional(environment, name);
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`${name} must be a whole number between 1 and 65535`);
    }
    return value;
  };
  const port = read("PORT");
  const serverPort = read("SERVER_PORT");
  if (port !== undefined && serverPort !== undefined && port !== serverPort) {
    throw new Error(
      `PORT (${port}) and SERVER_PORT (${serverPort}) disagree: set one or set both to the same value`,
    );
  }
  return port ?? serverPort ?? DEFAULT_PORT;
}

export function loadConfig(
  environment: Environment = process.env,
): DeploymentConfig {
  const google = oauthClient(environment, "GOOGLE");
  const auth = authConfig(environment, google);
  // Organization sign-in (an external ChisaBot authority for the upstream desktop app) was removed in
  // slimming P6-4. Refuse to start rather than silently fall back to the single-user actor.
  if (optional(environment, "CHISABOT_ORGANIZATION_AUTH_URL")) {
    throw new Error(
      "CHISABOT_ORGANIZATION_AUTH_URL is no longer supported (organization sign-in was removed); unset it.",
    );
  }
  const managedAgent = managedAgentConfig(environment);
  const runtime = runtimeCapabilities(environment);
  const kernel = selectedAgentKernel(environment);
  const dshTargetsFile = optional(environment, "CHISABOT_DSH_TARGETS_FILE");
  const dshGatewayUrl = optional(environment, "CHISABOT_DSH_TOOL_GATEWAY_URL");
  if (dshGatewayUrl) {
    const address = new URL(dshGatewayUrl);
    if (
      !["http:", "https:"].includes(address.protocol) ||
      address.username ||
      address.password ||
      address.search ||
      address.hash
    ) {
      throw new Error(
        "CHISABOT_DSH_TOOL_GATEWAY_URL must be an HTTP(S) endpoint without credentials, query or fragment.",
      );
    }
  }

  const transcription = transcriptionConfig(environment);
  const desktopLocal = ["1", "true"].includes(
    (optional(environment, "CHISABOT_DESKTOP_LOCAL") ?? "").toLowerCase(),
  );
  const desktopLocalToken = optional(
    environment,
    "CHISABOT_DESKTOP_LOCAL_TOKEN",
  );
  if (desktopLocal) {
    if (!desktopLocalToken || desktopLocalToken.length < 32) {
      throw new Error(
        "CHISABOT_DESKTOP_LOCAL_TOKEN must be at least 32 characters when CHISABOT_DESKTOP_LOCAL=true",
      );
    }
  }
  const databaseUrl = required(environment, "DATABASE_URL");
  if (isPgliteUrl(databaseUrl)) {
    parsePgliteDataDir(databaseUrl);
  }
  const migrationsDir = optional(environment, "CHISABOT_MIGRATIONS_DIR");
  const opsMetricsPath = readOpsMetricsPath(environment);
  const singleUserEnv =
    desktopLocal && !optional(environment, "CHISABOT_SINGLE_USER")
      ? { ...environment, CHISABOT_SINGLE_USER: "true" }
      : environment;
  const singleUser = singleUserAllowed(singleUserEnv, auth !== undefined);
  const bindHost =
    optional(environment, "CHISABOT_BIND_HOST") ||
    (desktopLocal || singleUser ? "127.0.0.1" : "0.0.0.0");
  const rawHermeticReplay = optional(environment, "CHISABOT_HERMETIC_REPLAY");
  const hermeticReplay =
    rawHermeticReplay !== undefined
      ? validateHermeticReplayGate({
          environment,
          bindHost,
          databaseUrl,
          singleUser,
          hasAuth: auth !== undefined,
        })
      : undefined;

  return {
    port: serverPort(environment),
    transcription,
    speech: speechConfigFromEnv(environment),
    databaseUrl,
    databasePoolMax: databasePoolMax(environment),
    databaseStatementTimeoutMs: databaseTimeoutMs(
      environment,
      "DATABASE_STATEMENT_TIMEOUT_MS",
      25_000,
    ),
    databaseLockTimeoutMs: databaseTimeoutMs(
      environment,
      "DATABASE_LOCK_TIMEOUT_MS",
      5_000,
    ),
    keyEncryptionKey: keyEncryptionKey(environment),
    ...(kernel === "dsh"
      ? {
          dshKernel: {
            ...(dshTargetsFile
              ? { targetsFile: dshTargetsFile }
              : {
                  root:
                    optional(environment, "CHISABOT_DSH_ROOT") ?? ".data/dsh",
                }),
            ...(dshGatewayUrl
              ? { gatewayUrl: dshGatewayUrl.replace(/\/+$/, "") }
              : {}),
          },
        }
      : {}),
    ...(managedAgent ? { managedAgent } : {}),
    agentEndpointAllowedHosts: agentEndpointAllowedHosts(environment),
    deploymentId: optional(environment, "DEPLOYMENT_ID"),
    composioApiKey: optional(environment, "COMPOSIO_API_KEY"),
    publicUrl: (
      optional(environment, "CHISABOT_PUBLIC_URL") ?? auth?.baseUrl
    )?.replace(/\/+$/, ""),
    appUrl: (
      optional(environment, "CHISABOT_APP_URL") ??
      commaSeparated(environment, "TRUSTED_ORIGINS")[0] ??
      optional(environment, "CHISABOT_PUBLIC_URL") ??
      auth?.baseUrl
    )?.replace(/\/+$/, ""),
    tenantPackageDirectory:
      optional(environment, "TENANT_PACKAGE_DIR") ?? "../examples/zh-CN",
    runtime,
    agentStallTimeoutMs: agentStallTimeoutMs(environment),
    auditRetentionDays: auditRetentionDays(environment),
    localEventRetentionDays: localEventRetentionDays(environment),
    localEventRetentionKeepRuns: localEventRetentionKeepRuns(environment),
    usageEventRetentionDays: optionalRetentionDays(
      environment,
      "USAGE_EVENT_RETENTION_DAYS",
      90,
    ),
    conversationArtifactRetentionDays: optionalRetentionDays(
      environment,
      "CONVERSATION_ARTIFACT_RETENTION_DAYS",
      30,
    ),
    chatFileRetentionDays: optionalRetentionDays(
      environment,
      "CHAT_FILE_RETENTION_DAYS",
      90,
    ),
    dshSessionRetentionDays: optionalRetentionDays(
      environment,
      "DSH_SESSION_RETENTION_DAYS",
      30,
    ),
    chatFilesUserQuotaBytes: chatFilesUserQuotaBytes(environment),
    attachmentsUserQuotaBytes: attachmentsUserQuotaBytes(environment),
    oauth: { google },
    auth,
    singleUser,
    accessibility: accessibilityEnabled(environment),
    generativeUi: generativeUiEnabled(environment),
    replySources: ["1", "true"].includes(
      (optional(environment, "CHISABOT_REPLY_SOURCES") ?? "").toLowerCase(),
    ),
    accountsUi: !["0", "false"].includes(
      (optional(environment, "CHISABOT_ACCOUNTS_UI") ?? "").toLowerCase(),
    ),
    extras: parseChisabotExtras(optional(environment, "CHISABOT_EXTRAS")),
    externalApi: {
      enabled: booleanFlag(environment, "CHISABOT_EXTERNAL_API", false),
      rateLimitPerMinute: (() => {
        const raw = optional(
          environment,
          "CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE",
        );
        if (raw === undefined) {
          return EXTERNAL_API_DEFAULT_RATE_LIMIT_PER_MINUTE;
        }
        const value = Number(raw);
        if (!Number.isSafeInteger(value) || value < 0) {
          throw new Error(
            "CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE must be a non-negative integer",
          );
        }
        return value;
      })(),
    },
    ...(optional(environment, "APP_DIST_DIR")
      ? { appDistDir: optional(environment, "APP_DIST_DIR") as string }
      : {}),
    computer: computerConfig(environment),
    handoff: handoffCaps(environment),
    botFactory: botFactoryCaps(environment),
    ...(optional(environment, "AGENT_TOOL_TOKEN")
      ? { agentToolToken: optional(environment, "AGENT_TOOL_TOKEN") as string }
      : {}),
    ...(optional(environment, "CHISABOT_PUBLIC_URL")
      ? { rawPublicUrl: optional(environment, "CHISABOT_PUBLIC_URL") }
      : {}),
    bindHost,
    isTestRuntime: environment.NODE_ENV === "test",
    ...(environment.CHISABOT_UPDATER_DIR !== undefined
      ? { updaterDir: environment.CHISABOT_UPDATER_DIR }
      : {}),
    ...(environment.CHISABOT_SOURCE_DIR !== undefined
      ? { sourceDir: environment.CHISABOT_SOURCE_DIR }
      : {}),
    ...(environment.CHISABOT_PC_UPDATE_FEED_URL !== undefined
      ? { pcUpdateFeedUrl: environment.CHISABOT_PC_UPDATE_FEED_URL }
      : {}),
    push: {
      unifiedPushEnabled: ["1", "true", "yes"].includes(
        (
          optional(environment, "CHISABOT_PUSH_UNIFIEDPUSH_ENABLED") ?? ""
        ).toLowerCase(),
      ),
      contentFree: !["0", "false", "no"].includes(
        (optional(environment, "CHISABOT_PUSH_CONTENT_FREE") ?? "").toLowerCase(),
      ),
    },
    pcUpdateWatchIntervalMs: (() => {
      const raw = environment.CHISABOT_PC_UPDATE_WATCH_INTERVAL_MS;
      if (raw === undefined || raw.trim() === "") return 120_000;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) return 120_000;
      if (value === 0) return 0;
      return Math.min(Math.max(Math.round(value), 30_000), 3_600_000);
    })(),
    modelCatalogRefreshMinutes: (() => {
      const value = Number(environment.MODEL_CATALOG_REFRESH_MINUTES ?? 10);
      return Number.isFinite(value) && value >= 0
        ? Math.min(value, 24 * 60)
        : 10;
    })(),
    deviceAskDefaultsEnabled: environment.CHISABOT_DEVICE_ASK_DEFAULTS !== "0",
    ...(environment.CHISABOT_GITHUB_API_BASE !== undefined
      ? { githubApiBase: environment.CHISABOT_GITHUB_API_BASE }
      : {}),
    workerOrphanSweepEnabled: environment.CHISABOT_WORKER_ORPHAN_SWEEP !== "0",
    botThreadOrphanSweepEnabled:
      environment.CHISABOT_BOT_THREAD_ORPHAN_SWEEP !== "0",
    schedulesSweepEnabled: environment.CHISABOT_SCHEDULES_SWEEP !== "0",
    ...(optional(environment, "CHISABOT_TASK_CENTER_ROOTS")
      ? {
          taskCenterRootsRaw: optional(
            environment,
            "CHISABOT_TASK_CENTER_ROOTS",
          ),
        }
      : {}),
    taskCenterEnabled: environment.CHISABOT_TASK_CENTER !== "0",
    linkPreviewShotsEnabled: environment.CHISABOT_LINK_PREVIEW_SHOTS === "1",
    livePanelSweepEnabled: environment.CHISABOT_LIVE_PANEL_SWEEP !== "0",
    ...(environment.CHISABOT_DESKTOP_HOST_TOKEN !== undefined
      ? { desktopHostToken: environment.CHISABOT_DESKTOP_HOST_TOKEN }
      : {}),
    ...((optional(environment, "CHISABOT_INTERNAL_TOKEN") ??
    optional(environment, "CHISABOT_QUIESCE_TOKEN"))
      ? {
          internalQuiesceToken:
            optional(environment, "CHISABOT_INTERNAL_TOKEN") ??
            optional(environment, "CHISABOT_QUIESCE_TOKEN"),
        }
      : {}),
    trustForwardedHeaders: ["1", "true", "yes"].includes(
      (optional(environment, "CHISABOT_TRUST_PROXY") ?? "").toLowerCase(),
    ),
    ...(optional(environment, "CHISABOT_MODEL_OAUTH_FILE")
      ? { modelOauthFile: optional(environment, "CHISABOT_MODEL_OAUTH_FILE") }
      : {}),
    imEnabled: environment.CHISABOT_IM !== "0",
    releaseLocksOnStart: readReleaseLocksOnStart(environment),
    maxOutputTokens: readMaxOutputTokens(environment),
    profilesDir: readProfilesDir(environment),
    ...(readKubernetesClusterFromEnv(environment)
      ? { kubernetesCluster: readKubernetesClusterFromEnv(environment) }
      : {}),
    nodeBundlePath: readNodeBundlePath(environment),
    orphanSweepEnabled: readOrphanSweepEnabled(environment),
    modelFallback: readModelFallbackEnvTuning(environment),
    providerBaseUrls: {
      ...(environment.ANTHROPIC_BASE_URL !== undefined
        ? { anthropic: environment.ANTHROPIC_BASE_URL }
        : {}),
      ...(environment.OPENAI_BASE_URL !== undefined
        ? { openai: environment.OPENAI_BASE_URL }
        : {}),
    },
    managedAgentFlags: {
      hasToken: Boolean(environment.MANAGED_AGENT_TOKEN),
      hasPickedHarnessUrl: Boolean(environment.PICKED_HARNESS_URL),
      hasAgUiUrl: Boolean(environment.MANAGED_AGENT_AG_UI_URL),
    },
    livePanels: readLivePanelEnvFlags(environment),
    workers: readWorkerCaps(environment),
    localAgents: {
      ...(readAcpRegistryUrl(environment) !== undefined
        ? { acpRegistryUrl: readAcpRegistryUrl(environment) }
        : {}),
      ...(readServerAgentRootsRaw(environment) !== undefined
        ? { serverAgentRootsRaw: readServerAgentRootsRaw(environment) }
        : {}),
      ...readLocalAgentLimits(environment),
    },
    desktopLocal,
    ...(desktopLocalToken ? { desktopLocalToken } : {}),
    ...(migrationsDir ? { migrationsDir } : {}),
    ...(opsMetricsPath ? { opsMetricsPath } : {}),
    ...(hermeticReplay ? { hermeticReplay } : {}),
    environment: { ...environment },
  };
}

/** 默认隐藏、管理员可用 CHISABOT_EXTRAS 重新打开的功能（DESIGN.md §74）。 */
export const CHISABOT_EXTRAS = [
  "workflows",
  "plugins",
  "boundaries",
  "components",
] as const;
export type ChisabotExtra = (typeof CHISABOT_EXTRAS)[number];

/** `CHISABOT_EXTRAS=workflows,plugins` → 这两项；`all` → 全部；不认识的名字忽略。 */
export function parseChisabotExtras(
  value: string | undefined,
): ChisabotExtra[] {
  const names = (value ?? "")
    .split(/[\s,]+/)
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (names.includes("all")) return [...CHISABOT_EXTRAS];
  return CHISABOT_EXTRAS.filter((extra) => names.includes(extra));
}
