import { and, eq } from "drizzle-orm";
import { type PanelCapability, PanelError } from "../../../shared/panels/types";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { type AuditStore, PERSON_INITIATOR, recordAuditEvent } from "../audit";
import type { ChannelStore } from "../channels/routes";
import { createChatShots } from "../chat-shots";
import { onControlReleased } from "../computer/control-blocks";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import type { DeploymentConfig } from "../config";
import type { RuntimeModelConnection } from "../conversation-runtime";
import type { Database } from "../db/client";
import { agents } from "../db/schema";
import { panelTaskRequests } from "../db/schema/panels";
import { logger } from "../lib/logger";
import { createLinkPreviews } from "../link-preview/service";
import { createLivePanelService } from "../live-panels/service";
import { createLivePanelStore } from "../live-panels/store";
import type { LocalConversationBackend } from "../local-conversations";
import type { MagpieService } from "../magpie";
import type { ModelCatalogService } from "../model-catalog";
import { createNormalPanelTaskService } from "../panels/normal-task-service";
import { createPanelServices } from "../panels/service";
import { readPanelTaskTransportStatus } from "../panels/store";
import { createGovernedPanelTaskAdapter } from "../panels/task-adapter";
import { recoverPanelTaskStatus } from "../panels/task-status";
import type { PluginStore } from "../plugins/store";
import { createWorkflowEngine, type WorkflowEngine } from "../workflows/engine";
import type { WorkflowStore } from "../workflows/store";
import type { TurnRunnerFn, VaultService } from "./service-types";

const PANEL_OVERVIEW_CAPABILITY: PanelCapability = {
  id: "overview",
  adapter: "bot",
  action: "overview",
  effect: "read",
  inputSchema: { type: "object", additionalProperties: false },
  outputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  },
  scope: { actor: "current", bot: "current" },
};

const PANEL_TASK_CAPABILITY: PanelCapability = {
  id: "task",
  adapter: "bot",
  action: "task",
  effect: "write",
  inputSchema: {
    type: "object",
    properties: {
      instruction: { type: "string", minLength: 1, maxLength: 5000 },
    },
    required: ["instruction"],
    additionalProperties: false,
  },
  outputSchema: { type: "object", additionalProperties: false },
  scope: { actor: "current", bot: "current" },
};

export async function createPanelAndWorkflowServices(deps: {
  config: DeploymentConfig;
  database: Database;
  localBackend: LocalConversationBackend;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  channelStore: ChannelStore;
  auditStore: AuditStore;
  pluginStore: PluginStore;
  vault: VaultService;
  modelCatalog: ModelCatalogService;
  magpie: MagpieService;
  resolveRuntimeConnection: () => Promise<RuntimeModelConnection>;
  governedTurnRunner: TurnRunnerFn;
  workflowStore: WorkflowStore;
  channelSourceForRun: (run: {
    actorId: string;
    botId: string;
    threadId: string;
    runId: string;
    depth: number;
  }) => Promise<{ channelId: string; botId: string } | null>;
}) {
  const {
    config,
    database,
    localBackend,
    actorFor,
    agentProfileStore,
    channelStore,
    auditStore,
    pluginStore,
    vault,
    modelCatalog,
    magpie,
    resolveRuntimeConnection,
    governedTurnRunner,
    workflowStore,
    channelSourceForRun,
  } = deps;

  const panelTaskService = createNormalPanelTaskService({
    database,
    createConversation: async (request) => {
      const channel = await channelStore.create(
        await actorFor(request.actorId),
        [request.botId],
      );
      return { channelId: channel.id, threadId: channel.threadId };
    },
    isWaiting: (error) => error instanceof HeadlessToolSuspension,
    run: async (input) => {
      const runId = input.runId;
      if (!runId) throw new Error("panelTaskService run requires runId");
      const actor = await actorFor(input.ownerUserId);
      const source = await channelSourceForRun({
        actorId: input.ownerUserId,
        botId: input.agentId,
        threadId: input.threadId,
        runId,
        depth: 0,
      });
      if (!source) throw new PanelError("task_binding_refused", 403);
      await channelStore.recordActivity(
        actor,
        source.channelId,
        { text: input.instruction, agentId: null, at: new Date() },
        { id: `${runId}:input` },
      );
      const outcome = await governedTurnRunner({
        ...input,
        userMessage: {
          id: `${runId}:input`,
          role: "user",
          content: input.instruction,
        },
      });
      if (outcome.replyText)
        await channelStore.recordActivity(
          actor,
          source.channelId,
          { text: outcome.replyText, agentId: input.agentId, at: new Date() },
          { id: `${runId}:reply` },
        );
      return outcome;
    },
    stop: async (input) => localBackend.runner.stop(input),
    read: async (request) => {
      const [task] = await database
        .select()
        .from(panelTaskRequests)
        .where(
          and(
            eq(panelTaskRequests.id, request.id),
            eq(panelTaskRequests.actorId, request.actorId),
            eq(panelTaskRequests.botId, request.botId),
          ),
        );
      if (!task) throw new PanelError("task_binding_refused", 403);
      const threadId = task.threadId;
      let transportStatus: string | undefined;
      let waiting = false;
      if (threadId && task.runId) {
        const transport = await readPanelTaskTransportStatus(database, {
          actorId: task.actorId,
          botId: task.botId,
          threadId,
          runId: task.runId,
        });
        waiting = transport.waiting;
        transportStatus = transport.transportStatus;
      }
      const status = recoverPanelTaskStatus({
        savedStatus: task.status,
        ageMs: Date.now() - task.createdAt.getTime(),
        bound: !!threadId && !!task.runId,
        waiting,
        transportStatus,
        isRunning:
          !!threadId && (await localBackend.runner.isRunning({ threadId })),
      });
      if (!threadId) return { status };
      let replyText: string | undefined;
      try {
        const history = await localBackend.client.getThreadMessages({
          threadId,
          userId: request.actorId,
        });
        const message = history.messages
          .filter((m) => m.role === "assistant" && typeof m.content === "string")
          .at(-1);
        if (message && typeof message.content === "string")
          replyText = message.content.slice(0, 16000);
      } catch {
        /* ignore */
      }
      return { status, ...(replyText ? { replyText } : {}) };
    },
  });

  const panels = createPanelServices({
    database,
    permissions: async (ctx) => {
      const actor = await actorFor(ctx.actorId);
      const profile = await agentProfileStore.get(actor, ctx.botId);
      if (!profile) throw new PanelError("panel_bot_unavailable", 404);
      return {
        canInteract: true,
        canManage:
          actor.role === "admin" ||
          (!profile.systemOwned && profile.ownerUserId === actor.id),
      };
    },
    adapters: [
      {
        definition: PANEL_OVERVIEW_CAPABILITY,
        read: async (ctx) => {
          const profile = await agentProfileStore.get(
            await actorFor(ctx.actorId),
            ctx.botId,
          );
          if (!profile) throw new PanelError("panel_bot_unavailable", 404);
          return { name: profile.name };
        },
      },
      createGovernedPanelTaskAdapter(PANEL_TASK_CAPABILITY, panelTaskService),
    ],
    audit: async (event) => {
      await recordAuditEvent(auditStore, {
        eventType: "panel.action",
        targetType: "panel",
        targetId:
          typeof event.instanceId === "string"
            ? event.instanceId
            : typeof event.resourceId === "string"
              ? event.resourceId
              : undefined,
        actorUserId: String(event.actorId),
        initiator: PERSON_INITIATOR,
        payload: event,
      });
    },
  });

  const workflowEngine: WorkflowEngine = createWorkflowEngine({
    store: workflowStore,
    runTurn: governedTurnRunner,
    audit: auditStore,
    createConversation: async (ownerUserId, botId) => {
      const channel = await channelStore.create(await actorFor(ownerUserId), [
        botId,
      ]);
      return { channelId: channel.id, threadId: channel.threadId };
    },
    deleteConversation: async (ownerUserId, channelId) => {
      await channelStore.softDelete(await actorFor(ownerUserId), channelId);
    },
    botInfo: async (ownerUserId, botId) => {
      const profile = await agentProfileStore
        .get(await actorFor(ownerUserId), botId)
        .catch(() => null);
      return profile && !profile.deletedAt
        ? { id: profile.id, name: profile.name }
        : null;
    },
    librarySkills: async (ownerUserId) => {
      const actor = await actorFor(ownerUserId);
      const skills = await pluginStore.listSkills({
        id: actor.id,
        isAdmin: actor.role === "admin",
      });
      return skills
        .filter(
          (skill) =>
            skill.ownerUserId === null || skill.ownerUserId === actor.id,
        )
        .map(({ slug, title, instructions }) => ({ slug, title, instructions }));
    },
    beginPanelSession: async (ownerUserId, botId) => {
      const actor = await actorFor(ownerUserId);
      const session = await panels.authoring.beginPanelAuthoring({
        actorId: actor.id,
        botId,
        isAdmin: actor.role === "admin",
      });
      return session?.sessionId ?? null;
    },
  });

  const chatShots = await createChatShots(database);
  const linkPreviews = await createLinkPreviews(database, {
    screenshots: config.linkPreviewShotsEnabled,
    ...(config.computer?.provider === "shared"
      ? {
          computer: {
            baseUrl: config.computer.baseUrl,
            ...(config.computer.token ? { token: config.computer.token } : {}),
          },
        }
      : {}),
  });

  const livePanelStore = createLivePanelStore(database);
  const livePanelService = createLivePanelService({
    store: livePanelStore,
    modelCatalog,
    resolveBotForActor: async (actor, botId) => {
      const profile = await agentProfileStore.get(actor, botId);
      if (!profile || profile.deletedAt !== null) return null;
      const [row] = await database
        .select({ type: agents.type })
        .from(agents)
        .where(eq(agents.id, botId))
        .limit(1);
      return row ? { type: row.type } : null;
    },
    magpieStatus: () => magpie.status(),
    resolveModelConnection: () => resolveRuntimeConnection(),
    requestHttp: (ownerUserId, input, signal) =>
      vault.request(ownerUserId, input, signal),
    runHeadless: async ({
      ownerUserId,
      botId,
      instruction,
      panelId,
      model,
      modelFallback,
      signal,
    }) => {
      const actor = await actorFor(ownerUserId);
      const channel = await channelStore.create(actor, [botId]);
      try {
        await governedTurnRunner({
          ownerUserId,
          routineId: panelId,
          agentId: botId,
          threadId: channel.threadId,
          instruction,
          initiator: { kind: "routine", id: panelId },
          signal,
          model: model ?? null,
          ...(modelFallback ? { modelFallback } : {}),
          userMessage: {
            id: `${panelId}:${Date.now()}`,
            role: "user",
            content: instruction,
          },
        });
      } finally {
        await channelStore.softDelete(actor, channel.id).catch(() => {});
      }
    },
  });

  onControlReleased(
    (ownerUserId) => void livePanelService.resumeAfterHandback(ownerUserId),
  );
  if (config.livePanelSweepEnabled) livePanelService.start();

  void workflowEngine.recover().catch((error) =>
    logger.error(
      JSON.stringify({
        type: "workflow-recover-failed",
        reason: String(error),
      }),
    ),
  );

  return {
    panelTaskService,
    panels,
    workflowEngine,
    chatShots,
    linkPreviews,
    livePanelService,
  };
}
