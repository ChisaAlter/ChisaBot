import { createReadStream, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  classifyAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  unsupportedImageReason,
} from "../../../shared/attachments";
import {
  type CompanionAttachedTabContext,
  type CompanionBootstrapResponse,
  type CompanionExtensionDownloadMeta,
  type CompanionSettingsPatch,
  type CompanionStateReport,
  isBrowserPermissionTier,
  MAX_COMPANION_ATTACHED_TABS,
  normalizeBlockedDomains,
} from "../../../shared/browser-companion";
import { isValidE2eePublicKey } from "../../../shared/device-e2ee";
import {
  BROWSER_EXTENSION_PLATFORM,
  DEVICE_CAPABILITIES,
  type DeviceApprovalView,
  type DeviceCapabilities,
  FULL_ACCESS_DURATIONS,
  FULL_ACCESS_FOREVER,
  type FullAccessDuration,
  isBrowserExtensionPlatform,
} from "../../../shared/devices";
import { type AuditStore, recordAuditEvent } from "../audit";
import {
  gatewayClientIp,
  localCallerAuthorized,
  trustUnsignedLocal,
} from "../auth/gateway-identity";
import { type AppVariables, requireAdmin } from "../auth/guards";
import { sniffMimeType } from "../channels/attachment-mime";
import { MAX_INLINED_BYTES_PER_RUN } from "../channels/attachment-parts";
import { upgradeWebSocket } from "../channels/socket";
import { logger } from "../lib/logger";
import { sha256Hex } from "../lib/runtime-helpers";
import { type GrantedTool, REFUSAL_MARKER } from "../plugins/tools";
import {
  liveConnections,
  liveDisconnectWsClose,
} from "../security/http-hardening";
import type { BrowserCompanionService } from "./browser-companion";
import { type DeviceHub, DeviceRefusedError, describeChange } from "./hub";
import { installScript, readNodeBundle } from "./node-install";
import {
  createPairingStore,
  discoverAlternateOrigins,
  isMobilePlatform,
  type PairingStore,
} from "./pairing";
import type { PcReleaseCheckResult } from "./pc-release-watcher";
import {
  type DevicePatch,
  type DeviceRecord,
  type DeviceStore,
  fullAccessActive,
} from "./store";

const NODE_PLATFORMS = new Set([
  "linux",
  "darwin",
  "win32",
  "freebsd",
  "openbsd",
  "sunos",
  "aix",
]);

const EXTENSION_ZIP_FILENAME = "chisabot-chrome-extension.zip";
const EXTENSION_DOWNLOAD_URL = "/api/devices/extension/download";
const SHOT_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

export type CompanionSendAttachment = {
  name: string;
  mimeType: string;
  kind: "image" | "text";
  base64: string;
  bytes: Buffer;
};

export type CompanionOpenThreadResult = {
  channelId: string;
  threadId: string;
  botId: string;
  botName: string;
  running: boolean;
  runId?: string;
  messages: unknown[];
  history?: unknown[];
};

export type CompanionRouteBridge = {
  bootstrap(device: DeviceRecord): Promise<
    CompanionBootstrapResponse & {
      pendingApprovals?: DeviceApprovalView[];
      approvals?: DeviceApprovalView[];
      state?: CompanionStateReport | null;
    }
  >;
  openThread(
    device: DeviceRecord,
    input: { botId?: string; threadId?: string; fresh?: boolean; refreshOnly?: boolean },
  ): Promise<
    | { ok: true; data: CompanionOpenThreadResult }
    | { ok: false; status: 400 | 403 | 404 | 409 | 500; error: string }
  >;
  send(
    device: DeviceRecord,
    input: {
      botId?: string;
      threadId?: string;
      text: string;
      messageId?: string;
      runId?: string;
      attached?: boolean;
      attachedTab?: CompanionAttachedTabContext | null;
      attachedTabs?: CompanionAttachedTabContext[];
      attachments?: CompanionSendAttachment[];
      wantsStream: boolean;
    },
  ): Promise<
    | { ok: true; response: Response }
    | { ok: true; status: 200 | 202; body: Record<string, unknown> }
    | {
        ok: false;
        status: 400 | 403 | 404 | 409 | 429 | 503 | 500;
        error: string;
      }
  >;
  events(
    device: DeviceRecord,
    input: {
      threadId: string;
      agentId?: string;
      commandId?: string;
      snapshotAfter?: unknown;
    },
  ): Promise<
    | { ok: true; response: Response }
    | { ok: false; status: 400 | 403 | 404 | 500; error: string }
  >;
  stop(
    device: DeviceRecord,
    input: { threadId?: string; runId?: string; commandId?: string; detach?: boolean },
  ): Promise<
    | { ok: true; stopped: boolean }
    | { ok: false; status: 400 | 403 | 404 | 500; error: string }
  >;
  decideConfirmation?(
    ownerUserId: string,
    requestId: string,
    decision: "approve" | "deny",
  ): Promise<boolean>;
  readShot?(
    ownerUserId: string,
    shotId: string,
  ): Promise<{ mime: string; data: Uint8Array; url: string | null } | null>;
};

const BASE64_BODY_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function parseCompanionAttachments(
  raw: unknown,
):
  | { ok: true; attachments: CompanionSendAttachment[] }
  | { ok: false; status: 400 | 413 | 415; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, attachments: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, status: 400, error: "attachments 必须是数组。" };
  }
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      status: 400,
      error: `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MESSAGE} 个文件。`,
    };
  }

  const parsed: CompanionSendAttachment[] = [];
  let totalBytes = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, status: 400, error: "附件项格式无效。" };
    }
    const obj = entry as Record<string, unknown>;
    const rawName =
      typeof obj.name === "string" && obj.name.trim()
        ? obj.name.trim().slice(0, 200)
        : `attachment-${i + 1}`;
    const claimedMime =
      typeof obj.mimeType === "string" ? obj.mimeType.trim().slice(0, 120) : "";
    if (typeof obj.data !== "string" || !obj.data.trim()) {
      return {
        ok: false,
        status: 400,
        error: `附件「${rawName}」缺少有效的 base64 数据。`,
      };
    }

    const stripped = obj.data
      .trim()
      .replace(/^data:[^;,]+;base64,/i, "")
      .replace(/\s+/g, "");
    if (
      !stripped ||
      stripped.length % 4 === 1 ||
      !BASE64_BODY_RE.test(stripped)
    ) {
      return {
        ok: false,
        status: 400,
        error: `附件「${rawName}」的 base64 编码无效。`,
      };
    }

    const bytes = Buffer.from(stripped, "base64");
    if (bytes.byteLength === 0) {
      return {
        ok: false,
        status: 400,
        error: `附件「${rawName}」内容为空。`,
      };
    }

    const sniffedMime = sniffMimeType(bytes, claimedMime);
    const kind = classifyAttachment(sniffedMime);
    if (kind === "unsupported-image") {
      return {
        ok: false,
        status: 415,
        error: unsupportedImageReason(rawName, sniffedMime),
      };
    }
    if (kind === "unsupported") {
      return {
        ok: false,
        status: 415,
        error: `附件「${rawName}」格式不受支持（${sniffedMime || "未知类型"}）。仅支持 JPG/PNG/GIF/WebP 图片和 TXT/MD/CSV/JSON 文本文件。`,
      };
    }
    if (kind === "image" && bytes.byteLength > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        status: 413,
        error: `图片「${rawName}」超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB 大小限制。`,
      };
    }
    if (kind === "text" && bytes.byteLength > MAX_FILE_BYTES) {
      return {
        ok: false,
        status: 413,
        error: `文件「${rawName}」超过 ${Math.round(MAX_FILE_BYTES / (1024 * 1024))}MB 大小限制。`,
      };
    }

    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_INLINED_BYTES_PER_RUN) {
      return {
        ok: false,
        status: 413,
        error: `本条消息附件总大小超过 ${Math.round(MAX_INLINED_BYTES_PER_RUN / (1024 * 1024))}MB 上限，请减少附件数量或压缩后再试。`,
      };
    }

    parsed.push({
      name: rawName,
      mimeType: sniffedMime,
      kind,
      base64: bytes.toString("base64"),
      bytes,
    });
  }

  return { ok: true, attachments: parsed };
}

function parseAttachedTab(
  raw: unknown,
): CompanionAttachedTabContext | null | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.tabId !== "number" ||
    !Number.isInteger(obj.tabId) ||
    obj.tabId < 0
  ) {
    return "invalid";
  }
  const url = typeof obj.url === "string" ? obj.url.slice(0, 4000) : "";
  const title = typeof obj.title === "string" ? obj.title.slice(0, 300) : "";
  return {
    tabId: obj.tabId,
    url,
    title,
    ...(typeof obj.windowId === "number" && Number.isInteger(obj.windowId)
      ? { windowId: obj.windowId }
      : {}),
    ...(typeof obj.favIconUrl === "string"
      ? { favIconUrl: obj.favIconUrl.slice(0, 1000) }
      : {}),
    ...(typeof obj.groupId === "number" && Number.isInteger(obj.groupId)
      ? { groupId: obj.groupId }
      : {}),
  };
}

function parseAttachedTabs(
  raw: unknown,
): CompanionAttachedTabContext[] | undefined | "invalid" {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return "invalid";
  const result: CompanionAttachedTabContext[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    const parsed = parseAttachedTab(item);
    if (!parsed || parsed === "invalid") return "invalid";
    if (seen.has(parsed.tabId)) continue;
    seen.add(parsed.tabId);
    result.push(parsed);
    if (result.length >= MAX_COMPANION_ATTACHED_TABS) break;
  }
  return result;
}

function parseCompanionSettingsPatch(
  body: Record<string, unknown>,
): CompanionSettingsPatch | string {
  const patch: CompanionSettingsPatch = {};
  if (body.tier !== undefined) {
    if (!isBrowserPermissionTier(body.tier))
      return "权限档位无效（仅支持 observe / cautious / full）。";
    patch.tier = body.tier;
  }
  if (body.blockedDomains !== undefined) {
    if (
      !Array.isArray(body.blockedDomains) ||
      !body.blockedDomains.every((item) => typeof item === "string")
    ) {
      return "站点黑名单必须是字符串数组。";
    }
    patch.blockedDomains = normalizeBlockedDomains(body.blockedDomains);
  }
  if (body.allowRemoteDispatch !== undefined) {
    if (typeof body.allowRemoteDispatch !== "boolean")
      return "allowRemoteDispatch 必须是布尔值。";
    patch.allowRemoteDispatch = body.allowRemoteDispatch;
  }
  if (body.attached !== undefined) {
    if (typeof body.attached !== "boolean") return "attached 必须是布尔值。";
    patch.attached = body.attached;
  }
  if (body.attachedTabId !== undefined) {
    if (
      body.attachedTabId !== null &&
      (typeof body.attachedTabId !== "number" ||
        !Number.isInteger(body.attachedTabId) ||
        body.attachedTabId < 0)
    ) {
      return "attachedTabId 必须是非负整数或 null。";
    }
    patch.attachedTabId = body.attachedTabId;
  }
  if (body.tabGroupId !== undefined) {
    if (
      body.tabGroupId !== null &&
      (typeof body.tabGroupId !== "number" ||
        !Number.isInteger(body.tabGroupId) ||
        body.tabGroupId < 0)
    ) {
      return "tabGroupId 必须是非负整数或 null。";
    }
    patch.tabGroupId = body.tabGroupId;
  }
  if (body.selectedBotId !== undefined) {
    if (body.selectedBotId !== null && typeof body.selectedBotId !== "string") {
      return "selectedBotId 必须是字符串或 null。";
    }
    patch.selectedBotId =
      typeof body.selectedBotId === "string"
        ? body.selectedBotId.trim() || null
        : null;
  }
  if (body.paused !== undefined) {
    if (typeof body.paused !== "boolean") return "paused 必须是布尔值。";
    patch.paused = body.paused;
  }
  return patch;
}

/**
 * /api/devices。
 *
 * 两类调用方：
 *  - 已登录的人（网页 / 手机 / PC 客户端里的聊天窗口）：requireUser，管理自己的设备；管理员可看全部。
 *  - PC 节点本身：/agent/*，用登记时拿到的设备令牌（请求头 X-Device-Token）。公网网关对 /api/devices/agent/
 *    不做会话校验，所以这里的令牌校验就是这条路唯一的门，失败要限速。
 */

type Variables = AppVariables & { device: DeviceRecord };

const failures = new Map<string, { count: number; until: number }>();
const FAIL_LIMIT = 20;
const FAIL_WINDOW_MS = 10 * 60_000;

/** 真实客户端 IP：和 IM 等其他限速同一个取法（gatewayClientIp，仅可信代理对端才采信转发头）。 */
function clientIp(context: { req: { raw: Request }; env?: unknown }): string | null {
  return gatewayClientIp(context.req.raw.headers, {
    remoteAddress:
      (context.env as { remoteAddress?: string } | undefined)?.remoteAddress ??
      null,
  });
}

function limited(ip: string | null) {
  const entry = failures.get(ip ?? "?");
  return !!entry && entry.until > Date.now() && entry.count >= FAIL_LIMIT;
}

function fail(ip: string | null) {
  const key = ip ?? "?";
  const entry = failures.get(key);
  if (!entry || entry.until < Date.now())
    failures.set(key, { count: 1, until: Date.now() + FAIL_WINDOW_MS });
  else entry.count++;
  if (failures.size > 5000) failures.clear();
}

const pairAttempts = new Map<string, { count: number; until: number }>();
const PAIR_LIMIT = 30;

function pairLimited(ip: string | null) {
  const entry = pairAttempts.get(ip ?? "?");
  return !!entry && entry.until > Date.now() && entry.count >= PAIR_LIMIT;
}

function countPair(ip: string | null) {
  const key = ip ?? "?";
  const entry = pairAttempts.get(key);
  if (!entry || entry.until < Date.now())
    pairAttempts.set(key, { count: 1, until: Date.now() + FAIL_WINDOW_MS });
  else entry.count++;
  if (pairAttempts.size > 5000) pairAttempts.clear();
}

function parsePatch(body: unknown): DevicePatch | string {
  if (!body || typeof body !== "object") return "请求格式无效。";
  const input = body as Record<string, unknown>;
  const patch: DevicePatch = {};
  if (input.name !== undefined) {
    if (typeof input.name !== "string" || !input.name.trim())
      return "名称不能为空。";
    patch.name = input.name;
  }
  if (input.capabilities !== undefined) {
    if (!input.capabilities || typeof input.capabilities !== "object")
      return "能力设置无效。";
    const caps: Partial<DeviceCapabilities> = {};
    for (const [key, value] of Object.entries(
      input.capabilities as Record<string, unknown>,
    )) {
      if (!(DEVICE_CAPABILITIES as readonly string[]).includes(key))
        return `未知能力：${key}`;
      if (value !== "off" && value !== "ask" && value !== "allow")
        return `能力 ${key} 的取值无效。`;
      caps[key as keyof DeviceCapabilities] = value;
    }
    patch.capabilities = caps;
  }
  if (input.allowedRoots !== undefined) {
    if (!Array.isArray(input.allowedRoots)) return "允许的文件夹必须是列表。";
    patch.allowedRoots = input.allowedRoots.map(String);
  }
  if (input.paused !== undefined) {
    if (typeof input.paused !== "boolean") return "紧急停止的取值无效。";
    patch.paused = input.paused;
  }
  if (input.botIds !== undefined) {
    if (!Array.isArray(input.botIds)) return "机器人列表无效。";
    patch.botIds = input.botIds.map(String);
  }
  // 完全访问：只有这里能打开——设备主人在网页上，机器人没有任何工具能调到这里。
  if (input.fullAccess !== undefined) {
    if (input.fullAccess === "off") patch.fullAccessUntil = null;
    else if (
      typeof input.fullAccess === "string" &&
      input.fullAccess in FULL_ACCESS_DURATIONS
    ) {
      const ms = FULL_ACCESS_DURATIONS[input.fullAccess as FullAccessDuration];
      patch.fullAccessUntil =
        ms === null
          ? FULL_ACCESS_FOREVER
          : new Date(Date.now() + ms).toISOString();
    } else return "完全访问的时长无效（1h / 24h / permanent / off）。";
  }
  return patch;
}

function hasJsonBody(headers: Headers): boolean {
  const length = headers.get("content-length");
  if (length !== null) {
    const bytes = Number(length.trim());
    if (!Number.isFinite(bytes) || bytes <= 0) return false;
  }
  return Boolean(
    headers.get("content-type")?.toLowerCase().includes("application/json"),
  );
}

// 无 JSON 请求体时跳过 req.json()，避免流式代理下等待 EOF 超时；同时过滤 JSON 数组等非对象载荷。
async function readJsonObject(req: {
  raw: Request;
  json: () => Promise<unknown>;
}): Promise<Record<string, unknown> | null> {
  if (!hasJsonBody(req.raw.headers)) return null;
  const parsed = await req.json().catch(() => null);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

export function createDeviceRoutes(options: {
  store: DeviceStore;
  hub: DeviceHub;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  auditStore?: AuditStore;
  /** 这个人跑某个机器人时会拿到的设备工具（与聊天里完全同一条路径，index.ts 的 deviceToolsFor）。 */
  toolsFor?: (actorId: string, botId: string) => Promise<GrantedTool[]>;
  /** 手机扫码绑定的一次性绑定码（默认放在本进程内存里）。 */
  pairing?: PairingStore;
  /** 网页构建目录：服务器节点程序 node-agent/chisabot-node.cjs 与扩展包可能在里面。 */
  appDistDir?: string;
  /** 仓库源码根目录（可选，供开发态解析 browser-extension/dist 安装包）。 */
  sourceDir?: string;
  /** 显式覆盖 Chrome 扩展 ZIP 安装包路径（测试与自定义部署用）。 */
  extensionZipPath?: string;
  /** 浏览器伴侣运行时状态与配置服务。 */
  companion?: BrowserCompanionService;
  /** 浏览器伴侣扩展侧栏直连 API 桥接（bootstrap / open-thread / send / events / stop / approvals / shots）。 */
  companionBridge?: CompanionRouteBridge;
  /**
   * 配了网关密钥时：/agent/state 也要求 X-ChisaBot-Local-Caller（与 resolveGatewayRequest 同一把钥匙）。
   * 未配 = 保持旧行为（仅拦带 X-Forwarded-For 的公网探测）。
   */
  localCallerSecret?: string;
  /** 可选：立刻检查远端 PC latest.yml 并向在线桌面端推送更新通知。 */
  checkPcRelease?: (options?: {
    force?: boolean;
    reason?: string;
    deviceId?: string;
  }) => Promise<PcReleaseCheckResult>;
}) {
  const { store, hub, requireUser, auditStore, toolsFor } = options;
  const pairing = options.pairing ?? createPairingStore();
  const routes = new Hono<{ Variables: Variables }>();
  let extensionMetaCache: {
    path: string;
    mtimeMs: number;
    size: number;
    meta: CompanionExtensionDownloadMeta;
  } | null = null;

  function resolveExtensionZipPath(): string | null {
    // 显式传入 extensionZipPath 时严格以该路径为准，不静默回退到仓库默认 dist 目录。
    if (
      typeof options.extensionZipPath === "string" &&
      options.extensionZipPath
    ) {
      try {
        return existsSync(options.extensionZipPath) &&
          statSync(options.extensionZipPath).isFile()
          ? options.extensionZipPath
          : null;
      } catch {
        return null;
      }
    }
    const candidates: string[] = [];
    if (typeof options.appDistDir === "string" && options.appDistDir) {
      candidates.push(
        join(options.appDistDir, "extension", EXTENSION_ZIP_FILENAME),
        join(options.appDistDir, EXTENSION_ZIP_FILENAME),
      );
    }
    if (typeof options.sourceDir === "string" && options.sourceDir) {
      candidates.push(
        join(
          options.sourceDir,
          "browser-extension",
          "dist",
          EXTENSION_ZIP_FILENAME,
        ),
      );
    }
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    candidates.push(
      join(moduleDir, "extension", EXTENSION_ZIP_FILENAME),
      resolve(moduleDir, "../../../browser-extension/dist", EXTENSION_ZIP_FILENAME),
      join(process.cwd(), "browser-extension", "dist", EXTENSION_ZIP_FILENAME),
    );
    for (const candidate of candidates) {
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // 忽略不可访问路径，继续尝试下一个候选位置。
      }
    }
    return null;
  }

  async function readExtensionVersion(zipPath: string): Promise<string | null> {
    const zipDir = dirname(zipPath);
    const manifestCandidates = [
      join(zipDir, "manifest.json"),
      join(zipDir, "..", "manifest.json"),
      join(zipDir, "..", "public", "manifest.json"),
      ...(typeof options.sourceDir === "string" && options.sourceDir
        ? [join(options.sourceDir, "browser-extension", "manifest.json")]
        : []),
    ];
    for (const candidate of manifestCandidates) {
      try {
        if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
        const parsed = JSON.parse(await readFile(candidate, "utf8")) as {
          version?: unknown;
        };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          return parsed.version.trim().slice(0, 64);
        }
      } catch {
        // 继续尝试下一个候选 manifest.json。
      }
    }
    return null;
  }

  async function readExtensionMeta(): Promise<{
    zipPath: string | null;
    meta: CompanionExtensionDownloadMeta;
  }> {
    const zipPath = resolveExtensionZipPath();
    if (!zipPath) {
      extensionMetaCache = null;
      return {
        zipPath: null,
        meta: {
          available: false,
          version: null,
          filename: EXTENSION_ZIP_FILENAME,
          bytes: null,
          sha256: null,
          downloadUrl: EXTENSION_DOWNLOAD_URL,
        },
      };
    }
    const stats = statSync(zipPath);
    if (
      extensionMetaCache &&
      extensionMetaCache.path === zipPath &&
      extensionMetaCache.mtimeMs === stats.mtimeMs &&
      extensionMetaCache.size === stats.size
    ) {
      return { zipPath, meta: extensionMetaCache.meta };
    }
    const bytes = await readFile(zipPath);
    const sha256 = sha256Hex(bytes);
    const version = await readExtensionVersion(zipPath);
    const meta: CompanionExtensionDownloadMeta = {
      available: true,
      version,
      filename: EXTENSION_ZIP_FILENAME,
      bytes: bytes.byteLength,
      sha256,
      downloadUrl: EXTENSION_DOWNLOAD_URL,
    };
    extensionMetaCache = {
      path: zipPath,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      meta,
    };
    return { zipPath, meta };
  }
  const deviceBodyLimit = bodyLimit({
    maxSize: 4 * 1024 * 1024,
    onError: (context) => context.json({ error: "设备接口请求体过大。" }, 413),
  });
  const companionSendBodyLimit = bodyLimit({
    maxSize: 48 * 1024 * 1024,
    onError: (context) =>
      context.json({ error: "消息或附件体积过大，请压缩后再发送。" }, 413),
  });
  // 流式/chunked 无体请求不触发 bodyLimit 的 EOF 等待；无 Content-Type 的请求亦不读体。
  routes.use("*", async (context, next) => {
    if (
      hasJsonBody(context.req.raw.headers) ||
      context.req.raw.headers.has("content-length")
    ) {
      if (context.req.path.endsWith("/agent/companion/send")) {
        return companionSendBodyLimit(context, next);
      }
      return deviceBodyLimit(context, next);
    }
    return next();
  });
  const userGuard = requireUser as unknown as MiddlewareHandler<{
    Variables: Variables;
  }>;

  async function auditControlChange(
    input: Parameters<DeviceStore["audit"]>[0],
  ) {
    try {
      await store.audit(input);
    } catch {
      logger.error(
        JSON.stringify({
          type: "device-control-audit-failed",
          action: input.action,
          deviceId: input.deviceId,
        }),
      );
    }
  }

  async function mainAudit(
    actorUserId: string,
    deviceId: string,
    change: string,
    detail?: string,
  ) {
    if (!auditStore) return;
    try {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "device",
        targetId: deviceId,
        actorUserId,
        payload: {
          change,
          ...(detail ? { detail: detail.slice(0, 400) } : {}),
        },
      });
    } catch {
      /* 设备自己的审计表才是这条记录的主存处。 */
    }
  }

  const authenticateDeviceRequest = (
    allowQueryToken: boolean,
  ): MiddlewareHandler<{ Variables: Variables }> => {
    return async (context, next) => {
      const ip = clientIp(context);
      if (limited(ip))
        return context.json({ error: "失败次数过多，请稍后再试。" }, 429);
      const headerToken = context.req.header("x-device-token")?.trim() ?? "";
      const queryToken = allowQueryToken
        ? (context.req.query("token")?.trim() ?? "")
        : "";
      const token = headerToken || queryToken;
      const device = token ? await store.authenticate(token) : null;
      if (device === "revoked")
        return context.json(
          { error: "这台设备已被撤销，请重新登录。", revoked: true },
          401,
        );
      if (!device) {
        fail(ip);
        return context.json({ error: "设备令牌无效，请重新登录。" }, 401);
      }
      context.set("device", device);
      await next();
    };
  };

  const requireDevice = authenticateDeviceRequest(false);
  const requireDeviceWs = authenticateDeviceRequest(true);

  const requireBrowserExtension: MiddlewareHandler<{
    Variables: Variables;
  }> = async (context, next) => {
    const device = context.get("device");
    if (!isBrowserExtensionPlatform(device.platform)) {
      return context.json(
        { error: "此接口仅限 ChisaBot 浏览器伴侣扩展调用。" },
        403,
      );
    }
    await next();
  };

  // ---- PC 节点与浏览器伴侣扩展 ----

  routes.get(
    "/agent/ws",
    requireDeviceWs,
    async (context, next) => {
      // 扫码绑定的手机只用来登录聊天，不能作为机器人可操作的节点接入；browser_extension 允许接入。
      if (isMobilePlatform(context.get("device").platform))
        return context.json({ error: "手机设备不能作为电脑节点连接。" }, 403);
      await next();
    },
    upgradeWebSocket((context) => {
      const device = context.get("device") as DeviceRecord;
      const ip = clientIp(context);
      let handlers: ReturnType<DeviceHub["attach"]> | null = null;
      let detachLive: (() => void) | null = null;
      return {
        onOpen: (_event, ws) => {
          handlers = hub.attach(
            device,
            {
              send: (data) => ws.send(data),
              close: (code, reason) => ws.close(code, reason),
            },
            ip,
          );
          detachLive = liveConnections.track(
            [
              device.id,
              `device:${device.id}`,
              device.ownerUserId,
              `user:${device.ownerUserId}`,
            ],
            {
              kind: "ws",
              close: (reason, disconnectKind) => {
                const closeFrame = liveDisconnectWsClose(
                  reason,
                  disconnectKind,
                );
                ws.close(closeFrame.code, closeFrame.reason);
              },
            },
          );
        },
        onMessage: (event) => {
          if (
            typeof event.data === "string" &&
            event.data.length < 24 * 1024 * 1024
          )
            void handlers?.onMessage(event.data).catch(() => {});
        },
        onClose: () => {
          detachLive?.();
          detachLive = null;
          handlers?.onClose();
        },
        onError: () => {
          detachLive?.();
          detachLive = null;
          handlers?.onClose();
        },
      };
    }),
  );

  routes.get("/agent/self", requireDevice, (context) =>
    context.json({ device: hub.view(context.get("device")) }),
  );

  /** PC 端 / 手机 / 浏览器扩展「退出登录」：设备自己作废自己的令牌。 */
  routes.post("/agent/unenroll", requireDevice, async (context) => {
    const device = context.get("device");
    const mobile = isMobilePlatform(device.platform);
    const isExt = isBrowserExtensionPlatform(device.platform);
    await store.revoke(device.id);
    hub.kick(device.id);
    liveConnections.revokePrincipal(device.id, "device_unenrolled");
    liveConnections.revokePrincipal(`device:${device.id}`, "device_unenrolled");
    await auditControlChange({
      deviceId: device.id,
      ownerUserId: device.ownerUserId,
      actorType: "device",
      actorId: device.id,
      actorName: mobile ? "手机客户端" : isExt ? "浏览器扩展" : "PC 客户端",
      action: "unenrolled",
      summary: mobile
        ? "在手机上退出登录，令牌已作废"
        : isExt
          ? "在浏览器扩展上退出登录，令牌已作废"
          : "在 PC 上退出登录，令牌已作废",
      outcome: "succeeded",
      detail: null,
      durationMs: null,
    });
    return context.json({ ok: true });
  });

  // ---- 浏览器伴侣扩展侧栏直连 API（走 /api/devices/agent/* 令牌通道，免改公网网关） ----

  routes.get(
    "/agent/companion/bootstrap",
    requireDevice,
    requireBrowserExtension,
    async (context) => {
      const bridge = options.companionBridge;
      if (!bridge) {
        return context.json({ error: "浏览器伴侣侧栏服务未就绪。" }, 503);
      }
      const device = context.get("device");
      const data = await bridge.bootstrap(device);
      const pendingApprovals =
        data.pendingApprovals ??
        data.approvals ??
        hub.listApprovals(device.ownerUserId);
      const companionConfig =
        data.companionConfig ??
        data.config ??
        options.companion?.getConfig(device.id, device.ownerUserId);
      context.header("cache-control", "no-store");
      return context.json({
        ...data,
        ...(companionConfig
          ? { config: companionConfig, companionConfig }
          : {}),
        pendingApprovals,
      });
    },
  );

  routes.post(
    "/agent/companion/open-thread",
    requireDevice,
    requireBrowserExtension,
    async (context) => {
      const bridge = options.companionBridge;
      if (!bridge) {
        return context.json({ error: "浏览器伴侣侧栏服务未就绪。" }, 503);
      }
      const body = (await readJsonObject(context.req)) ?? {};
      const botId =
        typeof body.botId === "string" && body.botId.trim()
          ? body.botId.trim()
          : undefined;
      const threadId =
        typeof body.threadId === "string" && body.threadId.trim()
          ? body.threadId.trim()
          : undefined;
      const fresh = body.fresh === true;
      const outcome = await bridge.openThread(context.get("device"), {
        ...(botId ? { botId } : {}),
        ...(threadId ? { threadId } : {}),
        ...(threadId && !fresh && body.refreshOnly === true ? {refreshOnly:true} : {}),
        fresh,
      });
      if (!outcome.ok) {
        return context.json({ error: outcome.error }, outcome.status);
      }
      context.header("cache-control", "no-store");
      return context.json(outcome.data);
    },
  );

  routes.post(
    "/agent/companion/send",
    requireDevice,
    requireBrowserExtension,
    async (context) => {
      const bridge = options.companionBridge;
      if (!bridge) {
        return context.json({ error: "浏览器伴侣侧栏服务未就绪。" }, 503);
      }
      const body = await readJsonObject(context.req);
      if (!body) return context.json({ error: "请求格式无效。" }, 400);
      const rawText = typeof body.text === "string" ? body.text.trim() : "";
      const parsedAttachments = parseCompanionAttachments(body.attachments);
      if (!parsedAttachments.ok) {
        return context.json(
          { error: parsedAttachments.error },
          parsedAttachments.status,
        );
      }
      if (
        (!rawText && parsedAttachments.attachments.length === 0) ||
        rawText.length > 64_000
      ) {
        return context.json(
          { error: "消息内容不能为空且不能超过 64000 字。" },
          400,
        );
      }
      const attachedTab = parseAttachedTab(body.attachedTab);
      if (attachedTab === "invalid") {
        return context.json({ error: "attachedTab 格式无效。" }, 400);
      }
      const attachedTabs = parseAttachedTabs(body.attachedTabs);
      if (attachedTabs === "invalid") {
        return context.json({ error: "attachedTabs 格式无效。" }, 400);
      }
      if (body.attached !== undefined && typeof body.attached !== "boolean") {
        return context.json({ error: "attached 必须是布尔值。" }, 400);
      }
      const effectiveAttachedTab =
        attachedTab !== undefined
          ? attachedTab
          : attachedTabs && attachedTabs.length > 0
            ? attachedTabs[0]
            : undefined;
      const botId =
        typeof body.botId === "string" && body.botId.trim()
          ? body.botId.trim()
          : undefined;
      const threadId =
        typeof body.threadId === "string" && body.threadId.trim()
          ? body.threadId.trim()
          : undefined;
      const messageId =
        typeof body.messageId === "string" && body.messageId.trim()
          ? body.messageId.trim().slice(0, 200)
          : undefined;
      const runId =
        typeof body.runId === "string" && body.runId.trim()
          ? body.runId.trim().slice(0, 200)
          : undefined;
      const wantsStream =
        body.stream === true ||
        (context.req.header("accept") ?? "").includes("text/event-stream");
      const outcome = await bridge.send(context.get("device"), {
        ...(botId ? { botId } : {}),
        ...(threadId ? { threadId } : {}),
        text: rawText,
        ...(messageId ? { messageId } : {}),
        ...(runId ? { runId } : {}),
        ...(typeof body.attached === "boolean"
          ? { attached: body.attached }
          : {}),
        ...(effectiveAttachedTab !== undefined
          ? { attachedTab: effectiveAttachedTab }
          : {}),
        ...(attachedTabs !== undefined ? { attachedTabs } : {}),
        ...(parsedAttachments.attachments.length > 0
          ? { attachments: parsedAttachments.attachments }
          : {}),
        wantsStream,
      });
      if (!outcome.ok) {
        return context.json({ error: outcome.error }, outcome.status);
      }
      if ("response" in outcome) {
        return outcome.response;
      }
      return context.json(outcome.body, outcome.status);
    },
  );

  routes.post(
    "/agent/companion/events",
    requireDevice,
    requireBrowserExtension,
    async (context) => {
      const bridge = options.companionBridge;
      if (!bridge) {
        return context.json({ error: "浏览器伴侣侧栏服务未就绪。" }, 503);
      }
      const body = await readJsonObject(context.req);
      if (!body) return context.json({ error: "请求格式无效。" }, 400);
      const threadId =
        typeof body.threadId === "string" ? body.threadId.trim() : "";
      if (!threadId || threadId.length > 512) {
        return context.json({ error: "threadId 不能为空。" }, 400);
      }
      const agentId =
        typeof body.agentId === "string" && body.agentId.trim()
          ? body.agentId.trim()
          : typeof body.botId === "string" && body.botId.trim()
            ? body.botId.trim()
            : undefined;
      const commandId =
        typeof body.commandId === "string" && body.commandId.trim()
          ? body.commandId.trim()
          : undefined;
      const outcome = await bridge.events(context.get("device"), {
        threadId,
        ...(agentId ? { agentId } : {}),
        ...(commandId ? { commandId } : {}),
        ...(body.snapshotAfter !== undefined
          ? { snapshotAfter: body.snapshotAfter }
          : {}),
      });
      if (!outcome.ok) {
        return context.json({ error: outcome.error }, outcome.status);
      }
      return outcome.response;
    },
  );

  routes.post(
    "/agent/companion/stop",
    requireDevice,
    requireBrowserExtension,
    async (context) => {
      const device = context.get("device");
      const body = (await readJsonObject(context.req)) ?? {};
      const threadId =
        typeof body.threadId === "string" && body.threadId.trim()
          ? body.threadId.trim()
          : undefined;
      const runId =
        typeof body.runId === "string" && body.runId.trim()
          ? body.runId.trim()
          : undefined;
      const commandId = typeof body.commandId === "string" ? body.commandId.trim() : "";
      if (("runId" in body && !runId) || ("commandId" in body && !commandId) || (runId && commandId)) {
        return context.json({ error: "请指定要停止的回合。" }, 400);
      }
      const detach = body.detach !== false;
      if (detach) {
        hub.cancelAllFor(device.id, "已在扩展侧栏停止当前回合。");
        options.companion?.sendCommand(device.id, {
          command: "detach",
          reason: "用户在扩展侧栏停止了当前回合",
        });
      }
      let stopped = false;
      if (options.companionBridge) {
        const outcome = await options.companionBridge.stop(device, {
          ...(threadId ? { threadId } : {}),
          ...(runId ? { runId } : {}),
          ...(commandId ? { commandId } : {}),
          detach,
        });
        if (!outcome.ok) {
          return context.json({ error: outcome.error }, outcome.status);
        }
        stopped = outcome.stopped;
      }
      return context.json({ ok: true, stopped });
    },
  );

  routes.post(
    "/agent/companion/approvals/:id",
    requireDevice,
    requireBrowserExtension,
    async (context) => {
      const device = context.get("device");
      const id = context.req.param("id");
      const body = await readJsonObject(context.req);
      const decision = body?.decision;
      if (decision !== "approve" && decision !== "deny") {
        return context.json(
          { error: "decision 必须是 approve 或 deny。" },
          400,
        );
      }
      const owner = hub.approvalOwner(id);
      if (owner) {
        if (owner !== device.ownerUserId) {
          return context.json({ error: "这个审批已经处理过或已过期。" }, 404);
        }
        const done = hub.decide(id, decision === "approve", "device");
        if (!done) {
          return context.json({ error: "这个审批已经处理过或已过期。" }, 404);
        }
        return context.json({ ok: true, id, decision, kind: "device" });
      }
      if (options.companionBridge?.decideConfirmation) {
        const done = await options.companionBridge.decideConfirmation(
          device.ownerUserId,
          id,
          decision,
        );
        if (done) {
          return context.json({
            ok: true,
            id,
            decision,
            kind: "confirmation",
          });
        }
      }
      return context.json({ error: "这个审批已经处理过或已过期。" }, 404);
    },
  );

  routes.patch(
    "/agent/companion/settings",
    requireDevice,
    requireBrowserExtension,
    async (context) => {
      const device = context.get("device");
      const body = await readJsonObject(context.req);
      if (!body) return context.json({ error: "请求格式无效。" }, 400);
      const patch = parseCompanionSettingsPatch(body);
      if (typeof patch === "string") {
        return context.json({ error: patch }, 400);
      }
      let fresh = device;
      const pausedChanged =
        patch.paused !== undefined && patch.paused !== device.paused;
      if (patch.paused !== undefined) {
        const updated = await store.update(device.id, { paused: patch.paused });
        if (!updated) {
          return context.json({ error: "这台设备不存在或已被撤销。" }, 404);
        }
        fresh = updated;
        if (updated.paused) {
          hub.cancelAllFor(updated.id, "已在扩展侧栏紧急停止。");
          if (!options.companion) {
            hub.sendCompanionCommand(updated.id, {
              command: "kill_switch",
              reason: "已在扩展侧栏紧急停止。",
            });
          }
        }
      }
      const runtimeUpdated = options.companion?.updateConfig(fresh, patch);
      await hub.pushConfig(fresh.id);
      const summaryParts: string[] = [];
      if (patch.tier !== undefined)
        summaryParts.push(`权限档位：${patch.tier}`);
      if (patch.blockedDomains !== undefined)
        summaryParts.push(`黑名单：${patch.blockedDomains.length} 项`);
      if (patch.allowRemoteDispatch !== undefined)
        summaryParts.push(
          `跨端远程调度：${patch.allowRemoteDispatch ? "开" : "关"}`,
        );
      if (pausedChanged)
        summaryParts.push(patch.paused ? "紧急停止：开" : "紧急停止：关");
      await auditControlChange({
        deviceId: fresh.id,
        ownerUserId: fresh.ownerUserId,
        actorType: "device",
        actorId: fresh.id,
        actorName: "浏览器扩展",
        action: pausedChanged
          ? patch.paused
            ? "kill_switch_on"
            : "kill_switch_off"
          : "config_changed",
        summary: summaryParts.join("；") || "同步扩展配置",
        outcome: "succeeded",
        detail: "扩展侧栏",
        durationMs: null,
      });
      return context.json({
        ok: true,
        device: hub.view(fresh),
        ...(runtimeUpdated
          ? {
              config: runtimeUpdated.config,
              companionConfig: runtimeUpdated.config,
              state: runtimeUpdated.state,
            }
          : {}),
      });
    },
  );

  routes.get(
    "/agent/companion/shots/:shotId",
    requireDevice,
    requireBrowserExtension,
    async (context) => {
      const shotId = context.req.param("shotId");
      if (!SHOT_ID_RE.test(shotId)) {
        return context.json({ error: "没有这张截图。" }, 404);
      }
      const shot = await options.companionBridge?.readShot?.(
        context.get("device").ownerUserId,
        shotId,
      );
      if (!shot) {
        return context.json({ error: "没有这张截图。" }, 404);
      }
      return new Response(Buffer.from(shot.data), {
        headers: {
          "content-type": shot.mime,
          "cache-control": "private, max-age=86400",
          "x-content-type-options": "nosniff",
          ...(shot.url ? { "x-shot-url": encodeURI(shot.url) } : {}),
        },
      });
    },
  );

  // ---- 手机扫码绑定（DESIGN.md §33） ----

  /**
   * 手机扫码后调用（公开路径，网关不校验会话）：一次性绑定码 → 在签发人名下登记一台手机，返回设备令牌。
   * 绑定码 192 bit，失败按 IP 计数限速（与设备令牌同一个计数器）；另外每个 IP 每 10 分钟最多尝试 30 次。
   */
  routes.post("/agent/pair", async (context) => {
    const ip = clientIp(context);
    if (limited(ip) || pairLimited(ip))
      return context.json({ error: "尝试次数过多，请稍后再试。" }, 429);
    countPair(ip);
    const body = await readJsonObject(context.req);
    if (!body) return context.json({ error: "请求格式无效。" }, 400);
    if (
      body.e2eePublicKey !== undefined &&
      !isValidE2eePublicKey(body.e2eePublicKey)
    ) {
      return context.json({ error: "E2EE 公钥格式无效。" }, 400);
    }
    const peerE2eePub =
      typeof body.e2eePublicKey === "string" && body.e2eePublicKey.trim()
        ? body.e2eePublicKey.trim()
        : undefined;
    const result = pairing.redeem(body.code);
    if (!result.ok) {
      fail(ip);
      const error =
        result.reason === "used"
          ? "这个二维码已经用过了，请在网页上刷新二维码后重新扫码。"
          : result.reason === "expired"
            ? "二维码已过期，请在网页上刷新二维码后重新扫码。"
            : "二维码无效，请扫描 ChisaBot 网页「设置 → 设备 → 绑定手机」里的二维码。";
      return context.json(
        { error, reason: result.reason },
        result.reason === "invalid" ? 400 : 410,
      );
    }
    if (result.kind === "node") {
      try {
        const platform =
          typeof body.platform === "string" && NODE_PLATFORMS.has(body.platform)
            ? body.platform
            : "linux";
        const { device, token } = await store.enroll({
          ownerUserId: result.ownerUserId,
          name: body.name ?? body.hostname ?? "我的服务器",
          platform,
          osVersion: body.osVersion,
          hostname: body.hostname,
          arch: body.arch,
          clientVersion: body.clientVersion,
          ip,
        });
        await store.touch(device.id, { ip });
        await auditControlChange({
          deviceId: device.id,
          ownerUserId: result.ownerUserId,
          actorType: "device",
          actorId: device.id,
          actorName: "服务器节点",
          action: "enrolled",
          summary: `安装命令登记服务器节点「${device.name}」（${platform}${body.hostname ? ` · ${String(body.hostname).slice(0, 80)}` : ""}）`,
          outcome: "succeeded",
          detail: null,
          durationMs: null,
        });
        await mainAudit(
          result.ownerUserId,
          device.id,
          "device_enrolled",
          device.name,
        );
        const fresh = (await store.get(device.id)) ?? device;
        pairing.complete(
          result.pairingId,
          fresh,
          peerE2eePub ? { peerE2eePub } : undefined,
        );
        return context.json(
          {
            device: hub.view(fresh),
            token,
            ...(result.e2eePub || peerE2eePub
              ? {
                  e2ee: {
                    accepted: Boolean(peerE2eePub),
                    ...(result.e2eePub
                      ? { serverPublicKey: result.e2eePub }
                      : {}),
                    ...(peerE2eePub ? { peerPublicKey: peerE2eePub } : {}),
                  },
                }
              : {}),
          },
          201,
        );
      } catch {
        pairing.fail(result.pairingId);
        return context.json(
          { error: "登记失败，请在网页上重新生成安装命令后重试。" },
          500,
        );
      }
    }
    if (result.kind === "extension") {
      try {
        const browserHint =
          typeof body.browser === "string" && body.browser.trim()
            ? body.browser.trim().slice(0, 80)
            : typeof body.hostname === "string" && body.hostname.trim()
              ? body.hostname.trim().slice(0, 80)
              : null;
        const { device, token } = await store.enroll({
          ownerUserId: result.ownerUserId,
          name: body.name ?? browserHint ?? "Chrome 浏览器扩展",
          platform: BROWSER_EXTENSION_PLATFORM,
          osVersion: body.osVersion,
          hostname: browserHint,
          arch: body.arch ?? null,
          clientVersion: body.clientVersion,
          ip,
        });
        await store.touch(device.id, { ip });
        await auditControlChange({
          deviceId: device.id,
          ownerUserId: result.ownerUserId,
          actorType: "device",
          actorId: device.id,
          actorName: "浏览器扩展",
          action: "enrolled",
          summary: `配对码绑定浏览器伴侣扩展「${device.name}」${device.clientVersion ? `（v${device.clientVersion}）` : ""}`,
          outcome: "succeeded",
          detail: null,
          durationMs: null,
        });
        await mainAudit(
          result.ownerUserId,
          device.id,
          "device_enrolled",
          device.name,
        );
        const fresh = (await store.get(device.id)) ?? device;
        pairing.complete(
          result.pairingId,
          fresh,
          peerE2eePub ? { peerE2eePub } : undefined,
        );
        return context.json(
          {
            device: hub.view(fresh),
            token,
            ...(result.e2eePub || peerE2eePub
              ? {
                  e2ee: {
                    accepted: Boolean(peerE2eePub),
                    ...(result.e2eePub
                      ? { serverPublicKey: result.e2eePub }
                      : {}),
                    ...(peerE2eePub ? { peerPublicKey: peerE2eePub } : {}),
                  },
                }
              : {}),
          },
          201,
        );
      } catch {
        pairing.fail(result.pairingId);
        return context.json(
          { error: "扩展配对失败，请在网页上重新生成配对码后重试。" },
          500,
        );
      }
    }
    try {
      const model = typeof body.model === "string" ? body.model : null;
      const { device, token } = await store.enroll({
        ownerUserId: result.ownerUserId,
        name: body.name ?? model ?? "我的手机",
        platform: body.platform === "ios" ? "ios" : "android",
        osVersion: body.osVersion,
        hostname: model,
        arch: null,
        clientVersion: body.clientVersion,
        ip,
      });
      await store.touch(device.id, { ip });
      await auditControlChange({
        deviceId: device.id,
        ownerUserId: result.ownerUserId,
        actorType: "device",
        actorId: device.id,
        actorName: "手机客户端",
        action: "enrolled",
        summary: `扫码绑定手机「${device.name}」（${device.platform}${device.osVersion ? ` · ${device.osVersion}` : ""}）`,
        outcome: "succeeded",
        detail: null,
        durationMs: null,
      });
      await mainAudit(
        result.ownerUserId,
        device.id,
        "device_enrolled",
        device.name,
      );
      const fresh = (await store.get(device.id)) ?? device;
      pairing.complete(
        result.pairingId,
        fresh,
        peerE2eePub ? { peerE2eePub } : undefined,
      );
      return context.json(
        {
          device: hub.view(fresh),
          token,
          ...(result.e2eePub || peerE2eePub
            ? {
                e2ee: {
                  accepted: Boolean(peerE2eePub),
                  ...(result.e2eePub
                    ? { serverPublicKey: result.e2eePub }
                    : {}),
                  ...(peerE2eePub ? { peerPublicKey: peerE2eePub } : {}),
                },
              }
            : {}),
        },
        201,
      );
    } catch {
      pairing.fail(result.pairingId);
      return context.json(
        { error: "绑定失败，请在网页上刷新二维码后重试。" },
        500,
      );
    }
  });

  /**
   * 登录网关用手机的设备令牌换会话时调用（deploy/public/auth/server.ts 的 /auth/device-session）。
   * 只接受手机设备；顺便记一次「最后在线」。
   */
  routes.post("/agent/session", requireDevice, async (context) => {
    const device = context.get("device");
    if (!isMobilePlatform(device.platform))
      return context.json({ error: "只有手机设备可以这样登录。" }, 403);
    const facts = await readJsonObject(context.req);
    await store.touch(device.id, {
      ip: clientIp(context) ?? device.lastIp,
      clientVersion: facts?.clientVersion,
      osVersion: facts?.osVersion,
    });
    return context.json({
      device: {
        id: device.id,
        name: device.name,
        ownerUserId: device.ownerUserId,
      },
    });
  });

  /**
   * 网关定期（约 30 秒）问一次：这台手机还有效吗？撤销后网关立刻作废它的会话，手机回到登录页。
   * 只回答直连本服务的请求：经过公网 Nginx 的请求都带 X-Forwarded-For，一律 404。
   * 配了 localCallerSecret 时还要带 X-ChisaBot-Local-Caller（CR-P1-02 / CR-P2-01）：共享 Docker
   * 网络上的兄弟容器不能靠「没有代理头」枚举设备。
   */
  routes.get("/agent/state/:id", async (context) => {
    if (
      context.req.header("x-forwarded-for") ||
      context.req.header("x-real-ip")
    )
      return context.json({ error: "页面不存在。" }, 404);
    const secret = options.localCallerSecret;
    if (
      secret &&
      !localCallerAuthorized(secret, context.req.raw.headers) &&
      !trustUnsignedLocal()
    )
      return context.json({ error: "页面不存在。" }, 404);
    const device = await store.get(context.req.param("id"));
    const active =
      !!device && !device.revoked && isMobilePlatform(device.platform);
    if (active && device) await store.touch(device.id);
    return context.json({ active });
  });

  // ---- 服务器节点 chisabot-node（docs/architecture.md）：公开的安装脚本和节点程序（不含密钥，配对靠一次性安装码） ----

  routes.get("/agent/node/install.sh", (context) => {
    const proto =
      context.req.header("x-forwarded-proto") ??
      new URL(context.req.url).protocol.replace(":", "");
    const host =
      context.req.header("x-forwarded-host") ??
      context.req.header("host") ??
      new URL(context.req.url).host;
    return context.body(installScript(`${proto}://${host}`), 200, {
      "content-type": "text/x-shellscript; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  routes.get("/agent/node/chisabot-node.cjs", async (context) => {
    const bundle = await readNodeBundle(options.appDistDir);
    if (!bundle)
      return context.json(
        {
          error:
            "这个部署没有打包服务器节点程序（node-agent/chisabot-node.cjs）。",
        },
        404,
      );
    return context.body(new Uint8Array(bundle), 200, {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  // ---- 已登录的人 ----

  async function owned(
    context: { var: Variables },
    id: string,
  ): Promise<DeviceRecord | null> {
    const device = await store.get(id);
    if (!device) return null;
    const actor = context.var.actor;
    // 多账号（CB-040）：设备只归它的主人管，管理员也不能操作朋友的电脑 / 手机。
    if (device.ownerUserId !== actor.id) return null;
    return device;
  }

  routes.get("/", userGuard, async (context) => {
    const actor = context.var.actor;
    const all = context.req.query("all") === "1" && actor.role === "admin";
    const list = await store.list(all ? null : actor.id);
    return context.json({
      devices: list.map((device) => hub.view(device)),
      approvals: hub.listApprovals(actor.id),
    });
  });

  /** PC 客户端登录后调用：用当前会话登记这台电脑，返回一次性明文令牌。 */
  routes.post("/enroll", userGuard, async (context) => {
    const body = await readJsonObject(context.req);
    if (!body) return context.json({ error: "请求格式无效。" }, 400);
    const actor = context.var.actor;
    const { device, token } = await store.enroll({
      ownerUserId: actor.id,
      name: body.name,
      platform: body.platform,
      osVersion: body.osVersion,
      hostname: body.hostname,
      arch: body.arch,
      clientVersion: body.clientVersion,
      ip: clientIp(context),
    });
    await store.audit({
      deviceId: device.id,
      ownerUserId: actor.id,
      actorType: "user",
      actorId: actor.id,
      actorName: actor.name ?? actor.email ?? null,
      action: "enrolled",
      summary: `登记设备「${device.name}」（${device.platform}${device.hostname ? ` · ${device.hostname}` : ""}）`,
      outcome: "succeeded",
      detail: null,
      durationMs: null,
    });
    await mainAudit(actor.id, device.id, "device_enrolled", device.name);
    return context.json({ device: hub.view(device), token }, 201);
  });

  /**
   * 管理员立即向在线桌面端推送「检查更新」信号（走既有 WebSocket 长连接）。
   * 客户端收到后仍按自身 updateFeed 与 Ed25519 公钥验签下载，服务端不指定下载地址。
   */
  routes.post("/push-update", userGuard, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    const raw = await readJsonObject(context.req);
    const deviceId =
      typeof raw?.deviceId === "string" && raw.deviceId.trim()
        ? raw.deviceId.trim()
        : undefined;
    const explicitVersion =
      typeof raw?.version === "string" && raw.version.trim()
        ? raw.version.trim()
        : undefined;
    const result =
      !explicitVersion && options.checkPcRelease
        ? await options.checkPcRelease({
            force: true,
            reason: "admin_push",
            ...(deviceId ? { deviceId } : {}),
          })
        : {
            checked: false,
            version: explicitVersion ?? null,
            changed: false,
            ...hub.notifyUpdateAvailable({
              ...(explicitVersion ? { version: explicitVersion } : {}),
              reason: "admin_push",
              ...(deviceId ? { deviceId } : {}),
            }),
          };
    const actor = context.var.actor;
    await mainAudit(
      actor.id,
      deviceId ?? "all",
      "devices_push_update",
      `推送桌面端更新检查${result.version ? ` v${result.version}` : ""}（已通知 ${result.notified} 台，跳过 ${result.skipped} 台，在线 ${result.totalOnline} 台）`,
    );
    return context.json({
      ok: true,
      version: result.version,
      notified: result.notified,
      skipped: result.skipped,
      totalOnline: result.totalOnline,
      ...(result.error ? { warning: result.error } : {}),
    });
  });

  /** 网页「绑定手机 / 服务器节点 / 浏览器扩展」：签发一次性绑定码。 */
  routes.post("/pairing", userGuard, async (context) => {
    const actor = context.var.actor;
    const raw = await readJsonObject(context.req);
    const kind =
      raw?.kind === "node"
        ? "node"
        : raw?.kind === "extension"
          ? "extension"
          : "phone";
    if (raw?.e2eePub !== undefined && !isValidE2eePublicKey(raw.e2eePub)) {
      return context.json({ error: "E2EE 公钥格式无效。" }, 400);
    }
    const e2eePub =
      typeof raw?.e2eePub === "string" && raw.e2eePub.trim()
        ? raw.e2eePub.trim()
        : undefined;
    const issued = pairing.issue(
      actor.id,
      kind,
      e2eePub ? { e2eePub } : undefined,
    );
    const alternateOrigins = discoverAlternateOrigins({
      requestUrl: context.req.url,
    });
    return context.json(
      {
        ...issued,
        kind,
        ...(alternateOrigins.length > 0 ? { alternateOrigins } : {}),
      },
      201,
    );
  });

  routes.get("/pairing/:pairingId", userGuard, (context) => {
    const status = pairing.status(
      context.req.param("pairingId"),
      context.var.actor.id,
    );
    if (!status)
      return context.json({ error: "这个二维码不存在或已过期。" }, 404);
    return context.json(status);
  });

  routes.delete("/pairing/:pairingId", userGuard, (context) => {
    pairing.cancel(context.req.param("pairingId"), context.var.actor.id);
    return context.json({ ok: true });
  });

  routes.get("/approvals", userGuard, (context) => {
    const actor = context.var.actor;
    return context.json({ approvals: hub.listApprovals(actor.id) });
  });

  routes.post("/approvals/:approvalId", userGuard, async (context) => {
    const id = context.req.param("approvalId");
    const actor = context.var.actor;
    const owner = hub.approvalOwner(id);
    if (!owner || owner !== actor.id)
      return context.json({ error: "这个审批已经处理过或已过期。" }, 404);
    const body = await readJsonObject(context.req);
    const decision = body?.decision;
    if (decision !== "approve" && decision !== "deny")
      return context.json({ error: "decision 必须是 approve 或 deny。" }, 400);
    const done = hub.decide(id, decision === "approve", "web");
    if (!done)
      return context.json({ error: "这个审批已经处理过或已过期。" }, 404);
    return context.json({ ok: true });
  });

  /**
   * 无对话自检：某个机器人此刻会拿到哪些设备工具、看到哪些设备。只读，不写任何会话。
   * POST 版（仅管理员）再用这个机器人的 device_system_info 读一次系统信息，走与聊天完全相同的工具、
   * 能力、审批与审计（审计里记为这个机器人），用来验证「设备由所有机器人共用」。
   */
  routes.get("/bot-tools/:botId", userGuard, async (context) => {
    if (!toolsFor) return context.json({ error: "不可用。" }, 404);
    const actor = context.var.actor;
    const botId = context.req.param("botId");
    const tools = await toolsFor(actor.id, botId);
    const list = tools.find((tool) => tool.name === "device_list");
    const devices = list
      ? JSON.parse(String(await list.execute({}))).devices
      : [];
    // guidance = 这次运行里机器人会读到的「用户的电脑」提示词（在线 / 离线 / 开了哪些能力）。
    return context.json({
      botId,
      tools: tools.map((tool) => tool.name),
      devices,
      guidance: list?.guidance ?? null,
    });
  });

  routes.post("/bot-tools/:botId/probe", userGuard, async (context) => {
    if (!toolsFor) return context.json({ error: "不可用。" }, 404);
    const actor = context.var.actor;
    if (actor.role !== "admin")
      return context.json({ error: "只有管理员可以运行自检。" }, 403);
    const body = await readJsonObject(context.req);
    const tools = await toolsFor(actor.id, context.req.param("botId"));
    // 默认跑 device_system_info；管理员也可以点名别的 device_* 工具（走同一条能力 / 审批 / 审计路径，
    // 「询问」会真的弹审批），用来不发聊天就验证整条链路（2026-10-14）。
    const toolName =
      typeof body?.tool === "string" && body.tool.startsWith("device_")
        ? body.tool
        : "device_system_info";
    const info = tools.find((tool) => tool.name === toolName);
    if (!info)
      return context.json(
        {
          ok: false,
          error: `这个机器人现在没有 ${toolName}（没有在线设备，或这项能力在所有在线设备上都关闭）。`,
          tools: tools.map((tool) => tool.name),
        },
        409,
      );
    const args =
      body?.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};
    const result = String(
      await info.execute({
        ...args,
        ...(typeof body?.deviceId === "string"
          ? { deviceId: body.deviceId }
          : {}),
      }),
    );
    const failed =
      result.startsWith(REFUSAL_MARKER) || result.startsWith("设备操作失败");
    return context.json({ ok: !failed, result }, failed ? 409 : 200);
  });

  routes.get("/extension/meta", userGuard, async (context) => {
    const { meta } = await readExtensionMeta();
    context.header("cache-control", "no-store");
    return context.json(meta);
  });

  routes.get("/extension/download", userGuard, async (context) => {
    const { zipPath, meta } = await readExtensionMeta();
    if (!zipPath || !meta.available || meta.bytes === null) {
      return context.json(
        { error: "当前部署尚未打包浏览器伴侣扩展安装包。" },
        404,
      );
    }
    const stream = Readable.toWeb(
      createReadStream(zipPath),
    ) as unknown as ReadableStream<Uint8Array>;
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-length": String(meta.bytes),
        "content-disposition": `attachment; filename="${EXTENSION_ZIP_FILENAME}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });

  routes.get("/:id", userGuard, async (context) => {
    const device = await owned(context, context.req.param("id"));
    if (!device) return context.json({ error: "没有这台设备。" }, 404);
    return context.json({ device: hub.view(device) });
  });

  routes.patch("/:id", userGuard, async (context) => {
    const before = await owned(context, context.req.param("id"));
    if (!before) return context.json({ error: "没有这台设备。" }, 404);
    if (before.revoked)
      return context.json({ error: "这台设备已被撤销，不能再修改。" }, 409);
    const patch = parsePatch(await readJsonObject(context.req));
    if (typeof patch === "string") return context.json({ error: patch }, 400);
    const actor = context.var.actor;
    if (patch.fullAccessUntil) {
      if (before.ownerUserId !== actor.id)
        return context.json(
          { error: "完全访问只能由设备的主人自己打开。" },
          403,
        );
      if (isMobilePlatform(before.platform))
        return context.json({ error: "手机不是可操作的设备。" }, 400);
      if (isBrowserExtensionPlatform(before.platform))
        return context.json(
          {
            error:
              "浏览器伴侣扩展请通过扩展三档权限管理，不支持 PC 完全访问开关。",
          },
          400,
        );
      if (before.paused && patch.paused !== false)
        return context.json(
          { error: "这台设备在紧急停止中，先解除紧急停止。" },
          409,
        );
    }
    const after = await store.update(before.id, patch);
    if (!after) return context.json({ error: "没有这台设备。" }, 404);
    // Enforce persisted permissions before audit I/O: a failed audit cannot defer an emergency stop.
    if (after.paused) {
      hub.cancelAllFor(after.id, "已在网页上紧急停止。");
      if (isBrowserExtensionPlatform(after.platform)) {
        options.companion?.onKillSwitch(after.id);
      }
    }
    await hub.pushConfig(after.id);
    const fullBefore = fullAccessActive(before);
    const fullAfter = fullAccessActive(after);
    const fullChange =
      patch.fullAccessUntil !== undefined || fullBefore !== fullAfter
        ? fullAfter
          ? `完全访问：开（${after.fullAccessUntil === FULL_ACCESS_FOREVER ? "永久，直到手动关闭" : `到 ${after.fullAccessUntil}`}）`
          : fullBefore
            ? "完全访问：关"
            : null
        : null;
    const change =
      [describeChange(before, after), fullChange]
        .filter((part) => part && part !== "无变化")
        .join("；") || "无变化";
    const pausedChanged = before.paused !== after.paused;
    await auditControlChange({
      deviceId: after.id,
      ownerUserId: after.ownerUserId,
      actorType: "user",
      actorId: actor.id,
      actorName: actor.name ?? actor.email ?? null,
      action: pausedChanged
        ? after.paused
          ? "kill_switch_on"
          : "kill_switch_off"
        : fullChange
          ? fullAfter
            ? "full_access_on"
            : "full_access_off"
          : "config_changed",
      summary: change,
      outcome: "succeeded",
      detail: "网页",
      durationMs: null,
    });
    await mainAudit(actor.id, after.id, "device_updated", change);
    return context.json({ device: hub.view(after) });
  });

  routes.post("/:id/revoke", userGuard, async (context) => {
    const device = await owned(context, context.req.param("id"));
    if (!device) return context.json({ error: "没有这台设备。" }, 404);
    const actor = context.var.actor;
    await store.revoke(device.id);
    hub.kick(device.id);
    liveConnections.revokePrincipal(device.id, "device_revoked");
    liveConnections.revokePrincipal(`device:${device.id}`, "device_revoked");
    await auditControlChange({
      deviceId: device.id,
      ownerUserId: device.ownerUserId,
      actorType: "user",
      actorId: actor.id,
      actorName: actor.name ?? actor.email ?? null,
      action: "revoked",
      summary: "撤销设备令牌",
      outcome: "succeeded",
      detail: "网页",
      durationMs: null,
    });
    await mainAudit(actor.id, device.id, "device_revoked", device.name);
    const after = await store.get(device.id);
    return context.json({ device: after ? hub.view(after) : null });
  });

  routes.delete("/:id", userGuard, async (context) => {
    const device = await owned(context, context.req.param("id"));
    if (!device) return context.json({ error: "没有这台设备。" }, 404);
    hub.kick(device.id);
    liveConnections.revokePrincipal(device.id, "device_deleted");
    liveConnections.revokePrincipal(`device:${device.id}`, "device_deleted");
    await store.remove(device.id);
    await mainAudit(
      context.var.actor.id,
      device.id,
      "device_deleted",
      device.name,
    );
    return context.json({ ok: true });
  });

  /**
   * 设备页「正在运行」：节点上的后台命令（实时问设备）+ 最近的文件改动（审计记录里 edit_file / apply_patch / write_file）。
   */
  routes.get("/:id/activity", userGuard, async (context) => {
    const device = await owned(context, context.req.param("id"));
    if (!device) return context.json({ error: "没有这台设备。" }, 404);
    const log = await store.auditLog(device.id, { limit: 200 });
    const edits = log
      .filter(
        (entry) =>
          ["edit_file", "apply_patch", "write_file", "file_upload"].includes(
            entry.action,
          ) && entry.outcome === "succeeded",
      )
      .slice(0, 20);
    let live: unknown = null;
    let liveError: string | null = null;
    if (hub.isOnline(device.id) && hub.supports(device.id, "activity")) {
      try {
        live = await hub.direct(device, "activity", {}, 10_000);
      } catch (error) {
        liveError = error instanceof Error ? error.message : String(error);
      }
    } else
      liveError = hub.isOnline(device.id)
        ? "客户端版本太旧，看不到运行中的命令（需要 0.1.8+）。"
        : "设备离线。";
    return context.json({ live, liveError, edits });
  });

  /** 设备主人在设备页上结束一个后台命令。 */
  routes.post("/:id/jobs/:jobId/kill", userGuard, async (context) => {
    const device = await owned(context, context.req.param("id"));
    if (!device) return context.json({ error: "没有这台设备。" }, 404);
    const actor = context.var.actor;
    const jobId = context.req.param("jobId");
    try {
      const result = await hub.direct(device, "exec_kill", { jobId }, 15_000);
      await store.audit({
        deviceId: device.id,
        ownerUserId: device.ownerUserId,
        actorType: "user",
        actorId: actor.id,
        actorName: actor.name ?? actor.email ?? null,
        action: "exec_kill",
        summary: `在网页上结束后台命令 ${jobId}`,
        outcome: "succeeded",
        detail: null,
        durationMs: null,
      });
      return context.json({ ok: true, job: result });
    } catch (error) {
      return context.json(
        { error: error instanceof Error ? error.message : String(error) },
        409,
      );
    }
  });

  routes.get("/:id/audit", userGuard, async (context) => {
    const device = await owned(context, context.req.param("id"));
    if (!device) return context.json({ error: "没有这台设备。" }, 404);
    const limit = Number(context.req.query("limit") ?? 50);
    const entries = await store.auditLog(device.id, {
      limit: Number.isFinite(limit) ? limit : 50,
      before: context.req.query("before") ?? undefined,
    });
    return context.json({ entries });
  });

  /** 从网页对设备做一次无害的连通性测试（读取系统信息或扩展标签页列表），同样走审计。 */
  routes.post("/:id/test", userGuard, async (context) => {
    const device = await owned(context, context.req.param("id"));
    if (!device) return context.json({ error: "没有这台设备。" }, 404);
    const actor = context.var.actor;
    const isExt = isBrowserExtensionPlatform(device.platform);
    try {
      const result = await hub.invoke({
        device,
        operation: isExt ? "browser_tabs" : "system_info",
        args: isExt ? { action: "list" } : {},
        bot: { id: actor.id, name: "网页连通性测试" },
        actorType: "user",
        summary: isExt
          ? "网页上点击「测试连接」（浏览器扩展）"
          : "网页上点击「测试连接」",
        timeoutMs: 15_000,
      });
      return context.json({ ok: true, result });
    } catch (error) {
      return context.json(
        {
          ok: false,
          error:
            error instanceof DeviceRefusedError ? error.message : "测试失败。",
        },
        error instanceof DeviceRefusedError ? 409 : 500,
      );
    }
  });

  routes.get("/:id/screenshots/:shotId", userGuard, async (context) => {
    const device = await owned(context, context.req.param("id"));
    if (!device) return context.json({ error: "没有这台设备。" }, 404);
    const png = hub.screenshot(device.id, context.req.param("shotId"));
    if (!png)
      return context.json({ error: "截图已过期（只保留 30 分钟）。" }, 404);
    return new Response(new Uint8Array(png), {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, max-age=1800",
      },
    });
  });

  return routes;
}
