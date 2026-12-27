import { resolveScenarioRoute } from "../../../shared/model-scenario-routing";
import { USER_TIME_ZONE } from "../agents/current-date";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { createDeviceToolsLoader } from "../agents/turn-tool-assembly";
import type { DeliveryNotificationSender } from "../approvals/runtime-hooks";
import { shrinkAvatarImageToJpeg } from "../audio/ffmpeg-transcode";
import { createSpeechService } from "../audio/speech-service";
import { createSpeechSettingsStore } from "../audio/speech-settings";
import { type AuditInitiator, PERSON_INITIATOR } from "../audit";
import { createBotAvatars } from "../bot-avatars/service";
import { createBrowserBookmarks } from "../browser-bookmarks/service";
import { readRunningBuild } from "../build-info";
import { setChannelUploadMirror } from "../channels/attachments";
import { type ChannelStore, listChannelAgentIds } from "../channels/routes";
import { createChannelUploadMirror } from "../chat-files/channel-mirror";
import { createChunkedUploadService } from "../chat-files/chunked-upload";
import { createBotLibraryService } from "../chat-files/library-service";
import { createMediaPoolService } from "../chat-files/media-pool-service";
import { createChatFiles, fileView } from "../chat-files/service";
import { createDesktopBrowserBridge } from "../computer/desktop-browser-bridge";
import type { ComputerGateway } from "../computer/gateway";
import type { DeploymentConfig } from "../config";
import type { Database } from "../db/client";
import { createAlertChannels } from "../delivery/alert-channels";
import { createHostNotifications } from "../delivery/host-notifications";
import { createPersonalNotifications } from "../delivery/personal-notifications";
import type { ReplyNotifier } from "../delivery/reply-notifier";
import { createBrowserCompanionService } from "../devices/browser-companion";
import { createDeviceHub } from "../devices/hub";
import { createPcReleaseWatcher } from "../devices/pc-release-watcher";
import { createDeviceStore } from "../devices/store";
import { createGithub } from "../github/service";
import { runWithConcurrency } from "../lib/concurrency";
import { logger } from "../lib/logger";
import { createMemoryNotes } from "../memory-notes/service";
import { createPages } from "../pages/service";
import { createPersonalSources } from "../personal-sources/service";
import type { AppPackageStore } from "../plugins/app-package";
import type { McpEnhancementStore } from "../plugins/mcp-enhancements";
import type { PluginStore } from "../plugins/store";
import type { TriggerStore } from "../responsibilities/triggers";
import type { ResponsibilityStore } from "../responsibilities/types";
import { createPgWebhookPanelStore } from "../responsibilities/webhook-panel-routes";
import { runtimeModelEndpoint } from "../routing/model";
import { createSkillBaselineStore } from "../skills-chisa/baseline";
import { createChisaSkills } from "../skills-chisa/tools";
import { createSkillVersionStore } from "../skills-chisa/version-store";
import { createVault } from "../vault/service";
import { createWebSearchSettingsStore } from "../web/search-settings";
import { searchWeb } from "../web/tools";
import type { ModelRuntimeStack } from "./model-stack";
import type {
  ConfirmationsService,
  ConversationInteractionsService,
} from "./service-types";
/**
 * Bootstraps device hub, browser companion, personal sources, pages, chat files, media pool,
 * speech, web search, skills, and notification delivery channels.
 */
export async function createMediaAndToolsServices(deps: {
  config: DeploymentConfig;
  database: Database;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  channelStore: ChannelStore;
  pluginStore: PluginStore;
  confirmations: ConfirmationsService;
  mcpEnhancementStore: McpEnhancementStore;
  appPackageStore: AppPackageStore;
  conversationInteractions: ConversationInteractionsService;
  responsibilityStore: ResponsibilityStore;
  responsibilityTriggerStore: TriggerStore;
  computerGateway: ComputerGateway;
  hasConfiguredComputer: () => boolean;
  modelStack: ModelRuntimeStack;
  getReplyNotifier: () => ReplyNotifier | undefined;
  getSaveBrowserCompanionShot: () =>
    | ((
        ownerUserId: string,
        botId: string,
        id: string,
        frame: { base64: string; url?: string },
      ) => Promise<{ ok: boolean; shown?: boolean; url?: string | null }>)
    | null;
}) {
  const {
    config,
    database,
    actorFor,
    agentProfileStore,
    channelStore,
    pluginStore,
    confirmations,
    mcpEnhancementStore,
    appPackageStore,
    conversationInteractions,
    responsibilityStore,
    responsibilityTriggerStore,
    computerGateway,
    hasConfiguredComputer,
    modelStack,
    getReplyNotifier,
    getSaveBrowserCompanionShot,
  } = deps;

  const deviceStore = createDeviceStore(database);
  await runWithConcurrency(
    [
      () => confirmations.ensure(),
      () => mcpEnhancementStore.ensure(),
      () => appPackageStore.ensure(),
      () => modelStack.contextPolicyStore.ensure(),
      () => modelStack.composerService.ensure(),
      () => conversationInteractions.ensure(),
      () => deviceStore.ensure(),
    ],
    6,
  );

  const deviceHub = createDeviceHub({
    store: deviceStore,
    confirm: confirmations.deviceHook,
    desktopLocal: Boolean(config.desktopLocal),
    environment: config.environment,
    authorizeBot: async ({ ownerUserId, botId }) => {
      const actor = await actorFor(ownerUserId).catch(() => null);
      if (!actor) return false;
      return Boolean(
        await agentProfileStore.get(actor, botId).catch(() => null),
      );
    },
  });
  const browserCompanion = createBrowserCompanionService({
    store: deviceStore,
    hub: deviceHub,
    saveScreenshot: async (ownerUserId, botId, id, frame) => {
      const saver = getSaveBrowserCompanionShot();
      if (!saver) throw new Error("chatShots not ready");
      return saver(ownerUserId, botId, id, frame);
    },
  });
  deviceHub.setCompanionHooks({
    getState: (deviceId) => browserCompanion.getStateReport(deviceId),
    onStateReport: (record, report) => {
      browserCompanion.applyStateReport(record, report);
    },
    onDisconnect: (deviceId) => {
      browserCompanion.onDisconnect(deviceId);
    },
    onKillSwitch: (deviceId) => {
      browserCompanion.onKillSwitch(deviceId);
    },
    onRevoke: (deviceId) => {
      browserCompanion.onRevoke(deviceId);
    },
  });

  const pcReleaseWatcher = createPcReleaseWatcher({
    hub: deviceHub,
    feedUrl: config.pcUpdateFeedUrl,
    intervalMs: config.pcUpdateWatchIntervalMs,
    runningVersion: readRunningBuild().version,
  });
  deviceHub.setLatestClientVersionProvider(() =>
    pcReleaseWatcher.getKnownLatestVersion(),
  );
  if (!config.isTestRuntime && !config.desktopLocal) pcReleaseWatcher.start();

  confirmations.setDeviceDecider((approvalId, approved) =>
    deviceHub.decide(approvalId, approved, "web"),
  );
  if (config.deviceAskDefaultsEnabled) {
    try {
      const adopted = await deviceStore.adoptAskDefaults();
      if (adopted.length)
        logger.info(
          JSON.stringify({ type: "device-defaults-ask", count: adopted.length }),
        );
    } catch (error) {
      logger.warn("adopting device ask defaults failed", error);
    }
  }

  const deviceToolsFor = createDeviceToolsLoader({
    pluginStore,
    deviceStore,
    deviceHub,
    actorFor,
    agentProfileStore,
    hasConfiguredComputer,
    computerGateway,
  });

  const memoryNotes = createMemoryNotes(database, { timeZone: USER_TIME_ZONE });
  const botAvatars = createBotAvatars(database, agentProfileStore);
  const browserBookmarks = createBrowserBookmarks(database, {
    agents: agentProfileStore,
    ...(computerGateway.startLinks
      ? {
          pushStartLinks: async (
            botId: string,
            links: { title: string; url: string }[],
          ) => {
            if (!hasConfiguredComputer() || !computerGateway.startLinks) {
              return { ok: false, count: 0 };
            }
            return computerGateway.startLinks(botId, links);
          },
        }
      : {}),
  });
  const vault = createVault(database, {
    encryptionKey: config.keyEncryptionKey,
  });
  const github = createGithub(database, {
    vault,
    apiBase: config.githubApiBase,
  });
  const personalSources = createPersonalSources(database, {
    encryptionKey: config.keyEncryptionKey,
  });
  const personalNotifications = createPersonalNotifications({
    database,
    sources: personalSources,
    publicUrl: config.rawPublicUrl,
  });
  const alertChannels = createAlertChannels({ env: config.environment });
  const hostNotificationSweep = createHostNotifications({
    updaterDir: config.updaterDir,
    database,
    deliver: personalNotifications.deliver,
    alerts: alertChannels,
    env: config.environment,
  });

  const deliveryNotifications: DeliveryNotificationSender = async (
    scope,
    input,
  ) => {
    try {
      await personalNotifications.deliver({
        id: input.id,
        owner: scope.ownerUserId,
        message: input.text,
        title:
          input.kind === "reply" ? "ChisaBot 提醒" : "ChisaBot 等待你的确认",
        thread_id: scope.threadId,
        agent_id: scope.agentId,
        path:
          input.kind === "reply"
            ? `/channel/${encodeURIComponent(scope.channelId)}`
            : "/approvals",
      });
    } catch {
      logger.warn(
        JSON.stringify({
          type: "personal-notification",
          id: input.id,
          state: "staging_failed",
        }),
      );
    }
    const notifier = getReplyNotifier();
    if (notifier) {
      await notifier
        .notifyReply({
          userId: scope.ownerUserId,
          channelId: scope.channelId,
          agentId: scope.agentId,
          messageId: input.id,
          text: input.text,
          kind:
            input.kind === "approval" || input.kind === "question"
              ? "needs-input"
              : "task-complete",
        })
        .catch(() => {});
    }
  };

  const personalNotificationSweep = async () => {
    await personalNotifications.sweep();
    await hostNotificationSweep();
  };

  const pages = createPages(database, {
    publicUrl: config.rawPublicUrl ?? null,
    readBotFile: async ({
      ownerUserId,
      botId,
      path,
      initiator,
    }: {
      ownerUserId: string;
      botId: string;
      path: string;
      initiator?: AuditInitiator;
    }) => {
      const actor = await actorFor(ownerUserId);
      if (!(await agentProfileStore.get(actor, botId)))
        throw new Error("That Bot is not available to this owner.");
      const file = await computerGateway.downloadFile(
        botId,
        {
          id: actor.id,
          userId: actor.id,
          ...(initiator ? { initiator } : {}),
        },
        { path },
      );
      if (file.bytes > 8 * 1024 * 1024 + 1) {
        await file.body.cancel().catch(() => {});
        throw new Error(`file too large: ${path}`);
      }
      return {
        bytes: new Uint8Array(await new Response(file.body).arrayBuffer()),
        name: file.name,
      };
    },
  });

  const chatFiles = createChatFiles(database, {
    encryptionKey: config.keyEncryptionKey,
    env: config.environment,
    userQuotaBytes: config.chatFilesUserQuotaBytes,
    scenarioVision: async () => {
      const routes = await modelStack.scenarioRouting
        .config()
        .catch(() => null);
      const route = routes ? resolveScenarioRoute(routes, "vision") : null;
      if (!route?.model) return null;
      const connection = await modelStack
        .resolveRuntimeConnection()
        .catch(() => null);
      if (connection?.model.provider !== "openai") return null;
      if (!connection.apiKey && connection.model.useApiKey !== false)
        return null;
      const endpoint = runtimeModelEndpoint(connection.model);
      const baseUrl = endpoint.endsWith("/chat/completions")
        ? endpoint.slice(0, -"/chat/completions".length)
        : endpoint;
      void modelStack.logScenarioRouteEvent({
        scenario: "vision",
        consumer: "vision",
        configured: true,
        chain: [route.model],
        chosenModel: route.model,
        outcome: "resolved",
      });
      return {
        kind: "model" as const,
        config: {
          baseUrl,
          model: route.model,
          apiKey: connection.apiKey ?? "",
        },
        source: "default" as const,
        label: route.model,
      };
    },
    mainModelSupportsImages: async (agentId, modelId) => {
      const id =
        modelId ??
        (await modelStack
          .resolveRuntimeConnectionForAgent(agentId)
          .then((connection) => connection.model.defaultModel)
          .catch(
            async () =>
              (await modelStack.agentModels
                .resolveModel(agentId)
                .catch(() => null)) ??
              (
                await modelStack.resolveRuntimeConnection()
              ).model.defaultModel,
          ));
      return (await modelStack.modelCatalog.list()).models.find(
        (entry) => entry.id === id,
      )?.supportsImages;
    },
    isAdmin: async (userId) => (await actorFor(userId)).role === "admin",
    ownsBot: async (owner, bot) =>
      (await agentProfileStore
        .get(await actorFor(owner), bot)
        .catch(() => null)) !== null,
    ...(computerGateway.writeBytes
      ? {
          workspace: {
            write: async (
              owner: string,
              bot: string,
              filePath: string,
              bytes: Buffer,
            ) => {
              if (!hasConfiguredComputer() || !computerGateway.writeBytes) {
                return false;
              }
              await computerGateway.writeBytes(
                bot,
                { id: owner, userId: owner, initiator: PERSON_INITIATOR },
                { path: filePath, base64: bytes.toString("base64") },
              );
              return true;
            },
            read: async (owner: string, bot: string, filePath: string) => {
              if (!hasConfiguredComputer()) {
                throw new Error("未配置云端电脑执行节点。");
              }
              const file = await computerGateway.downloadFile(
                bot,
                { id: owner, userId: owner, initiator: PERSON_INITIATOR },
                { path: filePath },
              );
              if (file.bytes > 20 * 1024 * 1024) {
                await file.body.cancel().catch(() => {});
                throw new Error(`文件 ${filePath} 超过 20 MB。`);
              }
              return {
                bytes: Buffer.from(await new Response(file.body).arrayBuffer()),
                name: file.name,
              };
            },
          },
        }
      : {}),
  });

  const chunkedUploads = createChunkedUploadService({
    ownsBot: async (owner, bot) => {
      const profile = await agentProfileStore
        .get(await actorFor(owner), bot)
        .catch(() => null);
      return Boolean(profile && !profile.deletedAt);
    },
    commitFile: (owner, agentId, file) =>
      chatFiles.store(owner, agentId, {
        kind: "upload",
        name: file.name,
        mimeType: file.mimeType,
        bytes: file.bytes,
      }),
  });
  const botLibrary = createBotLibraryService({
    database,
    chatFiles,
    profiles: agentProfileStore,
  });
  const webSearchSettings = createWebSearchSettingsStore(database, {
    encryptionKey: config.keyEncryptionKey,
    builtinSearch: (query, count, signal, timeoutMs) =>
      searchWeb(query, count, signal, { timeoutMs }),
  });
  const webhookPanelStore = createPgWebhookPanelStore({
    database,
    responsibilities: responsibilityStore,
    triggers: responsibilityTriggerStore,
    resolveDirectChannel: async (actor, agentId) => ({
      channelId: (await channelStore.direct(actor, agentId)).id,
    }),
  });
  const speechSettings = createSpeechSettingsStore(database, {
    encryptionKey: config.keyEncryptionKey,
    ...(config.speech ? { envSpeechConfig: config.speech } : {}),
  });
  const speechService = createSpeechService({
    getConfig: () => speechSettings.resolveConfig(),
    settingsStore: speechSettings,
    persistAudio: (actorId, agentId, file) =>
      chatFiles.upload(actorId, agentId, {
        name: file.name,
        bytes: file.bytes,
      }),
    ...(config.rawPublicUrl ? { publicOrigin: config.rawPublicUrl } : {}),
  });

  const desktopBrowserBridge = createDesktopBrowserBridge({
    deviceStore,
    hub: deviceHub,
    getHarnessFlags: () => modelStack.harnessSettingsService.currentFlags(),
  });
  deviceHub.setScopeResolver((record) =>
    desktopBrowserBridge.peekDeviceScopes(record.ownerUserId, record.id),
  );

  const mediaPool = createMediaPoolService(database, {
    encryptionKey: config.keyEncryptionKey,
    agents: agentProfileStore,
    botAvatars,
    shrinkAvatarBytes: (bytes) => shrinkAvatarImageToJpeg(bytes),
    storeFile: (owner, agentId, file) =>
      chatFiles.store(owner, agentId, {
        kind: file.kind,
        name: file.name,
        mimeType: file.mimeType,
        bytes: file.bytes,
        prompt: file.prompt ?? null,
        model: file.model ?? null,
      }),
    getFileView: async (owner, fileId) => {
      const found = await chatFiles.row(owner, fileId, false);
      return found ? fileView(found) : null;
    },
    loadFile: async (owner, agentId, source, opts) => {
      const ref = source?.trim() ?? "";
      const id = ref
        .replace(/^.*\/api\/chat-files\//, "")
        .replace(/[?#].*$/, "");
      if (/^[0-9a-f-]{36}$/i.test(id)) {
        const found = await chatFiles.row(owner, id, true);
        if (!found?.bytes) return null;
        return {
          id: found.id,
          name: found.name,
          mimeType: found.mime_type,
          bytes: Buffer.from(found.bytes),
        };
      }
      if (!ref) {
        const recent = await chatFiles.list(owner, agentId, {
          imagesOnly: opts?.kind === "image",
          limit: 20,
        });
        const hit =
          opts?.kind === "video"
            ? recent.find((item) =>
                item.mimeType.toLowerCase().startsWith("video/"),
              )
            : recent[0];
        if (!hit) return null;
        const found = await chatFiles.row(owner, hit.id, true);
        if (!found?.bytes) return null;
        return {
          id: found.id,
          name: found.name,
          mimeType: found.mime_type,
          bytes: Buffer.from(found.bytes),
        };
      }
      if (!hasConfiguredComputer() || !computerGateway.downloadFile)
        return null;
      const wsFile = await computerGateway
        .downloadFile(
          agentId,
          {
            id: owner,
            userId: owner,
            initiator: opts?.initiator ?? PERSON_INITIATOR,
          },
          { path: ref },
        )
        .catch(() => null);
      const MAX_WORKSPACE_MEDIA_BYTES = 20 * 1024 * 1024;
      if (!wsFile || wsFile.bytes > MAX_WORKSPACE_MEDIA_BYTES) {
        if (wsFile) await wsFile.body.cancel().catch(() => {});
        return null;
      }
      const reader = wsFile.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_WORKSPACE_MEDIA_BYTES) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const wsBytes = Buffer.concat(chunks, totalBytes);
      const lower = wsFile.name.toLowerCase();
      const mimeType = lower.endsWith(".mp4")
        ? "video/mp4"
        : lower.endsWith(".webm")
          ? "video/webm"
          : lower.endsWith(".mov")
            ? "video/quicktime"
            : "application/octet-stream";
      return {
        id: null,
        name: wsFile.name,
        mimeType,
        bytes: wsBytes,
      };
    },
    fallbackGenerateImage: async (actorId, agentId, prompt) => {
      const chosen = await chatFiles.media.imageFor(actorId).catch(() => null);
      if (!chosen) return null;
      const file = await chatFiles.makeImage(actorId, agentId, {
        prompt,
        aspect: "1:1",
      });
      const saved = await chatFiles.row(actorId, file.id, true);
      if (!saved?.bytes) return null;
      return { bytes: Buffer.from(saved.bytes), model: chosen.config.model };
    },
    fallbackVisionModel: async (owner, agentId) => {
      const vision = await chatFiles.media
        .visionFor(owner, agentId)
        .catch(() => null);
      return vision?.kind === "model" ? vision.config : null;
    },
    transcribeVideoAudio: async (bytes, mimeType, name) => {
      try {
        const res = await speechService.transcribeAudio({
          data: bytes,
          mimeType,
          fileName: name,
        });
        return res.text || null;
      } catch {
        return null;
      }
    },
  });

  setChannelUploadMirror(
    createChannelUploadMirror({
      botsInChannel: (channelId) => listChannelAgentIds(database, channelId),
      upload: (owner, agentId, file) => chatFiles.upload(owner, agentId, file),
    }),
  );

  const skillVersions = createSkillVersionStore(database);
  const skillBaseline = createSkillBaselineStore(database);
  await runWithConcurrency(
    [
      () => memoryNotes.ensure(),
      () => botAvatars.ensure(),
      () => browserBookmarks.ensure(),
      () => vault.ensure(),
      () => github.ensure(),
      () => personalSources.ensure(),
      () => pages.ensure(),
      () => chatFiles.ensure().then(() => botLibrary.ensure()),
      () => webSearchSettings.ensure(),
      () => speechSettings.ensure(),
      () => modelStack.routingLogStorage.ensure(),
      () => modelStack.scenarioRouteLogStorage.ensure(),
      () => modelStack.usageBreakdownService.ensure(),
      () => modelStack.harnessSettingsService.ensure(),
      () => modelStack.promptWorkbenchStore.ensure(),
      () => mediaPool.ensure(),
      () => skillVersions.ensure(),
      () => skillBaseline.ensure(),
    ],
    6,
  );

  const chisaSkills = createChisaSkills({
    store: pluginStore,
    actorFor: async (userId) => {
      const actor = await actorFor(userId);
      return { id: actor.id, isAdmin: actor.role === "admin" };
    },
    versionStore: skillVersions,
  });

  return {
    deviceStore,
    deviceHub,
    browserCompanion,
    pcReleaseWatcher,
    deviceToolsFor,
    desktopBrowserBridge,
    memoryNotes,
    botAvatars,
    browserBookmarks,
    vault,
    github,
    personalSources,
    personalNotifications,
    deliveryNotifications,
    personalNotificationSweep,
    alertChannels,
    pages,
    chatFiles,
    chunkedUploads,
    botLibrary,
    webSearchSettings,
    webhookPanelStore,
    speechSettings,
    speechService,
    mediaPool,
    skillVersions,
    skillBaseline,
    chisaSkills,
  };
}
