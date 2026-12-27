import { randomUUID } from "node:crypto";
import type { BaseEvent } from "@ag-ui/client";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { eq } from "drizzle-orm";
import { Observable } from "rxjs";
import { MAX_EXTRACTED_CHARACTERS } from "../../../shared/attachments";
import { MAX_COMPANION_ATTACHED_TABS } from "../../../shared/browser-companion";
import { connectSnapshotAnchors } from "../../../shared/connect-snapshot";
import type { ActorAgentResolver } from "../agents/agent-resolver";
import { canUseComputer } from "../agents/computer-access";
import {
  type AgentCoreEngineService,
  AgentCoreError,
} from "../agents/core-engine-service";
import type { PrimaryAgentService } from "../agents/primary-agent-service";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { type AuditStore, PERSON_INITIATOR } from "../audit";
import type { ChannelStore } from "../channels/routes";
import type { ComputerGateway } from "../computer/gateway";
import {
  createHeadlessComputerTools,
  HeadlessToolsMiddleware,
} from "../computer/headless-tools";
import { isCoreRoutedAgent } from "../conversation-runtime";
import { admitCommandWithCorePin } from "../conversations/admit-with-core-pin";
import { assertConversationAdmissionOpenAsync } from "../conversations/maintenance";
import { eventStream } from "../conversations/routes";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { users } from "../db/schema";
import { logger } from "../lib/logger";
import type { LocalConversationBackend } from "../local-conversations";
import type { SignInService } from "../passwords/service";
import type { QuotaService } from "../quotas/service";
import type {
  BotThreadsService,
  ConfirmationsService,
} from "../runtime/service-types";
import type { UserPreferencesStore } from "../user-preferences";
import type { BrowserCompanionService } from "./browser-companion";
import type { DeviceHub } from "./hub";
import type { CompanionRouteBridge, CompanionSendAttachment } from "./routes";

/**
 * 默认 Bot 的兜底只在自己的 Bot 里找：可见列表还包括他人的公开 Bot，
 * 取第一个（profiles[0]）会把用户引到别人的 Bot 上。
 */
export function pickOwnedDefaultBot(
  profiles: readonly {
    id: string;
    ownerUserId: string | null;
  }[],
  actorId: string,
): string | undefined {
  return profiles.find((profile) => profile.ownerUserId === actorId)?.id;
}

function extractCompanionTextDocument(bytes: Buffer): string {
  const full = bytes.toString("utf8");
  if (full.length <= MAX_EXTRACTED_CHARACTERS) return full;
  const sliced = full.slice(0, MAX_EXTRACTED_CHARACTERS);
  const last = sliced.charCodeAt(sliced.length - 1);
  const splitPair = last >= 0xd800 && last <= 0xdbff;
  const cut = splitPair ? sliced.slice(0, -1) : sliced;
  return `${cut}\n\n[attachment truncated at ${cut.length} characters]`;
}

function buildCompanionMessageContent(
  text: string,
  attachments?: CompanionSendAttachment[],
) {
  if (!attachments || attachments.length === 0) {
    return text;
  }
  const parts: Array<
    | { type: "text"; text: string }
    | {
        type: "image";
        source: { type: "data"; value: string; mimeType: string };
        metadata?: { filename?: string };
      }
  > = [];
  if (text.trim()) {
    parts.push({ type: "text", text });
  }
  for (const att of attachments) {
    if (att.kind === "image") {
      parts.push({
        type: "image",
        source: {
          type: "data",
          value: att.base64,
          mimeType: att.mimeType,
        },
        metadata: { filename: att.name },
      });
    } else {
      const extracted = extractCompanionTextDocument(att.bytes);
      parts.push({
        type: "text",
        text: `Attached file "${att.name}":\n\n${extracted}`,
      });
    }
  }
  return parts;
}

export function createCompanionRouteBridge(deps: {
  database: Database;
  localBackend: LocalConversationBackend;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  primaryAgentService: PrimaryAgentService;
  channelStore: ChannelStore;
  botThreads: BotThreadsService;
  userPreferencesStore: UserPreferencesStore;
  browserCompanion: BrowserCompanionService;
  deviceHub: DeviceHub;
  quotaService: QuotaService;
  actorAgentResolver: ActorAgentResolver;
  agentCoreService: AgentCoreEngineService;
  confirmations: ConfirmationsService;
  hasConfiguredComputer: () => boolean;
  computerGateway: ComputerGateway;
  auditStore: AuditStore;
  signInService?: SignInService;
}): CompanionRouteBridge {
  const {
    database,
    localBackend,
    actorFor,
    agentProfileStore,
    primaryAgentService,
    channelStore,
    botThreads,
    userPreferencesStore,
    browserCompanion,
    deviceHub,
    quotaService,
    actorAgentResolver,
    agentCoreService,
    confirmations,
    hasConfiguredComputer,
    computerGateway,
    auditStore,
    signInService,
  } = deps;

  async function resolveCompanionChannel(
    actor: AgentActor,
    input: { botId?: string; threadId?: string; fresh?: boolean; refreshOnly?: boolean },
  ) {
    let resolvedBotId = input.botId;
    if (!resolvedBotId && input.threadId) {
      const existingThread = await localBackend.client
        .getThread({
          threadId: input.threadId,
          userId: actor.id,
        })
        .catch(() => null);
      if (existingThread?.agentId) {
        resolvedBotId = existingThread.agentId;
      }
    }
    if (!resolvedBotId) {
      const primary = await primaryAgentService
        .getStatus(actor)
        .catch(() => null);
      resolvedBotId = primary?.primaryAgent?.id ?? undefined;
    }
    if (!resolvedBotId) {
      const profiles = await agentProfileStore.list(actor, false);
      resolvedBotId = pickOwnedDefaultBot(profiles, actor.id);
    }
    if (!resolvedBotId) {
      return {
        ok: false as const,
        status: 404 as const,
        error: "当前账号下没有可用机器人。",
      };
    }
    const profile = await agentProfileStore
      .get(actor, resolvedBotId)
      .catch(() => null);
    if (!profile || profile.deletedAt) {
      return {
        ok: false as const,
        status: 404 as const,
        error: "找不到这个机器人。",
      };
    }
    if (input.fresh) {
      const created = await channelStore.create(actor, [profile.id]);
      await botThreads
        .setCurrent(actor.id, profile.id, created.threadId, false)
        .catch(() => {});
      return { ok: true as const, profile, channel: created };
    }
    if (input.threadId) {
      const opened = await channelStore
        .openThread?.(actor, profile.id, input.threadId)
        .catch(() => null);
      if (!opened) {
        return {
          ok: false as const,
          status: 404 as const,
          error: "找不到这段对话。",
        };
      }
      if (!input.refreshOnly) {
        await botThreads
          .setCurrent(actor.id, profile.id, opened.threadId, false)
          .catch(() => {});
      }
      return { ok: true as const, profile, channel: opened };
    }
    const synced = await botThreads
      .current(actor.id, profile.id)
      .catch(() => null);
    if (synced?.threadId) {
      const opened = await channelStore
        .openThread?.(actor, profile.id, synced.threadId)
        .catch(() => null);
      if (opened) {
        return { ok: true as const, profile, channel: opened };
      }
    }
    const direct = await channelStore.direct(actor, profile.id);
    await botThreads
      .setCurrent(actor.id, profile.id, direct.threadId, true)
      .catch(() => {});
    return { ok: true as const, profile, channel: direct };
  }

  return {
    async bootstrap(device) {
      const actor = await actorFor(device.ownerUserId);
      const [userRows, profiles, primary, prefs] = await Promise.all([
        database
          .select({
            id: users.id,
            name: users.name,
            email: users.email,
            image: users.image,
          })
          .from(users)
          .where(eq(users.id, device.ownerUserId))
          .limit(1)
          .catch(() => []),
        agentProfileStore.list(actor, false).catch(() => []),
        primaryAgentService.getStatus(actor).catch(() => null),
        userPreferencesStore.read(device.ownerUserId).catch(() => null),
      ]);
      const userRow = userRows[0];
      const companionConfig = browserCompanion.getConfig(
        device.id,
        device.ownerUserId,
      );
      const defaultBotId =
        primary?.primaryAgent?.id ??
        prefs?.mainBotId ??
        pickOwnedDefaultBot(profiles, actor.id) ??
        null;
      const pendingApprovals = deviceHub.listApprovals(device.ownerUserId);
      return {
        user: {
          id: actor.id,
          name: userRow?.name ?? userRow?.email ?? "用户",
          email: userRow?.email ?? null,
          role: actor.role,
          image: userRow?.image ?? null,
        },
        device: {
          id: device.id,
          name: device.name,
          platform: device.platform,
          paused: device.paused,
          revoked: device.revoked,
        },
        bots: profiles.map((p) => ({
          id: p.id,
          name: p.name,
          title: p.title ?? null,
          hidden: p.hidden,
          avatarUrl: null,
          description: p.roleDescription ?? null,
        })),
        defaultBotId,
        config: companionConfig,
        companionConfig,
        appearance: {
          theme: "sky",
          colorMode: "system",
          material: "glass",
        },
        pendingApprovals,
        approvals: pendingApprovals,
        state: browserCompanion.getStateReport(device.id),
      };
    },

    async openThread(device, input) {
      const actor = await actorFor(device.ownerUserId);
      const resolved = await resolveCompanionChannel(actor, input);
      if (!resolved.ok) return resolved;
      const { profile, channel } = resolved;
      const [loaded, history] = await Promise.all([
        localBackend.client
          .getThreadMessages({
            threadId: channel.threadId,
            userId: actor.id,
          })
          .catch(() => ({ messages: [] })),
        botThreads.history(actor.id, profile.id).catch(() => []),
      ]);
      return {
        ok: true,
        data: {
          channelId: channel.id,
          threadId: channel.threadId,
          botId: profile.id,
          botName: profile.name,
          running: localBackend.control.isActive(channel.threadId),
          runId: localBackend.control.activeRunId?.(channel.threadId),
          messages: loaded.messages,
          history,
        },
      };
    },

    async send(device, input) {
      const actor = await actorFor(device.ownerUserId);
      try {
        await assertConversationAdmissionOpenAsync({ ttlMs: 0 });
        await quotaService.checkAdmission(actor.id, actor.role === "admin");
      } catch (error) {
        const status =
          error &&
          typeof error === "object" &&
          "status" in error &&
          typeof error.status === "number" &&
          (error.status === 429 || error.status === 503)
            ? error.status
            : 503;
        return {
          ok: false,
          status,
          error:
            error instanceof Error ? error.message : "当前暂时无法发起对话。",
        };
      }

      const resolved = await resolveCompanionChannel(actor, {
        ...(input.botId ? { botId: input.botId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      });
      if (!resolved.ok) return resolved;
      const { profile, channel } = resolved;

      const normalizedAttachedTabs =
        input.attachedTabs && input.attachedTabs.length > 0
          ? input.attachedTabs.slice(0, MAX_COMPANION_ATTACHED_TABS)
          : input.attachedTab
            ? [input.attachedTab]
            : undefined;
      const primaryAttachedTab =
        input.attachedTab !== undefined
          ? input.attachedTab
          : normalizedAttachedTabs?.[0];

      browserCompanion.noteAttachedTab(
        device,
        input.attached !== false,
        primaryAttachedTab,
      );
      browserCompanion.bindThreadAttachment({
        ownerUserId: actor.id,
        threadId: channel.threadId,
        deviceId: device.id,
        attached: input.attached !== false,
      });

      const messageContent = buildCompanionMessageContent(
        input.text,
        input.attachments,
      );

      const runInput = RunAgentInputSchema.parse({
        threadId: channel.threadId,
        runId: input.runId ?? randomUUID(),
        state: {},
        messages: [
          {
            id: input.messageId ?? randomUUID(),
            role: "user",
            content: messageContent,
          },
        ],
        tools: [],
        context: [],
        forwardedProps: {
          attachedExtensionDeviceId: device.id,
          ...(input.attached !== undefined ? { attached: input.attached } : {}),
          ...(primaryAttachedTab !== undefined
            ? { attachedTab: primaryAttachedTab }
            : {}),
          ...(normalizedAttachedTabs
            ? { attachedTabs: normalizedAttachedTabs }
            : {}),
          browserCompanion: {
            deviceId: device.id,
            attached: input.attached !== false,
            ...(primaryAttachedTab !== undefined
              ? { tab: primaryAttachedTab }
              : {}),
            ...(normalizedAttachedTabs
              ? { tabs: normalizedAttachedTabs }
              : {}),
          },
        },
      });

      const agent = await actorAgentResolver.resolveAgentForActor(
        actor,
        profile.id,
        { initiator: PERSON_INITIATOR },
      );
      if (isCoreRoutedAgent(agent)) {
        agent.enableChatSurfaceTools();
      } else if (hasConfiguredComputer() && canUseComputer(profile, actor)) {
        agent.use(
          new HeadlessToolsMiddleware(
            [
              ...createHeadlessComputerTools({
                gateway: computerGateway,
                botId: profile.id,
                actor: {
                  id: actor.id,
                  userId: actor.id,
                  initiator: PERSON_INITIATOR,
                },
                auditStore,
                ...(signInService ? { signIn: signInService } : {}),
              }),
            ],
            PERSON_INITIATOR,
          ),
        );
      }

      await localBackend.client.getOrCreateThread({
        threadId: channel.threadId,
        userId: actor.id,
        agentId: profile.id,
      });

      let admission: Awaited<ReturnType<typeof localBackend.commands.accept>>;
      try {
        admission = await admitCommandWithCorePin({
          commands: localBackend.commands,
          actorId: actor.id,
          agentId: profile.id,
          agent,
          runInput,
          skipCorePin: !isCoreRoutedAgent(agent),
          preparePin: isCoreRoutedAgent(agent)
            ? ({ actorId: pinActorId, threadId, runId }) =>
                agent.prepareAdmissionPin({
                  actorId: pinActorId,
                  threadId,
                  runId,
                })
            : undefined,
          commitPin: (prepared, tx) =>
            agentCoreService.commitAdmissionPin(prepared, tx),
        });
      } catch (error) {
        if (error instanceof AgentCoreError) {
          return {
            ok: false,
            status: error.status,
            error: error.message,
          };
        }
        throw error;
      }

      const { record } = admission;
      if (!admission.alreadyAccepted) {
        localBackend.runner
          .run({
            threadId: record.thread_id,
            agent,
            input: record.input,
          })
          .subscribe({
            error: (error) =>
              logger.warn(
                JSON.stringify({
                  type: "companion-dispatch-error",
                  runId: record.run_id,
                  reason: reasonWithoutStatement(error),
                }),
              ),
          });
      }
      void channelStore
        .recordActivity(actor, channel.id, {
          text: input.text.slice(0, 500),
          agentId: null,
          at: new Date(),
        })
        .catch(() => {});

      const receipt = {
        accepted: true,
        alreadyAccepted: admission.alreadyAccepted,
        commandId: record.command_id,
        runId: record.run_id,
        threadId: record.thread_id,
        channelId: channel.id,
        botId: profile.id,
        status: record.status,
      };
      if (!input.wantsStream) {
        return {
          ok: true,
          status: admission.alreadyAccepted ? 200 : 202,
          body: receipt,
        };
      }

      const liveSource = localBackend.runner.connect({
        threadId: record.thread_id,
        agentId: profile.id,
        commandId: record.command_id,
      });
      const withAdmission = new Observable<BaseEvent>((subscriber) => {
        let admissionSent = false;
        const emitAdmission = () => {
          if (admissionSent) return;
          admissionSent = true;
          subscriber.next({
            type: "CUSTOM",
            name: "chisabot.admission",
            value: {
              commandId: record.command_id,
              runId: record.run_id,
            },
          } as BaseEvent);
        };
        const sub = liveSource.subscribe({
          next: (event) => {
            subscriber.next(event);
            if (event.type === "RUN_STARTED") emitAdmission();
          },
          error: (error) => subscriber.error(error),
          complete: () => {
            emitAdmission();
            subscriber.complete();
          },
        });
        return () => sub.unsubscribe();
      });
      return {
        ok: true,
        response: eventStream(withAdmission, {
          "x-chisabot-command-id": record.command_id,
          "x-chisabot-run-id": record.run_id,
        }),
      };
    },

    async events(device, input) {
      let thread: { agentId: string };
      try {
        thread = await localBackend.client.getThread({
          threadId: input.threadId,
          userId: device.ownerUserId,
        });
      } catch {
        return {
          ok: false,
          status: 404,
          error: "找不到这段对话。",
        };
      }
      if (input.commandId) {
        const cmd = await localBackend.commands.get(
          device.ownerUserId,
          input.threadId,
          input.commandId,
        );
        if (!cmd) {
          return {
            ok: false,
            status: 404,
            error: "找不到这条会话指令。",
          };
        }
      }
      const anchors = connectSnapshotAnchors(input.snapshotAfter);
      return {
        ok: true,
        response: eventStream(
          localBackend.runner.connect({
            threadId: input.threadId,
            agentId: input.agentId ?? thread.agentId,
            ...(input.commandId ? { commandId: input.commandId } : {}),
            ...(anchors ? { snapshotAfter: anchors } : {}),
          }),
        ),
      };
    },

    async stop(device, input) {
      if (!input.threadId) {
        return { ok: true, stopped: false };
      }
      try {
        await localBackend.client.getThread({
          threadId: input.threadId,
          userId: device.ownerUserId,
        });
      } catch {
        return {
          ok: false,
          status: 404,
          error: "找不到这段对话。",
        };
      }
      let runId = input.runId;
      if (input.commandId) {
        const command = await localBackend.commands.get(device.ownerUserId, input.threadId, input.commandId);
        if (!command) return { ok: false, status: 404, error: "这条消息尚未接收。" };
        runId = command.execution_run_id ?? command.run_id;
      }
      const stopped = await localBackend.runner.stop({
        threadId: input.threadId,
        ...(runId ? { runId } : {}),
      });
      return { ok: true, stopped: Boolean(stopped) };
    },

    async decideConfirmation(ownerUserId, requestId, decision) {
      try {
        await confirmations.decide(ownerUserId, requestId, decision, "device");
        return true;
      } catch {
        return false;
      }
    },

    async readShot(ownerUserId, shotId) {
      const rows = await database.$client.unsafe<
        { mime: string; data: Uint8Array; url: string | null }[]
      >(
        "SELECT mime, data, url FROM chisabot_chat_shots WHERE owner_user_id = $1 AND id = $2",
        [ownerUserId, shotId],
      );
      const row = rows[0];
      return row ? { mime: row.mime, data: row.data, url: row.url } : null;
    },
  };
}
