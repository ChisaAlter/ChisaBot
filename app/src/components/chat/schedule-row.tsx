import { IconAlarm } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  TurnTimeline,
  TurnTimelineNode,
} from "@/components/chat/turn-timeline";
import { t, useT } from "@/lib/i18n";
import {
  firedGroupParts,
  firedHeadline,
  firedHeadlineParts,
  scheduleGroupOf,
  splitFiredHeadline,
} from "@/lib/schedule-fired";
import { scheduleRunsQueryOptions } from "@/lib/schedules";
import { parseScheduleMessage } from "../../../../shared/schedules";

/** 运行记录默认只带最近 20 条；折叠了更多条时按条数要（CB-105b），服务端封顶 RUNS_MAX。 */
const RUNS_DEFAULT = 20;

/** 运行记录里每次到点的时间（runId → startedAt）。任务删了 / 记录滚掉了就是空的，行上就不写时间。 */
function useRunTimes(
  scheduleId: string,
  count = 1,
): ReadonlyMap<string, string> {
  const runs = Math.max(RUNS_DEFAULT, count);
  const { data } = useQuery(scheduleRunsQueryOptions(scheduleId, runs));
  const times = new Map<string, string>();
  for (const run of data?.recentRuns ?? []) {
    times.set(run.id, run.scheduledFor ?? run.startedAt);
  }
  return times;
}

/**
 * 定时任务到点触发行（收编至 `TurnTimeline` 统一 30px 摘要行 + 单层 `inset` 展开槽）。
 */
export function ScheduleFiredRow({
  messageId,
  text,
}: {
  messageId: string;
  text: string;
}) {
  useT();
  const parsed = parseScheduleMessage(text);
  const group = scheduleGroupOf(messageId);
  const times = useRunTimes(parsed?.scheduleId ?? "", group?.length ?? 1);
  if (!parsed) return null;

  if (group && group.length > 1) {
    const runs = group
      .map((message) =>
        parseScheduleMessage(
          typeof message.content === "string" ? message.content : "",
        ),
      )
      .filter((run): run is NonNullable<typeof run> => run !== null);
    const known = runs
      .map((run) => times.get(run.runId))
      .filter((at): at is string => Boolean(at));
    const { title } = splitFiredHeadline(parsed.headline);
    const summary = firedGroupParts(title, runs.length, known);
    return (
      <div
        className="worker-result schedule-fired"
        data-message-id={messageId}
        data-testid="schedule-fired-group"
      >
        <TurnTimeline
          summary={
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <IconAlarm
                aria-hidden="true"
                className="size-3.5 shrink-0 text-[var(--ink-4)]"
                stroke={2}
              />
              <span className="schedule-fired-group-name">{summary.name}</span>
              <span
                className="schedule-fired-group-tail"
                data-testid="schedule-fired-group-tail"
              >
                {summary.tail.split(/(?<=，)/).map((piece) => (
                  <span key={piece}>{piece}</span>
                ))}
              </span>
            </span>
          }
          testId="schedule-fired-group-timeline"
          turnKey={`schedule-group:${messageId}`}
        >
          <TurnTimelineNode state="done" title={t("schedule.firedRecord")}>
            <div className="tl-inset-node" data-surface="inset">
              <ul
                className="schedule-fired-list flex flex-col gap-1 text-xs text-[var(--ink-2)]"
                data-testid="schedule-fired-group-list"
              >
                {runs.map((run) => (
                  <li key={run.runId}>
                    {firedHeadline(run.headline, times.get(run.runId))}
                  </li>
                ))}
              </ul>
              {parsed.instruction ? (
                <p className="text-xs text-[var(--ink-3)]">
                  {parsed.instruction}
                </p>
              ) : null}
              <Link
                className="schedule-fired-link text-xs text-[var(--accent-ink)] underline underline-offset-2"
                to="/settings/schedules"
              >
                {t("schedule.manage")}
              </Link>
            </div>
          </TurnTimelineNode>
        </TurnTimeline>
      </div>
    );
  }

  const singleParts = firedHeadlineParts(
    parsed.headline,
    times.get(parsed.runId),
  );
  return (
    <div
      className="worker-result schedule-fired"
      data-message-id={messageId}
      data-testid="schedule-fired"
    >
      <TurnTimeline
        summary={
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <IconAlarm
              aria-hidden="true"
              className="size-3.5 shrink-0 text-[var(--ink-4)]"
              stroke={2}
            />
            <span className="schedule-fired-group-name">
              {singleParts.name}
            </span>
            {singleParts.time ? (
              <span
                className="schedule-fired-group-tail"
                data-testid="schedule-fired-time"
              >
                {singleParts.time}
              </span>
            ) : null}
          </span>
        }
        testId="schedule-fired-timeline"
        turnKey={`schedule:${messageId}`}
      >
        <TurnTimelineNode state="done" title={t("schedule.instruction")}>
          <div className="tl-inset-node" data-surface="inset">
            {parsed.instruction ? (
              <p className="text-xs text-[var(--ink-2)]">
                {parsed.instruction}
              </p>
            ) : null}
            <Link
              className="schedule-fired-link text-xs text-[var(--accent-ink)] underline underline-offset-2"
              to="/settings/schedules"
            >
              {t("schedule.manage")}
            </Link>
          </div>
        </TurnTimelineNode>
      </TurnTimeline>
    </div>
  );
}
