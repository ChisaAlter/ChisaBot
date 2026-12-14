import { useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks/use-external-connection";
import {
  getDesktopNotificationsEnabled,
  isNotificationExcerptAllowed,
} from "@/hooks/use-reply-notifications";
import { useOpenThread } from "@/lib/channels/open-thread";
import { scheduleEvents, scheduleKeys } from "@/lib/schedules";
import { sanitizeNotificationExcerpt } from "../../../../shared/notifications";
import type { ScheduleEvent } from "../../../../shared/schedules";

const POLL_MS = 20_000;

export function fallbackScheduleNotificationBody(
  event: Pick<ScheduleEvent, "status" | "autoPaused">,
): string {
  if (event.autoPaused) {
    return "定时任务连续失败已自动暂停，点击查看";
  }
  if (event.status === "failed" || event.status === "interrupted") {
    return "定时任务执行未完成，点击查看";
  }
  if (event.status === "waiting") {
    return "定时任务等待你确认，点击查看";
  }
  if (event.status === "skipped") {
    return "定时任务已跳过，点击查看";
  }
  return "定时任务已完成，点击查看";
}

/** 清洗定时任务系统桌面通知正文；关闭消息摘要或激活隐私遮罩时回退为通用安全提示。 */
export function formatScheduleSystemNotificationBody(
  event: Pick<ScheduleEvent, "status" | "result" | "autoPaused">,
  allowExcerpt: boolean = isNotificationExcerptAllowed(),
): string {
  const fallback = fallbackScheduleNotificationBody(event);
  if (!allowExcerpt) {
    return fallback;
  }
  const cleanedResult = event.result
    ? sanitizeNotificationExcerpt(event.result, event.autoPaused ? 90 : 120)
    : "";
  if (event.autoPaused) {
    return cleanedResult
      ? sanitizeNotificationExcerpt(
          `连续失败已自动暂停，请检查后手动恢复：${cleanedResult}`,
          120,
        )
      : "连续失败已自动暂停，请检查后手动恢复。";
  }
  return cleanedResult || fallback;
}

/**
 * 定时任务跑完时通知（DESIGN.md §55）：每 20 秒问一次「之后有没有跑完的」，有就弹一条带「查看」的提示；
 * 页面在后台且允许了浏览器通知时再发一条系统通知。只报打开页面之后的，不补旧账。
 */
export function ScheduleNotifier() {
  const queryClient = useQueryClient();
  const openThread = useOpenThread();
  const since = useRef<string>(new Date().toISOString());
  const seen = useRef(new Set<string>());
  useExternalConnection(true, (_key, signal) => {
    let timer: number | undefined;
    const tick = async () => {
      try {
        const { events, now } = await scheduleEvents(since.current, signal);
        if (signal.aborted) return;
        const lastEvent = events.at(-1);
        if (lastEvent) {
          since.current = lastEvent.finishedAt;
          await queryClient.invalidateQueries({ queryKey: scheduleKeys.all });
        } else if (now) {
          // 服务器时钟为准，往前留 5 秒余量（跑完和查询同一秒）。
          since.current = new Date(
            Math.max(Date.parse(since.current), Date.parse(now) - 5000),
          ).toISOString();
        }
        for (const event of events) {
          if (seen.current.has(event.runId)) continue;
          seen.current.add(event.runId);
          const allowExcerpt = isNotificationExcerptAllowed();
          const cleanTitle =
            sanitizeNotificationExcerpt(event.title, 60) || "定时任务";
          if (event.autoPaused) {
            const cleanedDetail =
              allowExcerpt && event.result
                ? sanitizeNotificationExcerpt(event.result, 60)
                : "";
            const detail = cleanedDetail ? `：${cleanedDetail}` : "";
            const text = `⚠️ 定时任务「${event.title}」连续失败已自动暂停${detail}`;
            toast.error(
              text,
              {
                label: "查看",
                onClick: () => void openThread(event.agentId, event.threadId),
              },
              10_000,
            );
            try {
              if (
                document.visibilityState === "hidden" &&
                getDesktopNotificationsEnabled() &&
                typeof Notification !== "undefined" &&
                Notification.permission === "granted"
              ) {
                const body = formatScheduleSystemNotificationBody(
                  event,
                  allowExcerpt,
                );
                const n = new Notification(
                  `定时任务「${cleanTitle}」已自动暂停`,
                  {
                    body,
                    tag: `chisabot-schedule-autopause-${event.runId}`,
                  },
                );
                n.onclick = () => {
                  try {
                    window.focus();
                  } catch {
                    // 忽略无焦点权限环境
                  }
                  void openThread(event.agentId, event.threadId);
                  n.close?.();
                };
              }
            } catch {
              // 浏览器不让发系统通知时，页面里的提示照样在。
            }
            continue;
          }
          const verb =
            event.status === "failed"
              ? "没有完成"
              : event.status === "waiting"
                ? "在等你确认"
                : event.status === "skipped"
                  ? "跳过了"
                  : event.manual
                    ? "运行完了"
                    : "到点了";
          const cleanedToastResult =
            allowExcerpt &&
            event.result &&
            event.status !== "ok" &&
            event.status !== "queued"
              ? sanitizeNotificationExcerpt(event.result, 60)
              : "";
          const text = `⏰ 定时任务「${event.title}」${verb}${cleanedToastResult ? `：${cleanedToastResult}` : ""}`;
          toast.action(
            text,
            "查看",
            () => void openThread(event.agentId, event.threadId),
          );
          try {
            if (
              document.visibilityState === "hidden" &&
              getDesktopNotificationsEnabled() &&
              typeof Notification !== "undefined" &&
              Notification.permission === "granted"
            ) {
              const n = new Notification(`定时任务「${cleanTitle}」`, {
                body: formatScheduleSystemNotificationBody(event, allowExcerpt),
                tag: `chisabot-schedule-${event.runId}`,
              });
              n.onclick = () => {
                try {
                  window.focus();
                } catch {
                  // 忽略无焦点权限环境
                }
                void openThread(event.agentId, event.threadId);
                n.close?.();
              };
            }
          } catch {
            // 浏览器不让发系统通知时，页面里的提示照样在。
          }
        }
      } catch {
        // 网络抖动：下一轮再问。
      } finally {
        if (!signal.aborted) {
          timer = window.setTimeout(() => void tick(), POLL_MS);
        }
      }
    };
    timer = window.setTimeout(() => void tick(), 4000);
    return () => {
      if (timer) window.clearTimeout(timer);
    };
  });
  return null;
}
