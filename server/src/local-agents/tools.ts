import { z } from "zod";
import {
  BUILTIN_DSH_TARGET_ID,
  type CanonicalTargetId,
  type DshSubagentConfig,
} from "../../../shared/agent-core";
import {
  AGENT_DRIVER_SPECS,
  type AgentInstanceView,
  agentToolName,
} from "../../../shared/agent-providers";
import { isMobilePlatform } from "../../../shared/devices";
import {
  AGENT_PROFILES,
  type DeviceAgentSettings,
  effectiveRoots,
  ISOLATION_INFO,
  ISOLATIONS,
  LOCAL_AGENT_INFO,
  LOCAL_AGENT_KINDS,
  type LocalAgentTaskView,
  MAX_LOCAL_AGENT_WAIT_MS,
  PROFILE_INFO,
  profileLine,
} from "../../../shared/local-agents";
import { wrapSubagentOutputForParent } from "../agents/dsh-subagent-runner";
import type { AuditInitiator } from "../audit";
import { reasonWithoutStatement } from "../db/query-failure";
import type { DeviceRecord } from "../devices/store";
import { withHonestArguments } from "../plugins/tool-result-normalize";
import { type GrantedTool, REFUSAL_MARKER } from "../plugins/tools";
import type { LocalAgentCoreDispatch } from "./core-dispatch";
import {
  effectiveProfile,
  LocalAgentError,
  type LocalAgentRuntimeRegistry,
  type TaskRow,
  wrapPendingInputForModel,
  wrapSubagentErrorForModel,
  wrapSubagentRecentForModel,
  wrapSubagentStepForModel,
} from "./runtime-registry";
import type { LocalAgentTaskStore } from "./task-store";

export function guidanceText(
  devices: Array<{ device: DeviceRecord; settings: DeviceAgentSettings }>,
  grantedInstances: readonly AgentInstanceView[],
  dshSubagent?: DshSubagentConfig | null,
) {
  const lines = devices.map(({ device, settings }) => {
    const agents = (settings.detected?.agents ?? [{ kind: "builtin" as const }])
      .map((a) => LOCAL_AGENT_INFO[a.kind]?.label ?? a.kind)
      .join("、");
    return `- 电脑「${device.name}」：档位 ${PROFILE_INFO[effectiveProfile(settings, device)].label}，默认隔离 ${ISOLATION_INFO[settings.isolation].label}，已检测：${agents}`;
  });
  const instLines = [
    ...(dshSubagent
      ? [
          `- 子代理实例「DSH 执行内核」（标识 \`${BUILTIN_DSH_TARGET_ID}\` / \`dsh\`，宿主「ChisaBot 内核」${dshSubagent.exposeAsTool ? "，专属工具 `agent_dsh`" : ""}）：${dshSubagent.description}`,
        ]
      : []),
    ...grantedInstances.map(
      (inst) =>
        `- 子代理实例「${inst.name}」（标识 \`${inst.slug}\`，宿主「${inst.environmentName}」${inst.exposeAsTool ? `，专属工具 \`${inst.toolName}\`` : ""}）：${inst.description || AGENT_DRIVER_SPECS[inst.driver].description}`,
    ),
  ];
  return [
    "Subagents & Configured Agent Providers (可调用的子代理与本地智能体)：",
    "- 当需要把代码检索、工程实现、重构修复、专项审查或独立子任务委派给已配置好的智能体时，优先使用 `subagent_run` 或对应的 `agent_<slug>` 专属工具。",
    "- 调用模式：`mode = 'wait'`（默认推荐用于分析、问答、中短耗时编程任务）会等待子代理执行完毕并在当前回合直接返回 `{ summary, diff, error }`，拿到结果后直接向用户汇报，无需再等后台消息；`mode = 'async'` 用于耗时较长的大型任务，会立即返回并在聊天里展示实时任务卡片，结束后作为 `⟦chisabot:local-agent-result:...⟧` 消息回到对话。",
    "- 当对已完成的子代理任务追加修改或继续调查时，优先调用 `local_agent_continue`（传入原 `taskId` 或 `sessionId`）复用原有工作区与会话，不要重复新建任务丢失已有上下文和未应用改动；若子代理处于 `needs_input` 状态，必须由人类用户在界面追问卡片中直接提交答复，模型工具严禁代答。",
    "- 子代理看不到当前聊天上下文，调用时务必在 `task` 参数中写清楚完整背景、目标文件、约束条件与验收标准。",
    ...(instLines.length ? ["当前已授权在线的子代理实例：", ...instLines] : []),
    ...(lines.length ? ["当前在线设备宿主：", ...lines] : []),
  ].join("\n");
}

export type LocalAgentToolsDeps = {
  registry: LocalAgentRuntimeRegistry;
  taskStore: LocalAgentTaskStore;
  coreDispatch: LocalAgentCoreDispatch;
};

/**
 * 机器人 LLM 工具定义模块（`subagent_*`、`agent_*`、`device_agent_*`、`local_agent_continue`）。
 */
export function createLocalAgentTools(deps: LocalAgentToolsDeps) {
  const { registry, taskStore, coreDispatch } = deps;
  const {
    sql,
    hub,
    deviceStore,
    instancesStore,
    settingsFor,
    visibleInstances,
  } = registry;
  const {
    taskRow,
    ownedByTaskOrSession,
    view,
    waitForStatusChange,
    forThread,
  } = taskStore;
  const {
    isDescendantOrSiblingSubtask,
    resolveGrantedDshSubagent,
    deriveParentExecutionContext,
    start,
    runSubagent,
    continueTask,
    stop,
  } = coreDispatch;

  async function tools(input: {
    ownerUserId: string;
    botId: string;
    botName: string | null;
    threadId: string;
    parentTaskId?: string | null;
    parentRunId?: string | null;
    parentDepth?: number;
    parentAncestors?: readonly CanonicalTargetId[];
    effectiveMaxDepth?: number | null;
    parentInitiator?: AuditInitiator | null;
    parentAllowedToolNames?: readonly string[] | null;
    resolveParentAllowedToolNames?: () => Promise<readonly string[] | null>;
  }): Promise<GrantedTool[]> {
    const { grant, instances: granted } =
      await instancesStore.listGrantedInstances(
        input.ownerUserId,
        input.botId,
        {
          onlineOnly: true,
        },
      );
    // 授权时刻可能还开着：服务器本机实例要按当前部署开关再判一次。
    const grantedInstances = await visibleInstances(input.ownerUserId, granted);
    if (grant.mode === "none") return [];

    const resolvedParentAllowedToolNames =
      input.parentAllowedToolNames !== undefined
        ? input.parentAllowedToolNames
        : input.resolveParentAllowedToolNames
          ? await input.resolveParentAllowedToolNames()
          : null;

    const dshAvailable = await resolveGrantedDshSubagent(
      input.ownerUserId,
      grant,
    );
    const parentCtx = await deriveParentExecutionContext({
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      parentTaskId: input.parentTaskId,
      parentRunId: input.parentRunId,
      parentDepth: input.parentDepth,
      parentAncestors: input.parentAncestors,
      parentMaxDepth: input.effectiveMaxDepth ?? null,
      parentAllowedToolNames: resolvedParentAllowedToolNames,
      parentInitiator: input.parentInitiator ?? null,
    });
    const scopedParentRow = input.parentTaskId
      ? await taskRow(input.parentTaskId)
      : null;
    const assertToolTargetAllowed = async (
      targetTaskId: string,
      actionLabel: string,
    ): Promise<void> => {
      const target = await taskRow(targetTaskId);
      if (!target || target.owner_user_id !== input.ownerUserId) {
        throw new LocalAgentError("没有这个任务。", 404);
      }
      if (target.execution_role === "core") {
        throw new LocalAgentError(`无权${actionLabel}核心引擎任务。`, 403);
      }
      if (input.parentTaskId) {
        if (
          !scopedParentRow ||
          scopedParentRow.owner_user_id !== input.ownerUserId ||
          !(await isDescendantOrSiblingSubtask(scopedParentRow, targetTaskId))
        ) {
          throw new LocalAgentError(
            `无权${actionLabel}非当前子代理执行链派生的任务。`,
            403,
          );
        }
      }
    };
    const inheritedMaxDepths =
      parentCtx.parentMaxDepth !== null ? [parentCtx.parentMaxDepth] : [];
    const dshSelfCycle = parentCtx.parentAncestors.includes("native:dsh");
    const dshSubagent =
      dshAvailable && !dshSelfCycle ? dshAvailable.config : null;

    const devices = (await deviceStore.forOwner(input.ownerUserId)).filter(
      (d) => !isMobilePlatform(d.platform) && !d.revoked,
    );
    const online = input.parentTaskId
      ? []
      : devices.filter((d) => hub.isOnline(d.id));
    if (!online.length && !grantedInstances.length && !dshSubagent) return [];

    const withSettings = await Promise.all(
      online.map(async (device) => ({
        device,
        settings: await settingsFor(device.id),
      })),
    );
    const guidance = guidanceText(withSettings, grantedInstances, dshSubagent);
    const refuse = (error: unknown) =>
      `${REFUSAL_MARKER} ${reasonWithoutStatement(error)}`;

    const formatOutcome = (outcome: {
      task: LocalAgentTaskView;
      timedOut: boolean;
    }) => {
      const { task, timedOut } = outcome;
      const label =
        task.instanceName || LOCAL_AGENT_INFO[task.agent]?.label || task.agent;
      const source = `subagent:${task.instanceId ?? task.agent}`;
      if (
        task.status === "done" ||
        task.status === "failed" ||
        task.status === "cancelled"
      ) {
        return JSON.stringify({
          taskId: task.id,
          sessionId: task.sessionId ?? null,
          status: task.status,
          continuable: task.continuable ?? true,
          turnCount: task.turnCount ?? 1,
          instanceName: label,
          device: task.deviceName,
          profile: profileLine(task),
          cwd: task.cwd,
          summary: wrapSubagentOutputForParent(task.summary, source),
          diff: task.diff
            ? {
                files: task.diff.files,
                added: task.diff.added,
                removed: task.diff.removed,
                pending: task.diff.pending,
              }
            : null,
          error: wrapSubagentErrorForModel(task.error, source),
        });
      }
      if (task.status === "needs_input" && task.pendingInput) {
        return JSON.stringify({
          taskId: task.id,
          sessionId: task.sessionId ?? null,
          status: "needs_input",
          instanceName: label,
          device: task.deviceName,
          profile: profileLine(task),
          cwd: task.cwd,
          pendingInput: wrapPendingInputForModel(task.pendingInput, source),
          note: "子代理发出了结构化追问，必须由用户在任务卡片中直接提交答复；请把问题清晰转述给用户，不要尝试通过工具代答。",
        });
      }
      return JSON.stringify({
        taskId: task.id,
        sessionId: task.sessionId ?? null,
        status: task.status,
        timedOut,
        instanceName: label,
        device: task.deviceName,
        profile: profileLine(task),
        cwd: task.cwd,
        note:
          task.status === "pending_approval"
            ? "已在任务卡片弹出审批，用户批准后开始执行，完成后结果会回到对话。"
            : timedOut
              ? "子代理仍在后台继续执行，可用 subagent_status(taskId, waitMs) 长轮询等待状态变化。"
              : "子代理已开始后台执行，进度在聊天任务卡片实时更新，完成后结果会回到当前对话。",
      });
    };

    const result: GrantedTool[] = [];

    if (grantedInstances.length > 0 || dshSubagent) {
      const candidateLabels = [
        ...(dshSubagent ? [`${BUILTIN_DSH_TARGET_ID}（DSH 执行内核）`] : []),
        ...grantedInstances.map(
          (i) => `${i.slug}（${i.name}@${i.environmentName}）`,
        ),
      ];
      const subRunSchema = z.object({
        instance: z
          .string()
          .min(1)
          .describe(
            `目标子代理实例标识（slug 或 id），可选：${candidateLabels.join("、")}`,
          ),
        task: z
          .string()
          .min(1)
          .max(20_000)
          .describe(
            "交给子代理执行的完整任务说明（子代理看不到当前对话历史，请写清目标、相关路径与验收要求）",
          ),
        title: z
          .string()
          .max(60)
          .optional()
          .describe("任务简短标题（十来个字）"),
        mode: z
          .enum(["wait", "async"])
          .optional()
          .describe(
            "wait（默认）= 等待子代理完成并直接拿回结果继续回答；async = 立即返回任务卡片，后台跑完再回流通知",
          ),
        cwd: z
          .string()
          .max(1000)
          .optional()
          .describe("工作目录绝对路径；省略则使用宿主默认工作区目录"),
        profile: z
          .enum(AGENT_PROFILES)
          .optional()
          .describe("本次任务权限档位（如 readonly 只读分析），只能比宿主更严"),
        isolation: z
          .enum(ISOLATIONS)
          .optional()
          .describe("worktree / copy = 一次性副本；none = 直接修改工作目录"),
      });

      result.push(
        {
          name: "subagent_list",
          ref: "local-agents/subagent-list",
          effect: "read",
          description:
            "列出当前已配置且获授权在线的所有子代理实例（DSH、Codex、Claude、Antigravity、Codebuddy 等）、所属运行环境与各自擅长的职责。",
          parameters: z.object({}),
          guidance,
          execute: async () => {
            const latest = await instancesStore.listGrantedInstances(
              input.ownerUserId,
              input.botId,
              { onlineOnly: true },
            );
            const visible = await visibleInstances(
              input.ownerUserId,
              latest.instances,
            );
            const latestDsh = await resolveGrantedDshSubagent(
              input.ownerUserId,
              latest.grant,
            );
            return JSON.stringify({
              instances: [
                ...(latestDsh
                  ? [
                      {
                        id: BUILTIN_DSH_TARGET_ID,
                        slug: "dsh",
                        name: "DSH 执行内核",
                        driver: "dsh",
                        toolName: latestDsh.config.exposeAsTool
                          ? "agent_dsh"
                          : null,
                        environmentId: "builtin",
                        environmentName: "ChisaBot 内核",
                        description: latestDsh.config.description,
                        version: latestDsh.health.version ?? null,
                        isCurrentBotCore: dshSelfCycle,
                      },
                    ]
                  : []),
                ...visible.map((i) => ({
                  id: i.id,
                  slug: i.slug,
                  name: i.name,
                  driver: i.driver,
                  toolName: i.exposeAsTool ? i.toolName : null,
                  environmentId: i.environmentId,
                  environmentName: i.environmentName,
                  description: i.description,
                  version: i.probe?.version ?? null,
                  isCurrentBotCore: parentCtx.parentAncestors.includes(
                    `instance:${i.id}`,
                  ),
                })),
              ],
            });
          },
        },
        {
          name: "subagent_run",
          ref: "local-agents/subagent-run",
          description:
            "调用指定的已配置智能体实例（含 builtin:dsh）作为子代理执行任务。支持同步等待结果（mode='wait'）或后台异步执行（mode='async'）。",
          parameters: subRunSchema,
          ...(online.length === 0 ? { guidance } : {}),
          execute: async (raw) => {
            try {
              const args = subRunSchema.parse(raw);
              const outcome = await runSubagent({
                ownerUserId: input.ownerUserId,
                botId: input.botId,
                botName: input.botName,
                threadId: input.threadId,
                instance: args.instance,
                task: args.task,
                title: args.title,
                cwd: args.cwd,
                profile: args.profile,
                isolation: args.isolation,
                mode: args.mode ?? "wait",
                parentTaskId: input.parentTaskId ?? null,
                parentRunId: parentCtx.parentRunId,
                parentDepth: parentCtx.parentDepth,
                parentAncestors: parentCtx.parentAncestors,
                ancestorMaxDepths: inheritedMaxDepths,
                parentInitiator: parentCtx.parentInitiator,
                parentAllowedToolNames: parentCtx.parentAllowedToolNames,
              });
              return formatOutcome(outcome);
            } catch (error) {
              return refuse(error);
            }
          },
        },
        {
          name: "subagent_status",
          ref: "local-agents/subagent-status",
          effect: "read",
          description:
            "查询子代理任务的当前状态、最近输出、结构化追问与文件改动摘要；提供 waitMs（上限 30000ms）时阻塞长轮询等待状态变化。",
          parameters: z.object({
            taskId: z.string().optional(),
            waitMs: z
              .number()
              .int()
              .min(0)
              .max(MAX_LOCAL_AGENT_WAIT_MS)
              .optional()
              .describe("长轮询阻塞等待状态变化的毫秒数（0-30000）"),
          }),
          execute: async (raw) => {
            try {
              const { taskId, waitMs } = z
                .object({
                  taskId: z.string().optional(),
                  waitMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(MAX_LOCAL_AGENT_WAIT_MS)
                    .optional(),
                })
                .parse(raw);
              let list: LocalAgentTaskView[];
              if (taskId) {
                await assertToolTargetAllowed(taskId, "查询");
                list = [
                  await waitForStatusChange(
                    input.ownerUserId,
                    taskId,
                    waitMs ?? 0,
                  ),
                ];
              } else if (input.parentTaskId) {
                const children = await sql.unsafe<TaskRow[]>(
                  "SELECT * FROM chisabot_local_agent_tasks WHERE owner_user_id = $1 AND parent_task_id = $2 ORDER BY created_at DESC LIMIT 3",
                  [input.ownerUserId, input.parentTaskId],
                );
                list = children.reverse().map((r) => view(r));
              } else {
                list = (
                  await forThread(input.ownerUserId, input.threadId)
                ).slice(-3);
              }
              return JSON.stringify(
                list.map((t) => {
                  const source = `subagent:${t.instanceId ?? t.agent}`;
                  return {
                    taskId: t.id,
                    sessionId: t.sessionId ?? null,
                    instanceName: t.instanceName,
                    title: t.title,
                    status: t.status,
                    step: wrapSubagentStepForModel(t.step, source),
                    summary: wrapSubagentOutputForParent(t.summary, source),
                    pendingInput: wrapPendingInputForModel(
                      t.pendingInput,
                      source,
                    ),
                    continuable: t.continuable ?? false,
                    turnCount: t.turnCount ?? 1,
                    recent: wrapSubagentRecentForModel(
                      t.lines.slice(-8),
                      source,
                    ),
                    diff: t.diff
                      ? {
                          files: t.diff.files.length,
                          added: t.diff.added,
                          removed: t.diff.removed,
                          pending: t.diff.pending,
                        }
                      : null,
                    error: wrapSubagentErrorForModel(t.error, source),
                  };
                }),
              );
            } catch (error) {
              return refuse(error);
            }
          },
        },
        {
          name: "subagent_stop",
          ref: "local-agents/subagent-stop",
          description: "停止一个正在运行的子代理任务。",
          parameters: z.object({ taskId: z.string().min(1) }),
          execute: async (raw) => {
            try {
              const { taskId } = z
                .object({ taskId: z.string().min(1) })
                .parse(raw);
              await assertToolTargetAllowed(taskId, "停止");
              const task = await stop(input.ownerUserId, taskId, "bot");
              return JSON.stringify({ taskId: task.id, status: task.status });
            } catch (error) {
              return refuse(error);
            }
          },
        },
      );

      if (grant.exposeNamedTools) {
        const usedNames = new Set(result.map((t) => t.name));
        const namedSchema = z.object({
          task: z
            .string()
            .min(1)
            .max(20_000)
            .describe(
              "派发给该智能体的完整任务说明（包含背景、目标文件路径与验收标准）",
            ),
          title: z.string().max(60).optional().describe("卡片简短标题"),
          mode: z
            .enum(["wait", "async"])
            .optional()
            .describe(
              "wait（默认）= 同步等待结果并在本轮直接拿到输出；async = 后台异步运行",
            ),
          cwd: z
            .string()
            .max(1000)
            .optional()
            .describe("工作目录绝对路径（可选）"),
          profile: z
            .enum(AGENT_PROFILES)
            .optional()
            .describe("权限档位覆盖（如 readonly）"),
        });

        if (dshSubagent?.exposeAsTool && !usedNames.has("agent_dsh")) {
          usedNames.add("agent_dsh");
          result.push({
            name: "agent_dsh",
            ref: "local-agents/instance/dsh",
            description: `将任务派发给内置子代理「DSH 执行内核」（独立子会话）。${dshSubagent.description}`,
            parameters: namedSchema,
            execute: async (raw) => {
              try {
                const args = namedSchema.parse(raw);
                const outcome = await runSubagent({
                  ownerUserId: input.ownerUserId,
                  botId: input.botId,
                  botName: input.botName,
                  threadId: input.threadId,
                  instance: BUILTIN_DSH_TARGET_ID,
                  task: args.task,
                  title: args.title,
                  cwd: args.cwd,
                  profile: args.profile,
                  mode: args.mode ?? "wait",
                  parentTaskId: input.parentTaskId ?? null,
                  parentRunId: parentCtx.parentRunId,
                  parentDepth: parentCtx.parentDepth,
                  parentAncestors: parentCtx.parentAncestors,
                  ancestorMaxDepths: inheritedMaxDepths,
                  parentInitiator: parentCtx.parentInitiator,
                  parentAllowedToolNames: parentCtx.parentAllowedToolNames,
                });
                return formatOutcome(outcome);
              } catch (error) {
                return refuse(error);
              }
            },
          });
        }

        for (const inst of grantedInstances) {
          if (!inst.exposeAsTool) continue;
          let fnName = agentToolName(inst.slug);
          if (usedNames.has(fnName)) {
            fnName = agentToolName(
              `${inst.slug}_${inst.environmentId.slice(0, 8)}`,
            );
          }
          if (usedNames.has(fnName)) continue;
          usedNames.add(fnName);

          const specDesc =
            inst.description || AGENT_DRIVER_SPECS[inst.driver].description;
          result.push({
            name: fnName,
            ref: `local-agents/instance/${inst.slug}`,
            description: `将任务派发给智能体「${inst.name}」（运行于「${inst.environmentName}」）。${specDesc}`,
            parameters: namedSchema,
            execute: async (raw) => {
              try {
                const args = namedSchema.parse(raw);
                const outcome = await runSubagent({
                  ownerUserId: input.ownerUserId,
                  botId: input.botId,
                  botName: input.botName,
                  threadId: input.threadId,
                  instance: inst.id,
                  task: args.task,
                  title: args.title,
                  cwd: args.cwd,
                  profile: args.profile,
                  mode: args.mode ?? "wait",
                  parentTaskId: input.parentTaskId ?? null,
                  parentRunId: parentCtx.parentRunId,
                  parentDepth: parentCtx.parentDepth,
                  parentAncestors: parentCtx.parentAncestors,
                  ancestorMaxDepths: inheritedMaxDepths,
                  parentInitiator: parentCtx.parentInitiator,
                  parentAllowedToolNames: parentCtx.parentAllowedToolNames,
                });
                return formatOutcome(outcome);
              } catch (error) {
                return refuse(error);
              }
            },
          });
        }
      }
    }

    if (online.length > 0) {
      const runSchema = z.object({
        deviceId: z
          .string()
          .min(1)
          .optional()
          .describe("目标电脑：设备 id 或名称。只有一台在线时可以省略。"),
        agent: z
          .enum(LOCAL_AGENT_KINDS)
          .optional()
          .describe(
            "builtin = ChisaBot 内置；claude = Claude Code；codex = Codex CLI；antigravity / acp / opencode / gemini / aider / custom。省略 = 这台电脑的默认 agent。",
          ),
        task: z
          .string()
          .min(1)
          .max(20_000)
          .describe(
            "交给本地 agent 的完整指令（它看不到这段聊天，要写清楚目标、文件、验收方法）",
          ),
        title: z.string().max(60).optional().describe("卡片标题，十来个字"),
        cwd: z
          .string()
          .max(1000)
          .optional()
          .describe("在哪个文件夹做（绝对路径）；省略 = 工作区第一个文件夹"),
        profile: z
          .enum(AGENT_PROFILES)
          .optional()
          .describe("这次任务的档位，只能比电脑的档位更严（例如只读分析）"),
        isolation: z
          .enum(ISOLATIONS)
          .optional()
          .describe(
            "worktree / copy = 一次性副本（改动要用户点「应用改动」）；none = 直接改；bwrap / sandbox-exec / docker = 系统级沙盒。省略 = 电脑的默认设置",
          ),
        network: z
          .boolean()
          .optional()
          .describe("false = 这次任务断网（只在电脑允许时有效）"),
      });
      result.push(
        {
          name: "device_agent_list",
          ref: "local-agents/list",
          effect: "read",
          description:
            "列出用户在线电脑上的本地 agent（已安装的 Claude Code / Codex / OpenCode… 和 ChisaBot 内置）、权限档位、可用的沙盒和工作区文件夹。",
          parameters: z.object({}),
          ...(grantedInstances.length === 0 ? { guidance } : {}),
          execute: async () => {
            const fresh = await Promise.all(
              online.map(async (device) => {
                const settings = await settingsFor(device.id);
                return {
                  deviceId: device.id,
                  name: device.name,
                  profile: effectiveProfile(settings, device),
                  profileLabel:
                    PROFILE_INFO[effectiveProfile(settings, device)].label,
                  workspaceRoots: effectiveRoots(settings, device.allowedRoots),
                  defaultIsolation: settings.isolation,
                  network: settings.network,
                  defaultAgent: settings.defaultAgent,
                  agents: (
                    settings.detected?.agents ?? [
                      { kind: "builtin", version: null, path: null },
                    ]
                  ).map((a) => ({
                    agent: a.kind,
                    label: LOCAL_AGENT_INFO[a.kind]?.label,
                    version: a.version,
                  })),
                  sandboxes: Object.entries(settings.detected?.sandboxes ?? {})
                    .filter(([, v]) => v)
                    .map(([k]) => k),
                  shellCapability: device.capabilities.shell,
                };
              }),
            );
            return JSON.stringify({ devices: fresh });
          },
        },
        {
          name: "device_agent_run",
          ref: "local-agents/run",
          description:
            "把一件事交给用户电脑上的本地 agent（Claude Code、Codex、ChisaBot 内置…）去做，立刻返回并在聊天里显示任务卡片（实时输出、停止、改动）。结果之后作为一条消息回到这里。",
          parameters: runSchema,
          execute: async (raw) => {
            try {
              const args = runSchema.parse(raw);
              const task = await start({
                ownerUserId: input.ownerUserId,
                botId: input.botId,
                botName: input.botName,
                threadId: input.threadId,
                device: args.deviceId,
                agent: args.agent,
                task: args.task,
                title: args.title,
                cwd: args.cwd,
                profile: args.profile,
                isolation: args.isolation,
                network: args.network,
              });
              return JSON.stringify({
                taskId: task.id,
                status: task.status,
                device: task.deviceName,
                agent: LOCAL_AGENT_INFO[task.agent].label,
                profile: profileLine(task),
                cwd: task.cwd,
                note:
                  task.status === "pending_approval"
                    ? "已在网页 / 手机 / 电脑上弹出审批，用户批准后开始。结果会作为一条消息回到这里，现在不用等。"
                    : "已经开始，结果会作为一条消息回到这里，现在不用等。",
              });
            } catch (error) {
              return refuse(error);
            }
          },
        },
        {
          name: "device_agent_status",
          ref: "local-agents/status",
          effect: "read",
          description:
            "看本地 agent 任务的状态、追问卡和最近输出（不给 taskId = 这段对话里最近的任务）；提供 waitMs（≤30000ms）可阻塞长轮询等待状态变化。",
          parameters: z.object({
            taskId: z.string().optional(),
            waitMs: z
              .number()
              .int()
              .min(0)
              .max(MAX_LOCAL_AGENT_WAIT_MS)
              .optional()
              .describe("长轮询等待状态变化的毫秒数（上限 30000）"),
          }),
          execute: async (raw) => {
            try {
              const { taskId, waitMs } = z
                .object({
                  taskId: z.string().optional(),
                  waitMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(MAX_LOCAL_AGENT_WAIT_MS)
                    .optional(),
                })
                .parse(raw);
              if (taskId) {
                await assertToolTargetAllowed(taskId, "查询");
              }
              const list = taskId
                ? [
                    await waitForStatusChange(
                      input.ownerUserId,
                      taskId,
                      waitMs ?? 0,
                    ),
                  ]
                : (await forThread(input.ownerUserId, input.threadId)).slice(
                    -3,
                  );
              return JSON.stringify(
                list.map((t) => {
                  const source = `local-agent:${t.instanceId ?? t.agent}`;
                  return {
                    taskId: t.id,
                    sessionId: t.sessionId ?? null,
                    title: t.title,
                    status: t.status,
                    step: wrapSubagentStepForModel(t.step, source),
                    pendingInput: wrapPendingInputForModel(
                      t.pendingInput,
                      source,
                    ),
                    continuable: t.continuable ?? false,
                    turnCount: t.turnCount ?? 1,
                    recent: wrapSubagentRecentForModel(
                      t.lines.slice(-8),
                      source,
                    ),
                    diff: t.diff
                      ? {
                          files: t.diff.files.length,
                          added: t.diff.added,
                          removed: t.diff.removed,
                          pending: t.diff.pending,
                        }
                      : null,
                    error: wrapSubagentErrorForModel(t.error, source),
                  };
                }),
              );
            } catch (error) {
              return refuse(error);
            }
          },
        },
        {
          name: "device_agent_stop",
          ref: "local-agents/stop",
          description: "停止一个本地 agent 任务。",
          parameters: z.object({ taskId: z.string().min(1) }),
          execute: async (raw) => {
            try {
              const { taskId } = z
                .object({ taskId: z.string().min(1) })
                .parse(raw);
              await assertToolTargetAllowed(taskId, "停止");
              const task = await stop(input.ownerUserId, taskId, "bot");
              return JSON.stringify({ taskId: task.id, status: task.status });
            } catch (error) {
              return refuse(error);
            }
          },
        },
      );
    }

    // 同上下文多轮续接（仅限已结束子代理任务的后续指令；needs_input 追问只能由人类用户通过界面答复入口提交）
    if (online.length > 0 || grantedInstances.length > 0 || dshSubagent) {
      const continueSchema = z.object({
        taskId: z
          .string()
          .min(1)
          .optional()
          .describe("要续接的任务 ID（与 sessionId 至少提供一个）"),
        sessionId: z
          .string()
          .min(1)
          .optional()
          .describe("底层上下文会话 ID（thread/resume 续接）"),
        prompt: z
          .string()
          .min(1)
          .max(20_000)
          .describe("在同一 worktree 与上下文中续派的后续指令"),
        mode: z
          .enum(["wait", "async"])
          .optional()
          .describe("wait（默认）= 等待本轮完成或新追问；async = 后台异步继续"),
        waitTimeoutMs: z.number().int().min(1000).max(180_000).optional(),
      });
      result.push({
        name: "local_agent_continue",
        ref: "local-agents/continue",
        description:
          "基于已完成/已停止子代理任务的 taskId 或 sessionId 在同一 worktree 与上下文中续派后续指令（thread/resume）。严禁用于代答 needs_input 追问。",
        parameters: continueSchema,
        execute: async (raw) => {
          try {
            if (
              raw &&
              typeof raw === "object" &&
              "answers" in raw &&
              (raw as Record<string, unknown>).answers !== undefined
            ) {
              throw new LocalAgentError(
                "子代理追问（needs_input）必须由人类用户在界面追问卡片中直接提交答复，模型工具无权代答。",
                403,
              );
            }
            const args = continueSchema.parse(raw);
            const targetRow = await ownedByTaskOrSession(input.ownerUserId, {
              taskId: args.taskId,
              sessionId: args.sessionId,
            });
            await assertToolTargetAllowed(targetRow.id, "续接");
            const outcome = await continueTask({
              ownerUserId: input.ownerUserId,
              taskId: targetRow.id,
              prompt: args.prompt,
              mode: args.mode ?? "wait",
              waitTimeoutMs: args.waitTimeoutMs,
              callerParentRunId: input.parentRunId ?? null,
              callerParentTaskId: input.parentTaskId ?? null,
              callerAllowedToolNames: resolvedParentAllowedToolNames,
              callerInitiator: input.parentInitiator ?? null,
            });
            return formatOutcome(outcome);
          } catch (error) {
            return refuse(error);
          }
        },
      });
    }

    return result.map((tool) => withHonestArguments(tool));
  }

  return { tools };
}
