import { IconRefresh, IconWifiOff } from "@tabler/icons-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useTimeout } from "@/hooks";
import {
  reconnectChannelEventsNow,
  useChannelConnectionState,
} from "@/lib/channels/use-channel-events";
import { useT } from "@/lib/i18n";
import { pcBridge } from "@/lib/pc-bridge";

/** 断连宽限期（毫秒）：短于 3 秒的瞬时抖动不显示横幅，避免视觉干扰。 */
export const SERVER_CONNECTION_GRACE_MS = 3_000;

/**
 * Web / 云端会话的服务端断连重连提示横幅：
 * - 位于 `GlassShell` 主列普通文档流中，不遮挡聊天输入框；
 * - Electron 桌面端由专属 `PcLinkHint` / 离线壳处理，此处自动跳过避免重叠；
 * - 正常连接或短于 3 秒的瞬时断连保持隐藏；超期后以柔和琥珀提示条呈现并提供「立即重连」。
 */
export function ServerConnectionBanner({
  graceMs = SERVER_CONNECTION_GRACE_MS,
}: {
  graceMs?: number;
}) {
  const t = useT();
  const connection = useChannelConnectionState();
  const [graceElapsed, setGraceElapsed] = useState(false);

  const isElectronDesktop = Boolean(pcBridge());
  const disconnected = !isElectronDesktop && connection.status !== "connected";

  if (!disconnected && graceElapsed) {
    setGraceElapsed(false);
  }

  const remainingMs =
    disconnected && !graceElapsed
      ? Math.max(
          0,
          graceMs -
            (connection.disconnectedSince !== null
              ? Math.max(0, Date.now() - connection.disconnectedSince)
              : 0),
        )
      : null;

  useTimeout(() => {
    setGraceElapsed(true);
  }, remainingMs);

  if (!disconnected || !graceElapsed) {
    return null;
  }

  const isOffline = connection.status === "offline";

  return (
    <div
      aria-live="polite"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-[color-mix(in_srgb,var(--sem-warn)_32%,transparent)] bg-[var(--sem-warn-soft)] px-4 py-2 text-xs text-[var(--ink-1)]"
      data-status={connection.status}
      data-testid="server-connection-banner"
      role="status"
    >
      <span className="flex min-w-0 items-center gap-2">
        <IconWifiOff
          aria-hidden="true"
          className="size-3.5 shrink-0 text-[var(--sem-warn)]"
        />
        <span className="truncate font-medium">
          {isOffline ? t("server.offline") : t("server.disconnected")}
        </span>
      </span>
      <Button
        className="shrink-0"
        data-testid="server-connection-reconnect"
        onClick={() => reconnectChannelEventsNow()}
        size="xs"
        type="button"
        variant="outline"
      >
        <IconRefresh aria-hidden="true" className="size-3" />
        {t("server.reconnectNow")}
      </Button>
    </div>
  );
}
