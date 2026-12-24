import { useRef } from "react";
import { useDocumentSync } from "@/hooks";
import type { BotAttention } from "@/lib/bot-lifecycle/queries";
import { t } from "@/lib/i18n";

/** Questions, approvals and stalled hand-offs: the things only the person can move forward. */
export function needsInput(bot: BotAttention): number {
  return bot.questions + bot.approvals + bot.handoffs;
}

/** What the badge says, in words, for the row's accessible name and its tooltip. */
export function attentionSummary(bot: BotAttention): string {
  const parts: string[] = [];
  if (bot.questions)
    parts.push(t("botProfile.attention.questions", { count: bot.questions }));
  if (bot.approvals)
    parts.push(t("botProfile.attention.approvals", { count: bot.approvals }));
  if (bot.handoffs)
    parts.push(t("botProfile.attention.handoffs", { count: bot.handoffs }));
  if (bot.unread)
    parts.push(t("botProfile.attention.unread", { count: bot.unread }));
  return parts.join(t("botProfile.attention.separator"));
}

/**
 * A browser notification when a Bot starts needing this person, if they allowed notifications and
 * did not mute this Bot. Badges show either way; this is the interruption, and it is opt-in.
 */
export function useAttentionNotifications(bots: BotAttention[] | undefined) {
  const seen = useRef<Map<string, number> | null>(null);
  useDocumentSync(bots, (_doc, currentBots) => {
    if (!currentBots) return;
    const previous = seen.current;
    seen.current = new Map(currentBots.map((bot) => [bot.agentId, needsInput(bot)]));
    // The first answer is the state on arrival, not news.
    if (!previous) return;
    let permitted = false;
    try {
      permitted =
        typeof Notification !== "undefined" &&
        Notification.permission === "granted";
    } catch {
      permitted = false;
    }
    if (!permitted) return;
    for (const bot of currentBots) {
      const now = needsInput(bot);
      if (bot.notify === "none" || now <= (previous.get(bot.agentId) ?? 0))
        continue;
      try {
        new Notification(
          t("botProfile.attention.notificationTitle", { name: bot.name }),
          {
          body: attentionSummary(bot),
          tag: `chisabot-attention-${bot.agentId}`,
        });
      } catch {
        // A browser that refuses the constructor still has the badge.
      }
    }
  });
}
