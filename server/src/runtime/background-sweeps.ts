import { randomUUID } from "node:crypto";
import type { AbstractAgent } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ScenarioRouteEventInput } from "../../../shared/model-scenario-routing";
import { buildResponsibilityTurn } from "../../../shared/responsibility-turn";
import { workOwner } from "../../../shared/work-owner";
import { readRunAssertion } from "../agents/callback-token";
import { canUseComputer } from "../agents/computer-access";
import type { AgentCoreStore } from "../agents/core-store";
import { HANDOFF_KIND } from "../agents/handoff";
import { createHandoffDelivery } from "../agents/handoff-delivery";
import { createHandoffExecutions } from "../agents/handoff-execution";
import { createHandoffRunner } from "../agents/handoff-runner";
import { signHandoffDeliveryRun } from "../agents/handoff-signing";
import type { ScenarioRoutingService } from "../agents/model-scenario-routing";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { scenarioConnectionResolver } from "../agents/scenario-connection";
import { createWakeUpRunner, type WakeUpStore } from "../agents/wake-up";
import { resumePersonQuestion } from "../approvals/question-resume";
import {
  type PersonQuestion,
  personQuestionSchema,
  questionConversationBot,
} from "../approvals/questions";
import type {
  DeliveryNotificationSender,
  SourceForCoordinationRun,
} from "../approvals/runtime-hooks";
import type { ApprovalService } from "../approvals/service";
import {
  ApprovalRefusedError,
  parseApprovalContinuation,
  parseApprovalResult,
} from "../approvals/types";
import type { AuditInitiator, AuditStore } from "../audit";
import {
  createGroupConversations,
  createGroupStore,
} from "../channels/group";
import type { ChannelStore } from "../channels/routes";
import { startChannelSearchBackfill } from "../channels/search-index";
import {
  forgetSettledSummaries,
  offerChannelsAwaitingSummary,
  summariseClaimedChannels,
} from "../channels/summary";
import type { ThreadIdentity } from "../channels/thread-identity";
import { createChannelTitler } from "../channels/titler";
import type { ComponentStore } from "../components/store";
import type { ComputerGateway } from "../computer/gateway";
import {
  createHeadlessComputerTools,
  type HeadlessTool,
} from "../computer/headless-tools";
import type { DeploymentConfig } from "../config";
import type {
  mountConversationRuntime,
  RuntimeModel,
  RuntimeModelConnection,
} from "../conversation-runtime";
import { recoverConversations } from "../conversations/recovery";
import type { DshRunJournal } from "../conversations/run-journal";
import { createSideThreadStore } from "../conversations/side-threads";
import type { createDshToolGateway } from "../conversations/tool-gateway";
import type { Database } from "../db/client";
import type { DatabaseNotificationDriver } from "../db/listener";
import { reasonWithoutStatement } from "../db/query-failure";
import { chisabotChannelMappings } from "../db/schema";
import type { LocalAgentService } from "../local-agents/service";
import type { LocalConversationBackend } from "../local-conversations";
import type { SignInService } from "../passwords/service";
import type { PluginStore } from "../plugins/store";
import { createPrivateShareCheck } from "../proactive/private-share";
import {
  createResponsibilityEngine,
  type ResponsibilityEngine,
} from "../responsibilities/engine";
import { responsibilityTools } from "../responsibilities/tools";
import type {
  Responsibility,
  ResponsibilityStore,
} from "../responsibilities/types";
import { createTurnRunner } from "../turns/run-turn";
import { markUntrusted } from "../untrusted-content";
import { repeatAfterEach } from "../work/loop";
import {
  createWorkQueue,
  startWorkOfferedListener,
  type WorkOfferedListener,
  type WorkQueue,
} from "../work/queue";
import type { TurnRunnerFn } from "./service-types";

/**
 * Starts and manages all background work loops: DSH recovery, responsibility dispatch,
 * wake-up follow-ups, group conversation relays, person-response resumes, bot handoffs,
 * handoff reaping, and channel title summarization.
 */
export async function startBackgroundSweeps(deps: {
  config: DeploymentConfig;
  database: Database;
  notificationDriver?: DatabaseNotificationDriver;
  localBackend: LocalConversationBackend;
  conversationRuntime: ReturnType<typeof mountConversationRuntime>;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  channelStore: ChannelStore;
  threadIdentity: ThreadIdentity;
  componentStore: ComponentStore;
  auditStore: AuditStore;
  pluginStore: PluginStore;
  approvalService: ApprovalService;
  approvalQueue: WorkQueue;
  authoriseQuestion: (question: PersonQuestion) => Promise<void>;
  approvalComputerTools: (
    ownerUserId: string,
    agentId: string,
    initiator: AuditInitiator,
  ) => Promise<readonly HeadlessTool[]>;
  approvalContinuationRunner: TurnRunnerFn;
  responsibilityStore: ResponsibilityStore;
  wakeUpStore: WakeUpStore;
  agentCoreStore: AgentCoreStore;
  dshJournal?: DshRunJournal;
  dshToolGateway?: ReturnType<typeof createDshToolGateway>;
  localAgents?: LocalAgentService;
  computerGateway: ComputerGateway;
  hasConfiguredComputer: () => boolean;
  signInService?: SignInService;
  checkTurnQuota: (ownerUserId: string) => Promise<void>;
  buildAgentFor: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    depth?: number;
    isGroupChat?: boolean;
    model?: string | null;
    runId?: string;
    threadId?: string;
  }) => Promise<AbstractAgent>;
  sourceForCoordinationRun: SourceForCoordinationRun;
  getDeliveryNotifications: () => DeliveryNotificationSender;
  getPersonalNotificationSweep: () => (() => Promise<void>) | undefined;
  runtimeModel: RuntimeModel;
  resolveRuntimeModelApiKey: () => Promise<string | null>;
  resolveRuntimeConnection: () => Promise<RuntimeModelConnection>;
  scenarioRouting: ScenarioRoutingService;
  logScenarioRouteEvent: (event: ScenarioRouteEventInput) => Promise<void>;
}) {
  const {
    config,
    database,
    notificationDriver,
    localBackend,
    conversationRuntime,
    actorFor,
    agentProfileStore,
    channelStore,
    threadIdentity,
    componentStore,
    auditStore,
    pluginStore,
    approvalService,
    approvalQueue,
    authoriseQuestion,
    approvalComputerTools,
    approvalContinuationRunner,
    responsibilityStore,
    wakeUpStore,
    agentCoreStore,
    dshJournal,
    dshToolGateway,
    localAgents,
    computerGateway,
    hasConfiguredComputer,
    signInService,
    checkTurnQuota,
    buildAgentFor,
    sourceForCoordinationRun,
    getDeliveryNotifications,
    getPersonalNotificationSweep,
    runtimeModel,
    resolveRuntimeModelApiKey,
    resolveRuntimeConnection,
    scenarioRouting,
    logScenarioRouteEvent,
  } = deps;

  const dshRecoverySweep = repeatAfterEach(async () => {
    try {
      await recoverConversations({
        backend: localBackend,
        ...(dshJournal ? { journal: dshJournal } : {}),
        coreStore: agentCoreStore,
        settleInterrupted: async (record) => {
          await dshToolGateway?.abandonRun(record.run_id);
          await localAgents?.stopChildrenForParentRun(record.run_id);
        },
        buildAgentFor,
      });
    } finally {
      await getPersonalNotificationSweep()?.().catch(() => {
        console.warn(
          JSON.stringify({
            type: "personal-notification-sweep",
            state: "failed",
          }),
        );
      });
    }
  }, 15_000);

  const responsibilityQueue = createWorkQueue(database);
  const responsibilityEngine: ResponsibilityEngine = createResponsibilityEngine(
    {
      store: responsibilityStore,
      queue: responsibilityQueue,
      runTurn: async (context) => {
        const initiator: AuditInitiator = {
          kind: "responsibility",
          id: context.responsibilityId,
        };
        const tools = responsibilityTools({
          store: responsibilityStore,
          engine: responsibilityEngine,
          ownerUserId: context.ownerUserId,
          agentId: context.agentId,
          channelId: context.channelId,
          responsibilityRunId: context.runId,
        });
        const runner = createTurnRunner({
          conversations: localBackend.client,
          runner: localBackend.runner,
          components: { store: componentStore, auditStore },
          checkQuota: checkTurnQuota,
          buildAgentFor: (input) => buildAgentFor({ ...input, initiator }),
          toolsForTurn: async () => {
            const actor = await actorFor(context.ownerUserId);
            const computer =
              hasConfiguredComputer() &&
              canUseComputer(
                await agentProfileStore
                  .get(actor, context.agentId)
                  .catch(() => null),
                actor,
              )
                ? createHeadlessComputerTools({
                    gateway: computerGateway,
                    botId: context.agentId,
                    actor: { id: actor.id, userId: actor.id, initiator },
                    auditStore,
                    ...(signInService ? { signIn: signInService } : {}),
                  })
                : [];
            return [
              ...computer,
              ...tools.map((tool) => ({
                definition: {
                  name: tool.name,
                  description: tool.description,
                  parameters: z.toJSONSchema(tool.parameters),
                },
                ...(tool.effect ? { effect: tool.effect } : {}),
                execute: (args: unknown) => tool.execute(args),
              })),
            ];
          },
        });
        const saved = context.continuation;
        const snapshot = saved
          ? parseApprovalContinuation(saved.waiting.continuation)
          : undefined;
        const toolResult = saved
          ? parseApprovalResult(saved.response)
          : undefined;
        return runner({
          ownerUserId: context.ownerUserId,
          routineId: context.responsibilityId,
          agentId: context.agentId,
          threadId: context.threadId,
          initiator,
          signal: context.signal,
          ...(snapshot && toolResult
            ? {
                continuation: {
                  snapshot,
                  result: toolResult,
                  messageId: `responsibility-result:${context.runId}:${snapshot.toolCallId}`,
                },
              }
            : {}),
          instruction: buildResponsibilityTurn({
            instruction: context.instruction,
            successCriteria: context.successCriteria,
            progress: context.progress,
            trigger: context.event,
            eventData: markUntrusted(
              JSON.stringify(context.event.payload),
              `${context.event.source} event`,
            ),
            responsibilityId: context.responsibilityId,
          }),
        });
      },
      onReply: async (context, text) => {
        await channelStore.recordActivity(
          await actorFor(context.ownerUserId),
          context.channelId,
          { text, agentId: context.agentId, at: new Date() },
          { id: `responsibility:${context.runId}` },
        );
        await getDeliveryNotifications()(
          {
            ownerUserId: context.ownerUserId,
            channelId: context.channelId,
            agentId: context.agentId,
            threadId: context.threadId,
          },
          { id: `responsibility:${context.runId}`, kind: "reply", text },
        );
      },
    },
  );

  const responsibilityAnswerTurn = ({
    responsibility,
    responsibilityRunId,
  }: {
    responsibility: Responsibility;
    responsibilityRunId: string | undefined;
  }) => {
    const initiator: AuditInitiator = {
      kind: "responsibility",
      id: responsibility.id,
    };
    const tools = responsibilityTools({
      store: responsibilityStore,
      engine: responsibilityEngine,
      ownerUserId: responsibility.ownerUserId,
      agentId: responsibility.agentId,
      channelId: responsibility.channelId,
      ...(responsibilityRunId ? { responsibilityRunId } : {}),
    });
    return createTurnRunner({
      conversations: localBackend.client,
      runner: localBackend.runner,
      components: { store: componentStore, auditStore },
      checkQuota: checkTurnQuota,
      buildAgentFor: (input) => buildAgentFor({ ...input, initiator }),
      toolsForTurn: async () => [
        ...(await approvalComputerTools(
          responsibility.ownerUserId,
          responsibility.agentId,
          initiator,
        )),
        ...tools.map((tool) => ({
          definition: {
            name: tool.name,
            description: tool.description,
            parameters: z.toJSONSchema(tool.parameters),
          },
          execute: (args: unknown) => tool.execute(args),
        })),
      ],
    });
  };

  const responsibilitySweep = repeatAfterEach(async () => {
    try {
      const report = await responsibilityEngine.dispatch({
        owner: workOwner("responsibility"),
        limit: 1,
      });
      if (
        report.succeeded.length ||
        report.failed.length ||
        report.waiting.length
      )
        console.info(
          JSON.stringify({ type: "responsibility-dispatch", ...report }),
        );
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "responsibility-dispatch-error",
          error: reasonWithoutStatement(error).slice(0, 300),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }, 2_000);

  const sharedComputerToolsForTurn = async ({
    ownerUserId,
    agentId,
    initiator,
  }: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
  }) => {
    if (!hasConfiguredComputer()) return [];
    const actor = await actorFor(ownerUserId);
    const profile = await agentProfileStore.get(actor, agentId);
    if (!profile) throw new Error("That Bot is not available to this owner.");
    if (!canUseComputer(profile, actor)) return [];
    return createHeadlessComputerTools({
      gateway: computerGateway,
      botId: agentId,
      actor: { id: actor.id, userId: actor.id, initiator },
      auditStore,
      ...(signInService ? { signIn: signInService } : {}),
    });
  };

  const wakeUpQueue = createWorkQueue(database);
  const wakeUpRunner = createWakeUpRunner({
    queue: wakeUpQueue,
    store: wakeUpStore,
    owner: workOwner("wake-up"),
    actorFor,
    channels: channelStore,
    runTurn: createTurnRunner({
      conversations: localBackend.client,
      runner: localBackend.runner,
      components: { store: componentStore, auditStore },
      checkQuota: checkTurnQuota,
      buildAgentFor,
      toolsForTurn: sharedComputerToolsForTurn,
    }),
    notify: (scope, input) => getDeliveryNotifications()(scope, input),
  });
  const wakeUpSweep = repeatAfterEach(async () => {
    try {
      const report = await wakeUpRunner.sweep();
      if (report.ran.length || report.skipped.length)
        console.info(JSON.stringify({ type: "bot-follow-up", ...report }));
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "bot-follow-up-error",
          error: reasonWithoutStatement(error),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }, 5_000);
  const wakeUpReaper = repeatAfterEach(async () => {
    await wakeUpRunner.reap().catch(() => 0);
  }, 60 * 60_000);

  const groupConversations = createGroupConversations({
    store: createGroupStore(database, () => threadIdentity.mint()),
    queue: createWorkQueue(database),
    owner: workOwner("group"),
    checkQuota: checkTurnQuota,
    roster: async (ownerUserId, channelId) => {
      const actor = await actorFor(ownerUserId);
      const channel = await channelStore.get(actor, channelId);
      if (!channel || channel.agentIds.length < 2) return null;
      const bots: { id: string; name: string }[] = [];
      for (const agentId of channel.agentIds) {
        const profile = await agentProfileStore.get(actor, agentId);
        if (profile) bots.push({ id: agentId, name: profile.name });
      }
      return bots;
    },
    runTurn: createTurnRunner({
      conversations: localBackend.client,
      runner: localBackend.runner,
      components: { store: componentStore, auditStore },
      checkQuota: checkTurnQuota,
      buildAgentFor,
      toolsForTurn: sharedComputerToolsForTurn,
    }),
    caps: config.handoff,
    mayAddress: async (fromBotId, toBotId) =>
      (
        await pluginStore
          .botsReachableFrom(fromBotId)
          .catch(() => [] as string[])
      ).includes(toBotId),
    auditStore,
    activity: async (turn, agentId, text, sourceId) =>
      channelStore.recordActivity(
        await actorFor(turn.ownerUserId),
        turn.channelId,
        { text, agentId, at: new Date() },
        { id: sourceId },
      ),
    busy: async (turn, busy) =>
      channelStore.signalChannelBusy(
        await actorFor(turn.ownerUserId),
        turn.channelId,
        busy,
      ),
    createChannel: async (ownerUserId, agentIds) =>
      channelStore.create(await actorFor(ownerUserId), agentIds),
    privateShare: createPrivateShareCheck({ approvals: approvalService.store }),
  });
  const groupSweep = repeatAfterEach(async () => {
    try {
      while (await groupConversations.sweep()) {}
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "group-sweep-error",
          error: reasonWithoutStatement(error),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }, 1_000);

  const sideThreadTurnRunner = createTurnRunner({
    conversations: localBackend.client,
    runner: localBackend.runner,
    components: { store: componentStore, auditStore },
    checkQuota: checkTurnQuota,
    buildAgentFor,
    toolsForTurn: async () => [],
  });
  const sideThreads = createSideThreadStore(database, {
    runTurn: sideThreadTurnRunner,
  });
  const steerParentFromSideThread = async (input: {
    ownerUserId: string;
    parentThreadId: string;
    id: string;
    text: string;
  }) => {
    await localBackend.client.getThread({
      threadId: input.parentThreadId,
      userId: input.ownerUserId,
    });
    const message = {
      id: input.id,
      role: "user" as const,
      content: input.text,
    };
    await localBackend.inbox.enqueue({
      threadId: input.parentThreadId,
      ownerUserId: input.ownerUserId,
      message,
      deliveryMode: "steer",
    });
    if (
      localBackend.control.isActive(input.parentThreadId) &&
      localBackend.control.steerActive
    ) {
      const steered = await localBackend.control.steerActive(
        input.parentThreadId,
        message,
      );
      return { ok: true, steered: true, steerAction: steered.action };
    }
    return { ok: true, steered: false };
  };

  const personResponseOwner = workOwner("person-response");
  const personResponseSweep = repeatAfterEach(async () => {
    try {
      const [item] = await approvalQueue.claim({
        kind: "person.response",
        owner: personResponseOwner,
        leaseMs: 10 * 60_000,
        limit: 1,
        maxAttempts: 1,
      });
      if (!item) return;
      try {
        const payload = z
          .object({
            ownerUserId: z.string().min(1),
            question: personQuestionSchema,
            response: z.string().min(1).max(6000),
          })
          .parse(item.payload);
        if (payload.ownerUserId !== payload.question.actorId)
          throw new ApprovalRefusedError(
            "The saved question owner does not match.",
          );
        await authoriseQuestion(payload.question);
        const outcome = await resumePersonQuestion({
          ownerUserId: payload.ownerUserId,
          question: payload.question,
          response: payload.response,
          messageId: `person-response:${item.key}`,
          runTurn: approvalContinuationRunner,
          responsibilities: responsibilityStore,
          responsibilityTurn: responsibilityAnswerTurn,
        });
        const source = await sourceForCoordinationRun({
          ...payload.question,
          botId: questionConversationBot(payload.question),
          depth: 0,
        });
        if (source && outcome.replyText) {
          await channelStore.recordActivity(
            await actorFor(payload.ownerUserId),
            source.channelId,
            {
              text: outcome.replyText,
              agentId: questionConversationBot(payload.question),
              at: new Date(),
            },
            { id: `person-response:${item.key}` },
          );
          await getDeliveryNotifications()(
            {
              ownerUserId: payload.ownerUserId,
              channelId: source.channelId,
              agentId: questionConversationBot(payload.question),
              threadId: payload.question.threadId,
            },
            {
              id: `person-response:${item.key}`,
              text: outcome.replyText,
              kind: "reply",
            },
          );
        }
        if (
          !(await approvalQueue.finish({
            kind: item.kind,
            key: item.key,
            owner: personResponseOwner,
          }))
        )
          throw new Error(
            "The question response lease was lost before completion.",
          );
      } catch (error) {
        await approvalQueue.release({
          kind: item.kind,
          key: item.key,
          owner: personResponseOwner,
          delayMs: 0,
          reason: reasonWithoutStatement(error),
        });
        throw error;
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "person-response-error",
          error: reasonWithoutStatement(error),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }, 2_000);

  let workOfferedListener: WorkOfferedListener | undefined;
  let handoffSweep: { stop: () => void } | undefined;

  if (config.handoff.maxDepth > 0 && config.handoff.maxPerRun > 0) {
    const runner = createHandoffRunner({
      queue: createWorkQueue(database),
      owner: workOwner("handoff"),
      executions: createHandoffExecutions(
        database,
        () => threadIdentity.mint(),
        (value) =>
          readRunAssertion(value, config.keyEncryptionKey, Date.now(), {
            ignoreExpiry: true,
          }),
      ),
      auditStore,
      sign: (work, claim) =>
        signHandoffDeliveryRun(work, config.keyEncryptionKey, undefined, claim),
      delivery: createHandoffDelivery({
        agentFor: async ({ actorId, botId, fromBotId, initiator, depth }) => {
          const actor = await actorFor(actorId).catch(() => null);
          if (!actor) {
            throw new Error(
              "who this is for could not be confirmed, so the Bot was not run",
            );
          }
          return conversationRuntime.agentFor({
            actor,
            botId,
            initiator: initiator ?? { kind: "handoff", id: fromBotId },
            depth,
          });
        },
        history: conversationRuntime.history,
        lock: conversationRuntime.threadLock,
        mintThreadId: () => threadIdentity.mint(),
        announce: async (input) => {
          const [mapped] = await database
            .select({ channelId: chisabotChannelMappings.channelId })
            .from(chisabotChannelMappings)
            .where(eq(chisabotChannelMappings.threadId, input.threadId))
            .limit(1);
          if (!mapped) {
            await groupConversations.announceHandoff(input);
            return;
          }
          const actor = await actorFor(input.actorId).catch(() => null);
          if (!actor) return;
          await channelStore.recordActivity(actor, mapped.channelId, {
            text: input.text,
            agentId: input.agentId,
            at: new Date(),
          });
        },
        setBusy: (input) => channelStore.signalBusy(input.threadId, input.busy),
        newRunId: () => randomUUID(),
        runner: conversationRuntime.runner as never,
      }),
    });

    const sweep = async () => {
      try {
        const report = await runner.sweep();
        if (report.delivered.length > 0 || report.skipped.length > 0) {
          console.info(JSON.stringify({ type: "bot-handoff", ...report }));
        }
      } catch (error) {
        console.warn(
          "[handoff] a sweep could not run:",
          reasonWithoutStatement(error),
        );
      }
    };

    let sweeping = false;
    let sweepAgain = false;
    const kick = async () => {
      if (sweeping) {
        sweepAgain = true;
        return;
      }
      sweeping = true;
      try {
        do {
          sweepAgain = false;
          await sweep();
        } while (sweepAgain);
      } finally {
        sweeping = false;
      }
    };

    workOfferedListener = await startWorkOfferedListener(
      config.databaseUrl,
      (kind) => {
        if (kind === HANDOFF_KIND) void kick();
      },
      notificationDriver ? { notificationDriver } : {},
    );
    handoffSweep = repeatAfterEach(kick, 2_000);
  }

  const reaper = createHandoffRunner({
    queue: createWorkQueue(database),
    owner: workOwner("reaper"),
    sign: () => "",
    auditStore,
    delivery: {
      deliver: async () => {
        throw new Error("the reaper does not deliver hops");
      },
    },
  });
  const handoffReapSweep = repeatAfterEach(async () => {
    try {
      const purged = await reaper.reap();
      if (purged > 0) {
        console.info(JSON.stringify({ type: "bot-handoff-reaped", purged }));
      }
    } catch (error) {
      console.warn(
        "[handoff] hops that are over could not be dropped:",
        reasonWithoutStatement(error),
      );
    }
  }, 60 * 60 * 1_000);

  const channelSummaries = {
    database,
    queue: createWorkQueue(database),
    transcript: localBackend.client,
    title: createChannelTitler({
      model: runtimeModel.defaultModel,
      resolveApiKey: resolveRuntimeModelApiKey,
      environment: config.environment,
      resolveConnection: scenarioConnectionResolver(
        "title",
        resolveRuntimeConnection,
        scenarioRouting,
        logScenarioRouteEvent,
      ),
    }),
    owner: workOwner("summariser"),
  };
  const channelSummarySweep = repeatAfterEach(async () => {
    try {
      await offerChannelsAwaitingSummary(channelSummaries);
      const report = await summariseClaimedChannels(channelSummaries);
      if (report.written.length > 0) {
        console.info(
          JSON.stringify({ type: "channel-summaries", written: report.written }),
        );
      }
      await forgetSettledSummaries(channelSummaries);
    } catch (error) {
      console.warn(
        "[channels] conversations could not be named:",
        reasonWithoutStatement(error),
      );
    }
  }, 10_000);

  const searchBackfill = startChannelSearchBackfill(database);

  function stopSyncSweeps() {
    searchBackfill.stop();
    responsibilitySweep.stop();
    wakeUpSweep.stop();
    wakeUpReaper.stop();
    dshRecoverySweep.stop();
    personResponseSweep.stop();
    groupSweep.stop();
    handoffSweep?.stop();
    handoffReapSweep.stop();
    channelSummarySweep.stop();
  }

  return {
    responsibilityEngine,
    groupConversations,
    sideThreads,
    steerParentFromSideThread,
    workOfferedListener,
    stopSyncSweeps,
  };
}
