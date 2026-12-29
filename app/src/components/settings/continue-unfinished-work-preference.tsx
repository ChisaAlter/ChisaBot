import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import {
  saveUserPreferencesMutationOptions,
  useUserPreferences,
} from "@/lib/settings/message-list";
import type { UserPreferences } from "../../../../shared/user-preferences";

type PreferencesWithContinue = UserPreferences & {
  continueUnfinishedWork?: boolean;
};

/**
 * 「继续未完成的工作」开关（设置 → 常规）：
 * 默认开启保持现状；关闭后机器人完成回合不再主动续跑（follow-up / 自动继续），
 * 但断线恢复与审批续执行不受影响。
 */
export function ContinueUnfinishedWorkPreference() {
  const t = useT();
  const queryClient = useQueryClient();
  const { userId, data, settled } = useUserPreferences();
  const save = useMutation(
    saveUserPreferencesMutationOptions(queryClient, userId),
  );
  const enabled =
    (data as PreferencesWithContinue | undefined)?.continueUnfinishedWork !==
    false;
  const handleChange = (next: boolean) => {
    if (!userId || save.isPending) return;
    save.mutate({ continueUnfinishedWork: next } as Partial<UserPreferences>, {
      onError: (error) => {
        toast.error(
          error instanceof Error
            ? error.message
            : t("settings.general.continueUnfinishedWork.saveFailed"),
        );
      },
    });
  };
  return (
    <SettingsRow
      checked={enabled}
      description={t("settings.general.continueUnfinishedWork.description")}
      disabled={!settled || !userId || save.isPending}
      kind="toggle"
      onCheckedChange={handleChange}
      settingItem="general.continue-unfinished-work"
      testId="continue-unfinished-work-row"
      title={t("settings.general.continueUnfinishedWork.title")}
    />
  );
}
