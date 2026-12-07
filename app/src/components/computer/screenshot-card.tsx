import { IconCamera, IconLoader2 } from "@tabler/icons-react";
import { useState } from "react";
import { Lightbox } from "@/components/rich-previews/lightbox";
import { useExternalConnection } from "@/hooks";
import { tryClient } from "@/lib/client";

/**
 * 用户明确要「截个图」时，对话里放一张缩略图（2026-10-13，Hark 第二轮）。
 *
 * 以前没有截图工具，机器人只能说「我没有截图工具」——可画面明明就在右栏。现在 computer_screenshot
 * 截当前画面：缩成 JPEG，对话里显示缩略图，点开看大图。图片不进模型上下文、也不进会话记录（太大）。
 *
 * 第四轮（2026-10-13）：同时交给服务器按人存一份（/api/chat-shots/:工具调用 id，server/src/chat-shots.ts），
 * 换设备、换浏览器打开同一会话也看得到；本机 localStorage 只是缓存，省一次下载。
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

/** 把 PNG 缩成宽 ≤960 的 JPEG（约 60–120KB），够看清又不撑爆本机存储。 */
export async function shrinkPng(base64: string): Promise<string> {
  const img = new Image();
  img.src = `data:image/png;base64,${base64}`;
  await img.decode();
  const scale = Math.min(1, 960 / img.naturalWidth);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext("2d")?.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.78);
}

/** 在浏览器内尽量压缩 PNG 帧为 JPEG，不支持 canvas 的无头单测环境下回退原始 dataUrl。 */
export async function shrinkShotDataUrl(dataUrl: string): Promise<string> {
  const prefix = "data:image/png;base64,";
  if (!dataUrl.startsWith(prefix)) return dataUrl;
  try {
    const shrunk = await shrinkPng(dataUrl.slice(prefix.length));
    return shrunk.startsWith("data:image/") && shrunk.length < dataUrl.length
      ? shrunk
      : dataUrl;
  } catch {
    return dataUrl;
  }
}

export function ScreenshotCard({
  id,
  running,
  failed,
  url,
}: {
  id?: string;
  running: boolean;
  failed?: string;
  url?: string;
}) {
  const [open, setOpen] = useState(false);
  const [trackedId, setTrackedId] = useState(id);
  const [remoteGone, setRemoteGone] = useState(false);
  const [probedShotId, setProbedShotId] = useState<string | null>(null);
  if (trackedId !== id) {
    setTrackedId(id);
    setRemoteGone(false);
    setProbedShotId(null);
  }
  const local = shotFor(id);
  const remoteConfirmed = Boolean(
    id &&
      !local &&
      !remoteGone &&
      !isChatShotMissing(id) &&
      (isChatShotConfirmed(id) || probedShotId === id),
  );
  const shouldProbe = Boolean(
    !running &&
      !failed &&
      !local &&
      id &&
      !remoteGone &&
      !isChatShotConfirmed(id) &&
      !isChatShotMissing(id),
  );
  useExternalConnection(shouldProbe && id ? id : false, (targetId, signal) => {
    void probeChatShot(targetId).then((exists) => {
      if (signal.aborted) return;
      if (exists) {
        setProbedShotId(targetId);
      } else {
        setRemoteGone(true);
      }
    });
  });
  // 仅在本地缓存存在或服务端 `?meta=1` 已确认存在时才绑定 `/api/chat-shots/:id`，避免 404 控制台噪音。
  const shot =
    local ??
    (remoteConfirmed && id
      ? {
          src: `/api/chat-shots/${encodeURIComponent(id)}`,
          url: undefined,
          at: 0,
          remote: true,
        }
      : undefined);
  let host = url ?? shot?.url ?? "";
  try {
    if (host) host = new URL(host).hostname.replace(/^www\./, "");
  } catch {}
  if (running)
    return (
      <span
        className="shot-card shot-card-line inline-flex items-center gap-2 rounded-xl border border-[var(--inset-border)] bg-[var(--inset-bg)] px-3 py-2 text-xs text-[var(--ink-2)]"
        data-surface="inset"
      >
        <IconLoader2 className="size-4 animate-spin text-[var(--accent)]" />
        {"正在截图…"}
      </span>
    );
  if (failed || !shot)
    return (
      <span
        className="shot-card shot-card-line inline-flex items-center gap-2 rounded-xl border border-[var(--inset-border)] bg-[var(--inset-bg)] px-3 py-2 text-xs text-[var(--ink-3)]"
        data-surface="inset"
        title={failed}
      >
        <IconCamera className="size-4 shrink-0" />
        {failed ? "没截到图" : `截图${host ? ` · ${host}` : ""}`}
      </span>
    );
  return (
    <>
      <button
        className="shot-card relative block w-full max-w-[420px] overflow-hidden rounded-xl border border-[var(--inset-border)] bg-[var(--inset-bg)] text-left focus-visible:outline-2 focus-visible:outline-[var(--focus-line)] focus-visible:outline-offset-2"
        data-surface="inset"
        onClick={() => setOpen(true)}
        title="点开看大图"
        type="button"
      >
        <img
          alt={`${host || "页面"}的截图`}
          className="block aspect-[16/10] w-full object-cover"
          data-shot-source={local ? "local" : "server"}
          decoding="async"
          onError={() => {
            if (!local && id) {
              markChatShotMissing(id);
              setRemoteGone(true);
            }
          }}
          src={shot.src}
        />
        {host ? (
          <span className="shot-card-host block border-t border-[var(--line)] px-3 py-1.5 text-xs text-[var(--ink-3)]">
            {host}
          </span>
        ) : null}
      </button>
      {/* 点开用和聊天图片同一个看大图（缩放、下载、Esc，DESIGN.md §31）。 */}
      {open ? (
        <Lightbox
          images={[
            {
              src: shot.src,
              alt: `${host || "页面"}的截图`,
              name: `截图${host ? `-${host}` : ""}.jpg`,
            },
          ]}
          onClose={() => setOpen(false)}
          startIndex={0}
        />
      ) : null}
    </>
  );
}
