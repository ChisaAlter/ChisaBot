import { AUTHORITY, escapeNotes, fromNote } from "../../../shared/provenance";
import {
  SCHEDULE_MARKER,
  SCHEDULE_SILENT_MARKER,
} from "../../../shared/schedules";

/** The framed user message a schedule firing hands to the Bot; exported for regression tests. */
export function formatScheduleMessage(input: {
  scheduleId: string;
  title: string;
  instruction: string;
  runId: string;
  at: string;
  late: string;
  manual: boolean;
  conditionContextNote?: string | null;
}): string {
  const safeTitle = escapeNotes(input.title);
  const head = input.manual
    ? `定时任务「${safeTitle}」手动运行（${input.at}）。`
    : `定时任务「${safeTitle}」到点了（${input.at}${input.late}）。`;
  return [
    fromNote({
      from: "schedule",
      what: "scheduled task",
      authority: AUTHORITY.onBehalf,
    }),
    `${SCHEDULE_MARKER}${input.scheduleId}:${input.runId}⟧`,
    head,
    "这是你之前替用户设好的定时任务（不是用户刚发的消息）。现在就照下面的说明做，做完用一两句话告诉用户结果；如果是提醒，就直接、简短地提醒用户要做的事。不要再新建或修改定时任务，除非说明里要求。",
    !input.manual
      ? `如果这是一个「主动巡检 / 日常关怀 / 盯盘监控」类任务，请先调用工具（如 memory_search、web_search 等）检查是否有未闭环待办、重要变化或值得主动开口提醒用户的事：若有，请直接简短开口汇报或关怀；若一切正常、没有任何值得打扰用户的新情况，请只回复 ${SCHEDULE_SILENT_MARKER}（系统会静默记为巡检完成，不在聊天窗刷屏打扰用户）。`
      : "",
    input.conditionContextNote ?? "",
    `说明：${escapeNotes(input.instruction)}`,
  ]
    .filter(Boolean)
    .join("\n");
}
