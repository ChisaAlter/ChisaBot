import { z } from "zod";
import { WorkerCard } from "@/components/chat/worker-card";
import { useRenderTool } from "@/lib/chat/renderers";
import { pendingWorkerTitle } from "@/lib/chat/worker-title";
import { workerDrawsCard, workerIdOf } from "./card-checks";

export { workerDrawsCard, workerIdOf };

/**
 * `delegate_task`（服务器工具，server/src/workers/service.ts）在聊天里画成后台任务卡片（DESIGN.md §38.2）。
 * 参数流式到达时先用标题（没有标题时用任务说明的头一句）画一张「正在交给后台…」，工具返回 workerId 后换成活的卡片；
 * 被拒绝（后台任务关着、太多、参数不对…）时不画卡片，机器人自己会说明（以前一直挂着「正在交给后台…」的等待卡）。
 */
const parameters = z.object({
  title: z.string().optional(),
  task: z.string().optional(),
  plan: z.array(z.string()).optional(),
});

export function WorkerTool() {
  useRenderTool({
    name: "delegate_task",
    parameters,
    render: ({ parameters: given, result }) => {
      const id = workerIdOf(result);
      if (id === null) return null;
      return (
        <WorkerCard pendingTitle={pendingWorkerTitle(given)} workerId={id} />
      );
    },
  });
  return null;
}
