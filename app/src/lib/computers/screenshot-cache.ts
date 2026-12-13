import { tryClient } from "@/lib/client";

/**
 * 聊天截图本地缓存与服务端持久化状态探测（纯数据层，无 UI / Lightbox 依赖）。
 *
 * 从 `screenshot-card.tsx` 拆出，避免登出路径（`auth/mutations.ts`）通过 `clearRememberedShots`
 * 把 Lightbox 及其浮层依赖静态拉入首屏 shell 块。
 */
const KEY = "chisabot-shots";
const KEEP = 24;
const MAX_TRACKED_SHOT_STATES = 200;
const CHAT_SHOT_PREFIX = "/api/chat-shots/";

const confirmedRemoteShots = new Set<string>();
const missingRemoteShots = new Set<string>();
const inFlightShotProbes = new Map<string, Promise<boolean>>();
const lastUploadedShot = new Map<string, string>();

function rememberShotState(set: Set<string>, id: string) {
  set.delete(id);
  set.add(id);
  while (set.size > MAX_TRACKED_SHOT_STATES) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function extractChatShotId(
  src: string | null | undefined,
): string | undefined {
  if (!src) return undefined;
  const trimmed = src.trim();
  if (!trimmed.startsWith(CHAT_SHOT_PREFIX)) return undefined;
  const raw = trimmed.slice(CHAT_SHOT_PREFIX.length).split(/[?#]/, 1)[0];
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function isChatShotConfirmed(id: string | undefined): boolean {
  if (!id) return false;
  return confirmedRemoteShots.has(id) || Boolean(shotFor(id));
}

export function isChatShotMissing(id: string | undefined): boolean {
  if (!id) return false;
  return missingRemoteShots.has(id);
}

export function markChatShotPersisted(id: string) {
  if (!id) return;
  missingRemoteShots.delete(id);
  rememberShotState(confirmedRemoteShots, id);
}

export function markChatShotMissing(id: string) {
  if (!id) return;
  confirmedRemoteShots.delete(id);
  rememberShotState(missingRemoteShots, id);
}

async function fetchChatShotMeta(id: string): Promise<boolean> {
  try {
    const response = await tryClient(
      `${CHAT_SHOT_PREFIX}${encodeURIComponent(id)}?meta=1`,
    );
    if (response.status === 404) {
      markChatShotMissing(id);
      return false;
    }
    if (!response.ok) {
      return false;
    }
    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    if (contentType.includes("application/json")) {
      const body = (await response.json().catch(() => null)) as {
        exists?: unknown;
      } | null;
      if (body?.exists === true) {
        markChatShotPersisted(id);
        return true;
      }
      if (body && "exists" in body && body.exists === false) {
        markChatShotMissing(id);
      }
      return false;
    }
    // 兼容未部署 `?meta=1` 的旧服务端直接返回图片流时的探测。
    if (contentType.startsWith("image/")) {
      markChatShotPersisted(id);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 在真正给 `<img src>` 绑定 `/api/chat-shots/:id` 前探测服务端是否已持久化该截图（走 `?meta=1` 恒回 200），
 * 彻底消除无图或已过期步骤的 404 控制台报错；同一 id 并发去重，缺失结果记忆避免重复请求。
 */
export async function probeChatShot(id: string): Promise<boolean> {
  if (!id) return false;
  if (isChatShotConfirmed(id)) return true;
  if (isChatShotMissing(id)) return false;

  const existing = inFlightShotProbes.get(id);
  if (existing) return existing;

  const pending = fetchChatShotMeta(id);
  inFlightShotProbes.set(id, pending);
  try {
    return await pending;
  } finally {
    if (inFlightShotProbes.get(id) === pending) {
      inFlightShotProbes.delete(id);
    }
  }
}

type Stored = Record<string, { src: string; url?: string; at: number }>;

function load(): Stored {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "{}") as Stored;
  } catch {
    return {};
  }
}

export function keepShot(
  id: string,
  src: string,
  url?: string,
  botId?: string,
) {
  if (lastUploadedShot.get(id) !== src) {
    lastUploadedShot.set(id, src);
    if (lastUploadedShot.size > MAX_TRACKED_SHOT_STATES) {
      const oldest = lastUploadedShot.keys().next().value;
      if (oldest !== undefined) lastUploadedShot.delete(oldest);
    }
    void tryClient(`/api/chat-shots/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: {
        dataUrl: src,
        ...(url ? { url } : {}),
        ...(botId ? { botId } : {}),
      },
    })
      .then((response) => {
        if (response.ok) {
          markChatShotPersisted(id);
        } else if (lastUploadedShot.get(id) === src) {
          lastUploadedShot.delete(id);
        }
      })
      .catch(() => {
        if (lastUploadedShot.get(id) === src) {
          lastUploadedShot.delete(id);
        }
      });
  }
  try {
    const all = load();
    all[id] = { src, ...(url ? { url } : {}), at: Date.now() };
    const ids = Object.keys(all).sort(
      (a, b) => (all[b]?.at ?? 0) - (all[a]?.at ?? 0),
    );
    for (const old of ids.slice(KEEP)) delete all[old];
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // 本机存不下就算了：这张图只是锦上添花，画面本来就在右栏。
  }
}

export function shotFor(id: string | undefined) {
  return id ? load()[id] : undefined;
}

export function clearRememberedShots() {
  confirmedRemoteShots.clear();
  missingRemoteShots.clear();
  inFlightShotProbes.clear();
  lastUploadedShot.clear();
  try {
    localStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}
