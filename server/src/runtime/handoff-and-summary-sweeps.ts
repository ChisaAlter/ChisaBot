import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { ScenarioRouteEventInput } from "../../../shared/model-scenario-routing";
import { workOwner } from "../../../shared/work-owner";
import { readRunAssertion } from "../agents/callback-token";
import { HANDOFF_KIND } from "../agents/handoff";
import { createHandoffDelivery } from "../agents/handoff-delivery";
import { createHandoffExecutions } from "../agents/handoff-execution";
import type { HandoffIndex } from "../agents/handoff-index";
import { createHandoffRunner } from "../agents/handoff-runner";
import { signHandoffDeliveryRun } from "../agents/handoff-signing";
import type { ScenarioRoutingService } from "../agents/model-scenario-routing";
import type { AgentActor } from "../agents/profile-types";
import { scenarioConnectionResolver } from "../agents/scenario-connection";
import type { AuditStore } from "../audit";
import type { createGroupConversations } from "../channels/group";
import type { ChannelStore } from "../channels/routes";
import { startChannelSearchBackfill } from "../channels/search-index";
import {
  forgetSettledSummaries,
  offerChannelsAwaitingSummary,
  summariseClaimedChannels,
} from "../channels/summary";
import type { ThreadIdentity } from "../channels/thread-identity";
import { createChannelTitler } from "../channels/titler";
import type { DeploymentConfig } from "../config";
import type {
  mountConversationRuntime,
  RuntimeModel,
  RuntimeModelConnection,
} from "../conversation-runtime";
import type { Database } from "../db/client";
import type { DatabaseNotificationDriver } from "../db/listener";
import { reasonWithoutStatement } from "../db/query-failure";
import { chisabotChannelMappings } from "../db/schema";
import { logger } from "../lib/logger";
import type { LocalConversationBackend } from "../local-conversations";
import { repeatAfterEach } from "../work/loop";
import {
  createWorkQueue,
  startWorkOfferedListener,
  type WorkOfferedListener,
} from "../work/queue";
/**
 * Starts handoff delivery, handoff reaping, channel title summarization,
 * and channel search index backfill background sweeps.
 */
export async function startHandoffAndSummarySweeps(deps: {
  config: DeploymentConfig;
  database: Database;
  notificationDriver?: DatabaseNotificationDriver;
  localBackend: LocalConversationBackend;
  conversationRuntime: ReturnType<typeof mountConversationRuntime>;
  actorFor: (userId: string) => Promise<AgentActor>;
  channelStore: ChannelStore;
  threadIdentity: ThreadIdentity;
  auditStore: AuditStore;
  groupConversations: ReturnType<typeof createGroupConversations>;
  runtimeModel: RuntimeModel;
  resolveRuntimeModelApiKey: () => Promise<string | null>;
  resolveRuntimeConnection: () => Promise<RuntimeModelConnection>;
  scenarioRouting: ScenarioRoutingService;
  logScenarioRouteEvent: (event: ScenarioRouteEventInput) => Promise<void>;
  /** What delivered hops asked, shared with the desk so the lifecycle refusal has entries. */
  handoffIndex?: HandoffIndex;
}) {
  const {
    config,
    database,
    notificationDriver,
    localBackend,
    conversationRuntime,
    actorFor,
    channelStore,
    threadIdentity,
    auditStore,
    groupConversations,
    runtimeModel,
    resolveRuntimeModelApiKey,
    resolveRuntimeConnection,
    scenarioRouting,
    logScenarioRouteEvent,
  } = deps;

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
      ...(deps.handoffIndex
        ? { rememberHop: deps.handoffIndex.remember }
        : {}),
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
          logger.info(JSON.stringify({ type: "bot-handoff", ...report }));
        }
      } catch (error) {
        logger.warn(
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
        logger.info(JSON.stringify({ type: "bot-handoff-reaped", purged }));
      }
    } catch (error) {
      logger.warn(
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
        logger.info(
          JSON.stringify({ type: "channel-summaries", written: report.written }),
        );
      }
      await forgetSettledSummaries(channelSummaries);
    } catch (error) {
      logger.warn(
        "[channels] conversations could not be named:",
        reasonWithoutStatement(error),
      );
    }
  }, 10_000);

  const searchBackfill = startChannelSearchBackfill(database);

  return {
    workOfferedListener,
    stopSearchBackfill: () => searchBackfill.stop(),
    stopHandoffAndSummary: () => {
      handoffSweep?.stop();
      handoffReapSweep.stop();
      channelSummarySweep.stop();
    },
  };
}
