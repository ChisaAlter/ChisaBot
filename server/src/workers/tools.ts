import type { Message } from "@ag-ui/client";
import { z } from "zod";
import type { HeadlessTool } from "../computer/headless-tools";
import type { GrantedTool } from "../plugins/tools";
import {
  buildOriginMessageCatalog,
  currentTurnOriginContext,
  normalizeOriginExcerpt,
  resolveOriginMessageRef,
} from "./origin-context";
import {
  PER_USER_BACKLOG,
  PER_USER_RUNNING,
  type WorkerPlanStep,
  type WorkerService,
  type WorkerView,
} from "./types";

export function createWorkerTools(
  actions: Pick<WorkerService, "updatePlan">,
  workerId: string,
): HeadlessTool[] {
  return [
    {
      definition: {
        name: "worker_plan",
        description:
          "更新这个后台任务的步骤清单（用户在主对话的任务卡片上看到）。每次传完整清单；status: done 已完成 / current 正在做 / pending 未开始 / blocked 卡住了。",
        parameters: {
          type: "object",
          properties: {
            steps: {
              type: "array",
              maxItems: 10,
              items: {
                type: "object",
                properties: {
                  text: {
                    type: "string",
                    description: "十个字左右的中文步骤",
                  },
                  status: {
                    type: "string",
                    enum: ["done", "current", "pending", "blocked"],
                  },
                },
                required: ["text", "status"],
              },
            },
          },
          required: ["steps"],
        },
      },
      execute: async (args: unknown) => {
        const steps = (args as { steps?: unknown })?.steps;
        if (!Array.isArray(steps)) return "steps 需要是数组。";
        await actions.updatePlan(workerId, steps as WorkerPlanStep[]);
        return "清单已更新。";
      },
    },
  ];
}

export function createDelegationTools(
  actions: Pick<WorkerService, "start" | "steer" | "cancel" | "list">,
  input: {
    ownerUserId: string;
    agentId: string;
    threadId: string;
    messages?: readonly Message[];
    originMessageId?: string | null;
    originMessageExcerpt?: string | null;
  },
): GrantedTool[] {
  const { ownerUserId, agentId, threadId } = input;
  const fallbackCatalog = input.messages?.length
    ? buildOriginMessageCatalog(input.messages)
    : null;
  const resolveOrigin = (explicitHint?: string | null) => {
    const liveContext = currentTurnOriginContext();
    const activeCatalog = liveContext
      ? liveContext.catalog()
      : fallbackCatalog;
    if (activeCatalog && activeCatalog.refs.length > 0) {
      const resolved = resolveOriginMessageRef(activeCatalog, explicitHint);
      if (resolved) {
        return {
          originMessageId: resolved.id,
          originMessageExcerpt: resolved.excerpt || null,
        };
      }
    }
    const fallbackId =
      (typeof explicitHint === "string" && explicitHint.trim()) ||
      (typeof input.originMessageId === "string" &&
        input.originMessageId.trim()) ||
      null;
    const fallbackExcerpt = normalizeOriginExcerpt(input.originMessageExcerpt);
    return {
      originMessageId: fallbackId,
      originMessageExcerpt: fallbackExcerpt,
    };
  };
  const tool = (
    name: string,
    description: string,
    parameters: z.ZodType,
    execute: (args: never) => Promise<string>,
    effect?: "read" | "write",
  ): GrantedTool => ({
    name,
    description,
    parameters,
    ref: `chisabot/${name}`,
    ...(effect ? { effect } : {}),
    execute: (args: unknown) => execute(args as never),
  });

  return [
    {
      ...tool(
        "delegate_task",
        "把一件耗时、独立、不需要边做边问用户的事（例如：调研对比、整理大量资料、在网上办一件多步骤的事）交给后台任务并行去做，主对话可以继续聊。会立刻返回；结果做完后自动回到这个对话。简单问题、几秒能答的、需要用户边看边决定的不要委派。",
        z.object({
          title: z
            .string()
            .describe(
              "几个字的任务名，显示在任务卡片上，例如「对比三款降噪耳机」",
            ),
          task: z
            .string()
            .describe(
              "完整的任务说明：要做什么、标准、限制、交回什么。后台任务看不到这段对话，所以把需要的背景都写进去。",
            ),
          plan: z
            .array(z.string())
            .max(8)
            .optional()
            .describe(
              "建议给：初步步骤 3–5 步（每步十个字左右）。卡片会立刻显示第一步，用户不用干等「准备中」。",
            ),
          originMessageId: z
            .string()
            .optional()
            .describe(
              "可选：触发该后台任务的用户消息短号（如 M1、M2）或消息 ID；不传则自动绑定当前最新一条真实用户消息。",
            ),
        }),
        async (args: {
          title: string;
          task: string;
          plan?: string[];
          originMessageId?: string;
        }) => {
          const origin = resolveOrigin(args.originMessageId);
          const started = await actions.start({
            ownerUserId,
            agentId,
            parentThreadId: threadId,
            title: args.title,
            task: args.task,
            plan: args.plan,
            originMessageId: origin.originMessageId,
            originMessageExcerpt: origin.originMessageExcerpt,
          });
          return JSON.stringify({
            workerId: started.id,
            title: started.title,
            status: started.status,
            originMessageId: started.originMessageId,
            originMessageExcerpt: started.originMessageExcerpt,
            note: "已交给后台。用一句话告诉用户你已经开始在后台做、做完会把结果发到这里；不要等待它，也不要编造结果。",
          });
        },
      ),
      guidance: [
        "后台任务与主动多并发：耗时较长、可以独立完成的事（多来源调研、大量整理、多步骤网上操作）用 delegate_task 交给后台并行做，主对话保持能聊；每个任务给一个几个字的标题和完整说明（后台看不到这段对话）。",
        "主动并发拆解：当用户一次提出多个独立问题或需求（例如「帮我调研 A 和 B，再顺便回答 C」），或者你在干活中途收到用户发来的【新的独立需求】时，主动在同一轮里连续调用多个 delegate_task 把各独立子任务并行派给后台同时推进，主对话当场回答简短问题或继续当前动作，绝不串行干等。",
        `同时最多 ${PER_USER_RUNNING} 个在跑；多出来的会自动排队（卡片显示「排队中」），前面的做完就自动开始，最多 ${PER_USER_BACKLOG} 个没结束的。所以用户要几个就照常委派几个，不要自己设提醒等空位再补开。后台任务和你共用同一个浏览器，所以同一时间最多委派一个需要用浏览器的任务，而且它在用浏览器时你自己不要用。`,
        "用户想给某个后台任务补充要求就用 worker_message；想取消就用 worker_cancel；问进度用 worker_status。结果回来时会是一条以「⟦chisabot:worker-result:」开头的消息。",
        "结果消息说「已停止」时，是用户自己在任务卡片上停掉的：只用一句话确认已经停止，不要重新开始、不要重新委派，也不要追问。",
      ].join("\n"),
    },
    tool(
      "worker_message",
      "给正在运行的后台任务发一条补充说明（它在下一步读到并调整）。",
      z.object({ workerId: z.string(), text: z.string() }),
      async (args: { workerId: string; text: string }) => {
        try {
          await actions.steer(threadId, args.workerId, ownerUserId, args.text);
          return "已发给后台任务。";
        } catch (error) {
          return error instanceof Error ? error.message : "发送失败。";
        }
      },
    ),
    tool(
      "worker_cancel",
      "停止一个后台任务。",
      z.object({ workerId: z.string() }),
      async (args: { workerId: string }) => {
        try {
          await actions.cancel(threadId, args.workerId, ownerUserId, {
            quiet: true,
          });
          return "已停止。";
        } catch (error) {
          return error instanceof Error ? error.message : "停止失败。";
        }
      },
    ),
    tool(
      "worker_status",
      "查看这个对话里后台任务的状态（标题、状态、当前步骤、清单）。",
      z.object({}),
      async () =>
        JSON.stringify(
          (await actions.list(threadId, ownerUserId)).map((worker) => {
            const item = worker as WorkerView;
            return {
              workerId: item.id,
              title: item.title,
              status: item.status,
              step: item.step,
              plan: item.plan,
              error: item.error,
            };
          }),
        ),
      "read",
    ),
  ];
}
