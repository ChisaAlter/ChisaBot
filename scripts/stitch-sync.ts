/**
 * ChisaBot -> Stitch Loop 自定义数据流同步脚本。
 *
 * 默认采集三条纯元数据/脱敏数据流并推送到绑定工作区（支持滚动原地刷新）：
 * 1. ops-health      (`chisabot_ops_health`)      — /api/admin/health + budgets.json 错误预算时序
 * 2. usage-analytics (`chisabot_usage_analytics`) — chisabot_usage_events 聚合（延迟/失败率/用量/成本，不含聊天内容与用户标识）
 * 3. engineering-ci  (`chisabot_engineering_ci`)  — GitHub OPEN PR / CI 结论与可选本地 check 摘要
 *
 * 用法：
 *   bun --env-file=.env scripts/stitch-sync.ts --dry-run
 *   bun --env-file=.env scripts/stitch-sync.ts
 *   bun --env-file=.env scripts/stitch-sync.ts --stream=engineering-ci --with-local-checks
 *   bun --env-file=.env scripts/stitch-sync.ts --mode=append --days=30
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildUsageAnalytics } from "../server/src/quotas/usage-analytics";
import type { UsageEventRecord } from "../server/src/quotas/usage-breakdown";
import type { UsageKind } from "../shared/admin-workbench";
import type { ResolvedReasoningEffort } from "../shared/model-routing";

type StreamName = "ops-health" | "usage-analytics" | "engineering-ci";
type SyncMode = "rolling" | "append";

type CliOptions = {
  streams: StreamName[];
  dryRun: boolean;
  mode: SyncMode;
  days: number;
  expireDays: number;
  withLocalChecks: boolean;
  environment: string;
  workspace?: string;
  jsonOutput: boolean;
  repo: string;
};

type LocalSyncState = {
  version: 1;
  workspace: string;
  contexts: Partial<
    Record<
      string,
      {
        contextId: string;
        updatedAt: string;
      }
    >
  >;
};

type ContextPayload = {
  stream: StreamName;
  dataSource: string;
  description: string;
  schema: string;
  data: Record<string, unknown>;
  annotations: Record<string, string>;
  expireTime: string;
};

type StitchContextSummary = {
  id?: string;
  dataSource?: string;
  description?: string;
  createTime?: string;
  name?: string;
};

type SyncStreamResult = {
  stream: StreamName;
  dataSource: string;
  action: "create" | "edit";
  contextId?: string;
  dryRun: boolean;
  ok: boolean;
  payloadBytes: number;
  summary: Record<string, unknown>;
  error?: string;
  stitchResponse?: unknown;
};

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..");
const STATE_PATH = path.join(ROOT, ".stitch", "sync-state.json");
const PROJECT_STITCH_CONFIG_PATH = path.join(ROOT, ".stitch.json");
const ALL_STREAMS: readonly StreamName[] = [
  "ops-health",
  "usage-analytics",
  "engineering-ci",
];
const VALID_USAGE_KINDS = new Set<UsageKind>([
  "chat",
  "summary",
  "classifier",
  "review",
  "test",
]);
const VALID_EFFORTS = new Set<ResolvedReasoningEffort>([
  "default",
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const MAX_USAGE_ROWS = 50_000;

function printHelp(): void {
  console.log(`ChisaBot Stitch Loop 数据流同步脚本

用法:
  bun --env-file=.env scripts/stitch-sync.ts [选项]

选项:
  --stream=<list>        指定数据流，逗号分隔：all | ops-health | usage-analytics | engineering-ci (默认: all)
  --dry-run              仅采集并用 stitch --dry-run 校验，不写入云端
  --mode=<rolling|append> rolling=原地刷新已有上下文(默认), append=每次新建切片
  --days=<N>             usage-analytics 统计天数窗口 (默认: 14)
  --expire-days=<N>      上下文过期天数 (默认: 30)
  --with-local-checks    在 engineering-ci 中附加运行本地 bun run check 摘要
  --env=<name>           环境标注 (默认: CHISABOT_STITCH_ENV 或 local)
  --workspace=<id>       显式指定 Stitch 工作区 ID (默认读取 .stitch.json)
  --repo=<owner/name>    GitHub 仓库 (默认: ChisaAlter/ChisaBot)
  --json                 输出结构化 JSON 结果
  -h, --help             显示帮助

常用环境变量:
  CHISABOT_BASE_URL           运行中 ChisaBot 地址 (默认 http://127.0.0.1:<SERVER_PORT|3001>)
  CHISABOT_ADMIN_COOKIE       访问 /api/admin/health 可选管理员 Cookie
  CHISABOT_OPS_METRICS_PATH   错误预算 budgets.json 路径 (默认探测 C:/workspace/.chisabot-ops/budgets.json)
  DATABASE_URL                PostgreSQL 连接串（只读聚合 chisabot_usage_events）
  STITCH_API_KEY              无头/定时任务可用 API Key 代替 OAuth 登录
`);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const streamTokens: string[] = [];
  let dryRun = false;
  let mode: SyncMode = "rolling";
  let days = 14;
  let expireDays = 30;
  let withLocalChecks = false;
  let environment = process.env.CHISABOT_STITCH_ENV?.trim() || "local";
  let workspace = process.env.STITCH_WORKSPACE?.trim() || undefined;
  let jsonOutput = false;
  let repo = "ChisaAlter/ChisaBot";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--with-local-checks") {
      withLocalChecks = true;
      continue;
    }
    if (arg === "--json") {
      jsonOutput = true;
      continue;
    }
    if (arg.startsWith("--stream=")) {
      streamTokens.push(arg.slice("--stream=".length));
      continue;
    }
    if (arg === "--stream" && argv[i + 1]) {
      streamTokens.push(argv[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (value === "rolling" || value === "append") mode = value;
      continue;
    }
    if (arg.startsWith("--days=")) {
      days = parsePositiveInt(arg.slice("--days=".length), 14);
      continue;
    }
    if (arg.startsWith("--expire-days=")) {
      expireDays = parsePositiveInt(arg.slice("--expire-days=".length), 30);
      continue;
    }
    if (arg.startsWith("--env=")) {
      environment = arg.slice("--env=".length).trim() || environment;
      continue;
    }
    if (arg.startsWith("--workspace=")) {
      workspace = arg.slice("--workspace=".length).trim() || workspace;
      continue;
    }
    if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length).trim() || repo;
    }
  }

  const parsedStreams = new Set<StreamName>();
  if (streamTokens.length === 0) {
    for (const s of ALL_STREAMS) parsedStreams.add(s);
  } else {
    for (const token of streamTokens) {
      for (const part of token.split(",")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        if (trimmed === "all") {
          for (const s of ALL_STREAMS) parsedStreams.add(s);
        } else if (
          trimmed === "ops-health" ||
          trimmed === "usage-analytics" ||
          trimmed === "engineering-ci"
        ) {
          parsedStreams.add(trimmed);
        } else {
          throw new Error(
            `未知数据流 "${trimmed}"，可选值: all, ops-health, usage-analytics, engineering-ci`,
          );
        }
      }
    }
  }

  return {
    streams: [...parsedStreams],
    dryRun,
    mode,
    days,
    expireDays,
    withLocalChecks,
    environment,
    workspace,
    jsonOutput,
    repo,
  };
}

function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  const hasProxy = Boolean(
    env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy,
  );
  if (hasProxy && !env.NODE_USE_ENV_PROXY) {
    env.NODE_USE_ENV_PROXY = "1";
  }
  return env;
}

async function runProcess(
  cmd: string[],
  options?: { cwd?: string; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const [command, ...args] = cmd;
  if (!command) {
    return { exitCode: 127, stdout: "", stderr: "Empty command" };
  }
  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options?.cwd ?? ROOT,
      env: buildChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (exitCode: number, extraStderr?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderrBase = Buffer.concat(stderrChunks).toString("utf8");
      const stderr = extraStderr
        ? `${stderrBase}${stderrBase ? "\n" : ""}${extraStderr}`
        : stderrBase;
      resolve({ exitCode, stdout, stderr });
    };

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      finish(127, err instanceof Error ? err.message : String(err));
    });
    child.on("close", (code) => {
      finish(typeof code === "number" ? code : 1);
    });

    if (options?.timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch { /* ignore: process already exited */ }
        finish(124, `Process timed out after ${options.timeoutMs}ms`);
      }, options.timeoutMs);
    }
  });
}

let cachedStitchCommandPrefix: string[] | null = null;

async function resolveStitchCommandPrefix(): Promise<string[]> {
  if (cachedStitchCommandPrefix) return cachedStitchCommandPrefix;
  if (process.env.STITCH_BIN?.trim()) {
    cachedStitchCommandPrefix = [process.env.STITCH_BIN.trim()];
    return cachedStitchCommandPrefix;
  }
  if (process.platform === "win32") {
    const candidates: string[] = [];
    if (process.env.APPDATA) {
      for (const entry of ["stitch.js", "cli.js"]) {
        candidates.push(
          path.join(
            process.env.APPDATA,
            "npm",
            "node_modules",
            "@google",
            "stitch",
            "dist",
            entry,
          ),
        );
      }
    }
    const npmRoot = await runProcess(["cmd", "/c", "npm", "root", "-g"], {
      timeoutMs: 8_000,
    }).catch(() => null);
    if (npmRoot && npmRoot.exitCode === 0) {
      const rootDir = npmRoot.stdout.trim();
      if (rootDir) {
        candidates.unshift(
          path.join(rootDir, "@google", "stitch", "dist", "stitch.js"),
          path.join(rootDir, "@google", "stitch", "dist", "cli.js"),
        );
      }
    }
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        cachedStitchCommandPrefix = ["node", candidate];
        return cachedStitchCommandPrefix;
      }
    }
  }
  cachedStitchCommandPrefix = ["stitch"];
  return cachedStitchCommandPrefix;
}

async function runStitch(args: string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  parsed?: unknown;
}> {
  const prefix = await resolveStitchCommandPrefix();
  const result = await runProcess([...prefix, ...args], {
    cwd: ROOT,
    timeoutMs: 60_000,
  });
  let parsed: unknown;
  const trimmed = result.stdout.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
  }
  return { ...result, parsed };
}

async function resolveWorkspaceId(explicit?: string): Promise<string> {
  if (explicit) return explicit;
  if (existsSync(PROJECT_STITCH_CONFIG_PATH)) {
    const raw = await readFile(PROJECT_STITCH_CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as { workspace?: unknown };
    if (typeof parsed.workspace === "string" && parsed.workspace.trim()) {
      return parsed.workspace.trim();
    }
  }
  throw new Error(
    "未找到 Stitch 工作区 ID，请先在项目目录执行 `stitch config set workspace <id>` 或传入 --workspace=<id>。",
  );
}

async function readLocalSyncState(workspace: string): Promise<LocalSyncState> {
  try {
    const raw = await readFile(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw) as LocalSyncState;
    if (parsed.version === 1 && parsed.workspace === workspace) {
      return parsed;
    }
  } catch {
    // 首次同步或状态文件不存在时使用空状态
  }
  return { version: 1, workspace, contexts: {} };
}

async function writeLocalSyncState(state: LocalSyncState): Promise<void> {
  await mkdir(path.dirname(STATE_PATH), { recursive: true });
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function listRemoteContexts(
  workspace: string,
): Promise<StitchContextSummary[]> {
  const res = await runStitch(["find", "contexts", "-w", workspace, "--json"]);
  if (res.exitCode !== 0 || !res.parsed || typeof res.parsed !== "object") {
    return [];
  }
  const data = (res.parsed as { data?: { items?: unknown } }).data;
  if (!data || !Array.isArray(data.items)) return [];
  return data.items as StitchContextSummary[];
}

async function readRepoMetadata(): Promise<{
  version: string;
  branch: string;
  gitSha: string;
}> {
  let version = "unknown";
  try {
    const pkg = JSON.parse(
      await readFile(path.join(ROOT, "package.json"), "utf8"),
    ) as { version?: string };
    if (pkg.version) version = pkg.version;
  } catch { /* ignore: version falls back to git describe */ }
  const [branchRes, shaRes] = await Promise.all([
    runProcess(["git", "-C", ROOT, "rev-parse", "--abbrev-ref", "HEAD"]),
    runProcess(["git", "-C", ROOT, "rev-parse", "--short", "HEAD"]),
  ]);
  return {
    version,
    branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : "unknown",
    gitSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() : "unknown",
  };
}

function computeExpireTime(expireDays: number): string {
  return new Date(Date.now() + expireDays * 86_400_000).toISOString();
}

function summarizeBudgetFile(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return { valid: false };
  const record = raw as {
    version?: unknown;
    savedAt?: unknown;
    totals?: Record<string, unknown>;
    minutes?: Record<string, Record<string, number>>;
  };
  const recentMinutes: Record<string, Record<string, number>> = {};
  if (record.minutes && typeof record.minutes === "object") {
    for (const [counter, buckets] of Object.entries(record.minutes)) {
      if (!buckets || typeof buckets !== "object") continue;
      const nonZero = Object.entries(buckets)
        .filter(([, count]) => typeof count === "number" && count > 0)
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, 60);
      if (nonZero.length > 0) {
        recentMinutes[counter] = Object.fromEntries(nonZero);
      }
    }
  }
  return {
    valid: true,
    version: record.version ?? null,
    savedAt: record.savedAt ?? null,
    totals: record.totals ?? {},
    nonZeroMinuteBuckets: recentMinutes,
  };
}

async function collectOpsHealth(
  options: CliOptions,
  repoMeta: { version: string; branch: string; gitSha: string },
): Promise<{ payload: ContextPayload; summary: Record<string, unknown> }> {
  const port = process.env.SERVER_PORT?.trim() || "3001";
  const baseUrl = (
    process.env.CHISABOT_BASE_URL?.trim() || `http://127.0.0.1:${port}`
  ).replace(/\/+$/, "");
  const healthUrl = `${baseUrl}/api/admin/health`;

  let liveEndpoint: Record<string, unknown>;
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (process.env.CHISABOT_ADMIN_COOKIE?.trim()) {
      headers.Cookie = process.env.CHISABOT_ADMIN_COOKIE.trim();
    } else if (
      baseUrl.startsWith("http://127.0.0.1") ||
      baseUrl.startsWith("http://localhost")
    ) {
      headers["X-ChisaBot-Local-Caller"] = "1";
    }
    const response = await fetch(healthUrl, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok || response.status === 503) {
      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      liveEndpoint = {
        reachable: true,
        url: healthUrl,
        httpStatus: response.status,
        report: body,
      };
    } else {
      liveEndpoint = {
        reachable: true,
        url: healthUrl,
        httpStatus: response.status,
        note:
          response.status === 401 || response.status === 403
            ? "Endpoint reachable but requires admin session (set CHISABOT_ADMIN_COOKIE)"
            : `Unexpected HTTP ${response.status}`,
      };
    }
  } catch (error) {
    liveEndpoint = {
      reachable: false,
      url: healthUrl,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const budgetCandidates = [
    process.env.CHISABOT_OPS_METRICS_PATH?.trim(),
    path.join(os.homedir(), ".chisabot-ops", "budgets.json"),
    "/workspace/.chisabot-ops/budgets.json",
    "C:/workspace/.chisabot-ops/budgets.json",
    path.join(ROOT, ".data", "budgets.json"),
  ].filter((candidate): candidate is string => Boolean(candidate));

  let budgetsFile: Record<string, unknown> = {
    found: false,
    searchedPaths: budgetCandidates,
  };
  for (const candidate of budgetCandidates) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(await readFile(candidate, "utf8")) as unknown;
      budgetsFile = {
        found: true,
        path: candidate,
        ...summarizeBudgetFile(parsed),
      };
      break;
    } catch (error) {
      budgetsFile = {
        found: true,
        path: candidate,
        valid: false,
        reason: error instanceof Error ? error.message : String(error),
      };
      break;
    }
  }

  const collectedAt = new Date().toISOString();
  const data = {
    collectedAt,
    environment: options.environment,
    appVersion: repoMeta.version,
    gitBranch: repoMeta.branch,
    gitSha: repoMeta.gitSha,
    liveEndpoint,
    budgetsFile,
  };

  return {
    payload: {
      stream: "ops-health",
      dataSource: "chisabot_ops_health",
      description: `ChisaBot 运行健康与错误预算快照 (${options.environment}, v${repoMeta.version}, ${collectedAt.slice(0, 16)}Z)`,
      schema:
        "JSON object with collectedAt, environment, appVersion, liveEndpoint (/api/admin/health status, checks for app/database/magpie/computer/dsh/assistant, budgets), and budgetsFile (persisted SEND_UNREACHABLE/SEND_HANG/SEND_REPLY_HANG/STREAM_DISCONNECT/SSRF_DENIED totals and non-zero minute rings).",
      data,
      annotations: {
        environment: options.environment,
        repo: options.repo,
        stream: "ops-health",
        collector: "scripts/stitch-sync.ts",
        gitSha: repoMeta.gitSha,
      },
      expireTime: computeExpireTime(options.expireDays),
    },
    summary: {
      liveEndpointReachable: Boolean(liveEndpoint.reachable),
      budgetsFound: Boolean(budgetsFile.found),
      totals:
        budgetsFile.totals && typeof budgetsFile.totals === "object"
          ? budgetsFile.totals
          : null,
    },
  };
}

type DbUsageRow = {
  id: string;
  owner_user_id: string;
  kind: string | null;
  model_id: string;
  effort: string | null;
  input_tokens: number | string;
  output_tokens: number | string;
  reasoning_tokens: number | string;
  created_at: Date | string;
  provider?: string | null;
  agent_id?: string | null;
  scenario?: string | null;
  duration_ms?: number | string | null;
  status?: string | null;
  error_kind?: string | null;
};

function toUsageEventRecord(row: DbUsageRow): UsageEventRecord {
  const kind =
    typeof row.kind === "string" && VALID_USAGE_KINDS.has(row.kind as UsageKind)
      ? (row.kind as UsageKind)
      : "chat";
  const effort =
    typeof row.effort === "string" &&
    VALID_EFFORTS.has(row.effort as ResolvedReasoningEffort)
      ? (row.effort as ResolvedReasoningEffort)
      : "default";
  return {
    id: String(row.id),
    ownerUserId: String(row.owner_user_id),
    kind,
    modelId: String(row.model_id),
    effort,
    inputTokens: Math.max(0, Number(row.input_tokens) || 0),
    outputTokens: Math.max(0, Number(row.output_tokens) || 0),
    reasoningTokens: Math.max(0, Number(row.reasoning_tokens) || 0),
    createdAt: new Date(row.created_at).toISOString(),
    provider: typeof row.provider === "string" ? row.provider.trim() : "",
    agentId: typeof row.agent_id === "string" ? row.agent_id.trim() : "",
    scenario: typeof row.scenario === "string" ? row.scenario.trim() : "",
    durationMs: Math.max(0, Number(row.duration_ms ?? 0) || 0),
    status: row.status === "error" ? "error" : "ok",
    errorKind: typeof row.error_kind === "string" ? row.error_kind.trim() : "",
  };
}

async function collectUsageAnalytics(
  options: CliOptions,
  repoMeta: { version: string; branch: string; gitSha: string },
): Promise<{ payload: ContextPayload; summary: Record<string, unknown> }> {
  const collectedAt = new Date().toISOString();
  const sinceIso = new Date(
    Date.now() - options.days * 86_400_000,
  ).toISOString();
  const dbUrl = process.env.DATABASE_URL?.trim() || "";
  const dbScheme = dbUrl ? dbUrl.split(":")[0] : "unconfigured";

  let databaseState: Record<string, unknown>;
  let analyticsReport: ReturnType<typeof buildUsageAnalytics> | null = null;
  let distinctActiveUsers = 0;
  let errorKindBreakdown: Array<{ errorKind: string; count: number }> = [];
  let dailyTrend: Array<{
    day: string;
    requests: number;
    errors: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
  }> = [];
  let truncated = false;

  if (!dbUrl?.startsWith("postgres")) {
    databaseState = {
      reachable: false,
      scheme: dbScheme,
      reason:
        "DATABASE_URL is missing or not a PostgreSQL URL; skipped direct SQL aggregation.",
    };
  } else if (typeof (globalThis as { Bun?: unknown }).Bun === "undefined") {
    databaseState = {
      reachable: false,
      scheme: dbScheme,
      reason:
        "Running under Node without Bun runtime; run with `bun --env-file=.env scripts/stitch-sync.ts` to execute PostgreSQL aggregation.",
    };
  } else {
    type BunSqlClient = {
      unsafe(query: string, params?: unknown[]): Promise<unknown>;
      close(): Promise<void>;
    };
    let client: BunSqlClient | null = null;
    try {
      const bunMod = (await import("bun")) as {
        SQL: new (opts: {
          url: string;
          max: number;
          connectionTimeout: number;
          idleTimeout: number;
        }) => BunSqlClient;
      };
      client = new bunMod.SQL({
        url: dbUrl,
        max: 1,
        connectionTimeout: 5,
        idleTimeout: 5,
      });
      const tableCheck = (await client.unsafe(
        "SELECT to_regclass('public.chisabot_usage_events') AS table_name",
      )) as Array<{ table_name: string | null }>;
      const hasTable = Boolean(tableCheck[0]?.table_name);
      if (!hasTable) {
        databaseState = {
          reachable: true,
          scheme: dbScheme,
          tableExists: false,
          rowCount: 0,
        };
      } else {
        const rows = (await client.unsafe(
          `SELECT id, owner_user_id, kind, model_id, effort,
                  input_tokens, output_tokens, reasoning_tokens, created_at,
                  provider, agent_id, scenario, duration_ms, status, error_kind
             FROM chisabot_usage_events
            WHERE created_at >= $1::timestamptz
            ORDER BY created_at DESC
            LIMIT ${MAX_USAGE_ROWS + 1}`,
          [sinceIso],
        )) as DbUsageRow[];
        truncated = rows.length > MAX_USAGE_ROWS;
        const limited = truncated ? rows.slice(0, MAX_USAGE_ROWS) : rows;
        const events = limited.map(toUsageEventRecord);

        const users = new Set<string>();
        const errorKinds = new Map<string, number>();
        const byDayMap = new Map<
          string,
          {
            day: string;
            requests: number;
            errors: number;
            inputTokens: number;
            outputTokens: number;
            reasoningTokens: number;
          }
        >();

        for (const event of events) {
          if (event.ownerUserId) users.add(event.ownerUserId);
          if (event.status === "error") {
            const label = event.errorKind || "unknown_error";
            errorKinds.set(label, (errorKinds.get(label) ?? 0) + 1);
          }
          const day = event.createdAt.slice(0, 10);
          const dayRow = byDayMap.get(day) ?? {
            day,
            requests: 0,
            errors: 0,
            inputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          };
          dayRow.requests += 1;
          if (event.status === "error") dayRow.errors += 1;
          dayRow.inputTokens += event.inputTokens;
          dayRow.outputTokens += event.outputTokens;
          dayRow.reasoningTokens += event.reasoningTokens;
          byDayMap.set(day, dayRow);
        }

        distinctActiveUsers = users.size;
        errorKindBreakdown = [...errorKinds.entries()]
          .map(([errorKind, count]) => ({ errorKind, count }))
          .sort(
            (a, b) =>
              b.count - a.count || a.errorKind.localeCompare(b.errorKind),
          )
          .slice(0, 30);
        dailyTrend = [...byDayMap.values()].sort((a, b) =>
          a.day.localeCompare(b.day),
        );

        const fullReport = buildUsageAnalytics(events);
        analyticsReport = {
          summary: fullReport.summary,
          byProvider: fullReport.byProvider.slice(0, 20),
          byModel: fullReport.byModel.slice(0, 30),
          byScenario: fullReport.byScenario.slice(0, 20),
          byKind: fullReport.byKind.slice(0, 10),
          byAgent: fullReport.byAgent.slice(0, 20),
        };
        databaseState = {
          reachable: true,
          scheme: dbScheme,
          tableExists: true,
          sampledRows: events.length,
          truncated,
        };
      }
    } catch (error) {
      databaseState = {
        reachable: false,
        scheme: dbScheme,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (client) {
        try {
          await client.close();
        } catch { /* ignore: best-effort close */ }
      }
    }
  }

  const data = {
    collectedAt,
    environment: options.environment,
    appVersion: repoMeta.version,
    windowDays: options.days,
    sinceIso,
    privacyGuarantee:
      "metadata_only_no_prompts_no_outputs_no_user_ids_no_secrets",
    database: databaseState,
    distinctActiveUsers,
    analytics: analyticsReport,
    errorKindBreakdown,
    dailyTrend,
  };

  return {
    payload: {
      stream: "usage-analytics",
      dataSource: "chisabot_usage_analytics",
      description: `ChisaBot 近 ${options.days} 天模型用量、失败率与延迟分析 (${options.environment}, ${collectedAt.slice(0, 16)}Z)`,
      schema:
        "Metadata-only LLM usage analytics from chisabot_usage_events: summary (requests, errors, failureRate, token totals, estimated costUsd/costCoverage, latency avg/p50/p95/max), breakdowns byProvider/byModel/byScenario/byKind/byAgent, errorKindBreakdown, and dailyTrend. No prompts, outputs, emails, or user IDs.",
      data,
      annotations: {
        environment: options.environment,
        repo: options.repo,
        stream: "usage-analytics",
        windowDays: String(options.days),
        collector: "scripts/stitch-sync.ts",
      },
      expireTime: computeExpireTime(options.expireDays),
    },
    summary: {
      databaseReachable: Boolean(databaseState.reachable),
      requests: analyticsReport?.summary.requests ?? 0,
      errors: analyticsReport?.summary.errors ?? 0,
      p95Ms: analyticsReport?.summary.latency.p95Ms ?? 0,
    },
  };
}

type GhPrRow = {
  number: number;
  title: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  mergeable?: string;
  reviewDecision?: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  headRefName: string;
  baseRefName: string;
  author?: { login?: string };
  statusCheckRollup?: Array<{
    __typename?: string;
    name?: string;
    context?: string;
    status?: string;
    conclusion?: string;
    state?: string;
  }>;
};

type GhRunRow = {
  databaseId: number;
  workflowName: string;
  displayTitle: string;
  headBranch: string;
  event: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  updatedAt: string;
  url: string;
};

function summarizePrChecks(rollup: GhPrRow["statusCheckRollup"]): {
  total: number;
  pass: number;
  fail: number;
  pending: number;
  failedNames: string[];
} {
  const checks = Array.isArray(rollup) ? rollup : [];
  let pass = 0;
  let fail = 0;
  let pending = 0;
  const failedNames: string[] = [];

  for (const item of checks) {
    const label = item.name || item.context || "unnamed";
    const conclusion = (item.conclusion || item.state || "").toUpperCase();
    const status = (item.status || "").toUpperCase();
    if (
      conclusion === "SUCCESS" ||
      conclusion === "NEUTRAL" ||
      conclusion === "SKIPPED"
    ) {
      pass += 1;
    } else if (
      conclusion === "FAILURE" ||
      conclusion === "TIMED_OUT" ||
      conclusion === "ACTION_REQUIRED" ||
      conclusion === "CANCELLED" ||
      conclusion === "ERROR" ||
      conclusion === "STARTUP_FAILURE"
    ) {
      fail += 1;
      failedNames.push(label);
    } else if (status && status !== "COMPLETED") {
      pending += 1;
    } else if (conclusion === "PENDING" || conclusion === "EXPECTED") {
      pending += 1;
    } else {
      pending += 1;
    }
  }
  return {
    total: checks.length,
    pass,
    fail,
    pending,
    failedNames: failedNames.slice(0, 15),
  };
}

async function runOptionalLocalChecks(): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const res = await runProcess(["bun", "run", "check"], {
    cwd: ROOT,
    timeoutMs: 180_000,
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const tailLines = combined ? combined.split(/\r?\n/).slice(-30) : [];
  return {
    ran: true,
    command: "bun run check",
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    durationMs: Date.now() - startedAt,
    outputTail: res.exitCode === 0 ? [] : tailLines,
  };
}

async function collectEngineeringCi(
  options: CliOptions,
  repoMeta: { version: string; branch: string; gitSha: string },
): Promise<{ payload: ContextPayload; summary: Record<string, unknown> }> {
  const collectedAt = new Date().toISOString();

  const [prRes, runRes] = await Promise.all([
    runProcess(
      [
        "gh",
        "pr",
        "list",
        "--repo",
        options.repo,
        "--state",
        "open",
        "--limit",
        "30",
        "--json",
        "number,title,isDraft,createdAt,updatedAt,mergeable,reviewDecision,additions,deletions,changedFiles,headRefName,baseRefName,author,statusCheckRollup",
      ],
      { timeoutMs: 25_000 },
    ),
    runProcess(
      [
        "gh",
        "run",
        "list",
        "--repo",
        options.repo,
        "--limit",
        "25",
        "--json",
        "databaseId,workflowName,displayTitle,headBranch,event,status,conclusion,createdAt,updatedAt,url",
      ],
      { timeoutMs: 25_000 },
    ),
  ]);

  let openPrs: Array<Record<string, unknown>> = [];
  let prError: string | null = null;
  if (prRes.exitCode === 0) {
    try {
      const parsed = JSON.parse(prRes.stdout) as GhPrRow[];
      openPrs = parsed.map((pr) => ({
        number: pr.number,
        title: pr.title,
        isDraft: pr.isDraft,
        author: pr.author?.login ?? "unknown",
        headRefName: pr.headRefName,
        baseRefName: pr.baseRefName,
        mergeable: pr.mergeable ?? "UNKNOWN",
        reviewDecision: pr.reviewDecision ?? "",
        changedFiles: pr.changedFiles,
        additions: pr.additions,
        deletions: pr.deletions,
        createdAt: pr.createdAt,
        updatedAt: pr.updatedAt,
        checks: summarizePrChecks(pr.statusCheckRollup),
      }));
    } catch (error) {
      prError = error instanceof Error ? error.message : String(error);
    }
  } else {
    prError = prRes.stderr.trim() || `gh pr list exited ${prRes.exitCode}`;
  }

  let recentWorkflowSummary: Record<string, unknown> = {};
  let recentFailedRuns: Array<Record<string, unknown>> = [];
  let runsError: string | null = null;
  if (runRes.exitCode === 0) {
    try {
      const runs = JSON.parse(runRes.stdout) as GhRunRow[];
      const byWorkflow = new Map<
        string,
        { total: number; success: number; failure: number; other: number }
      >();
      for (const run of runs) {
        const key = run.workflowName || "unknown";
        const stats = byWorkflow.get(key) ?? {
          total: 0,
          success: 0,
          failure: 0,
          other: 0,
        };
        stats.total += 1;
        if (run.conclusion === "success") {
          stats.success += 1;
        } else if (
          run.conclusion === "failure" ||
          run.conclusion === "timed_out" ||
          run.conclusion === "startup_failure"
        ) {
          stats.failure += 1;
        } else {
          stats.other += 1;
        }
        byWorkflow.set(key, stats);
      }
      recentWorkflowSummary = {
        sampledRuns: runs.length,
        byWorkflow: Object.fromEntries(byWorkflow.entries()),
      };
      recentFailedRuns = runs
        .filter(
          (run) =>
            run.conclusion === "failure" ||
            run.conclusion === "timed_out" ||
            run.conclusion === "startup_failure",
        )
        .slice(0, 10)
        .map((run) => ({
          id: run.databaseId,
          workflowName: run.workflowName,
          displayTitle: run.displayTitle,
          headBranch: run.headBranch,
          event: run.event,
          conclusion: run.conclusion,
          createdAt: run.createdAt,
          url: run.url,
        }));
    } catch (error) {
      runsError = error instanceof Error ? error.message : String(error);
    }
  } else {
    runsError = runRes.stderr.trim() || `gh run list exited ${runRes.exitCode}`;
  }

  const localChecks = options.withLocalChecks
    ? await runOptionalLocalChecks()
    : { ran: false, note: "Pass --with-local-checks to include bun run check" };

  const data = {
    collectedAt,
    repo: options.repo,
    appVersion: repoMeta.version,
    localBranch: repoMeta.branch,
    localGitSha: repoMeta.gitSha,
    openPullRequests: {
      count: openPrs.length,
      error: prError,
      items: openPrs,
    },
    workflowRuns: {
      error: runsError,
      summary: recentWorkflowSummary,
      recentFailures: recentFailedRuns,
    },
    localChecks,
  };

  return {
    payload: {
      stream: "engineering-ci",
      dataSource: "chisabot_engineering_ci",
      description: `ChisaBot OPEN PR、CI 流水线与工程质量快照 (${options.repo}, ${openPrs.length} open PRs, ${collectedAt.slice(0, 16)}Z)`,
      schema:
        "JSON object containing openPullRequests (number, title, draft/mergeable/reviewDecision, diff stats, check rollup pass/fail/pending and failedNames), workflowRuns (per-workflow success/failure counts over last 25 runs plus recentFailures), and optional localChecks (bun run check exit status).",
      data,
      annotations: {
        environment: options.environment,
        repo: options.repo,
        stream: "engineering-ci",
        collector: "scripts/stitch-sync.ts",
        gitSha: repoMeta.gitSha,
      },
      expireTime: computeExpireTime(options.expireDays),
    },
    summary: {
      openPrCount: openPrs.length,
      recentFailureCount: recentFailedRuns.length,
      localChecksRan: Boolean(options.withLocalChecks),
    },
  };
}

function extractContextId(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as {
    id?: unknown;
    data?: { id?: unknown; name?: unknown };
    name?: unknown;
  };
  if (typeof record.data?.id === "string" && record.data.id) {
    return record.data.id;
  }
  if (typeof record.id === "string" && record.id) {
    return record.id;
  }
  const name =
    typeof record.data?.name === "string"
      ? record.data.name
      : typeof record.name === "string"
        ? record.name
        : "";
  if (name.includes("/contexts/")) {
    return name.split("/contexts/").pop();
  }
  return undefined;
}

async function publishContext(params: {
  workspace: string;
  payload: ContextPayload;
  existingContextId?: string;
  dryRun: boolean;
  summary: Record<string, unknown>;
}): Promise<SyncStreamResult> {
  const { workspace, payload, existingContextId, dryRun, summary } = params;
  const body = {
    dataSource: payload.dataSource,
    description: payload.description,
    schema: payload.schema,
    data: payload.data,
    annotations: payload.annotations,
    expireTime: payload.expireTime,
  };
  const bodyJson = JSON.stringify(body);
  const payloadBytes = Buffer.byteLength(bodyJson, "utf8");
  const action: "create" | "edit" = existingContextId ? "edit" : "create";

  const args =
    action === "edit" && existingContextId
      ? [
          "edit",
          "context",
          existingContextId,
          "-w",
          workspace,
          "--json",
          bodyJson,
        ]
      : ["create", "context", "-w", workspace, "--json", bodyJson];

  if (dryRun) {
    args.push("--dry-run");
  }

  const res = await runStitch(args);
  const ok =
    res.exitCode === 0 &&
    !(
      res.parsed &&
      typeof res.parsed === "object" &&
      "success" in res.parsed &&
      (res.parsed as { success?: unknown }).success === false
    );

  const returnedId = extractContextId(res.parsed) ?? existingContextId;

  return {
    stream: payload.stream,
    dataSource: payload.dataSource,
    action,
    contextId: returnedId,
    dryRun,
    ok,
    payloadBytes,
    summary,
    error: ok
      ? undefined
      : res.stderr.trim() ||
        res.stdout.trim() ||
        `stitch exited ${res.exitCode}`,
    stitchResponse: res.parsed,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const workspace = await resolveWorkspaceId(options.workspace);
  const repoMeta = await readRepoMetadata();
  const localState = await readLocalSyncState(workspace);

  const remoteBySource = new Map<string, string>();
  if (options.mode === "rolling") {
    const remoteContexts = await listRemoteContexts(workspace);
    for (const item of remoteContexts) {
      if (item.dataSource && item.id && !remoteBySource.has(item.dataSource)) {
        remoteBySource.set(item.dataSource, item.id);
      }
    }
  }

  const collectors: Array<
    Promise<{ payload: ContextPayload; summary: Record<string, unknown> }>
  > = [];
  for (const stream of options.streams) {
    if (stream === "ops-health") {
      collectors.push(collectOpsHealth(options, repoMeta));
    } else if (stream === "usage-analytics") {
      collectors.push(collectUsageAnalytics(options, repoMeta));
    } else if (stream === "engineering-ci") {
      collectors.push(collectEngineeringCi(options, repoMeta));
    }
  }

  const collected = await Promise.all(collectors);
  const results: SyncStreamResult[] = [];

  for (const item of collected) {
    const knownId =
      options.mode === "rolling"
        ? (localState.contexts[item.payload.dataSource]?.contextId ??
          remoteBySource.get(item.payload.dataSource))
        : undefined;

    const result = await publishContext({
      workspace,
      payload: item.payload,
      existingContextId: knownId,
      dryRun: options.dryRun,
      summary: item.summary,
    });
    results.push(result);

    if (!options.dryRun && result.ok && result.contextId) {
      localState.contexts[item.payload.dataSource] = {
        contextId: result.contextId,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  if (!options.dryRun && results.some((r) => r.ok)) {
    await writeLocalSyncState(localState);
  }

  const allOk = results.every((r) => r.ok);
  if (options.jsonOutput) {
    console.log(
      JSON.stringify(
        {
          ok: allOk,
          workspace,
          mode: options.mode,
          dryRun: options.dryRun,
          results: results.map(({ stitchResponse: _ignored, ...rest }) => rest),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `[stitch-sync] workspace=${workspace} mode=${options.mode} dryRun=${String(options.dryRun)}`,
    );
    for (const r of results) {
      const statusTag = r.ok ? "OK" : "FAIL";
      console.log(
        `  - ${statusTag} ${r.stream} (${r.dataSource}) action=${r.action} id=${r.contextId ?? "-"} bytes=${r.payloadBytes} summary=${JSON.stringify(r.summary)}`,
      );
      if (r.error) {
        console.error(`    error: ${r.error}`);
      }
    }
  }

  if (!allOk) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
