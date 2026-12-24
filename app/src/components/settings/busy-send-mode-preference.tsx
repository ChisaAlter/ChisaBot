import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext } from "react";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import {
  type BusySendMode,
  setBusySendMode,
  useBusySendMode,
} from "@/lib/chat/busy-send-mode";
import { useT } from "@/lib/i18n";

/**
 * 「AI 忙碌时发送消息」偏好行（设置 → 常规）：
 * 遵守 AGENTS.md Rule 8（`SettingsRow kind="control"` + `GlassTabs role="radiogroup"`），
 * 默认 `"smart"`（智能插话 / 不排队），切换后即时写入本地缓存并同步 `/api/settings/preferences`。
 */
export function BusySendModePreference() {
  const t = useT();
  const mode = useBusySendMode();
  const queryClient = useContext(QueryClientContext);
  const items: readonly GlassTabItem<BusySendMode>[] = [
    {
      value: "smart",
      label: t("settings.general.busySend.smart"),
      testId: "busy-send-mode-smart",
    },
    {
      value: "queue",
      label: t("settings.general.busySend.queue"),
      testId: "busy-send-mode-queue",
    },
  ];

  const handleChange = useCallback(
    (next: BusySendMode) => {
      setBusySendMode(next);
      if (!queryClient) return;
      for (const query of queryClient.getQueryCache().getAll()) {
        if (
          query.queryKey.length >= 2 &&
          query.queryKey[0] === "settings" &&
          query.queryKey[1] === "preferences"
        ) {
          queryClient.setQueryData<Record<string, unknown>>(
            query.queryKey,
            (prev) => (prev ? { ...prev, busySendMode: next } : prev),
          );
        }
      }
    },
    [queryClient],
  );

  return (
    <SettingsRow
      actions={
        <GlassTabs<BusySendMode>
          ariaLabel={t("settings.general.busySend.title")}
          items={items}
          onValueChange={handleChange}
          role="radiogroup"
          size="default"
          testId="busy-send-mode-tabs"
          value={mode}
        />
      }
      description={t(
        mode === "queue"
          ? "settings.general.busySend.description.queue"
          : "settings.general.busySend.description.smart",
      )}
      kind="control"
      settingItem="general.busy-send-mode"
      testId="busy-send-mode-row"
      title={t("settings.general.busySend.title")}
    />
  );
}
