import type { createExecutionNodeStore } from "../admin/execution-node-store";
import type { createBotAvatars } from "../bot-avatars/service";
import type { createBotThreads } from "../bot-threads";
import type { createChunkedUploadService } from "../chat-files/chunked-upload";
import type { createBotLibraryService } from "../chat-files/library-service";
import type { createMediaPoolService } from "../chat-files/media-pool-service";
import type { createChatFiles } from "../chat-files/service";
import type { createChatShots } from "../chat-shots";
import type { createDesktopBrowserBridge } from "../computer/desktop-browser-bridge";
import type { createConfirmations } from "../confirmations/service";
import type { createConversationInteractions } from "../conversations/interactions";
import type { createCredentialStore } from "../credentials";
import type { createPersonalNotifications } from "../delivery/personal-notifications";
import type { createQuickIntents } from "../delivery/quick-intents";
import type { createFleetAudit } from "../fleet-audit/service";
import type { createGithub } from "../github/service";
import type { createLinkPreviews } from "../link-preview/service";
import type { createLivePanelService } from "../live-panels/service";
import type { createMemoryNotes } from "../memory-notes/service";
import type { createPages } from "../pages/service";
import type { createNormalPanelTaskService } from "../panels/normal-task-service";
import type { createSchedules } from "../schedules/service";
import type { createChisaSkills } from "../skills-chisa/tools";
import type { createTaskCenterRuntime } from "../task-center/runtime";
import type { createTurnRunner } from "../turns/run-turn";
import type { createVault } from "../vault/service";

export type FullCredentialStore = ReturnType<typeof createCredentialStore>;
export type ExecutionNodeStoreService = ReturnType<
  typeof createExecutionNodeStore
>;
export type BotAvatarsService = ReturnType<typeof createBotAvatars>;
export type BotThreadsService = Awaited<ReturnType<typeof createBotThreads>>;
export type ChunkedUploadService = ReturnType<
  typeof createChunkedUploadService
>;
export type BotLibraryService = ReturnType<typeof createBotLibraryService>;
export type MediaPoolService = ReturnType<typeof createMediaPoolService>;
export type ChatFilesService = ReturnType<typeof createChatFiles>;
export type ChatShotsService = Awaited<ReturnType<typeof createChatShots>>;
export type DesktopBrowserBridgeService = ReturnType<
  typeof createDesktopBrowserBridge
>;
export type ConfirmationsService = ReturnType<typeof createConfirmations>;
export type ConversationInteractionsService = ReturnType<
  typeof createConversationInteractions
>;
export type PersonalNotificationsService = ReturnType<
  typeof createPersonalNotifications
>;
export type QuickIntentsService = ReturnType<typeof createQuickIntents>;
export type FleetAuditService = ReturnType<typeof createFleetAudit>;
export type GithubService = ReturnType<typeof createGithub>;
export type LinkPreviewsService = Awaited<
  ReturnType<typeof createLinkPreviews>
>;
export type LivePanelService = ReturnType<typeof createLivePanelService>;
export type MemoryNotesService = ReturnType<typeof createMemoryNotes>;
export type PagesService = ReturnType<typeof createPages>;
export type NormalPanelTaskService = ReturnType<
  typeof createNormalPanelTaskService
>;
export type SchedulesService = ReturnType<typeof createSchedules>;
export type ChisaSkillsService = ReturnType<typeof createChisaSkills>;
export type TaskCenterRuntimeService = ReturnType<
  typeof createTaskCenterRuntime
>;
export type TurnRunnerFn = ReturnType<typeof createTurnRunner>;
export type VaultService = ReturnType<typeof createVault>;
