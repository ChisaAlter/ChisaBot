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
import { relativeTime } from "@/lib/relative-time";
import { queryClient } from "@/query-client";
import {
  activityStatusIsFailure,
  activityStatusZh,
} from "../../../../shared/activity-labels";
import { cn } from "@/lib/utils";

const ICONS: Record<ActivityKind, typeof IconBell> = {
  schedule: IconCalendarRepeat,
  responsibility: IconTargetArrow,
  handoff: IconArrowsExchange,
  approval: IconChecks,
  question: IconHelpCircle,
  follow_up: IconClockPlay,
};

const KIND_LABEL: Record<ActivityKind, string> = {
  schedule: "定时任务",
  responsibility: "职责",
  handoff: "委派任务",
  approval: "审批",
  question: "提问",
  follow_up: "跟进",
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
      {"停止"}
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
      {"取消"}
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
          {KIND_LABEL[item.kind]} ·{" "}
          {item.needsYou
            ? activityStatusIsFailure(item.status)
              ? activityStatusZh(item.status)
              : "需要你"
            : activityStatusZh(item.status)}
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
              {"打开"}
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
