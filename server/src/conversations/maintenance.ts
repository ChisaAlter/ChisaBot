import {
  accessSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { access, readFile, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readDshMaintenanceRoot } from "../config";
import { logger } from "../lib/logger";
import { ConversationMaintenanceError, isQuiescing } from "../runtime/quiesce";

export { ConversationMaintenanceError };

export const MAINTENANCE_PROBE_CACHE_TTL_MS = 500;
export const DEFAULT_MAINTENANCE_STALE_MS = 10 * 60_000;

type ProbeOutcome = "open" | "closed" | "error";

type ProbeCacheEntry = {
  outcome: ProbeOutcome;
  expiresAt: number;
};

const MAX_PROBE_CACHE_ENTRIES = 16;
const probeCache = new Map<string, ProbeCacheEntry>();
const inflightProbes = new Map<string, Promise<ProbeOutcome>>();

export type MaintenanceProbeOptions = {
  ttlMs?: number;
  now?: () => number;
  accessFn?: (path: string) => Promise<void>;
  staleMs?: number;
  bootId?: string | null;
  log?: (line: string) => void;
};

export type MaintenanceMarkerInfo = {
  exists: boolean;
  job?: string;
  pid?: number;
  hostBootId?: string;
  startedAt?: string;
  ageMs?: number;
  stale?: boolean;
  reason?: string;
};

export type MaintenanceStatus = {
  closed: boolean;
  marker: MaintenanceMarkerInfo;
};

export function clearMaintenanceProbeCache(): void {
  probeCache.clear();
  inflightProbes.clear();
}

function setCachedProbe(markerPath: string, entry: ProbeCacheEntry): void {
  probeCache.delete(markerPath);
  probeCache.set(markerPath, entry);
  if (probeCache.size <= MAX_PROBE_CACHE_ENTRIES) return;
  const oldest = probeCache.keys().next().value;
  if (oldest !== undefined) probeCache.delete(oldest);
}

function interpretOutcome(outcome: ProbeOutcome): boolean {
  if (outcome === "open") return false;
  if (outcome === "closed") return true;
  throw new ConversationMaintenanceError();
}

function readStaleMs(options: MaintenanceProbeOptions): number {
  if (options.staleMs !== undefined) return options.staleMs;
  const raw = process.env.CHISABOT_MAINTENANCE_STALE_SECONDS?.trim();
  const seconds = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : DEFAULT_MAINTENANCE_STALE_MS;
}

let cachedBootId: string | null | undefined;

function currentBootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  try {
    cachedBootId =
      readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    cachedBootId = null;
  }
  return cachedBootId;
}

type ParsedMarker = {
  job?: string;
  pid?: number;
  hostBootId?: string;
  startedAt?: string;
};

function parseMarker(content: string): ParsedMarker {
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      return {
        ...(typeof parsed.job === "string" ? { job: parsed.job } : {}),
        ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
        ...(typeof parsed.hostBootId === "string"
          ? { hostBootId: parsed.hostBootId }
          : {}),
        ...(typeof parsed.startedAt === "string"
          ? { startedAt: parsed.startedAt }
          : {}),
      };
    } catch {
      return { job: trimmed };
    }
  }
  return trimmed ? { job: trimmed } : {};
}

function evaluateMarker(
  content: string,
  mtimeMs: number,
  now: number,
  staleMs: number,
  bootId: string | null,
): MaintenanceMarkerInfo {
  const parsed = parseMarker(content);
  const startedMs = parsed.startedAt ? Date.parse(parsed.startedAt) : Number.NaN;
  const reference = Number.isFinite(mtimeMs)
    ? mtimeMs
    : Number.isFinite(startedMs)
      ? startedMs
      : now;
  const ageMs = Math.max(0, now - reference);
  if (parsed.hostBootId && bootId && parsed.hostBootId !== bootId) {
    return {
      exists: true,
      ...parsed,
      ageMs,
      stale: true,
      reason: "host-rebooted",
    };
  }
  if (ageMs > staleMs) {
    return {
      exists: true,
      ...parsed,
      ageMs,
      stale: true,
      reason: "heartbeat-expired",
    };
  }
  return { exists: true, ...parsed, ageMs, stale: false };
}

function markerPathForRoot(root: string): string {
  return join(resolve(root), ".maintenance");
}

function logStaleRelease(
  log: ((line: string) => void) | undefined,
  markerPath: string,
  marker: MaintenanceMarkerInfo,
): void {
  const line = JSON.stringify({
    type: "maintenance-stale-released",
    markerPath,
    job: marker.job ?? null,
    reason: marker.reason ?? "stale",
    ageMs: marker.ageMs ?? null,
  });
  (log ?? ((value: string) => logger.warn(value)))(line);
}

export async function readMaintenanceStatus(
  options: MaintenanceProbeOptions = {},
): Promise<MaintenanceStatus> {
  const root = readDshMaintenanceRoot();
  if (!root) return { closed: false, marker: { exists: false } };
  const markerPath = markerPathForRoot(root);
  try {
    const [content, info] = await Promise.all([
      readFile(markerPath, "utf8"),
      stat(markerPath),
    ]);
    const marker = evaluateMarker(
      content,
      info.mtimeMs,
      (options.now ?? Date.now)(),
      readStaleMs(options),
      options.bootId === undefined ? currentBootId() : options.bootId,
    );
    return { closed: true, marker };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { closed: false, marker: { exists: false } };
    }
    throw new ConversationMaintenanceError();
  }
}

export async function clearMaintenanceMarker(
  options: MaintenanceProbeOptions = {},
): Promise<{ removed: boolean; marker: MaintenanceMarkerInfo }> {
  const root = readDshMaintenanceRoot();
  if (!root) return { removed: false, marker: { exists: false } };
  const markerPath = markerPathForRoot(root);
  const status = await readMaintenanceStatus(options);
  if (!status.marker.exists) return { removed: false, marker: status.marker };
  try {
    await unlink(markerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  probeCache.delete(markerPath);
  return { removed: true, marker: status.marker };
}

/**
 * 异步无阻塞探测维护标记（`fs/promises` + 500ms 极短缓存 + 并发合并）。
 * 严格保持 fail-closed 语义：`ENOENT` → 开放；文件存在且未过期 → 关闭；
 * 崩溃残留（主机重启或心跳超时）自动清理并记录结构化审计日志；其他权限/IO 异常 → 拒绝。
 */
export async function conversationAdmissionClosedAsync(
  options: MaintenanceProbeOptions = {},
): Promise<boolean> {
  if (isQuiescing()) return true;
  const root = readDshMaintenanceRoot();
  if (!root) return false;
  const markerPath = markerPathForRoot(root);
  const ttlMs = options.ttlMs ?? MAINTENANCE_PROBE_CACHE_TTL_MS;
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const cached = probeCache.get(markerPath);
  if (ttlMs > 0 && cached && now < cached.expiresAt) {
    return interpretOutcome(cached.outcome);
  }
  const existing = inflightProbes.get(markerPath);
  if (existing) {
    return interpretOutcome(await existing);
  }
  const probeAccess = options.accessFn ?? ((path: string) => access(path));
  const pending = (async (): Promise<ProbeOutcome> => {
    try {
      await probeAccess(markerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "open";
      return "error";
    }
    try {
      const [content, info] = await Promise.all([
        readFile(markerPath, "utf8"),
        stat(markerPath),
      ]);
      const marker = evaluateMarker(
        content,
        info.mtimeMs,
        nowFn(),
        readStaleMs(options),
        options.bootId === undefined ? currentBootId() : options.bootId,
      );
      if (!marker.stale) return "closed";
      try {
        await unlink(markerPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "closed";
      }
      logStaleRelease(options.log, markerPath, marker);
      return "open";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "open";
      return "error";
    }
  })();
  inflightProbes.set(markerPath, pending);
  try {
    const outcome = await pending;
    if (ttlMs > 0) {
      setCachedProbe(markerPath, { outcome, expiresAt: nowFn() + ttlMs });
    }
    return interpretOutcome(outcome);
  } finally {
    if (inflightProbes.get(markerPath) === pending) {
      inflightProbes.delete(markerPath);
    }
  }
}

export async function assertConversationAdmissionOpenAsync(
  options: MaintenanceProbeOptions = {},
): Promise<void> {
  if (await conversationAdmissionClosedAsync(options)) {
    throw new ConversationMaintenanceError();
  }
}

/** The updater closes admission before draining and backing up the persistent runtime volume. */
export function conversationAdmissionClosed(
  options: MaintenanceProbeOptions = {},
): boolean {
  if (isQuiescing()) return true;
  const root = readDshMaintenanceRoot();
  if (!root) return false;
  const markerPath = markerPathForRoot(root);
  try {
    accessSync(markerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new ConversationMaintenanceError();
  }
  try {
    const content = readFileSync(markerPath, "utf8");
    const info = statSync(markerPath);
    const marker = evaluateMarker(
      content,
      info.mtimeMs,
      (options.now ?? Date.now)(),
      readStaleMs(options),
      options.bootId === undefined ? currentBootId() : options.bootId,
    );
    if (!marker.stale) return true;
    try {
      unlinkSync(markerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
    logStaleRelease(options.log, markerPath, marker);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new ConversationMaintenanceError();
  }
}

export function assertConversationAdmissionOpen(
  options: MaintenanceProbeOptions = {},
): void {
  if (conversationAdmissionClosed(options)) throw new ConversationMaintenanceError();
}
