import type { Message } from "@ag-ui/client";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { PrimaryAgentService } from "../agents/primary-agent-service";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import type { SpeechService } from "../audio/speech-service";
import type { SpeechSettingsStore } from "../audio/speech-settings";
import { PERSON_INITIATOR } from "../audit";
import type {
  BotThreadsService,
  ChisaSkillsService,
  MemoryNotesService,
  SchedulesService,
  TurnRunnerFn,
} from "./service-types";
import type { ChannelEventHub } from "../channels/events";
import type { ChannelStore } from "../channels/routes";
import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import { ensureVoiceTurnsTable } from "../db/ensure-runtime-tables";
import { channelMemberships, channels } from "../db/schema";
import type { ForegroundRegistry } from "../delivery/foreground-registry";
import { createPushService } from "../delivery/push-service";
import { createQuickIntents } from "../delivery/quick-intents";
import { createReplyNotifier } from "../delivery/reply-notifier";
import type { DeliveryStore } from "../delivery/store";
import { createFederationService } from "../federation/routes";
import type { PluginStore } from "../plugins/store";
import { ScheduleError } from "../schedules/service";
import { SharePackageError } from "../sharing/package";
import {
  createPgShareImportStore,
  createSharingService,
} from "../sharing/service";
import { enforceSkillSafety } from "../skills-chisa/tools";
import type { SkillVersionStore } from "../skills-chisa/version-store";
import type { UserPreferencesStore } from "../user-preferences";
import { createVoiceCallService } from "../voice/voice-routes";
import { trimInterruptedVoiceTurnMessages } from "../voice/voice-session";
import { createVoiceStreamTts } from "../voice/voice-stream-tts";

/**
 * Bootstraps push/reply notifications (with startup dedupe baseline), quick intents,
 * bot template sharing, realtime voice calls, and federation service.
 */
export async function createSocialAndVoiceServices(deps: {
  config: DeploymentConfig;
  database: Database;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  primaryAgentService: PrimaryAgentService;
  channelStore: ChannelStore;
  channelEvents: ChannelEventHub;
  foregroundRegistry: ForegroundRegistry;
  deliveryStore: DeliveryStore;
  userPreferencesStore: UserPreferencesStore;
  governedTurnRunner: TurnRunnerFn;
  chisaSkills: ChisaSkillsService;
  skillVersions: SkillVersionStore;
  pluginStore: PluginStore;
  schedules: SchedulesService;
  botThreads: BotThreadsService;
  memoryNotes: MemoryNotesService;
  speechSettings: SpeechSettingsStore;
  speechService: SpeechService;
}) {
  const {
    config,
    database,
    actorFor,
    agentProfileStore,
    primaryAgentService,
    channelStore,
    channelEvents,
    foregroundRegistry,
    deliveryStore,
    userPreferencesStore,
    governedTurnRunner,
    chisaSkills,
    skillVersions,
    pluginStore,
    schedules,
    botThreads,
    memoryNotes,
    speechSettings,
    speechService,
  } = deps;

  const pushService = createPushService({
    store: deliveryStore,
    encryptionKey: config.keyEncryptionKey,
  });

  const replyNotifier = createReplyNotifier({
    foregroundRegistry,
    getFrequency: async (userId) =>
      (await userPreferencesStore.read(userId)).notificationFrequency,
    resolveAgentName: async (_userId, agentId) =>
      (await agentProfileStore.record?.(agentId))?.name ?? null,
    pushService,
    onInAppNotification: (userId, event) => {
      channelEvents.deliverNotification?.(userId, event);
    },
  });

  try {
    const baselineRows = await database
      .select({
        userId: channelMemberships.userId,
        channelId: channels.id,
        agentId: channels.lastMessageAgentId,
        lastMessageAt: channels.lastMessageAt,
      })
      .from(channels)
      .innerJoin(
        channelMemberships,
        eq(channelMemberships.channelId, channels.id),
      )
      .where(
        and(
          isNull(channels.deletedAt),
          sql`${channels.lastMessageAgentId} is not null`,
          sql`${channels.lastMessageAt} is not null`,
        ),
      )
      .limit(2000);
    await replyNotifier.seedBaseline(
      baselineRows.flatMap((row) =>
        row.agentId && row.lastMessageAt
          ? [
              {
                userId: row.userId,
                agentId: row.agentId,
                messageId: `${row.channelId}:${row.lastMessageAt.toISOString()}`,
              },
            ]
          : [],
      ),
    );
  } catch {
    await replyNotifier.seedBaseline([]);
  }

  const quickIntents = createQuickIntents({
    agentProfileStore,
    channelStore,
    getMainBotId: async (userId) =>
      (await userPreferencesStore.read(userId)).mainBotId,
    dispatchTurn: async ({
      actor,
      agent,
      channelId,
      threadId,
      messageId,
      clientNonce,
      text,
    }) => {
      const outcome = await governedTurnRunner({
        ownerUserId: actor.id,
        routineId: `intent:${clientNonce}`,
        agentId: agent.id,
        threadId,
        instruction: text,
        initiator: PERSON_INITIATOR,
        userMessage: {
          id: messageId,
          role: "user",
          content: text,
        },
      });
      const replyAt = new Date();
      if (outcome.replyText) {
        await channelStore
          .recordActivity(
            actor,
            channelId,
            { text: outcome.replyText, agentId: agent.id, at: replyAt },
            { id: messageId },
          )
          .catch(() => {});
        await replyNotifier
          .notifyReply({
            userId: actor.id,
            channelId,
            agentId: agent.id,
            agentName: agent.name,
            messageId: `${channelId}:${replyAt.toISOString()}`,
            text: outcome.replyText,
            kind: "task-complete",
            createdAt: replyAt.toISOString(),
          })
          .catch(() => {});
      }
      return { replyText: outcome.replyText };
    },
  });

  const sharingCheckpoints = createPgShareImportStore(database);
  const sharingService = createSharingService({
    checkpoints: sharingCheckpoints,
    actorFor: async (userId) => {
      const actor = await actorFor(userId);
      return {
        id: actor.id,
        role: actor.role === "admin" ? "admin" : "user",
      };
    },
    adapters: {
      async getBot(actor, botId) {
        const profile = await agentProfileStore.get(actor, botId);
        if (!profile) return null;
        return {
          name: profile.name,
          title: profile.title,
          roleDescription: profile.roleDescription,
          avatarSeed: profile.avatarSeed,
        };
      },
      async createBot(actor, profile) {
        const created = await agentProfileStore.create(actor, {
          name: profile.name.slice(0, 80),
          title: (profile.title || profile.name).slice(0, 120),
          roleDescription: (
            profile.roleDescription ||
            profile.title ||
            profile.name
          ).slice(0, 1000),
          visibility: "private",
          ...(profile.roleDescription.trim()
            ? { systemPrompt: profile.roleDescription.trim() }
            : {}),
        });
        return { id: created.id, name: created.name };
      },
      async listSkills(actor) {
        const rows = await chisaSkills.visible(actor.id);
        const filesBySlug = await Promise.all(
          rows.map(
            async (row) =>
              [
                row.slug,
                await skillVersions.listSkillFiles(row.slug).catch(() => []),
              ] as const,
          ),
        );
        const fileMap = new Map(filesBySlug);
        return rows.map((row) => {
          const aux = fileMap.get(row.slug) ?? [];
          return {
            slug: row.slug,
            title: row.title,
            summary: row.summary,
            instructions: row.instructions,
            ownerUserId: row.ownerUserId,
            ...(row.requiresTools && row.requiresTools.length > 0
              ? { requiresTools: row.requiresTools }
              : {}),
            ...(aux.length > 0
              ? {
                  files: aux.map((f) => ({
                    path: f.path,
                    content: f.content,
                    sha256: f.sha256,
                    bytes: f.bytes,
                  })),
                }
              : {}),
          };
        });
      },
      skillOwner: (slug) => pluginStore.skillOwner(slug),
      async installSkill(actor, skill, reason) {
        const existingOwner = await pluginStore.skillOwner(skill.slug);
        const canWrite =
          existingOwner === undefined ||
          existingOwner === actor.id ||
          (actor.role === "admin" && existingOwner === null);
        if (!canWrite) {
          throw new SharePackageError("无权覆盖他人或共享技能。", 403);
        }
        enforceSkillSafety({
          slug: skill.slug,
          title: skill.title,
          summary: skill.summary,
          instructions: skill.instructions,
        });
        await pluginStore.installSkill({
          slug: skill.slug,
          title: skill.title,
          summary: skill.summary,
          instructions: skill.instructions,
          ownerUserId:
            existingOwner === null && actor.role === "admin" ? null : actor.id,
          by: actor.id,
        });
        await skillVersions.recordRevision({
          skillSlug: skill.slug,
          title: skill.title,
          summary: skill.summary,
          instructions: skill.instructions,
          ...(skill.requiresTools
            ? { requiresTools: skill.requiresTools }
            : {}),
          author: actor.id,
          reason,
        });
        if (skill.files && skill.files.length > 0) {
          await skillVersions.setSkillFiles(
            skill.slug,
            skill.files.map((f) => ({ path: f.path, content: f.content })),
            actor.id,
          );
        }
      },
      async listSchedules(ownerUserId, botId) {
        const rows = await schedules.list(ownerUserId, {
          agentId: botId,
          includeEnded: false,
        });
        return rows.map((item) => ({
          title: item.title,
          instruction: item.instruction,
          kind: item.kind,
          cron: item.cron,
          timezone: item.timezone,
        }));
      },
      async createPausedSchedule(actor, botId, schedule) {
        let targetBotId = botId;
        if (!targetBotId) {
          targetBotId = await primaryAgentService
            .resolveForBackground(actor.id)
            .catch(() => null);
        }
        if (!targetBotId) {
          const profiles = await agentProfileStore.list(actor);
          targetBotId = profiles[0]?.id ?? null;
        }
        if (!targetBotId) {
          throw new SharePackageError(
            "当前账号下没有可用机器人，无法导入定时任务。",
            400,
          );
        }
        const current = await botThreads
          .current(actor.id, targetBotId)
          .catch(() => null);
        const threadId = current?.threadId
          ? current.threadId
          : (await channelStore.direct(actor, targetBotId)).threadId;
        const cronExpr =
          schedule.kind === "cron" && schedule.cron?.trim()
            ? schedule.cron.trim()
            : "0 9 * * *";
        try {
          const paused = await schedules.create({
            owner: actor.id,
            agentId: targetBotId,
            threadId,
            title: schedule.title,
            instruction: schedule.instruction,
            when: { repeat: "cron", cron: cronExpr },
            ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
            paused: true,
          });
          return { id: paused.id, enabled: false };
        } catch (error) {
          if (error instanceof ScheduleError) {
            throw new SharePackageError(error.message, 400);
          }
          throw error;
        }
      },
      async listCandidateMemories(ownerUserId, botId) {
        const notes = await memoryNotes.search(
          ownerUserId,
          "",
          undefined,
          200,
          {
            agentId: botId,
          },
        );
        return notes.map((note) => ({
          id: note.id,
          kind: note.kind,
          subject: note.subject,
          content: note.content,
          context: note.context,
          createdAt: new Date(note.created_at).toISOString(),
        }));
      },
      async createMemory(actor, botId, memory) {
        const allowedKinds = new Set([
          "profile",
          "preference",
          "person",
          "project",
          "place",
          "daily",
          "note",
        ]);
        const kind = (
          allowedKinds.has(memory.kind) ? memory.kind : "note"
        ) as Parameters<typeof memoryNotes.create>[1]["kind"];
        const created = await memoryNotes.create(
          actor.id,
          {
            kind,
            subject: memory.subject ?? null,
            content: memory.content,
            context: memory.context ?? null,
            visibility: "private",
          },
          botId,
          actor.role === "admin",
        );
        return { id: created.note.id };
      },
      async listBotDependencies(_actor, botId) {
        const servers = await pluginStore.listServers();
        const depsList = [];
        for (const server of servers) {
          const matched = server.tools.filter(
            (t) => server.autoGrantAll === true || t.grantedTo.includes(botId),
          );
          if (matched.length === 0) continue;
          depsList.push({
            pluginId: server.id,
            name: server.title,
            ...(server.vendor ? { vendor: server.vendor } : {}),
            ...(server.summary ? { summary: server.summary } : {}),
            tools: matched.map((t) => `${server.id}/${t.name}`),
          });
        }
        return depsList;
      },
      async listInstalledPlugins() {
        const servers = await pluginStore.listServers();
        return servers.map((server) => ({
          pluginId: server.id,
          name: server.title,
          tools: server.tools.map((t) => `${server.id}/${t.name}`),
        }));
      },
    },
  });

  await Promise.all([
    sharingService.ensure(),
    ensureVoiceTurnsTable(database.$client),
  ]);

  const voiceStreamTts = createVoiceStreamTts({
    resolveConfig: async () => (await speechSettings.resolveConfig()).tts,
  });

  const voiceCallService = createVoiceCallService({
    checkReady: async () => {
      const status = await speechService.statusView();
      return { asrReady: status.asrReady, ttsReady: status.ttsReady };
    },
    resolveTargetChannel: async (actor, botId, channelId) => {
      const profile = await agentProfileStore.get(actor, botId);
      if (!profile || profile.deletedAt) return null;
      if (channelId) {
        const existing = await channelStore
          .get(actor, channelId)
          .catch(() => null);
        if (!existing?.agentIds.includes(botId)) return null;
        return { channelId: existing.id };
      }
      const direct = await channelStore.direct(actor, botId);
      return { channelId: direct.id };
    },
    transcribe: async ({ wav, signal }) =>
      speechService.transcribeAudio({
        data: wav,
        mimeType: "audio/wav",
        fileName: "voice-turn.wav",
        signal,
      }),
    synthesizeStream: (input) => voiceStreamTts.stream(input),
    runBotTurn: async ({
      botId,
      userId,
      channelId,
      turnId,
      text,
      signal,
      onTextDelta,
    }) => {
      const actor = await actorFor(userId);
      const channel =
        (await channelStore.get(actor, channelId).catch(() => null)) ??
        (await channelStore.direct(actor, botId));
      let previousText = "";
      const result = await governedTurnRunner({
        ownerUserId: userId,
        routineId: `voice:${turnId}`,
        agentId: botId,
        threadId: channel.threadId,
        instruction: text,
        initiator: PERSON_INITIATOR,
        signal,
        userMessage: {
          id: `voice-u-${turnId}`,
          role: "user",
          content: text,
        } as Message,
        onText: (accumulated) => {
          if (accumulated.length <= previousText.length) return;
          const delta = accumulated.startsWith(previousText)
            ? accumulated.slice(previousText.length)
            : accumulated;
          previousText = accumulated;
          if (delta) onTextDelta(delta);
        },
      });
      return { replyText: result.replyText };
    },
    recordSpokenTurn: async (record) => {
      await database.$client.unsafe(
        `INSERT INTO chisabot_voice_turns
          (turn_id, call_id, user_id, bot_id, channel_id, user_text, spoken_text, draft_text, interrupted)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (turn_id) DO UPDATE SET
          spoken_text = EXCLUDED.spoken_text,
          draft_text = EXCLUDED.draft_text,
          interrupted = EXCLUDED.interrupted`,
        [
          record.turnId,
          record.callId,
          record.userId,
          record.botId,
          record.channelId,
          record.userText,
          record.spokenText,
          record.draftText ?? null,
          record.interrupted,
        ],
      );
      const actor = await actorFor(record.userId);
      const channel = await channelStore
        .get(actor, record.channelId)
        .catch(() => null);
      if (channel && record.interrupted && record.draftText) {
        await database.$client
          .begin(async (tx) => {
            const rows = await tx.unsafe<{ messages: Message[] }[]>(
              "SELECT messages FROM chisabot_local_threads WHERE id = $1 AND owner_user_id = $2 AND run_id IS NULL FOR UPDATE",
              [channel.threadId, record.userId],
            );
            const current = rows[0]?.messages;
            if (!Array.isArray(current)) return;
            const { updated, changed } = trimInterruptedVoiceTurnMessages(
              current,
              record.turnId,
              record.spokenText,
            );
            if (!changed) return;
            await tx.unsafe(
              "UPDATE chisabot_local_threads SET messages = $3::text::jsonb, updated_at = now() WHERE id = $1 AND owner_user_id = $2 AND run_id IS NULL",
              [channel.threadId, record.userId, JSON.stringify(updated)],
            );
          })
          .catch(() => {});
      }
      if (record.spokenText.trim()) {
        await channelStore
          .recordActivity(
            actor,
            record.channelId,
            {
              text: record.spokenText.slice(0, 500),
              agentId: record.botId,
              at: new Date(),
            },
            { id: `voice-spoken:${record.turnId}` },
          )
          .catch(() => {});
      }
    },
    ...(config.auth?.trustedOrigins
      ? { trustedOrigins: config.auth.trustedOrigins }
      : {}),
  });

  const federationService = createFederationService({
    encryptionKey: config.keyEncryptionKey,
    ...(config.publicUrl ? { hostUrl: config.publicUrl } : {}),
  });

  return {
    pushService,
    replyNotifier,
    quickIntents,
    sharingService,
    voiceStreamTts,
    voiceCallService,
    federationService,
  };
}
