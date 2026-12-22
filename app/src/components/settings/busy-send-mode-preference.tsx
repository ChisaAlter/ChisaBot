import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext } from "react";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import {
  type BusySendMode,
  setBusySendMode,
  useBusySendMode,
} from "@/lib/chat/busy-send-mode";

const BUSY_SEND_MODE_ITEMS: readonly GlassTabItem<BusySendMode>[] = [
  {
    value: "smart",
    label: "智能插话",
    testId: "busy-send-mode-smart",
  },
  {
    value: "queue",
    label: "排队等待",
    testId: "busy-send-mode-queue",
  },
];

function descriptionForMode(mode: BusySendMode): string {
  if (mode === "queue") {
    return "排队：先进入输入框上方队列，本轮结束后按顺序发送，支持随时编辑、排序或插队。按 ⌘/Ctrl + Enter 可临时直接插话。";
  }
  return "不排队：AI 正在回复时直接发送，由 AI 自动判断打断当前任务，或将当前任务转入后台继续。按 ⌘/Ctrl + Enter 可临时改为排队。";
}

/**
 * 「AI 忙碌时发送消息」偏好行（设置 → 常规）：
 * 遵守 AGENTS.md Rule 8（`SettingsRow kind="control"` + `GlassTabs role="radiogroup"`），
 * 默认 `"smart"`（智能插话 / 不排队），切换后即时写入本地缓存并同步 `/api/settings/preferences`。
 */
export function BusySendModePreference() {
  const mode = useBusySendMode();
  const queryClient = useContext(QueryClientContext);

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
          ariaLabel="AI 忙碌时发送消息"
          items={BUSY_SEND_MODE_ITEMS}
          onValueChange={handleChange}
          role="radiogroup"
          size="default"
          testId="busy-send-mode-tabs"
          value={mode}
        />
      }
      description={descriptionForMode(mode)}
      kind="control"
      settingItem="general.busy-send-mode"
      testId="busy-send-mode-row"
      title={"AI 忙碌时发送消息"}
    />
  );
}
