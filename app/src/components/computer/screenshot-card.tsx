import { IconCamera, IconLoader2 } from "@tabler/icons-react";
import { useState } from "react";
import { Lightbox } from "@/components/rich-previews/lightbox";
import { useExternalConnection } from "@/hooks";
import {
  clearRememberedShots,
  extractChatShotId,
  isChatShotConfirmed,
  isChatShotMissing,
  keepShot,
  markChatShotMissing,
  markChatShotPersisted,
  probeChatShot,
  shotFor,
} from "@/lib/computers/screenshot-cache";

export {
  clearRememberedShots,
  extractChatShotId,
  isChatShotConfirmed,
  isChatShotMissing,
  keepShot,
  markChatShotMissing,
  markChatShotPersisted,
  probeChatShot,
  shotFor,
};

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
    return shrunk.startsWith("data:image/") &&
      !shrunk.endsWith(",") &&
      shrunk.length < dataUrl.length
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
  } catch { /* ignore: invalid URL falls back to raw host */ }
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
        className="shot-card relative block w-full max-w-[420px] overflow-hidden rounded-xl border border-[var(--inset-border)] bg-[var(--inset-bg)] text-left outline-none"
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
