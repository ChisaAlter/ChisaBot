import { IconAlarm } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { memo } from "react";
import { z } from "zod";
import "@/components/chat/turn-timeline.css";
import { useRenderTool } from "@/lib/chat/renderers";
import { type CardCheck, registerCardCheck } from "./tool-renderers";

/**
 * `schedule_create` 确认内容卡（收口至 `min(100%, 560px)` 单层 `16px` `data-surface="bubble"`）。
 */
const parameters = z.object({ title: z.string().optional() }).passthrough();

type Created = {
  ok?: boolean;
  confirmation?: string;
  schedule?: {
    id: string;
    title: string;
    schedule: string;
    kind: string;
    nextRunText: string | null;
  };
};

function parse(result: unknown): Created | null {
  let value: unknown = result;
  for (let depth = 0; depth < 3 && typeof value === "string"; depth++) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const created = value as Created | null;
  return created &&
    typeof created === "object" &&
    created.ok &&
    created.schedule
    ? created
    : null;
}

/** schedule_create 完成后画不画卡片：建成了才画；被拒绝 / 报错时 ScheduleCard 返回 null。 */
export const scheduleDrawsCard: CardCheck = registerCardCheck(
  ["schedule_create"],
  ({ result }) => parse(result) !== null,
);

export function ScheduleTool() {
  useRenderTool({
    name: "schedule_create",
    parameters,
    render: ({ parameters: given, status, result }) => (
      <ScheduleCard
        pending={status !== "complete"}
        result={parse(result)}
        title={typeof given?.title === "string" ? given.title : ""}
      />
    ),
  });
  return null;
}

const ScheduleCard = memo(function ScheduleCard({
  pending,
  result,
  title,
}: {
  pending: boolean;
  result: Created | null;
  title: string;
}) {
  if (!pending && !result) return null;
  const s = result?.schedule;
  return (
    <div
      className="schedule-card schedule-card-v2"
      data-state={pending ? "pending" : "done"}
      data-surface="bubble"
      data-testid="schedule-card"
    >
      <span
        aria-hidden="true"
        className="decision-icon"
        data-tone={pending ? "default" : "accent"}
      >
        <IconAlarm className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="schedule-card-t truncate text-sm font-semibold text-[var(--ink-1)]">
          {s?.title || title || "定时任务"}
        </div>
        <div className="schedule-card-s truncate text-xs text-[var(--ink-3)]">
          {pending
            ? "正在设置…"
            : s?.kind === "once"
              ? `${s.nextRunText ?? s.schedule} 提醒一次`
              : `${s?.schedule ?? ""}${s?.nextRunText ? ` · 下次 ${s.nextRunText}` : ""}`}
        </div>
      </div>
      {!pending ? (
        <Link
          className="schedule-card-a shrink-0 rounded-lg border border-[var(--control-border)] bg-[var(--control-bg)] px-2.5 py-1 text-xs font-medium text-[var(--ink-1)] transition-colors hover:border-[var(--line-strong)] focus-visible:outline-2 focus-visible:outline-[var(--focus-line)] focus-visible:outline-offset-2"
          to="/settings/schedules"
        >
          {"管理"}
        </Link>
      ) : null}
    </div>
  );
});
