import type { Message } from "@ag-ui/client";
import { z } from "zod";
import type { HeadlessTool } from "../computer/headless-tools";
import { withHonestArguments } from "../plugins/tool-result-normalize";
import {
  type GrantedTool,
  REFUSAL_MARKER,
} from "../plugins/tools";
import {
  buildOriginMessageCatalog,
  currentTurnOriginContext,
  normalizeOriginExcerpt,
  resolveOriginMessageRef,
} from "./origin-context";
import {
  PER_USER_BACKLOG,
  PER_USER_RUNNING,
  type WorkerCancelOutcome,
  type WorkerService,
  type WorkerView,
} from "./types";

export function createWorkerTools(
  actions: Pick<WorkerService, "updatePlan">,
  workerId: string,
): HeadlessTool[] {
  const planSchema = z.strictObject({
    steps: z
      .array(
        z.strictObject({
          text: z.string().trim().min(1).max(40),
          status: z.enum(["done", "current", "pending", "blocked"]),
        }),
      )
      .min(1)
      .max(10),
  });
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
        const parsed = planSchema.safeParse(args);
        if (!parsed.success)
          return `${REFUSAL_MARKER} 步骤清单没有保存：${parsed.error.issues[0]?.message ?? "格式不对"}。每一步需要 text（非空）和 status（done / current / pending / blocked），最多 10 步，不能带其他字段。`;
        await actions.updatePlan(workerId, parsed.data.steps);
        return `清单已更新（${parsed.data.steps.length} 步）。`;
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
    const activeCatalog = liveContext ? liveContext.catalog() : fallbackCatalog;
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
  /** What a queued worker is waiting for, so the model does not read "queued" as "stuck". */
  const queuedReason = () =>
    `排队中：同时最多 ${PER_USER_RUNNING} 个后台任务在运行，有空位后会自动开始；不是卡住，也不要重复委派。`;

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
            ...(started.status === "queued"
              ? { waitReason: queuedReason() }
              : {}),
            originMessageId: started.originMessageId,
            originMessageExcerpt: started.originMessageExcerpt,
            note:
              started.status === "queued"
                ? "已交给后台，但在排队：告诉用户它会在前面的后台任务结束后自动开始，不要等待，也不要编造结果。"
                : "已交给后台。用一句话告诉用户你已经开始在后台做、做完会把结果发到这里；不要等待它，也不要编造结果。",
          });
        },
      ),
      guidance: [
        "后台任务（按需委派）：仅当任务明显耗时、可独立完成且主对话需要继续交流（如多来源深调研、大批量整理、多步骤耗时操作）时，才用 delegate_task 交给后台；简单问题或几步能直接答完的不要委派。每个任务给简短标题与完整说明（后台看不到当前对话）。",
        "并发拆解边界：仅当用户明确提出多个彼此独立的重任务时，可按需并行派发多个 delegate_task；不要把普通问答或本轮可直接做完的小步骤拆成后台任务。",
        `同时最多 ${PER_USER_RUNNING} 个在跑（超出自动排队，最多 ${PER_USER_BACKLOG} 个未结束）。后台任务与你共用同一浏览器，同一时间最多委派 1 个需用浏览器的任务，且它在用浏览器时主对话不要用。`,
        "补充要求用 worker_message；取消用 worker_cancel；查进度用 worker_status。结果回来时会以「⟦chisabot:worker-result:」开头。",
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
          const outcome: WorkerCancelOutcome | undefined = await actions.cancel(
            threadId,
            args.workerId,
            ownerUserId,
            { quiet: true },
          );
          if (outcome && !outcome.cancelled)
            return JSON.stringify({
              cancelled: false,
              status: outcome.status,
              note:
                outcome.status === "done" ||
                outcome.status === "failed" ||
                outcome.status === "cancelled"
                  ? `这个后台任务已经结束（${outcome.status}），没有需要停止的运行。`
                  : `没有停止成功（${outcome.status}），请告诉用户实际状态。`,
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
              ...(item.status === "queued"
                ? { waitReason: queuedReason() }
                : item.status === "waiting"
                  ? {
                      waitReason:
                        item.step ??
                        "在等待用户处理（审批 / 核对）；处理完成后会自动继续。",
                    }
                  : {}),
              step: item.step,
              plan: item.plan,
              error: item.error,
            };
          }),
        ),
      "read",
    ),
  ].map((candidate) => withHonestArguments(candidate));
}
