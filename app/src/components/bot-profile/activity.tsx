import {
  IconArrowsExchange,
  type IconBell,
  IconCalendarRepeat,
  IconChecks,
  IconClockPlay,
  IconHelpCircle,
  IconTargetArrow,
} from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  cancelFollowUpMutationOptions,
  stopHandoffMutationOptions,
} from "@/lib/bot-lifecycle/mutations";
import type { ActivityItem, ActivityKind } from "@/lib/bot-lifecycle/queries";
import { type MessageKey, useT } from "@/lib/i18n";
import { relativeTime } from "@/lib/relative-time";
import { cn } from "@/lib/utils";
import { queryClient } from "@/query-client";
import { activityStatusIsFailure } from "../../../../shared/activity-labels";

const ICONS: Record<ActivityKind, typeof IconBell> = {
  schedule: IconCalendarRepeat,
  responsibility: IconTargetArrow,
  handoff: IconArrowsExchange,
  approval: IconChecks,
  question: IconHelpCircle,
  follow_up: IconClockPlay,
};

const KIND_KEYS: Record<ActivityKind, MessageKey> = {
  schedule: "botProfile.activity.kind.schedule",
  responsibility: "botProfile.activity.kind.responsibility",
  handoff: "botProfile.activity.kind.handoff",
  approval: "botProfile.activity.kind.approval",
  question: "botProfile.activity.kind.question",
  follow_up: "botProfile.activity.kind.follow_up",
};

const STATUS_KEYS: Record<string, MessageKey> = {
  running: "botProfile.activityStatus.running",
  queued: "botProfile.activityStatus.queued",
  succeeded: "botProfile.activityStatus.succeeded",
  ok: "botProfile.activityStatus.ok",
  failed: "botProfile.activityStatus.failed",
  stopped: "botProfile.activityStatus.stopped",
  delivered: "botProfile.activityStatus.delivered",
  retrying: "botProfile.activityStatus.retrying",
  scheduled: "botProfile.activityStatus.scheduled",
  active: "botProfile.activityStatus.active",
  done: "botProfile.activityStatus.done",
  waiting: "botProfile.activityStatus.waiting",
  "waiting for you": "botProfile.activityStatus.waitingForYou",
  skipped: "botProfile.activityStatus.skipped",
  error: "botProfile.activityStatus.error",
  cancelled: "botProfile.activityStatus.cancelled",
};

/** Where an item opens: its conversation when it has one, otherwise the screen that owns its kind. */
function linkFor(item: ActivityItem) {
  if (item.channelId)
    return (
      <Link to="/channel/$channelId" params={{ channelId: item.channelId }} />
    );
  switch (item.kind) {
    case "approval":
    case "question":
      return <Link to="/approvals" />;
    case "responsibility":
      return <Link to="/responsibilities" />;
    case "schedule":
      return <Link to="/settings/schedules" />;
    default:
      return null;
  }
}

export function ActivityRow({
  agentId,
  item,
}: {
  agentId: string;
  item: ActivityItem;
}) {
  const t = useT();
  const statusLabel = (status: string) => {
    const key = STATUS_KEYS[status];
    return key ? t(key) : status;
  };
  const stop = useMutation(stopHandoffMutationOptions(queryClient));
  const cancel = useMutation(cancelFollowUpMutationOptions(queryClient));
  const Icon = ICONS[item.kind];
  const link = linkFor(item);
  const when = relativeTime(item.at);
  const control = item.stoppable ? (
    <Button
      disabled={stop.isPending}
      feedback="stop"
      mutation={stop}
      mutationWhen={stop.variables?.id === item.id}
      onClick={() => stop.mutate({ agentId, id: item.id })}
      size="sm"
      variant="outline"
    >
      {t("botProfile.activity.stop")}
    </Button>
  ) : item.cancellable ? (
    <Button
      disabled={cancel.isPending}
      feedback="cancel"
      mutation={cancel}
      mutationWhen={cancel.variables?.id === item.id}
      onClick={() => cancel.mutate({ agentId, id: item.id })}
      size="sm"
      variant="outline"
    >
      {t("botProfile.activity.cancel")}
    </Button>
  ) : null;
  const content = (
    <>
      <ItemMedia variant="icon">
        <Icon />
      </ItemMedia>
      <ItemContent>
        <ItemTitle>{item.title}</ItemTitle>
        <ItemDescription
          className={cn(
            activityStatusIsFailure(item.status) && "text-destructive",
          )}
        >
          {t(KIND_KEYS[item.kind])} ·{" "}
          {item.needsYou
            ? activityStatusIsFailure(item.status)
              ? statusLabel(item.status)
              : t("botProfile.activity.needsYou")
            : statusLabel(item.status)}
          {when ? ` · ${when}` : ""}
          {item.detail ? ` · ${item.detail}` : ""}
        </ItemDescription>
      </ItemContent>
    </>
  );
  /*
   * A row with a Stop or Cancel keeps the row itself unlinked, so the button is not nested inside a
   * link; the conversation is still one click away through the title's own link.
   */
  const failed = activityStatusIsFailure(item.status);
  if (control)
    return (
      <Item
        className={cn(failed && "is-failed")}
        data-status={item.status}
        size="sm"
      >
        {content}
        <ItemActions>
          {link ? (
            <Button render={link} size="sm" variant="ghost">
              {t("botProfile.activity.open")}
            </Button>
          ) : null}
          {control}
        </ItemActions>
      </Item>
    );
  return link ? (
    <Item
      className={cn(failed && "is-failed")}
      data-status={item.status}
      render={link}
      size="sm"
    >
      {content}
    </Item>
  ) : (
    <Item
      className={cn(failed && "is-failed")}
      data-status={item.status}
      size="sm"
    >
      {content}
    </Item>
  );
}
