import type { BotAttention } from "@/lib/bot-lifecycle/queries";

/**
 * The sidebar Bot marker is one mutually-exclusive state, in the priority the person asked for:
 * error beats input, input beats unread, unread beats running, running beats nothing.
 *
 * It is deliberately derived rather than stored: attention rows already count questions,
 * approvals, stuck handoffs, unread conversations and unacknowledged failures from their durable
 * ledgers, while `busy` is the live channel signal. A separate sidebar-only status would drift
 * from both.
 */
export type BotSidebarStatus = "error" | "input" | "unread" | "running" | "none";

export function botSidebarStatus({
  attention,
  busy,
  selected,
}: {
  attention:
    | Pick<
        BotAttention,
        "questions" | "approvals" | "handoffs" | "unread" | "errorAt"
      >
    | undefined;
  busy: boolean;
  selected: boolean;
}): BotSidebarStatus {
  if (attention?.errorAt) return "error";
  if (
    attention &&
    attention.questions + attention.approvals + attention.handoffs > 0
  )
    return "input";
  if (!selected && attention && attention.unread > 0) return "unread";
  if (busy) return "running";
  return "none";
}
