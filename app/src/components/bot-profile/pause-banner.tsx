import { IconPlayerPause } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { setBotPausedMutationOptions } from "@/lib/bot-lifecycle/mutations";
import { botLifecycleQueryOptions } from "@/lib/bot-lifecycle/queries";
import { useT } from "@/lib/i18n";
import { queryClient } from "@/query-client";

/**
 * "Paused, tap to resume", wherever a paused Bot is shown.
 *
 * Renders nothing while the Bot runs, or while its state is loading, so a surface can drop it in
 * above a conversation or a profile without deciding anything itself.
 */
export function BotPausedBanner({ agentId }: { agentId: string }) {
  const t = useT();
  const lifecycle = useQuery(botLifecycleQueryOptions(agentId));
  const resume = useMutation(setBotPausedMutationOptions(queryClient));
  if (!lifecycle.data?.paused) return null;
  return (
    <div
      className="flex w-full flex-wrap items-center justify-between gap-3 rounded-2xl border border-[color-mix(in_srgb,var(--sem-warn)_34%,transparent)] bg-[var(--sem-warn-soft)] px-3.5 py-2.5 text-[13px] text-[var(--ink-1)]"
      data-surface="bubble"
      data-tone="warn"
      role="status"
    >
      <div className="flex min-w-0 flex-[1_1_11rem] items-center gap-2">
        <IconPlayerPause
          aria-hidden="true"
          className="size-4 shrink-0 text-[var(--sem-warn)]"
        />
        <span className="min-w-0 leading-5">
          {t("botProfile.paused.message")}
        </span>
      </div>
      <Button
        className="shrink-0"
        feedback="resume"
        mutation={resume}
        onClick={() => resume.mutate({ agentId, paused: false })}
        size="sm"
        variant="outline"
      >
        {t("botProfile.paused.resume")}
      </Button>
    </div>
  );
}
