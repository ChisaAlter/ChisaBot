import { memo } from "react";
import type { BotSidebarStatus } from "@/lib/bot-lifecycle/status-marker";

/**
 * The only persistent state ornament a sidebar Bot carries.
 *
 * One small anchor at the avatar's corner, never a text label: red is a failure that is still
 * unresolved, amber is an approval/question/reminder waiting on the person, green is a
 * completed-but-unread reply, and running is a hollow accent ring that breathes — a shape rather
 * than a fourth colour, so it cannot be confused with the three semantic states.
 */
export const BotStatusMarker = memo(function BotStatusMarker({
  status,
  label,
}: {
  status: BotSidebarStatus;
  label: string;
}) {
  if (status === "none") return null;
  return (
    <span
      aria-label={label}
      className="bot-status-marker"
      data-status={status}
      role="img"
      title={label}
    />
  );
});
