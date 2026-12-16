import {
  buildSelectionActionPrompt,
  isHttpPageUrl,
} from "../content/selection-toolbar-logic";
import type {
  ChromeApi,
  ChromeContextMenuOnClickData,
  ChromeMessageSender,
  ChromePort,
  ChromeTab,
  ChromeWebNavigationCommittedDetails,
} from "../types/chrome";
import {
  type BrowserCompanionOperation,
  type BrowserLiveCardState,
  type CompanionAuthRecord,
  type CompanionLocalSettings,
  type CompanionStateReport,
  type ComposerAttachment,
  type HudInboundMessage,
  type HudOutboundMessage,
  MAX_COMPANION_ATTACHED_TABS,
  type OpenTabOption,
  type PanelPushMessage,
  type PanelRequestMessage,
  type PendingApprovalItem,
  type PendingQuickAction,
  type SelectionToolbarOutboundMessage,
  type TabContextSummary,
} from "../types/protocol";
import { createExtensionAuth } from "./auth";
import {
  checkExplicitTabScope,
  evaluateLocalCallRisk,
  planSafeNavigationTarget,
} from "./call-guard";
import { BlockedOriginError, createCdpDriver } from "./cdp-driver";
import { createCompanionApi } from "./companion-api";
import {
  type BrowserCompanionEvent,
  type BrowserCompanionSession,
  canCompanionBotAct,
  createInitialBrowserCompanionSession,
  getBlockedUrlReason,
  reduceBrowserCompanionSession,
} from "./security-bridge";
import {
  createCompanionStorage,
  defaultSettings,
  normalizeSettings,
  SETTINGS_KEY,
} from "./storage";
import { createTabGroupManager } from "./tab-group-manager";
import {
  createCompanionWsClient,
  type WebSocketFactory,
  type WsCallPayload,
  type WsConnectionState,
} from "./ws-client";

/**
 * ChisaBot 浏览器伴侣 MV3 Service Worker 主入口。
 *
 * MV3 生命周期红线：
 * - 所有 Chrome 事件监听器（action.onClicked / tabs.* / webNavigation.* / debugger.onDetach /
 *   runtime.onConnect / runtime.onMessage）必须在顶层同步注册，严禁位于任何 `await` 之后；
 * - 异步状态恢复（storage.loadAuth / loadSettings / setPanelBehavior）放入 `readyPromise`，
 *   所有回调在消费持久化状态前统一 `await readyPromise`，确保冷启动与休眠唤醒零丢事件。
 */

const HUD_SCRIPT_PATH = "content/hud.js";
const WS_RECONNECT_ALARM = "chisabot-ws-reconnect";
const PENDING_ACTION_TTL_MS = 60_000;
const MAX_PENDING_QUICK_ACTIONS = 10;

export function normalizeSnapshotId(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export const CONTEXT_MENU_IDS = {
  ROOT: "chisabot-root",
  SEL_SUMMARIZE: "chisabot-sel-summarize",
  SEL_EXPLAIN: "chisabot-sel-explain",
  SEL_TRANSLATE: "chisabot-sel-translate",
  SEL_ASK: "chisabot-sel-ask",
  SEPARATOR: "chisabot-sep-page",
  PAGE_SUMMARIZE: "chisabot-page-summarize",
  PAGE_SCREENSHOT: "chisabot-page-screenshot",
  PAGE_OPEN: "chisabot-page-open",
} as const;

export function registerContextMenus(api: ChromeApi): void {
  const menus = api.contextMenus;
  if (!menus) return;
  const createAll = () => {
    const items: Array<Parameters<typeof menus.create>[0]> = [
      {
        id: CONTEXT_MENU_IDS.ROOT,
        title: "ChisaBot",
        contexts: ["page", "selection"],
      },
      {
        id: CONTEXT_MENU_IDS.SEL_SUMMARIZE,
        parentId: CONTEXT_MENU_IDS.ROOT,
        title: "总结选中内容",
        contexts: ["selection"],
      },
      {
        id: CONTEXT_MENU_IDS.SEL_EXPLAIN,
        parentId: CONTEXT_MENU_IDS.ROOT,
        title: "解释选中内容",
        contexts: ["selection"],
      },
      {
        id: CONTEXT_MENU_IDS.SEL_TRANSLATE,
        parentId: CONTEXT_MENU_IDS.ROOT,
        title: "翻译选中内容",
        contexts: ["selection"],
      },
      {
        id: CONTEXT_MENU_IDS.SEL_ASK,
        parentId: CONTEXT_MENU_IDS.ROOT,
        title: "向 ChisaBot 追问",
        contexts: ["selection"],
      },
      {
        id: CONTEXT_MENU_IDS.PAGE_SUMMARIZE,
        parentId: CONTEXT_MENU_IDS.ROOT,
        title: "总结当前页面",
        contexts: ["page"],
      },
      {
        id: CONTEXT_MENU_IDS.PAGE_SCREENSHOT,
        parentId: CONTEXT_MENU_IDS.ROOT,
        title: "截取当前页面截图",
        contexts: ["page"],
      },
      {
        id: CONTEXT_MENU_IDS.PAGE_OPEN,
        parentId: CONTEXT_MENU_IDS.ROOT,
        title: "打开 ChisaBot 侧边栏",
        contexts: ["page"],
      },
    ];
    for (const item of items) {
      try {
        menus.create(item, () => {
          // 读取 lastError 防止重复创建时抛出未捕获警告
          void api.runtime.lastError;
        });
      } catch {
        // 忽略不支持的上下文项
      }
    }
  };
  try {
    menus.removeAll(createAll);
  } catch {
    createAll();
  }
}

const MUTATING_OPERATIONS = new Set<string>([
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_key",
]);

function humanReadableStep(
  operation: string,
  args: Record<string, unknown>,
): string {
  if (typeof args.stepLabel === "string" && args.stepLabel.trim()) {
    return args.stepLabel.trim();
  }
  switch (operation) {
    case "browser_tabs":
      return "查看当前浏览器标签页";
    case "browser_snapshot":
      return "分析页面交互控件结构";
    case "browser_read":
      return "读取当前页面正文内容";
    case "browser_navigate":
      return typeof args.url === "string"
        ? `打开网页 ${args.url}`
        : "正在跳转页面";
    case "browser_click":
      return "点击页面控件";
    case "browser_hover":
      return "悬停查看图表或元素详情";
    case "browser_type":
      return "填写表单内容";
    case "browser_key":
      return typeof args.key === "string"
        ? `按下按键 ${args.key}`
        : "发送按键操作";
    case "browser_scroll":
      return typeof args.deltaY === "number" && args.deltaY < 0
        ? "向上滚动浏览页面"
        : "向下滚动查看更多内容";
    case "browser_screenshot":
      return "捕获当前页面画面";
    default:
      return "正在协作浏览页面";
  }
}

export interface BackgroundRuntimeDeps {
  chromeApi?: ChromeApi;
  fetchImpl?: typeof fetch;
  createWebSocket?: WebSocketFactory;
}

export function initializeBackgroundRuntime(deps: BackgroundRuntimeDeps = {}) {
  const api = deps.chromeApi ?? chrome;
  const storage = createCompanionStorage(api.storage.local);
  const authService = createExtensionAuth({
    chromeApi: api,
    fetchImpl: deps.fetchImpl,
  });
  const companionApi = createCompanionApi({ fetchImpl: deps.fetchImpl });

  let auth: CompanionAuthRecord | null = null;
  let settings: CompanionLocalSettings = defaultSettings();
  let hasLocalAppearance = false;
  let session: BrowserCompanionSession = createInitialBrowserCompanionSession({
    sessionId: `ext-${Date.now()}`,
    deviceId: null,
    botId: null,
    botName: "ChisaBot",
    attached: settings.attachedByDefault,
    allowRemoteDispatch: settings.allowRemoteDispatch,
    updatedAt: Date.now(),
  });

  let wsState: WsConnectionState = "offline";
  let wsError: string | null = null;
  let activeBotAvatarUrl: string | null = null;
  let currentPhaseBadge: string | null = null;
  let latestScreenshotDataUrl: string | null = null;
  let latestScreenshotTabId: number | null = null;
  let latestScreenshotUrl: string | null = null;
  let latestScreenshotTitle: string | null = null;
  let yieldNotice: string | null = null;
  let pendingApprovals: PendingApprovalItem[] = [];
  type ChatStream = {
    threadId: string;
    botId: string;
    streamId: string;
    runId?: string;
    controller: AbortController;
  };
  // A view selection is local to a side panel. It never rebinds a running stream or the HUD.
  const chats = new Map<string, ChatStream>();
  let controllingChat: ChatStream | null = null;
  function cardOwner() {
    return controllingChat
      ? { channelId: controllingChat.threadId, streamId: controllingChat.streamId }
      : {};
  }

  function remoteTarget(chat: ChatStream) {
    return { threadId: chat.threadId,
      ...(chat.runId ? { runId: chat.runId } : { commandId: chat.streamId }),
    };
  }
  function forgetChats() {
    for (const chat of chats.values()) chat.controller.abort();
    chats.clear();
    controllingChat = null;
    liveCard = null;
  }
  async function activateAccount(next: CompanionAuthRecord) {
    if (auth && (auth.deviceId !== next.deviceId || auth.serverUrl !== next.serverUrl)) {
      pendingApprovals = [];
      pendingQuickActions = [];
    }
    forgetChats();
    auth = next;
    await storage.saveAuth(next);
    dispatchSession({
      type: "attach",
      deviceId: next.deviceId,
      allowRemoteDispatch: settings.allowRemoteDispatch,
    });
    wsClient.start();
    pushStateSnapshot();
    return { ok: true, auth: next };
  }
  let liveCard: BrowserLiveCardState | null = null;

  const panelPorts = new Set<ChromePort>();
  const hudInjectedTabs = new Set<number>();
  const yieldWaiters = new Set<{
    resolve: (resumed: boolean) => void;
  }>();

  function getExtensionVersion(): string {
    try {
      return api.runtime.getManifest().version || "0.1.0";
    } catch {
      return "0.1.0";
    }
  }

  function buildRuntimeState() {
    const tabSnap = tabGroups.snapshot();
    return {
      auth,
      wsState,
      wsError,
      sessionState: session.state,
      attached: tabSnap.attached && session.attached,
      activeTab: tabSnap.activeTab,
      attachedTabIds: tabSnap.attachedTabIds,
      attachedTabs: tabSnap.attachedTabs,
      controlledTabIds: tabSnap.controlledTabIds,
      tabGroupId: tabSnap.tabGroupId,
      tabGroupBotName: tabSnap.tabGroupBotName,
      activeBotId: session.botId,
      activeBotName: session.botName,
      activeBotAvatarUrl,
      currentStepLabel: session.currentStepLabel,
      currentPhaseBadge,
      latestScreenshotDataUrl,
      latestScreenshotTabId,
      latestScreenshotUrl,
      latestScreenshotTitle,
      yieldReason: yieldNotice,
      yieldReasonCode: session.yieldReason,
      pendingApprovals: [...pendingApprovals],
      settings,
    };
  }

  function buildCompanionStateReport(): CompanionStateReport {
    const tabSnap = tabGroups.snapshot();
    return {
      sessionId: session.sessionId,
      state: session.state,
      tier: settings.tier,
      blockedDomains: settings.blockedDomains,
      allowRemoteDispatch: settings.allowRemoteDispatch,
      attached: tabSnap.attached && session.attached,
      attachedTabId: tabSnap.activeTab?.tabId ?? session.activeTabId,
      activeTabId: tabSnap.activeTab?.tabId ?? session.activeTabId,
      activeTabTitle: tabSnap.activeTab?.title ?? null,
      activeTabUrl: tabSnap.activeTab?.url ?? null,
      tabGroupId: tabSnap.tabGroupId ?? session.tabGroupId,
      tabCount: tabSnap.controlledTabIds.length,
      botId: session.botId,
      botName: session.botName,
      currentStepLabel: session.currentStepLabel,
      yieldReason: session.yieldReason,
      updatedAt: new Date(session.updatedAt || Date.now()).toISOString(),
    };
  }

  function broadcastToPanels(message: PanelPushMessage) {
    for (const port of panelPorts) {
      try {
        port.postMessage(message);
      } catch {
        panelPorts.delete(port);
      }
    }
  }

  function pushStateSnapshot() {
    broadcastToPanels({
      type: "STATE_SNAPSHOT",
      state: buildRuntimeState(),
    });
    wsClient.sendCompanionState(buildCompanionStateReport());
  }

  function dispatchSession(event: BrowserCompanionEvent) {
    const prev = session;
    session = reduceBrowserCompanionSession(session, {
      ...event,
      timestamp: event.timestamp ?? Date.now(),
    });
    if (session.state !== "yielded_to_human") {
      yieldNotice = null;
    }
    if (
      session.state !== prev.state ||
      session.currentStepLabel !== prev.currentStepLabel ||
      session.attached !== prev.attached ||
      session.tabCount !== prev.tabCount
    ) {
      pushStateSnapshot();
    }
  }

  function wakeYieldWaiters(resumed: boolean) {
    const waiters = [...yieldWaiters];
    yieldWaiters.clear();
    for (const w of waiters) {
      w.resolve(resumed);
    }
  }

  function waitForHumanResume(signal: AbortSignal): Promise<boolean> {
    if (session.state !== "yielded_to_human") return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const waiter = { resolve };
      yieldWaiters.add(waiter);
      const onAbort = () => {
        yieldWaiters.delete(waiter);
        resolve(false);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function ensureHudInjected(tabId: number): Promise<boolean> {
    try {
      const tab = await api.tabs.get(tabId);
      const url = tab.url ?? tab.pendingUrl ?? "";
      if (!/^https?:\/\//i.test(url)) return false;
      if (getBlockedUrlReason(url, settings.blockedDomains)) return false;

      if (!hudInjectedTabs.has(tabId)) {
        await api.scripting.executeScript({
          target: { tabId },
          files: [HUD_SCRIPT_PATH],
        });
        hudInjectedTabs.add(tabId);
      }
      return true;
    } catch {
      hudInjectedTabs.delete(tabId);
      return false;
    }
  }

  async function sendHudMessage(
    tabId: number,
    message: HudInboundMessage,
  ): Promise<void> {
    if (message.type !== "HUD_REMOVE") {
      const ready = await ensureHudInjected(tabId);
      if (!ready) return;
    }
    try {
      await api.tabs.sendMessage(tabId, message);
    } catch {
      hudInjectedTabs.delete(tabId);
      if (message.type !== "HUD_REMOVE") {
        const retried = await ensureHudInjected(tabId);
        if (retried) {
          await api.tabs.sendMessage(tabId, message).catch(() => {});
        }
      }
    }
  }

  async function syncHudOnTabs(stepText?: string) {
    const targets = new Set<number>(tabGroups.snapshot().controlledTabIds);
    for (const tabId of targets) {
      if (session.hudVisible) {
        await sendHudMessage(tabId, {
          type: "HUD_UPDATE",
          payload: {
            state: session.state,
            botName: session.botName || "ChisaBot",
            botAvatarUrl: activeBotAvatarUrl,
            stepLabel: stepText ?? session.currentStepLabel ?? "正在浏览页面…",
            yieldReason: yieldNotice,
          },
        });
      } else {
        await sendHudMessage(tabId, { type: "HUD_REMOVE" });
      }
    }
  }

  async function detachAllAndClearHud(
    options: { stopRemoteRun?: boolean; event?: BrowserCompanionEvent } = {},
  ) {
    const target = controllingChat;
    const owner = auth;
    wakeYieldWaiters(false);
    const controlled = tabGroups.snapshot().controlledTabIds;
    await Promise.all(
      controlled.map((tabId) => sendHudMessage(tabId, { type: "HUD_REMOVE" })),
    );
    await cdp.detachAll();
    tabGroups.clearSessionGroupState();
    dispatchSession(
      options.event ?? { type: "detach", reason: "user_close_hud" },
    );

    if (options.stopRemoteRun && owner) {
      await companionApi.stopRun(owner, {
        ...(target ? remoteTarget(target) : {}),
        detach: true,
      }).catch(() => {});
    }
  }

  async function evictBlockedTab(tabId: number): Promise<void> {
    hudInjectedTabs.delete(tabId);
    await sendHudMessage(tabId, { type: "HUD_REMOVE" }).catch(() => {});
    await cdp.detach(tabId).catch(() => {});
    tabGroups.removeControlledTab(tabId);
  }

  async function assertTabUrlNotBlocked(
    tabId: number,
    observedUrl?: string | null,
  ): Promise<void> {
    const urlsToCheck: string[] = [];
    if (observedUrl) urlsToCheck.push(observedUrl);
    try {
      const tab = await api.tabs.get(tabId);
      const tabUrl = tab.url ?? tab.pendingUrl ?? "";
      if (tabUrl && tabUrl !== observedUrl) urlsToCheck.push(tabUrl);
    } catch {
      // 忽略标签读取异常，继续校验已观测地址
    }
    for (const candidate of urlsToCheck) {
      const blocked = getBlockedUrlReason(candidate, settings.blockedDomains);
      if (blocked) {
        await evictBlockedTab(tabId);
        throw new Error(blocked);
      }
    }
  }

  // ---- 同步注册所有标签组与 CDP 监听器（零 await 前置） ----

  const tabGroups = createTabGroupManager({
    chromeApi: api,
    initialAttached: settings.attachedByDefault,
    canAdoptTab: (tab, candidateUrl) => {
      const urls = [tab.url, tab.pendingUrl, candidateUrl].filter(
        (u): u is string => typeof u === "string" && u.length > 0,
      );
      for (const url of urls) {
        if (url === "about:blank") continue;
        if (getBlockedUrlReason(url, settings.blockedDomains)) {
          return false;
        }
      }
      return true;
    },
    onChange: () => {
      pushStateSnapshot();
    },
    onControlledTabRemoved: (tabId) => {
      hudInjectedTabs.delete(tabId);
      void cdp.detach(tabId);
    },
  });

  const cdp = createCdpDriver({
    chromeApi: api,
    checkUrlAllowed: (url) =>
      getBlockedUrlReason(url, settings.blockedDomains),
    onBeforeSyntheticInput: async (tabId, durationMs) => {
      await sendHudMessage(tabId, {
        type: "HUD_SYNTHETIC_WINDOW",
        durationMs,
      });
    },
    onBeforeScreenshot: async (tabId) => {
      await sendHudMessage(tabId, { type: "HUD_HIDE_FOR_CAPTURE" });
    },
    onAfterScreenshot: async (tabId) => {
      await sendHudMessage(tabId, { type: "HUD_RESTORE_AFTER_CAPTURE" });
    },
    onExternalDetach: (tabId, reason) => {
      void sendHudMessage(tabId, { type: "HUD_REMOVE" });
      if (cdp.getAttachedTabIds().length === 0) {
        wakeYieldWaiters(false);
        dispatchSession({ type: "detach", reason: "debugger_cancelled" });
      }
      if (reason === "canceled_by_user" && auth) {
        void companionApi.stopRun(auth, {
          ...(controllingChat ? remoteTarget(controllingChat) : {}),
          detach: true,
        }).catch(() => {});
      }
    },
  });

  function extractExplicitTabId(args: Record<string, unknown>): number | null {
    if (typeof args.tabId === "number" && Number.isInteger(args.tabId)) {
      return args.tabId;
    }
    return null;
  }

  function resolveCandidateTabId(args: Record<string, unknown>): number | null {
    const explicit = extractExplicitTabId(args);
    if (explicit !== null) return explicit;
    const snap = tabGroups.snapshot();
    if (snap.controlledTabIds.length > 0) {
      const lastControlled = snap.controlledTabIds.at(-1);
      if (typeof lastControlled === "number") return lastControlled;
    }
    if (snap.attachedTabIds.length > 0) {
      const firstAttached = snap.attachedTabIds[0];
      if (typeof firstAttached === "number") return firstAttached;
    }
    if (snap.attached && snap.activeTab) {
      return snap.activeTab.tabId;
    }
    return null;
  }

  async function listOpenTabsInActiveWindow(): Promise<OpenTabOption[]> {
    let rawTabs: ChromeTab[] = [];
    try {
      rawTabs = await api.tabs.query({ lastFocusedWindow: true });
      if (rawTabs.length === 0) {
        rawTabs = await api.tabs.query({ currentWindow: true });
      }
    } catch {
      rawTabs = [];
    }
    const items: OpenTabOption[] = [];
    for (const tab of rawTabs) {
      if (typeof tab.id !== "number") continue;
      const url = tab.url ?? tab.pendingUrl ?? "";
      const title = tab.title ?? "";
      const blockedReason = getBlockedUrlReason(url, settings.blockedDomains);
      const httpOk = isHttpPageUrl(url);
      const selectable = !blockedReason && httpOk;
      const disabledReason = blockedReason
        ? blockedReason
        : !httpOk
          ? "仅支持附着 HTTP/HTTPS 网页"
          : undefined;
      items.push({
        tabId: tab.id,
        windowId: tab.windowId,
        url,
        title,
        ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {}),
        inBotGroup: tabGroups.isControlledTab(tab.id),
        active: Boolean(tab.active),
        selectable,
        ...(disabledReason ? { disabledReason } : {}),
      });
    }
    return items;
  }

  async function verifyAttachableTabs(
    tabIds: readonly number[],
  ): Promise<TabContextSummary[]> {
    const verified: TabContextSummary[] = [];
    const seen = new Set<number>();
    for (const tabId of tabIds) {
      if (verified.length >= MAX_COMPANION_ATTACHED_TABS) break;
      if (!Number.isInteger(tabId) || tabId < 0 || seen.has(tabId)) continue;
      seen.add(tabId);
      try {
        const tab = await api.tabs.get(tabId);
        if (typeof tab.id !== "number") continue;
        const url = tab.url ?? tab.pendingUrl ?? "";
        if (!isHttpPageUrl(url)) continue;
        if (getBlockedUrlReason(url, settings.blockedDomains)) continue;
        verified.push({
          tabId: tab.id,
          windowId: tab.windowId,
          url,
          title: tab.title ?? "",
          ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {}),
          inBotGroup: tabGroups.isControlledTab(tab.id),
        });
      } catch {
        // 已关闭或不可访问的标签自动跳过
      }
    }
    return verified;
  }

  function updateLiveCardProgress(patch: {
    botName: string;
    operation: string;
    stepLabel: string;
    tabId?: number;
    url?: string;
    title?: string;
    shotDataUrl?: string;
    running: boolean;
    status?: "running" | "done" | "error";
  }) {
    const runKey = liveCard?.runKey || `ext-${Date.now()}`;
    const stepId = `${patch.operation}-${Date.now()}`;
    const prevSteps = liveCard?.steps ?? [];
    const nextSteps =
      patch.status === "running"
        ? [
            ...prevSteps.slice(-14),
            {
              id: stepId,
              toolName: patch.operation,
              label: patch.stepLabel,
              status: "running" as const,
              url: patch.url,
              tabId: patch.tabId,
              at: Date.now(),
            },
          ]
        : prevSteps.map((s, idx) =>
            idx === prevSteps.length - 1
              ? {
                  ...s,
                  status: (patch.status ?? "done") as "done" | "error",
                  url: patch.url ?? s.url,
                  tabId: patch.tabId ?? s.tabId,
                }
              : s,
          );

    liveCard = {
      runKey,
      source: "extension",
      botId: session.botId ?? "default",
      botName: patch.botName,
      botAvatarUrl: activeBotAvatarUrl,
      phaseBadge: currentPhaseBadge || "查看网页",
      stepLabel: patch.stepLabel,
      tabTitle: patch.title ?? liveCard?.tabTitle ?? "",
      tabUrl: patch.url ?? liveCard?.tabUrl ?? "",
      tabId: patch.tabId ?? liveCard?.tabId,
      shotDataUrl: patch.shotDataUrl ?? liveCard?.shotDataUrl,
      running: patch.running,
      steps: nextSteps,
    };

    if (patch.shotDataUrl) {
      latestScreenshotDataUrl = patch.shotDataUrl;
      latestScreenshotTabId = patch.tabId ?? latestScreenshotTabId;
      latestScreenshotUrl = patch.url ?? latestScreenshotUrl;
      latestScreenshotTitle = patch.title ?? latestScreenshotTitle;
    }
    broadcastToPanels({ type: "LIVE_CARD_UPDATE", ...cardOwner(), card: liveCard });
  }

  async function captureSilentPreview(
    tabId: number,
  ): Promise<string | undefined> {
    try {
      const shot = await cdp.screenshot(tabId, 72);
      latestScreenshotDataUrl = shot.dataUrl;
      latestScreenshotTabId = tabId;
      latestScreenshotUrl = shot.url;
      latestScreenshotTitle = shot.title;
      return shot.base64;
    } catch {
      return undefined;
    }
  }

  async function executeBrowserCall(
    call: WsCallPayload,
    signal: AbortSignal,
  ): Promise<unknown> {
    await readyPromise;

    const botName =
      (typeof call.args.botName === "string" && call.args.botName.trim()) ||
      call.botName ||
      session.botName ||
      "ChisaBot";
    const stepLabel = humanReadableStep(call.operation, call.args);

    if (session.killSwitched) {
      throw new Error(
        "设备当前处于紧急停止状态，请在侧边栏重新开启附着后再继续。",
      );
    }

    if (call.operation === "browser_control") {
      const action = String(call.args.action ?? "");
      if (action === "detach") {
        await detachAllAndClearHud({
          stopRemoteRun: false,
          event: { type: "detach", reason: "user_close_hud" },
        });
        return { ok: true, state: session.state };
      }
      if (action === "resume") {
        dispatchSession({ type: "resume", stepLabel });
        wakeYieldWaiters(true);
        await syncHudOnTabs(stepLabel);
        return { ok: true, state: session.state };
      }
      if (action === "focus_tab" && typeof call.args.tabId === "number") {
        const scope = checkExplicitTabScope(
          call.args.tabId,
          tabGroups.snapshot(),
        );
        if (!scope.allowed) {
          throw new Error(scope.reason ?? "禁止聚焦组外用户标签页。");
        }
        const focused = await tabGroups.focusTab(call.args.tabId);
        return { ok: focused, activeTabId: call.args.tabId };
      }
      if (action === "hud_update") {
        if (typeof call.args.botAvatar === "string") {
          activeBotAvatarUrl = call.args.botAvatar;
        }
        dispatchSession({
          type: "tool_step",
          stepLabel,
          operation: "browser_control",
        });
        await syncHudOnTabs(stepLabel);
        pushStateSnapshot();
        return { ok: true, state: session.state };
      }
      if (action === "attach") {
        tabGroups.setAttached(true);
        await tabGroups.refreshActiveTab();
        const snap = tabGroups.snapshot();
        dispatchSession({
          type: "attach",
          tabId: snap.activeTab?.tabId ?? null,
          botName,
          allowRemoteDispatch: settings.allowRemoteDispatch,
        });
        return {
          ok: true,
          state: session.state,
          activeTabId: snap.activeTab?.tabId ?? null,
          tabGroupId: snap.tabGroupId,
          tabCount: snap.controlledTabIds.length,
        };
      }
      return { ok: true, state: session.state };
    }

    if (call.operation === "browser_tabs") {
      const action = String(call.args.action ?? "list");
      if (action === "new") {
        const url =
          typeof call.args.url === "string" && call.args.url.trim()
            ? call.args.url.trim()
            : "about:blank";
        if (url !== "about:blank") {
          const blocked = getBlockedUrlReason(url, settings.blockedDomains);
          if (blocked) throw new Error(blocked);
        }
        const created = await tabGroups.openTabInBotGroup(url, botName, {
          active: false,
        });
        const tabs = await tabGroups.listControlledTabs();
        return {
          tabs: tabs.map((t) => ({
            id: t.tabId,
            url: t.url,
            title: t.title,
            active: t.active,
            groupId: tabGroups.snapshot().tabGroupId ?? undefined,
          })),
          activeTabId: created.id ?? tabs[0]?.tabId ?? null,
          tabGroupId: tabGroups.snapshot().tabGroupId,
        };
      }
      if (action === "activate" && typeof call.args.tabId === "number") {
        const scope = checkExplicitTabScope(
          call.args.tabId,
          tabGroups.snapshot(),
        );
        if (!scope.allowed) {
          throw new Error(
            scope.reason ?? "安全限制：不能激活 Bot 标签组外的用户标签页。",
          );
        }
        await tabGroups.focusTab(call.args.tabId);
      } else if (action === "close" && typeof call.args.tabId === "number") {
        if (!tabGroups.isControlledTab(call.args.tabId)) {
          throw new Error("安全限制：不能关闭 Bot 标签组外的用户标签页。");
        }
        await cdp.detach(call.args.tabId);
        await api.tabs.remove(call.args.tabId);
      }
      const tabs = await tabGroups.listControlledTabs();
      return {
        tabs: tabs.map((t) => ({
          id: t.tabId,
          url: t.url,
          title: t.title,
          active: t.active,
          groupId: tabGroups.snapshot().tabGroupId ?? undefined,
        })),
        activeTabId:
          tabs.find((t) => t.active)?.tabId ?? tabs[0]?.tabId ?? null,
        tabGroupId: tabGroups.snapshot().tabGroupId,
      };
    }

    // 若当前处于真人礼让暂停态，挂起等待用户点击「继续」或中止
    if (session.state === "yielded_to_human") {
      const resumed = await waitForHumanResume(signal);
      if (!resumed || signal.aborted) {
        throw new Error("用户已停止本轮浏览器接管。");
      }
    }

    if (session.state === "detached") {
      if (!settings.allowRemoteDispatch && !tabGroups.snapshot().attached) {
        throw new Error("当前扩展未附着网页且未开启远程调度。");
      }
      dispatchSession({
        type: "attach",
        botName,
        allowRemoteDispatch: settings.allowRemoteDispatch,
      });
    }

    // 显式指定 tabId 时必须满足严格标签组/附着页隔离
    const explicitTabId = extractExplicitTabId(call.args);
    let targetTabId: number | null = null;
    let currentUrl = "";
    let currentTitle = "";

    if (call.operation === "browser_navigate") {
      const targetUrl = String(call.args.url ?? "").trim();
      let candidateTabId = resolveCandidateTabId(call.args);
      if (candidateTabId === null && explicitTabId === null) {
        await tabGroups.refreshActiveTab();
        candidateTabId = resolveCandidateTabId(call.args);
      }
      let candidateCurrentUrl: string | null = null;
      if (candidateTabId !== null) {
        try {
          const tab = await api.tabs.get(candidateTabId);
          candidateCurrentUrl = tab.url ?? tab.pendingUrl ?? null;
        } catch {
          candidateCurrentUrl = null;
        }
      }

      const plan = planSafeNavigationTarget({
        targetUrl,
        newTab: call.args.newTab === true,
        explicitTabId,
        candidateTabId,
        candidateCurrentUrl,
        tabGroupSnapshot: tabGroups.snapshot(),
        blockedDomains: settings.blockedDomains,
      });

      if (!plan.ok || plan.mode === "deny") {
        throw new Error(plan.reason || "该页面地址或目标标签页禁止导航。");
      }

      if (plan.mode === "open_new_tab") {
        // 新建空白受控标签页再导航，绝不对原黑名单标签页收组或挂接 CDP
        const created = await tabGroups.openTabInBotGroup(
          "about:blank",
          botName,
          { active: false },
        );
        if (typeof created.id !== "number") {
          throw new Error("无法创建受控标签页以完成导航。");
        }
        targetTabId = created.id;
        currentUrl = created.url ?? "about:blank";
        currentTitle = created.title ?? "";
      } else {
        targetTabId = plan.targetTabId ?? null;
      }
    } else {
      if (explicitTabId !== null) {
        const scope = checkExplicitTabScope(
          explicitTabId,
          tabGroups.snapshot(),
        );
        if (!scope.allowed) {
          throw new Error(scope.reason ?? "安全隔离：禁止访问组外标签页。");
        }
        targetTabId = explicitTabId;
      } else {
        targetTabId = resolveCandidateTabId(call.args);
        if (targetTabId === null) {
          await tabGroups.refreshActiveTab();
          targetTabId = resolveCandidateTabId(call.args);
        }
      }
    }

    if (targetTabId === null) {
      throw new Error("未找到可操作的浏览器标签页，请先在侧边栏附着一个网页。");
    }

    const currentTab = await api.tabs.get(targetTabId);
    currentUrl = currentTab.url ?? currentTab.pendingUrl ?? currentUrl;
    currentTitle = currentTab.title ?? currentTitle;

    if (call.operation !== "browser_navigate") {
      const blocked = getBlockedUrlReason(currentUrl, settings.blockedDomains);
      if (blocked) throw new Error(blocked);
    }

    const isMutating = MUTATING_OPERATIONS.has(call.operation);
    const keepUserTabOutsideGroup =
      !isMutating &&
      tabGroups.isAttachedTab(targetTabId) &&
      !tabGroups.isControlledTab(targetTabId);
    // 仅在变更操作或非单纯用户显式附着只读场景下归入 Bot 彩色标签组；用户多选的标签页保持组外隔离
    const grouped = keepUserTabOutsideGroup
      ? { groupId: tabGroups.snapshot().tabGroupId, tab: currentTab }
      : await tabGroups.ensureTabInBotGroup(targetTabId, botName);
    const tabSnap = tabGroups.snapshot();
    dispatchSession({
      type: "tool_start",
      botName,
      tabId: targetTabId,
      tabGroupId: grouped.groupId,
      tabCount: tabSnap.controlledTabIds.length,
      stepLabel,
    });

    const gate = canCompanionBotAct(session, { mutating: isMutating });
    if (!gate.allowed) {
      if (gate.reason === "snapshot_required") {
        throw new Error(
          "用户刚手动操作过页面，请先重新调用 browser_snapshot 获取最新控件快照后再执行点击或输入。",
        );
      }
      throw new Error(`当前会话状态（${gate.reason}）不允许执行浏览器操作。`);
    }

    await syncHudOnTabs(stepLabel);
    updateLiveCardProgress({
      botName,
      operation: call.operation,
      stepLabel,
      tabId: targetTabId,
      url: currentUrl,
      title: currentTitle,
      running: true,
      status: "running",
    });

    try {
      switch (call.operation) {
        case "browser_snapshot": {
          const snap = await cdp.snapshot(targetTabId);
          await assertTabUrlNotBlocked(targetTabId, snap.url);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            tabGroupId: grouped.groupId,
            tabCount: tabGroups.snapshot().controlledTabIds.length,
            snapshotTaken: true,
            operation: "browser_snapshot",
          });
          const screenshotBase64 = await captureSilentPreview(targetTabId);
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: snap.url,
            title: snap.title,
            shotDataUrl: screenshotBase64
              ? `data:image/jpeg;base64,${screenshotBase64}`
              : undefined,
            running: true,
            status: "done",
          });
          return { ...snap, ...(screenshotBase64 ? { screenshotBase64 } : {}) };
        }

        case "browser_read": {
          const maxChars =
            typeof call.args.maxChars === "number"
              ? call.args.maxChars
              : undefined;
          const result = await cdp.read(targetTabId, maxChars);
          await assertTabUrlNotBlocked(targetTabId, result.url);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            operation: "browser_read",
          });
          const screenshotBase64 = await captureSilentPreview(targetTabId);
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: result.url,
            title: result.title,
            shotDataUrl: screenshotBase64
              ? `data:image/jpeg;base64,${screenshotBase64}`
              : undefined,
            running: true,
            status: "done",
          });
          return {
            ...result,
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
          };
        }

        case "browser_navigate": {
          const url = String(call.args.url ?? "").trim();
          const blocked = getBlockedUrlReason(url, settings.blockedDomains);
          if (blocked) throw new Error(blocked);
          let result: Awaited<ReturnType<typeof cdp.navigate>>;
          try {
            result = await cdp.navigate(targetTabId, url, {
              checkUrlAllowed: (landedUrl) =>
                getBlockedUrlReason(landedUrl, settings.blockedDomains),
            });
          } catch (err) {
            if (err instanceof BlockedOriginError) {
              await evictBlockedTab(targetTabId);
              throw new Error(err.message);
            }
            throw err;
          }
          await assertTabUrlNotBlocked(targetTabId, result.url);
          hudInjectedTabs.delete(targetTabId);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            operation: "browser_navigate",
          });
          await syncHudOnTabs(stepLabel);
          const screenshotBase64 = await captureSilentPreview(targetTabId);
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: result.url,
            title: result.title,
            shotDataUrl: screenshotBase64
              ? `data:image/jpeg;base64,${screenshotBase64}`
              : undefined,
            running: true,
            status: "done",
          });
          return {
            ...result,
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
          };
        }

        case "browser_click": {
          const snapshotId =
            normalizeSnapshotId(call.args.snapshotId) ?? Number.NaN;
          const ref = String(call.args.ref ?? "");
          const result = await cdp.click(targetTabId, snapshotId, ref);
          await assertTabUrlNotBlocked(targetTabId, result.url);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            operation: "browser_click",
          });
          const screenshotBase64 = await captureSilentPreview(targetTabId);
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: result.url,
            title: result.title,
            shotDataUrl: screenshotBase64
              ? `data:image/jpeg;base64,${screenshotBase64}`
              : undefined,
            running: true,
            status: "done",
          });
          return {
            ...result,
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
          };
        }

        case "browser_hover": {
          const normalizedSnapshotId = normalizeSnapshotId(
            call.args.snapshotId,
          );
          const hasRef =
            typeof call.args.ref === "string" &&
            call.args.ref.trim().length > 0 &&
            normalizedSnapshotId !== null;
          const result = hasRef
            ? await cdp.hover(
                targetTabId,
                normalizedSnapshotId,
                String(call.args.ref),
              )
            : await cdp.hoverAt(
                targetTabId,
                Number(call.args.x ?? 640),
                Number(call.args.y ?? 360),
              );
          await assertTabUrlNotBlocked(targetTabId, result.url);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            operation: "browser_hover",
          });
          const screenshotBase64 = await captureSilentPreview(targetTabId);
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: result.url,
            title: result.title,
            shotDataUrl: screenshotBase64
              ? `data:image/jpeg;base64,${screenshotBase64}`
              : undefined,
            running: true,
            status: "done",
          });
          return {
            ...result,
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
          };
        }

        case "browser_type": {
          const snapshotId =
            normalizeSnapshotId(call.args.snapshotId) ?? Number.NaN;
          const ref = String(call.args.ref ?? "");
          const text = String(call.args.text ?? "");
          const submit = call.args.submit === true;
          const result = await cdp.type(
            targetTabId,
            snapshotId,
            ref,
            text,
            submit,
          );
          await assertTabUrlNotBlocked(targetTabId, result.url);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            operation: "browser_type",
          });
          const screenshotBase64 = await captureSilentPreview(targetTabId);
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: result.url,
            title: result.title,
            shotDataUrl: screenshotBase64
              ? `data:image/jpeg;base64,${screenshotBase64}`
              : undefined,
            running: true,
            status: "done",
          });
          return {
            ...result,
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
          };
        }

        case "browser_key": {
          const rawKey = String(call.args.key ?? "");
          const snapshotId =
            normalizeSnapshotId(call.args.snapshotId) ?? undefined;
          const ref =
            typeof call.args.ref === "string" ? call.args.ref : undefined;
          const result = await cdp.key(targetTabId, rawKey, snapshotId, ref);
          await assertTabUrlNotBlocked(targetTabId, result.url);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            operation: "browser_key",
          });
          const screenshotBase64 = await captureSilentPreview(targetTabId);
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: result.url,
            title: result.title,
            shotDataUrl: screenshotBase64
              ? `data:image/jpeg;base64,${screenshotBase64}`
              : undefined,
            running: true,
            status: "done",
          });
          return {
            ...result,
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
          };
        }

        case "browser_scroll": {
          const deltaY =
            typeof call.args.deltaY === "number" ? call.args.deltaY : 540;
          const deltaX =
            typeof call.args.deltaX === "number" ? call.args.deltaX : 0;
          const result = await cdp.scroll(targetTabId, deltaY, deltaX);
          await assertTabUrlNotBlocked(targetTabId, result.url);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            operation: "browser_scroll",
          });
          const screenshotBase64 = await captureSilentPreview(targetTabId);
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: result.url,
            title: result.title,
            shotDataUrl: screenshotBase64
              ? `data:image/jpeg;base64,${screenshotBase64}`
              : undefined,
            running: true,
            status: "done",
          });
          return {
            ...result,
            ...(screenshotBase64 ? { screenshotBase64 } : {}),
          };
        }

        case "browser_screenshot": {
          const quality =
            typeof call.args.quality === "number" ? call.args.quality : 78;
          const fullPage = call.args.fullPage === true;
          const shot = await cdp.screenshot(targetTabId, { quality, fullPage });
          await assertTabUrlNotBlocked(targetTabId, shot.url);
          dispatchSession({
            type: "tool_step",
            stepLabel,
            tabId: targetTabId,
            operation: "browser_screenshot",
          });
          updateLiveCardProgress({
            botName,
            operation: call.operation,
            stepLabel,
            tabId: targetTabId,
            url: shot.url,
            title: shot.title,
            shotDataUrl: shot.dataUrl,
            running: true,
            status: "done",
          });
          return {
            base64: shot.base64,
            mimeType: shot.mimeType,
            width: shot.width,
            height: shot.height,
            tabId: shot.tabId,
            url: shot.url,
            title: shot.title,
            capturedAt: shot.capturedAt,
          };
        }

        default:
          throw new Error(`不支持的浏览器扩展指令：${call.operation}`);
      }
    } catch (error) {
      updateLiveCardProgress({
        botName,
        operation: call.operation,
        stepLabel,
        tabId: targetTabId,
        running: false,
        status: "error",
      });
      throw error;
    }
  }

  const wsClient = createCompanionWsClient({
    getAuth: () => auth,
    getClientVersion: getExtensionVersion,
    getCompanionState: buildCompanionStateReport,
    createWebSocket: deps.createWebSocket,
    scheduleAlarmReconnect: (delayMs) => {
      try {
        void api.alarms?.create(WS_RECONNECT_ALARM, {
          delayInMinutes: Math.max(0.5, delayMs / 60_000),
        });
      } catch {
        // 忽略无 alarms 权限的环境
      }
    },
    clearAlarmReconnect: () => {
      try {
        void api.alarms?.clear(WS_RECONNECT_ALARM);
      } catch {
        // 忽略无 alarms 权限的环境
      }
    },
    evaluateLocalRisk: async (call) => {
      await readyPromise;
      const explicitTabId = extractExplicitTabId(call.args);
      let candidateTabId = resolveCandidateTabId(call.args);
      if (candidateTabId === null && explicitTabId === null) {
        await tabGroups.refreshActiveTab();
        candidateTabId = resolveCandidateTabId(call.args);
      }
      const targetUrl =
        typeof call.args.url === "string" ? call.args.url : undefined;
      let currentTabUrl: string | undefined;

      if (candidateTabId !== null) {
        try {
          const tab = await api.tabs.get(candidateTabId);
          currentTabUrl = tab.url ?? tab.pendingUrl;
        } catch {
          // 忽略读取失败
        }
      }
      const snapshotId = normalizeSnapshotId(call.args.snapshotId);
      const element =
        candidateTabId !== null &&
        snapshotId !== null &&
        typeof call.args.ref === "string"
          ? cdp.lookupElement(candidateTabId, snapshotId, call.args.ref)
          : null;

      return evaluateLocalCallRisk({
        tier: settings.tier,
        operation: call.operation,
        action:
          typeof call.args.action === "string" ? call.args.action : undefined,
        targetUrl,
        currentTabUrl,
        explicitTabId,
        element,
        key: typeof call.args.key === "string" ? call.args.key : undefined,
        submit: call.args.submit === true,
        blockedDomains: settings.blockedDomains,
      });
    },
    onCall: executeBrowserCall,
    onCompanionCommand: (cmd) => {
      void readyPromise.then(() => {
        if (cmd.command === "kill_switch") {
          void detachAllAndClearHud({
            stopRemoteRun: true,
            event: { type: "kill_switch" },
          });
          return;
        }
        if (cmd.command === "detach") {
          void detachAllAndClearHud({
            stopRemoteRun: false,
            event: { type: "detach", reason: "user_close_hud" },
          });
          return;
        }
        if (cmd.command === "pause") {
          yieldNotice = cmd.reason || "服务端已暂停浏览器操控";
          dispatchSession({ type: "human_input", reason: yieldNotice });
          void syncHudOnTabs();
          return;
        }
        if (cmd.command === "resume") {
          dispatchSession({ type: "resume" });
          wakeYieldWaiters(true);
          void syncHudOnTabs();
          return;
        }
        if (cmd.command === "focus_tab" && typeof cmd.tabId === "number") {
          const scope = checkExplicitTabScope(cmd.tabId, tabGroups.snapshot());
          if (scope.allowed) {
            void tabGroups.focusTab(cmd.tabId);
          }
          return;
        }
        if (cmd.command === "sync_config" && cmd.config) {
          settings = normalizeSettings({
            ...settings,
            ...(cmd.config.tier ? { tier: cmd.config.tier } : {}),
            ...(cmd.config.blockedDomains
              ? { blockedDomains: cmd.config.blockedDomains }
              : {}),
            ...(typeof cmd.config.allowRemoteDispatch === "boolean"
              ? { allowRemoteDispatch: cmd.config.allowRemoteDispatch }
              : {}),
          });
          void storage.saveSettings(settings);
          pushStateSnapshot();
        }
      });
    },
    onStateChange: (nextState, error) => {
      wsState = nextState;
      wsError = error;
      const hasActiveControlSession =
        session.state === "controlling" ||
        session.state === "yielded_to_human" ||
        session.state === "awaiting_approval" ||
        cdp.getAttachedTabIds().length > 0;
      if (nextState === "offline" && hasActiveControlSession) {
        void detachAllAndClearHud({
          stopRemoteRun: false,
          event: { type: "remote_disconnect" },
        });
      }
      pushStateSnapshot();
    },
    onApprovalRequest: (item) => {
      pendingApprovals = [
        ...pendingApprovals.filter((a) => a.id !== item.id),
        item,
      ];
      dispatchSession({
        type: "approval_requested",
        approval: {
          approvalId: item.id,
          operation: (item.operation ||
            "browser_click") as BrowserCompanionOperation,
          summary: item.summary,
          category: item.locked ? "purchase" : "high_risk",
          locked: item.locked,
        },
        stepLabel: item.summary,
      });
      void syncHudOnTabs(item.summary);
      pushStateSnapshot();
    },
    onApprovalClosed: (id, decision) => {
      pendingApprovals = pendingApprovals.filter((a) => a.id !== id);
      if (session.state === "awaiting_approval") {
        dispatchSession({
          type: "approval_resolved",
          approvalId: id,
          approved: decision === "approve",
        });
        void syncHudOnTabs();
      }
      pushStateSnapshot();
    },
    onRemoteConfig: (device) => {
      if (device.paused === true) {
        void detachAllAndClearHud({
          stopRemoteRun: true,
          event: { type: "kill_switch" },
        });
      }
    },
    onRevoked: () => {
      forgetChats();
      void detachAllAndClearHud({
        stopRemoteRun: false,
        event: { type: "remote_disconnect" },
      });
      pushStateSnapshot();
    },
  });

  // ---- 挂起快捷动作队列（侧边栏尚未打开时缓存，连接后立即交付执行） ----

  let pendingQuickActions: PendingQuickAction[] = [];

  function pruneExpiredQuickActions(): void {
    const now = Date.now();
    pendingQuickActions = pendingQuickActions.filter(
      (item) => now - item.createdAt <= PENDING_ACTION_TTL_MS,
    );
  }

  function formatUserFacingError(
    error: unknown,
    fallback: string,
    prefix?: string,
  ): string {
    const raw = error instanceof Error ? error.message.trim() : "";
    const isCleanChinese =
      raw.length > 0 &&
      raw.length <= 200 &&
      /[\u4e00-\u9fff]/.test(raw) &&
      !raw.includes("\n") &&
      !/^请求失败（HTTP \d+）。?$/.test(raw) &&
      !/\bat\s+\S+\s*\(/.test(raw);
    if (!isCleanChinese) return fallback;
    if (prefix && !raw.startsWith(prefix)) {
      return `${prefix}${raw}`;
    }
    return raw;
  }

  function enqueueQuickAction(action: PendingQuickAction): void {
    pruneExpiredQuickActions();
    pendingQuickActions = [
      ...pendingQuickActions.slice(-(MAX_PENDING_QUICK_ACTIONS - 1)),
      action,
    ];
    if (panelPorts.size > 0) {
      broadcastToPanels({ type: "PENDING_ACTION", action });
    }
  }

  function estimateBase64ByteLength(base64: string): number {
    const clean = base64.replace(/=+$/, "");
    return Math.floor((clean.length * 3) / 4);
  }

  async function captureManualScreenshot(
    mode: "viewport" | "full_page",
    explicitTab?: ChromeTab,
  ): Promise<ComposerAttachment> {
    await tabGroups.refreshActiveTab();
    const targetTab = explicitTab ?? (await resolveActiveHttpTab());
    if (!targetTab || typeof targetTab.id !== "number") {
      throw new Error("未找到可截图的网页标签页，请先切换到普通网页。");
    }
    const tabUrl = targetTab.url ?? targetTab.pendingUrl ?? "";
    if (!isHttpPageUrl(tabUrl)) {
      throw new Error("当前页面不支持截图，请切换到 HTTP/HTTPS 网页。");
    }
    const blockedReason = getBlockedUrlReason(tabUrl, settings.blockedDomains);
    if (blockedReason) {
      throw new Error(blockedReason);
    }

    const wasAttached = cdp.isAttached(targetTab.id);
    const isBotControlling =
      session.state === "controlling" || session.state === "awaiting_approval";
    try {
      const shot = await cdp.screenshot(targetTab.id, {
        quality: mode === "full_page" ? 72 : 82,
        fullPage: mode === "full_page",
      });
      const sizeBytes = estimateBase64ByteLength(shot.base64);
      return {
        id: `shot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: mode === "full_page" ? "整页截图.jpg" : "可见区域截图.jpg",
        mimeType: shot.mimeType,
        data: shot.base64,
        sizeBytes,
        previewUrl: shot.dataUrl,
        kind: "image",
        ...(shot.truncated ? { truncated: true } : {}),
      };
    } finally {
      if (!wasAttached && !isBotControlling) {
        await cdp.detach(targetTab.id).catch(() => {});
      }
    }
  }

  async function resolveActiveHttpTab(): Promise<ChromeTab | null> {
    try {
      const tabs = await api.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      return tabs[0] ?? null;
    } catch {
      return null;
    }
  }

  async function openSidePanelForTab(tab?: ChromeTab): Promise<void> {
    const windowId = tab?.windowId ?? (await resolveActiveHttpTab())?.windowId;
    if (typeof windowId === "number") {
      await api.sidePanel?.open({ windowId }).catch(() => {});
    }
  }

  async function triggerQuickActionForTab(
    kind: PendingQuickAction["kind"],
    input: {
      tab?: ChromeTab;
      selectionText?: string;
      pageUrl?: string;
      pageTitle?: string;
    },
  ): Promise<void> {
    await readyPromise;
    const resolvedTab =
      input.tab ?? (await resolveActiveHttpTab()) ?? undefined;
    const tabUrl =
      input.pageUrl ?? resolvedTab?.url ?? resolvedTab?.pendingUrl ?? "";
    const tabTitle = input.pageTitle ?? resolvedTab?.title ?? "";

    const actionId = `qa-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    if (tabUrl) {
      const blockedReason = getBlockedUrlReason(
        tabUrl,
        settings.blockedDomains,
      );
      if (blockedReason) {
        if (kind === "capture_screenshot") {
          enqueueQuickAction({
            id: actionId,
            kind: "capture_screenshot",
            prompt: "",
            autoSend: false,
            tabUrl,
            tabTitle,
            error: blockedReason,
            createdAt: Date.now(),
          });
        }
        return;
      }
    }

    if (
      kind === "summarize_selection" ||
      kind === "explain_selection" ||
      kind === "translate_selection" ||
      kind === "ask_selection"
    ) {
      const selectionText = (input.selectionText ?? "").trim();
      if (!selectionText) return;
      const built = buildSelectionActionPrompt(kind, selectionText);
      enqueueQuickAction({
        id: actionId,
        kind,
        prompt: built.prompt,
        autoSend: built.autoSend,
        selectionText,
        tabUrl,
        tabTitle,
        createdAt: Date.now(),
      });
      return;
    }

    if (kind === "summarize_page") {
      if (tabUrl && !isHttpPageUrl(tabUrl)) return;
      enqueueQuickAction({
        id: actionId,
        kind: "summarize_page",
        prompt: "请总结当前网页的核心内容与要点。",
        autoSend: true,
        tabUrl,
        tabTitle,
        createdAt: Date.now(),
      });
      return;
    }

    if (kind === "capture_screenshot") {
      try {
        const attachment = await captureManualScreenshot(
          "viewport",
          resolvedTab,
        );
        enqueueQuickAction({
          id: actionId,
          kind: "capture_screenshot",
          prompt: "",
          autoSend: false,
          tabUrl,
          tabTitle,
          attachments: [attachment],
          createdAt: Date.now(),
        });
      } catch (err) {
        enqueueQuickAction({
          id: actionId,
          kind: "capture_screenshot",
          prompt: "",
          autoSend: false,
          tabUrl,
          tabTitle,
          error: formatUserFacingError(
            err,
            "当前页面不支持截图，请切换到普通网页。",
          ),
          createdAt: Date.now(),
        });
      }
    }
  }

  // ---- 顶层同步注册 Action / ContextMenus / Commands / Port / Runtime 监听器（零 await 前置，MV3 唤醒不丢事件） ----

  const handleInstalled = () => {
    registerContextMenus(api);
  };
  api.runtime.onInstalled.addListener(handleInstalled);

  const handleStartup = () => {
    registerContextMenus(api);
  };
  api.runtime.onStartup?.addListener(handleStartup);

  const handleAlarm = (alarm: { name: string }) => {
    if (alarm.name !== WS_RECONNECT_ALARM) return;
    void readyPromise.then(() => {
      if (auth) {
        wsClient.ensureConnected();
      }
    });
  };
  api.alarms?.onAlarm.addListener(handleAlarm);

  const handleOnline = () => {
    void readyPromise.then(() => {
      if (auth) {
        wsClient.ensureConnected({ resetBackoff: true });
      }
    });
  };
  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("online", handleOnline);
  }

  const handleNavigationCommitted = (
    details: ChromeWebNavigationCommittedDetails,
  ) => {
    if (details.frameId !== 0) return;
    if (!tabGroups.isControlledTab(details.tabId)) return;
    hudInjectedTabs.delete(details.tabId);
    void readyPromise
      .then(async () => {
        if (!tabGroups.isControlledTab(details.tabId)) return;
        const blocked = getBlockedUrlReason(
          details.url,
          settings.blockedDomains,
        );
        if (blocked) {
          await evictBlockedTab(details.tabId);
          return;
        }
        if (session.hudVisible) {
          await sendHudMessage(details.tabId, {
            type: "HUD_UPDATE",
            payload: {
              state: session.state,
              botName: session.botName || "ChisaBot",
              botAvatarUrl: activeBotAvatarUrl,
              stepLabel: session.currentStepLabel ?? "正在浏览页面…",
              yieldReason: yieldNotice,
            },
          });
        }
      })
      .catch(() => {});
  };
  api.webNavigation?.onCommitted?.addListener(handleNavigationCommitted);

  const handleActionClick = (tab: { windowId?: number }) => {
    if (typeof tab.windowId === "number") {
      void api.sidePanel?.open({ windowId: tab.windowId }).catch(() => {});
    }
  };
  api.action?.onClicked.addListener(handleActionClick);

  const handleContextMenuClick = (
    info: ChromeContextMenuOnClickData,
    tab?: ChromeTab,
  ) => {
    // MV3 红线：必须在用户手势同步调用链内立即打开侧边栏，严禁先 await
    if (typeof tab?.windowId === "number") {
      void api.sidePanel?.open({ windowId: tab.windowId }).catch(() => {});
    } else {
      void openSidePanelForTab(tab);
    }

    const menuId = String(info.menuItemId);
    const pageUrl = info.pageUrl ?? tab?.url ?? "";
    const pageTitle = tab?.title ?? "";

    switch (menuId) {
      case CONTEXT_MENU_IDS.SEL_SUMMARIZE:
        void triggerQuickActionForTab("summarize_selection", {
          tab,
          selectionText: info.selectionText,
          pageUrl,
          pageTitle,
        });
        break;
      case CONTEXT_MENU_IDS.SEL_EXPLAIN:
        void triggerQuickActionForTab("explain_selection", {
          tab,
          selectionText: info.selectionText,
          pageUrl,
          pageTitle,
        });
        break;
      case CONTEXT_MENU_IDS.SEL_TRANSLATE:
        void triggerQuickActionForTab("translate_selection", {
          tab,
          selectionText: info.selectionText,
          pageUrl,
          pageTitle,
        });
        break;
      case CONTEXT_MENU_IDS.SEL_ASK:
        void triggerQuickActionForTab("ask_selection", {
          tab,
          selectionText: info.selectionText,
          pageUrl,
          pageTitle,
        });
        break;
      case CONTEXT_MENU_IDS.PAGE_SUMMARIZE:
        void triggerQuickActionForTab("summarize_page", {
          tab,
          pageUrl,
          pageTitle,
        });
        break;
      case CONTEXT_MENU_IDS.PAGE_SCREENSHOT:
        void triggerQuickActionForTab("capture_screenshot", {
          tab,
          pageUrl,
          pageTitle,
        });
        break;
      default:
        break;
    }
  };
  api.contextMenus?.onClicked.addListener(handleContextMenuClick);

  const handleCommand = (command: string, tab?: ChromeTab) => {
    if (typeof tab?.windowId === "number") {
      void api.sidePanel?.open({ windowId: tab.windowId }).catch(() => {});
    } else {
      void openSidePanelForTab(tab);
    }

    if (command === "summarize-page") {
      void triggerQuickActionForTab("summarize_page", { tab });
    } else if (command === "capture-screenshot") {
      void triggerQuickActionForTab("capture_screenshot", { tab });
    }
  };
  api.commands?.onCommand.addListener(handleCommand);

  const handleConnect = (port: ChromePort) => {
    if (port.name !== "sidepanel") return;
    panelPorts.add(port);

    port.onDisconnect.addListener(() => {
      panelPorts.delete(port);
      if (panelPorts.size === 0 && cdp.getAttachedTabIds().length > 0) {
        void detachAllAndClearHud({
          stopRemoteRun: false,
          event: { type: "detach", reason: "sidepanel_closed" },
        });
      }
    });

    void readyPromise
      .then(() => tabGroups.refreshActiveTab())
      .then(() => {
        if (!panelPorts.has(port)) return;
        port.postMessage({
          type: "STATE_SNAPSHOT",
          state: buildRuntimeState(),
        } satisfies PanelPushMessage);
        if (liveCard) {
          port.postMessage({
            type: "LIVE_CARD_UPDATE",
            ...cardOwner(),
            card: liveCard,
          } satisfies PanelPushMessage);
        }
        pruneExpiredQuickActions();
        for (const action of pendingQuickActions) {
          port.postMessage({
            type: "PENDING_ACTION",
            action,
          } satisfies PanelPushMessage);
        }
      })
      .catch(() => {});
  };
  api.runtime.onConnect.addListener(handleConnect);

  const handleRuntimeMessage = (
    rawMessage: unknown,
    sender: ChromeMessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean | undefined => {
    const msg = rawMessage as
      | (
          | HudOutboundMessage
          | SelectionToolbarOutboundMessage
          | PanelRequestMessage
        )
      | null;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
      return undefined;
    }

    // 划词工具栏点击动作时同步打开侧边栏，避免 await 后丢失用户手势
    if (
      msg.type === "SELECTION_TOOLBAR_ACTION" &&
      typeof sender?.tab?.windowId === "number"
    ) {
      void api.sidePanel
        ?.open({ windowId: sender.tab.windowId })
        .catch(() => {});
    }

    const handleAsync = async (): Promise<unknown> => {
      await readyPromise;

      switch (msg.type) {
        case "HUD_HUMAN_INTERVENTION": {
          yieldNotice = "检测到你在操作页面，已自动礼让暂停";
          dispatchSession({ type: "human_input", reason: yieldNotice });
          await syncHudOnTabs();
          return { ok: true };
        }
        case "HUD_USER_RESUME":
        case "PANEL_RESUME_CONTROL": {
          dispatchSession({ type: "resume" });
          wakeYieldWaiters(true);
          await syncHudOnTabs();
          return { ok: true };
        }
        case "HUD_USER_ABORT":
        case "PANEL_ABORT_CONTROL": {
          await detachAllAndClearHud({
            stopRemoteRun: true,
            event: { type: "detach", reason: "user_close_hud" },
          });
          return { ok: true };
        }
        case "PANEL_GET_STATE": {
          await tabGroups.refreshActiveTab();
          return { ok: true, state: buildRuntimeState() };
        }
        case "PANEL_DETECT_TABS": {
          const tabs = await authService.detectSignedInChisaBotTabs();
          return { ok: true, tabs };
        }
        case "PANEL_CLAIM_TAB": {
          const nextAuth = await authService.claimFromChisaBotTab(
            msg.tabId,
            msg.origin,
          );
          return activateAccount(nextAuth);
        }
        case "PANEL_LOGIN_PASSWORD": {
          const nextAuth = await authService.loginWithPassword({
            serverUrl: msg.serverUrl,
            username: msg.username,
            password: msg.password,
            remember: msg.remember,
          });
          return activateAccount(nextAuth);
        }
        case "PANEL_LOGIN_PAIRING": {
          const nextAuth = await authService.loginWithPairingCode({
            serverUrl: msg.serverUrl,
            code: msg.code,
          });
          return activateAccount(nextAuth);
        }
        case "PANEL_LOGOUT": {
          const old = auth;
          await detachAllAndClearHud({
            stopRemoteRun: true,
            event: { type: "detach", reason: "user_toggle_off" },
          });
          wsClient.stop();
          auth = null;
          forgetChats();
          pendingQuickActions = [];
          pendingApprovals = [];
          await storage.saveAuth(null);
          if (old) {
            await authService.unenroll(old);
          }
          pushStateSnapshot();
          return { ok: true };
        }
        case "PANEL_RECONNECT": {
          if (!auth) return { ok: false, error: "尚未登录。" };
          wsClient.start();
          pushStateSnapshot();
          return { ok: true };
        }
        case "PANEL_SET_ATTACHED": {
          tabGroups.setAttached(msg.attached);
          if (!msg.attached) {
            tabGroups.clearAttachedTabs();
            await detachAllAndClearHud({
              stopRemoteRun: false,
              event: { type: "detach", reason: "user_toggle_off" },
            });
          } else {
            await tabGroups.refreshActiveTab();
            dispatchSession({
              type: "attach",
              tabId: tabGroups.snapshot().activeTab?.tabId ?? null,
              allowRemoteDispatch: settings.allowRemoteDispatch,
            });
          }
          return { ok: true };
        }
        case "PANEL_LIST_OPEN_TABS": {
          const tabs = await listOpenTabsInActiveWindow();
          return { ok: true, tabs };
        }
        case "PANEL_SET_ATTACHED_TABS": {
          const verified = await verifyAttachableTabs(msg.tabIds);
          tabGroups.setAttachedTabs(verified);
          if (verified.length > 0) {
            tabGroups.setAttached(true);
            dispatchSession({
              type: "attach",
              tabId: verified[0]?.tabId ?? null,
              allowRemoteDispatch: settings.allowRemoteDispatch,
            });
          } else {
            tabGroups.setAttached(false);
            await detachAllAndClearHud({
              stopRemoteRun: false,
              event: { type: "detach", reason: "user_toggle_off" },
            });
          }
          return { ok: true, attachedTabs: tabGroups.snapshot().attachedTabs };
        }
        case "PANEL_FOCUS_TAB": {
          const ok = await tabGroups.focusTab(msg.tabId);
          return { ok };
        }
        case "PANEL_UPDATE_SETTINGS": {
          if (msg.patch.appearance) {
            hasLocalAppearance = true;
          }
          settings = normalizeSettings({
            ...settings,
            ...msg.patch,
            appearance: msg.patch.appearance
              ? { ...settings.appearance, ...msg.patch.appearance }
              : settings.appearance,
          });
          await storage.saveSettings(settings);
          session = {
            ...session,
            allowRemoteDispatch: settings.allowRemoteDispatch,
            updatedAt: Date.now(),
          };
          pushStateSnapshot();
          let syncError: string | undefined;
          if (auth) {
            try {
              await companionApi.updateSettings(auth, {
                tier: settings.tier,
                blockedDomains: settings.blockedDomains,
                allowRemoteDispatch: settings.allowRemoteDispatch,
                attachedTabId: tabGroups.snapshot().activeTab?.tabId ?? null,
                tabGroupId: tabGroups.snapshot().tabGroupId,
              });
            } catch (err) {
              syncError = formatUserFacingError(
                err,
                "设置已在本地生效，但同步到服务器失败，请重试。",
                "设置已在本地生效，但同步到服务器失败：",
              );
            }
          }
          return syncError
            ? { ok: true, settings, syncError }
            : { ok: true, settings };
        }
        case "PANEL_SELECT_BOT": {
          activeBotAvatarUrl = msg.botAvatarUrl ?? null;
          settings = normalizeSettings({
            ...settings,
            selectedBotId: msg.botId,
          });
          await storage.saveSettings(settings);
          if (
            session.state === "detached" ||
            session.state === "idle" ||
            session.killSwitched
          ) {
            session = {
              ...session,
              botId: msg.botId,
              botName: msg.botName,
              updatedAt: Date.now(),
            };
          }
          pushStateSnapshot();
          return { ok: true };
        }
        case "PANEL_DECIDE_APPROVAL": {
          const target = pendingApprovals.find((a) => a.id === msg.id);
          if (target?.source === "ws") {
            const sent = wsClient.sendApprovalDecision(msg.id, msg.decision);
            if (!sent) {
              return {
                ok: false,
                error: "实时连接已断开，无法提交审批，请重试。",
              };
            }
          } else if (auth) {
            try {
              await companionApi.decideApproval(auth, msg.id, msg.decision);
            } catch (err) {
              return {
                ok: false,
                error: formatUserFacingError(
                  err,
                  "提交审批失败：无法连接到服务器，请重试。",
                  "提交审批失败：",
                ),
              };
            }
          } else {
            return { ok: false, error: "尚未登录，无法提交审批。" };
          }
          pendingApprovals = pendingApprovals.filter((a) => a.id !== msg.id);
          if (session.state === "awaiting_approval") {
            dispatchSession({
              type: "approval_resolved",
              approvalId: msg.id,
              approved: msg.decision === "approve",
            });
            await syncHudOnTabs();
          }
          pushStateSnapshot();
          return { ok: true };
        }
        case "PANEL_BOOTSTRAP": {
          if (!auth) return { ok: false, error: "尚未登录。" };
          const data = await companionApi.bootstrap(auth);
          if (data.user.name || data.user.email) {
            auth = {
              ...auth,
              userId: data.user.id || auth.userId,
              userName: data.user.name ?? auth.userName,
              userEmail: data.user.email ?? auth.userEmail,
            };
            await storage.saveAuth(auth);
          }
          const applyServerAppearance = Boolean(
            data.appearance && !hasLocalAppearance,
          );
          if (data.companionConfig || applyServerAppearance) {
            settings = normalizeSettings({
              ...settings,
              ...(data.companionConfig?.tier
                ? { tier: data.companionConfig.tier }
                : {}),
              ...(Array.isArray(data.companionConfig?.blockedDomains)
                ? { blockedDomains: data.companionConfig.blockedDomains }
                : {}),
              ...(typeof data.companionConfig?.allowRemoteDispatch === "boolean"
                ? {
                    allowRemoteDispatch:
                      data.companionConfig.allowRemoteDispatch,
                  }
                : {}),
              ...(applyServerAppearance && data.appearance
                ? { appearance: { ...settings.appearance, ...data.appearance } }
                : {}),
            });
            await storage.saveSettings(settings);
          }
          if (data.pendingApprovals && data.pendingApprovals.length > 0) {
            const existing = new Map(pendingApprovals.map((a) => [a.id, a]));
            for (const item of data.pendingApprovals) {
              existing.set(item.id, item);
            }
            pendingApprovals = [...existing.values()];
          }
          pushStateSnapshot();
          return { ok: true, data };
        }
        case "PANEL_OPEN_THREAD": {
          if (!auth) return { ok: false, error: "尚未登录。" };
          const thread = await companionApi.openThread(auth, {
            botId: msg.botId,
            ...(msg.channelId && msg.fresh !== true
              ? { threadId: msg.channelId }
              : {}),
            ...(msg.fresh === true ? { fresh: true } : {}),
            ...(msg.refreshOnly ? { refreshOnly: true } : {}),
          });
          const chat = chats.get(thread.threadId);
          if (chat && chat.botId === msg.botId && (!thread.runId || chat.runId === thread.runId)) {
            thread.streamId = chat.streamId;
            thread.runId = chat.runId;
            thread.running = true;
          }
          return { ok: true, thread };
        }
        case "SELECTION_TOOLBAR_ACTION": {
          await triggerQuickActionForTab(msg.action, {
            tab: sender?.tab,
            selectionText: msg.selectionText,
            pageUrl: msg.pageUrl,
            pageTitle: msg.pageTitle,
          });
          return { ok: true };
        }
        case "SELECTION_TOOLBAR_DISABLE": {
          if (msg.scope === "global") {
            settings = normalizeSettings({
              ...settings,
              selectionToolbarEnabled: false,
            });
          } else if (msg.scope === "domain" && msg.domain) {
            settings = normalizeSettings({
              ...settings,
              selectionToolbarDisabledDomains: [
                ...settings.selectionToolbarDisabledDomains,
                msg.domain,
              ],
            });
          }
          await storage.saveSettings(settings);
          pushStateSnapshot();
          return { ok: true, settings };
        }
        case "PANEL_CAPTURE_SCREENSHOT": {
          const attachment = await captureManualScreenshot(msg.mode);
          return { ok: true, attachment };
        }
        case "PANEL_ACK_PENDING_ACTION": {
          pendingQuickActions = pendingQuickActions.filter(
            (item) => item.id !== msg.actionId,
          );
          return { ok: true };
        }
        case "PANEL_SEND_MESSAGE": {
          const currentAuth = auth;
          if (!currentAuth) return { ok: false, error: "尚未登录。" };
          const initialThreadKey = msg.channelId || msg.botId;
          if (chats.has(initialThreadKey)) {
            return { ok: false, error: "这段对话还在回复，请稍后发送。" };
          }
          const controller = new AbortController();
          const chat: ChatStream = {
            threadId: initialThreadKey,
            botId: msg.botId,
            streamId: msg.streamId || crypto.randomUUID(),
            controller,
          };
          let activeThreadKey = initialThreadKey;
          chats.set(activeThreadKey, chat);
          const cleanupCurrentChat = () => {
            if (chats.get(activeThreadKey) === chat) {
              chats.delete(activeThreadKey);
            }
          };
          const snap = tabGroups.snapshot();
          let resolvedAttachedTabs: TabContextSummary[] | undefined;
          if (Array.isArray(msg.attachedTabs)) {
            const verified = await verifyAttachableTabs(
              msg.attachedTabs.map((item) => item.tabId),
            );
            if (auth !== currentAuth || chats.get(activeThreadKey) !== chat) {
              cleanupCurrentChat();
              controller.abort();
              return { ok: false, error: auth ? "会话已切换。" : "尚未登录。" };
            }
            tabGroups.setAttachedTabs(verified);
            if (verified.length > 0 && (!snap.attached || !session.attached)) {
              tabGroups.setAttached(true);
              dispatchSession({
                type: "attach",
                tabId: verified[0]?.tabId ?? null,
                allowRemoteDispatch: settings.allowRemoteDispatch,
              });
            }
            resolvedAttachedTabs = verified;
          } else if (snap.attachedTabs.length > 0) {
            const verified = await verifyAttachableTabs(
              snap.attachedTabs.map((item) => item.tabId),
            );
            if (auth !== currentAuth || chats.get(activeThreadKey) !== chat) {
              cleanupCurrentChat();
              controller.abort();
              return { ok: false, error: auth ? "会话已切换。" : "尚未登录。" };
            }
            resolvedAttachedTabs = verified;
            tabGroups.setAttachedTabs(resolvedAttachedTabs);
          }
          if (auth !== currentAuth || chats.get(activeThreadKey) !== chat) {
            cleanupCurrentChat();
            controller.abort();
            return { ok: false, error: auth ? "会话已切换。" : "尚未登录。" };
          }
          const latestSnap = tabGroups.snapshot();
          const hasExplicitTabs =
            resolvedAttachedTabs !== undefined && resolvedAttachedTabs.length > 0;
          const attached = Array.isArray(msg.attachedTabs)
            ? hasExplicitTabs
            : latestSnap.attached && session.attached;
          const safeActiveTab =
            latestSnap.activeTab &&
            isHttpPageUrl(latestSnap.activeTab.url) &&
            !getBlockedUrlReason(
              latestSnap.activeTab.url,
              settings.blockedDomains,
            )
              ? latestSnap.activeTab
              : null;
          const primaryAttachedTab = hasExplicitTabs
            ? (resolvedAttachedTabs?.[0] ?? null)
            : attached
              ? safeActiveTab
              : null;
          let accepted: Awaited<ReturnType<typeof companionApi.openMessageStream>>;
          try {
            accepted = await companionApi.openMessageStream(
              currentAuth,
              {
                botId: msg.botId,
                threadId: msg.channelId,
                messageId: chat.streamId,
                text: msg.text,
                attached,
                attachedTab: primaryAttachedTab,
                ...(hasExplicitTabs ? { attachedTabs: resolvedAttachedTabs } : {}),
                ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
              },
              controller.signal,
            );
          } catch (error) {
            cleanupCurrentChat();
            return {
              ok: false,
              error: controller.signal.aborted
                ? "已取消发送。"
                : error instanceof Error && error.message
                  ? error.message
                  : "发送消息失败。",
            };
          }
          if (auth !== currentAuth || chats.get(activeThreadKey) !== chat) {
            cleanupCurrentChat();
            controller.abort();
            return { ok: false, error: auth ? "会话已切换。" : "尚未登录。" };
          }
          const channelId = accepted.threadId || activeThreadKey;
          if (channelId !== activeThreadKey) {
            cleanupCurrentChat();
            activeThreadKey = channelId;
            chat.threadId = channelId;
            chats.set(activeThreadKey, chat);
          }
          chat.runId = accepted.runId;
          if (attached) {
            controllingChat = chat;
            currentPhaseBadge =
              msg.text.slice(0, 14) ||
              (msg.attachments?.length ? `附件(${msg.attachments.length})` : "");
            liveCard = null;
          }
          let terminal = false;
          const publish = (event: Record<string, unknown>) => {
            if (
              terminal ||
              controller.signal.aborted ||
              chats.get(activeThreadKey) !== chat
            ) {
              return;
            }
            if (event.threadId && event.threadId !== channelId) return;
            if (event.type === "CUSTOM" && event.name === "chisabot.execution") {
              const execution = (event.value as { runId?: unknown } | undefined)
                ?.runId;
              if (typeof execution === "string" && execution) {
                chat.runId = execution;
              }
            }
            terminal = event.type === "RUN_FINISHED" || event.type === "RUN_ERROR";
            broadcastToPanels({
              type: "CHAT_STREAM_EVENT",
              channelId,
              streamId: chat.streamId,
              runId: chat.runId,
              event,
            });
          };
          void accepted
            .consume(publish)
            .catch((error) => {
              publish({
                type: "RUN_ERROR",
                interrupted: true,
                message:
                  error instanceof Error && error.message
                    ? error.message
                    : "响应流中断。",
              });
            })
            .finally(() => {
              if (chats.get(activeThreadKey) !== chat) return;
              publish({
                type: "RUN_ERROR",
                interrupted: true,
                message: "消息已接收，正在同步回复。",
              });
              chats.delete(activeThreadKey);
              if (controllingChat !== chat) return;
              if (liveCard) {
                liveCard = { ...liveCard, running: false };
                broadcastToPanels({
                  type: "LIVE_CARD_UPDATE",
                  ...cardOwner(),
                  card: liveCard,
                });
              }
              controllingChat = null;
              wakeYieldWaiters(false);
              if (session.state === "controlling") {
                dispatchSession({ type: "turn_complete" });
                void syncHudOnTabs();
              } else if (
                session.state === "yielded_to_human" ||
                session.state === "awaiting_approval"
              ) {
                void detachAllAndClearHud({
                  stopRemoteRun: false,
                  event: { type: "detach", reason: "user_close_hud" },
                });
              }
            });
          return { ok: true, streamId: chat.streamId, runId: chat.runId, channelId };
        }
        case "PANEL_STOP_RUN": {
          if (!auth || !msg.channelId) return { ok: false, error: "没有可停止的回合。" };
          const chat = chats.get(msg.channelId);
          if (chat && (chat.botId !== msg.botId || (msg.streamId && msg.streamId !== chat.streamId)
              || (msg.runId && msg.runId !== chat.runId))) return { ok: true, stopped: false };
          if (!chat && !msg.runId) return { ok: false, error: "请重新打开这段对话，确认当前回合。" };
          const outcome = await companionApi.stopRun(auth, {
            ...(chat ? remoteTarget(chat) : { threadId: msg.channelId, runId: msg.runId }),
            detach: false,
          });
          if (outcome?.stopped === false) return { ok: true, stopped: false };
          if (chat && chats.get(msg.channelId) === chat) {
            chat.controller.abort();
            broadcastToPanels({ type: "CHAT_STREAM_EVENT", channelId: msg.channelId, streamId: chat.streamId, runId: chat.runId, event: { type: "RUN_FINISHED" } });
          }
          return { ok: true };
        }
        case "PANEL_OPEN_VOICE": {
          if (!auth) return { ok: false, error: "尚未登录。" };
          const botQuery = msg.botId
            ? `?agent=${encodeURIComponent(msg.botId)}&voice=1`
            : "?voice=1";
          await api.tabs.create({
            url: `${auth.serverUrl}/channel/new${botQuery}`,
            active: true,
          });
          return { ok: true };
        }
        default:
          return { ok: false, error: "未知消息类型。" };
      }
    };

    void handleAsync()
      .then((res) => sendResponse(res))
      .catch((error) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    return true;
  };
  api.runtime.onMessage.addListener(handleRuntimeMessage);

  // ---- 后台异步恢复状态（不阻塞上述同步监听器注册） ----

  const readyPromise = (async () => {
    const [loadedAuth, rawSettingsRecord] = await Promise.all([
      storage.loadAuth().catch(() => null),
      api.storage.local.get(SETTINGS_KEY).catch(() => ({})),
    ]);
    const rawSettings = (rawSettingsRecord as Record<string, unknown>)[
      SETTINGS_KEY
    ];
    hasLocalAppearance = Boolean(
      rawSettings &&
        typeof rawSettings === "object" &&
        "appearance" in rawSettings &&
        (rawSettings as { appearance?: unknown }).appearance &&
        typeof (rawSettings as { appearance?: unknown }).appearance ===
          "object",
    );
    const loadedSettings = normalizeSettings(rawSettings);
    auth = loadedAuth;
    settings = loadedSettings;
    tabGroups.setAttached(settings.attachedByDefault);
    session = createInitialBrowserCompanionSession({
      sessionId: session.sessionId,
      deviceId: auth?.deviceId ?? null,
      botId: settings.selectedBotId,
      botName: session.botName ?? "ChisaBot",
      attached: settings.attachedByDefault,
      allowRemoteDispatch: settings.allowRemoteDispatch,
      updatedAt: Date.now(),
    });

    try {
      await api.sidePanel?.setPanelBehavior?.({
        openPanelOnActionClick: true,
      });
    } catch {
      // 某些旧版 Chromium 回退至 action.onClicked
    }

    await tabGroups.refreshActiveTab();
    if (auth) {
      wsClient.start();
    }
    pushStateSnapshot();
  })();

  function dispose() {
    wsClient.stop();
    tabGroups.dispose();
    cdp.dispose();
    api.runtime.onInstalled.removeListener(handleInstalled);
    api.runtime.onStartup?.removeListener(handleStartup);
    api.alarms?.onAlarm.removeListener(handleAlarm);
    if (typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("online", handleOnline);
    }
    api.webNavigation?.onCommitted?.removeListener(handleNavigationCommitted);
    api.action?.onClicked.removeListener(handleActionClick);
    api.contextMenus?.onClicked.removeListener(handleContextMenuClick);
    api.commands?.onCommand.removeListener(handleCommand);
    api.runtime.onConnect.removeListener(handleConnect);
    api.runtime.onMessage.removeListener(handleRuntimeMessage);
  }

  return {
    readyPromise,
    dispose,
    getRuntimeState: buildRuntimeState,
    getActiveThreadId: () => controllingChat?.threadId ?? null,
    getPendingQuickActions: () => [...pendingQuickActions],
  };
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  initializeBackgroundRuntime();
}
