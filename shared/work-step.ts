/**
 * 一次工具调用 → 卡片上那一行「当前步骤」（中文、短）。
 *
 * 后台任务卡片（§38.3，服务器 `workers/service.ts`）和主对话的干活卡（§70，`components/chat/work-card.tsx`）
 * 用同一份。工具动作短语与映射全部收口在 `./tool-action-label` 唯一映射模块，这里只做兼容入口转发；
 * 返回 null = 这一步不改那一行（例如维护清单或未收录工具）。
 */
import { describeToolAction } from "./tool-action-label";

export type WorkStepLocale = "zh-CN" | "en";

/** 把工人的一次工具调用翻成卡片上那一行「当前步骤」。返回 null 的不改那一行。 */
export function describeWorkerStep(
  name: string,
  args: Record<string, unknown>,
  locale: WorkStepLocale = "zh-CN",
): string | null {
  return describeToolAction(name, { args, state: "running", locale });
}
