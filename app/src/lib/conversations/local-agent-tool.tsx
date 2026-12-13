import { z } from "zod";
import { LocalAgentCard } from "@/components/chat/local-agent-card";
import { useRenderTool } from "@/lib/chat/renderers";
import { localAgentDrawsCard, taskIdOf } from "./card-checks";
import { isSubagentRunToolName } from "./tool-renderers";

export { localAgentDrawsCard, taskIdOf };

/**
 * `device_agent_run`、`subagent_run` 及具名工具 `agent_<slug>` 在聊天里画成实时子代理任务卡片。
 * 参数流式到达时先用标题画骨架，工具返回 taskId 后换成实时卡片；被拒绝时不画卡片。
 */
const parameters = z.object({
  title: z.string().optional(),
  task: z.string().optional(),
  agent: z.string().optional(),
  instance: z.string().optional(),
  mode: z.string().optional(),
});

export function LocalAgentTool() {
  useRenderTool({
    name: "device_agent_run",
    match: isSubagentRunToolName,
    parameters,
    render: ({ parameters: given, result }) => {
      const id = taskIdOf(result);
      if (id === null) return null;
      const fallbackTitle =
        typeof given?.title === "string" && given.title.trim()
          ? given.title
          : typeof given?.task === "string" && given.task.trim()
            ? given.task.trim().slice(0, 48)
            : undefined;
      return <LocalAgentCard pendingTitle={fallbackTitle} taskId={id} />;
    },
  });
  return null;
}
