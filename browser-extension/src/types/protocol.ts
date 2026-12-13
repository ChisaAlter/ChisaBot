/**
 * ChisaBot 浏览器伴侣扩展内部通信协议与领域类型。
 * 共享权限档位、状态机、风控模型、快照结构与设备平台常量统一复用 shared/browser-companion.ts 与 shared/devices.ts。
 */

import type {
  BrowserCompanionState,
  BrowserCompanionYieldReason,
  BrowserPermissionTier,
  BrowserSnapshotElement,
  BrowserSnapshotResult,
  CompanionMaterialMode,
  CompanionStateReport,
  CompanionThemeId,
} from "../../../shared/browser-companion";

export {
  BROWSER_COMPANION_OPERATIONS,
  BROWSER_PERMISSION_INFO,
  BROWSER_PERMISSION_TIERS,
  type BrowserActionRiskAssessment,
  type BrowserActionRiskInput,
  type BrowserCompanionEvent,
  type BrowserCompanionOperation,
  type BrowserCompanionSession,
  type BrowserCompanionState,
  type BrowserCompanionYieldReason,
  type BrowserLiveCardPayload,
  type BrowserPermissionTier,
  type BrowserSnapshotElement,
  type BrowserSnapshotResult,
  type CompanionExtensionConfig,
  type CompanionMaterialMode,
  type CompanionServerCommand,
  type CompanionStateReport,
  type CompanionThemeId,
  MAX_COMPANION_ATTACHED_TABS,
  MAX_COMPANION_CONTROLLED_TABS,
} from "../../../shared/browser-companion";

export {
  BROWSER_EXTENSION_PLATFORM,
  isBrowserExtensionPlatform,
} from "../../../shared/devices";

export type ThemeId = CompanionThemeId;
export type MaterialId = CompanionMaterialMode;
export type ColorMode = "light" | "dark" | "system";

export interface AppearancePrefs {
  theme: ThemeId;
  material: MaterialId;
  colorMode: ColorMode;
}

export interface CompanionAuthRecord {
  serverUrl: string;
  deviceToken: string;
  deviceId: string;
  deviceName: string;
  userId?: string;
  userName?: string;
  userEmail?: string;
  enrolledAt: string;
}

export interface CompanionLocalSettings {
  tier: BrowserPermissionTier;
  blockedDomains: string[];
  allowRemoteDispatch: boolean;
  appearance: AppearancePrefs;
  selectedBotId: string | null;
  attachedByDefault: boolean;
  selectionToolbarEnabled: boolean;
  selectionToolbarDisabledDomains: string[];
}

export interface ComposerAttachmentInput {
  name: string;
  mimeType: string;
  /** Raw base64 payload (no data: prefix). */
  data: string;
  sizeBytes?: number;
}

export interface ComposerAttachment extends ComposerAttachmentInput {
  id: string;
  sizeBytes: number;
  /** Preview data URL for images. */
  previewUrl?: string;
  /** Whether the attachment is an image or a text document. */
  kind: "image" | "text";
  /** True when a full-page capture was clamped to stay within safe limits. */
  truncated?: boolean;
}

export type QuickActionKind =
  | "summarize_selection"
  | "explain_selection"
  | "translate_selection"
  | "ask_selection"
  | "summarize_page"
  | "capture_screenshot";

export interface PendingQuickAction {
  id: string;
  kind: QuickActionKind;
  prompt: string;
  autoSend: boolean;
  selectionText?: string;
  tabUrl?: string;
  tabTitle?: string;
  attachments?: ComposerAttachment[];
  error?: string;
  createdAt: number;
}

export interface TabContextSummary {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  favIconUrl?: string;
  inBotGroup: boolean;
}

export interface OpenTabOption extends TabContextSummary {
  active: boolean;
  selectable: boolean;
  disabledReason?: string;
}

export interface BrowserLiveStep {
  id: string;
  toolName: string;
  label: string;
  detail?: string;
  status: "running" | "done" | "error" | "awaiting_approval";
  url?: string;
  tabId?: number;
  at: number;
}

export interface BrowserLiveCardState {
  runKey: string;
  source: "extension" | "cloud";
  botId: string;
  botName: string;
  botAvatarUrl?: string | null;
  phaseBadge: string;
  stepLabel: string;
  tabTitle: string;
  tabUrl: string;
  tabId?: number;
  shotDataUrl?: string;
  shotUrl?: string;
  running: boolean;
  steps: BrowserLiveStep[];
}

export interface PendingApprovalItem {
  id: string;
  operation: string;
  summary: string;
  botName: string | null;
  expiresAt: string;
  remainingMs?: number;
  locked?: boolean;
  category?: string;
  source: "ws" | "companion";
}

export interface BotSummary {
  id: string;
  name: string;
  description?: string | null;
  avatarUrl?: string | null;
  isDefault?: boolean;
}

export interface ThreadSummary {
  id: string;
  botId: string;
  title: string;
  updatedAt?: string;
}

export interface ChatMessageItem {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  streaming?: boolean;
  liveCard?: BrowserLiveCardState;
  attachments?: ComposerAttachment[];
  error?: string;
  retryText?: string;
  retryAttachments?: ComposerAttachment[];
}

export interface CompanionRuntimeState {
  auth: CompanionAuthRecord | null;
  wsState: "offline" | "connecting" | "online" | "revoked";
  wsError: string | null;
  sessionState: BrowserCompanionState;
  attached: boolean;
  activeTab: TabContextSummary | null;
  attachedTabIds?: number[];
  attachedTabs?: TabContextSummary[];
  controlledTabIds: number[];
  tabGroupId: number | null;
  tabGroupBotName: string | null;
  activeBotId: string | null;
  activeBotName: string | null;
  activeBotAvatarUrl: string | null;
  currentStepLabel: string | null;
  currentPhaseBadge: string | null;
  latestScreenshotDataUrl: string | null;
  latestScreenshotTabId: number | null;
  latestScreenshotUrl: string | null;
  latestScreenshotTitle: string | null;
  yieldReason: string | null;
  yieldReasonCode: BrowserCompanionYieldReason | null;
  pendingApprovals: PendingApprovalItem[];
  settings: CompanionLocalSettings;
}

export interface DetectedChisaBotTab {
  tabId: number;
  origin: string;
  title: string;
  authenticated: boolean;
  userName?: string;
}

/** Background -> Content Script HUD 消息 */
export type HudInboundMessage =
  | {
      type: "HUD_UPDATE";
      payload: {
        state: BrowserCompanionState;
        botName: string;
        botAvatarUrl?: string | null;
        stepLabel: string;
        yieldReason?: string | null;
      };
    }
  | { type: "HUD_REMOVE" }
  | { type: "HUD_SYNTHETIC_WINDOW"; durationMs: number }
  | { type: "HUD_HIDE_FOR_CAPTURE" }
  | { type: "HUD_RESTORE_AFTER_CAPTURE" };

/** Content Script HUD -> Background 消息 */
export type HudOutboundMessage =
  | {
      type: "HUD_HUMAN_INTERVENTION";
      kind: "mousedown" | "keydown" | "wheel";
    }
  | { type: "HUD_USER_RESUME" }
  | { type: "HUD_USER_ABORT" };

/** Content Script Selection Toolbar -> Background 消息 */
export type SelectionToolbarOutboundMessage =
  | {
      type: "SELECTION_TOOLBAR_ACTION";
      action:
        | "summarize_selection"
        | "explain_selection"
        | "translate_selection"
        | "ask_selection";
      selectionText: string;
      pageUrl: string;
      pageTitle: string;
    }
  | {
      type: "SELECTION_TOOLBAR_DISABLE";
      scope: "domain" | "global";
      domain?: string;
    };

/** Side Panel -> Background RPC 消息 */
export type PanelRequestMessage =
  | { type: "PANEL_GET_STATE" }
  | { type: "PANEL_DETECT_TABS" }
  | { type: "PANEL_CLAIM_TAB"; tabId: number; origin: string }
  | {
      type: "PANEL_LOGIN_PASSWORD";
      serverUrl: string;
      username: string;
      password: string;
      remember?: boolean;
    }
  | {
      type: "PANEL_LOGIN_PAIRING";
      serverUrl: string;
      code: string;
    }
  | { type: "PANEL_LOGOUT" }
  | { type: "PANEL_RECONNECT" }
  | { type: "PANEL_SET_ATTACHED"; attached: boolean }
  | { type: "PANEL_LIST_OPEN_TABS" }
  | { type: "PANEL_SET_ATTACHED_TABS"; tabIds: number[] }
  | { type: "PANEL_FOCUS_TAB"; tabId: number }
  | { type: "PANEL_RESUME_CONTROL" }
  | { type: "PANEL_ABORT_CONTROL" }
  | {
      type: "PANEL_UPDATE_SETTINGS";
      patch: Partial<CompanionLocalSettings>;
    }
  | {
      type: "PANEL_SELECT_BOT";
      botId: string;
      botName: string;
      botAvatarUrl?: string | null;
    }
  | {
      type: "PANEL_DECIDE_APPROVAL";
      id: string;
      decision: "approve" | "deny";
    }
  | { type: "PANEL_BOOTSTRAP" }
  | {
      type: "PANEL_OPEN_THREAD";
      botId: string;
      channelId?: string;
      fresh?: boolean;
      refreshOnly?: boolean;
    }
  | {
      type: "PANEL_SEND_MESSAGE";
      botId: string;
      channelId?: string;
      streamId?: string;
      text: string;
      attachments?: ComposerAttachmentInput[];
      attachedTabs?: TabContextSummary[];
    }
  | { type: "PANEL_STOP_RUN"; botId: string; channelId?: string; streamId?: string; runId?: string }
  | { type: "PANEL_OPEN_VOICE"; botId?: string }
  | {
      type: "PANEL_CAPTURE_SCREENSHOT";
      mode: "viewport" | "full_page";
    }
  | {
      type: "PANEL_ACK_PENDING_ACTION";
      actionId: string;
    };

/** Background -> Side Panel 广播事件 */
export type PanelPushMessage =
  | { type: "STATE_SNAPSHOT"; state: CompanionRuntimeState }
  | {
      type: "CHAT_STREAM_EVENT";
      channelId: string;
      streamId?: string;
      runId?: string;
      event: Record<string, unknown>;
    }
  | {
      type: "LIVE_CARD_UPDATE";
      channelId?: string;
      streamId?: string;
      card: BrowserLiveCardState;
    }
  | {
      type: "PENDING_ACTION";
      action: PendingQuickAction;
    };

export type {
  BrowserSnapshotElement as CompanionSnapshotElement,
  BrowserSnapshotResult as CompanionSnapshotResult,
  CompanionStateReport as CompanionWsStateReport,
};
