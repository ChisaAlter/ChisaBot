import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CompanionBootstrapResponse,
  CompanionThreadResponse,
} from "../background/companion-api";
import { defaultSettings } from "../background/storage";
import type { ChromePort } from "../types/chrome";
import type {
  AppearancePrefs,
  BotSummary,
  BrowserLiveCardState,
  ChatMessageItem,
  CompanionLocalSettings,
  CompanionRuntimeState,
  ComposerAttachment,
  DetectedChisaBotTab,
  OpenTabOption,
  PanelPushMessage,
  PanelRequestMessage,
  PendingQuickAction,
  TabContextSummary,
  ThreadSummary,
} from "../types/protocol";
import { ApprovalCard } from "./components/ApprovalCard";
import { BotDrawer } from "./components/BotDrawer";
import { BrowserLiveCard } from "./components/BrowserLiveCard";
import { ChatComposer } from "./components/ChatComposer";
import { LoginView } from "./components/LoginView";
import { SettingsPopover } from "./components/SettingsPopover";
import { TopBar } from "./components/TopBar";
import { SimpleMarkdown } from "./markdown";

const INITIAL_RUNTIME: CompanionRuntimeState = {
  auth: null,
  wsState: "offline",
  wsError: null,
  sessionState: "idle",
  attached: true,
  activeTab: null,
  attachedTabIds: [],
  attachedTabs: [],
  controlledTabIds: [],
  tabGroupId: null,
  tabGroupBotName: null,
  activeBotId: null,
  activeBotName: "ChisaBot",
  activeBotAvatarUrl: null,
  currentStepLabel: null,
  currentPhaseBadge: null,
  latestScreenshotDataUrl: null,
  latestScreenshotTabId: null,
  latestScreenshotUrl: null,
  latestScreenshotTitle: null,
  yieldReason: null,
  yieldReasonCode: null,
  pendingApprovals: [],
  settings: defaultSettings(),
};

const QUICK_PROMPTS = [
  "总结当前网页的核心内容",
  "检查这个页面上的异常或告警",
  "帮我提取当前页面的关键数据表格",
];

function applyAppearanceToDocument(appearance: AppearancePrefs) {
  const root = document.documentElement;
  root.setAttribute("data-theme", appearance.theme);
  root.setAttribute("data-material", appearance.material);

  const prefersDark =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDark =
    appearance.colorMode === "dark" ||
    (appearance.colorMode === "system" && prefersDark);
  root.classList.toggle("dark", isDark);
}

async function rpc<T = { ok: boolean; error?: string }>(
  message: PanelRequestMessage,
): Promise<T> {
  return chrome.runtime.sendMessage<T>(message);
}

function normalizeHistoryMessages(
  rawMessages: Array<Record<string, unknown>>,
): ChatMessageItem[] {
  const out: ChatMessageItem[] = [];
  for (let i = 0; i < rawMessages.length; i += 1) {
    const item = rawMessages[i];
    if (!item) continue;
    const roleRaw = String(item.role ?? "");
    if (roleRaw !== "user" && roleRaw !== "assistant") continue;
    let content = "";
    const msgAttachments: ComposerAttachment[] = [];
    if (typeof item.content === "string") {
      content = item.content;
    } else if (Array.isArray(item.content)) {
      content = item.content
        .map((part, partIdx) => {
          if (typeof part === "string") return part;
          if (part && typeof part === "object") {
            const p = part as Record<string, unknown>;
            if (
              p.type === "image" &&
              p.source &&
              typeof p.source === "object"
            ) {
              const src = p.source as Record<string, unknown>;
              const meta =
                p.metadata && typeof p.metadata === "object"
                  ? (p.metadata as Record<string, unknown>)
                  : null;
              const name =
                typeof meta?.filename === "string" && meta.filename
                  ? meta.filename
                  : `图片-${partIdx + 1}.png`;
              if (
                src.type === "data" &&
                typeof src.value === "string" &&
                typeof src.mimeType === "string"
              ) {
                msgAttachments.push({
                  id: `hist-att-${i}-${partIdx}`,
                  name,
                  mimeType: src.mimeType,
                  data: src.value,
                  sizeBytes: Math.floor((src.value.length * 3) / 4),
                  previewUrl: `data:${src.mimeType};base64,${src.value}`,
                  kind: "image",
                });
              }
              return "";
            }
            if ("text" in p) {
              return String(p.text ?? "");
            }
          }
          return "";
        })
        .join("");
    }
    if (!content.trim() && msgAttachments.length === 0) continue;
    out.push({
      id:
        typeof item.id === "string" && item.id
          ? item.id
          : `hist-${roleRaw}-${i}-${content.slice(0, 8)}`,
      role: roleRaw,
      content,
      ...(msgAttachments.length > 0 ? { attachments: msgAttachments } : {}),
      createdAt:
        typeof item.createdAt === "string"
          ? item.createdAt
          : new Date().toISOString(),
    });
  }
  return out;
}

type PanelTurn = {
  threadId: string;
  streamId?: string;
  runId?: string;
  /** Events can arrive on the port before the send RPC has returned its receipt. */
  early?: Record<string, unknown>[];

};

export function App() {
  const [runtime, setRuntime] =
    useState<CompanionRuntimeState>(INITIAL_RUNTIME);
  const [detectedTabs, setDetectedTabs] = useState<DetectedChisaBotTab[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [selectedBot, setSelectedBot] = useState<BotSummary | null>(null);
  const [draftThreads, setDraftThreads] = useState<ThreadSummary[]>([]);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [liveCard, setLiveCard] = useState<BrowserLiveCardState | null>(null);
  const [running, setRunning] = useState(false);
  const [bootstrapStatus, setBootstrapStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [threadStatus, setThreadStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [threadError, setThreadError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<{
    message: string;
    retryText: string;
    retryAttachments?: ComposerAttachment[];
  } | null>(null);
  const [clearDraftToken, setClearDraftToken] = useState<{
    seq: number;
    text: string;
    attachmentIds?: readonly string[];
  } | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSyncError, setSettingsSyncError] = useState<string | null>(
    null,
  );
  const [settingsSyncing, setSettingsSyncing] = useState(false);
  const [quickActionNotice, setQuickActionNotice] = useState<string | null>(
    null,
  );
  const [pendingActions, setPendingActions] = useState<PendingQuickAction[]>(
    [],
  );
  const [prefillAction, setPrefillAction] = useState<PendingQuickAction | null>(
    null,
  );
  const drawerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const bootstrappedRef = useRef<string | null>(null);
  const bootstrapReqRef = useRef(0);
  const threadReqRef = useRef(0);
  const turnRef = useRef<PanelTurn | null>(null);
  const [syncTurn, setSyncTurn] = useState<PanelTurn | null>(null);
  const runningRef = useRef(running);
  runningRef.current = running;
  const settingsSyncReqRef = useRef(0);
  const lastThreadRequestRef = useRef<{
    bot: BotSummary;
    channelId?: string;
    fresh: boolean;
  } | null>(null);
  const selectedBotIdRef = useRef<string | null>(
    runtime.settings.selectedBotId,
  );
  selectedBotIdRef.current = runtime.settings.selectedBotId;
  const prevWsStateRef = useRef(runtime.wsState);
  const handledActionIdsRef = useRef<Set<string>>(new Set());
  const lastSubmittedPromptRef = useRef<{
    text: string;
    attachments?: ComposerAttachment[];
  } | null>(null);

  const refreshDetectedTabs = useCallback(async () => {
    setDetecting(true);
    try {
      const resp = await rpc<{ ok: boolean; tabs?: DetectedChisaBotTab[] }>({
        type: "PANEL_DETECT_TABS",
      });
      if (resp.ok && Array.isArray(resp.tabs)) {
        setDetectedTabs(resp.tabs);
      }
    } finally {
      setDetecting(false);
    }
  }, []);

  const openBotThread = useCallback(
    async (bot: BotSummary, channelId?: string, fresh = false) => {
      const reqId = ++threadReqRef.current;
      lastThreadRequestRef.current = { bot, channelId, fresh };
      turnRef.current = null;
      setSyncTurn(null);
      setQuickActionNotice(null);
      setClearDraftToken(null);
      setPrefillAction(null);
      setSelectedBot(bot);
      setThreadStatus("loading");
      setThreadError(null);
      setSendError(null);
      lastSubmittedPromptRef.current = null;
      setMessages([]);
      setActiveThreadId(null);
      setRunning(false);
      setLiveCard(null);
      try {
        await rpc({
          type: "PANEL_SELECT_BOT",
          botId: bot.id,
          botName: bot.name,
          botAvatarUrl: bot.avatarUrl ?? null,
        });
        if (reqId !== threadReqRef.current) return;
        const resp = await rpc<{
          ok: boolean;
          error?: string;
          thread?: CompanionThreadResponse;
        }>({
          type: "PANEL_OPEN_THREAD",
          botId: bot.id,
          ...(channelId && !fresh ? { channelId } : {}),
          ...(fresh ? { fresh: true } : {}),
        });
        if (reqId !== threadReqRef.current) return;
        if (!resp.ok || !resp.thread) {
          setThreadStatus("error");
          setThreadError(resp.error || "加载对话历史失败，请重试。");
          return;
        }
        const threadId = resp.thread.threadId || resp.thread.channelId;
        turnRef.current = {
          threadId, runId: resp.thread.runId, streamId: resp.thread.streamId,
        };
        if (resp.thread.running) setSyncTurn(turnRef.current);
        lastThreadRequestRef.current = {bot, channelId: threadId, fresh: false};
        setActiveThreadId(threadId);
        setThreads(resp.thread.history ?? []);
        setMessages(normalizeHistoryMessages(resp.thread.messages ?? []));
        setRunning(resp.thread.running);
        setThreadStatus("ready");
        setThreadError(null);
      } catch (err) {
        if (reqId !== threadReqRef.current) return;
        setThreadStatus("error");
        setThreadError(
          err instanceof Error && err.message
            ? err.message
            : "加载对话历史失败，请重试。",
        );
      }
    },
    [],
  );

  const loadBootstrap = useCallback(async () => {
    const reqId = ++bootstrapReqRef.current;
    setBootstrapStatus("loading");
    setBootstrapError(null);
    try {
      const resp = await rpc<{
        ok: boolean;
        error?: string;
        data?: CompanionBootstrapResponse;
      }>({ type: "PANEL_BOOTSTRAP" });
      if (reqId !== bootstrapReqRef.current) return;
      if (!resp.ok || !resp.data) {
        bootstrappedRef.current = null;
        setBootstrapStatus("error");
        setBootstrapError(resp.error || "加载助手列表失败，请重试。");
        return;
      }
      const list = resp.data.bots;
      setBots(list);
      setBootstrapStatus("ready");
      setBootstrapError(null);
      const chosen =
        list.find((b) => b.id === selectedBotIdRef.current) ??
        list.find((b) => b.id === resp.data?.defaultBotId) ??
        list[0] ??
        null;
      if (chosen) {
        await openBotThread(chosen);
      } else {
        setSelectedBot(null);
        setThreads([]);
        setActiveThreadId(null);
        setMessages([]);
        setThreadStatus("ready");
        setThreadError(null);
      }
    } catch (err) {
      if (reqId !== bootstrapReqRef.current) return;
      bootstrappedRef.current = null;
      setBootstrapStatus("error");
      setBootstrapError(
        err instanceof Error && err.message
          ? err.message
          : "加载助手列表失败，请重试。",
      );
    }
  }, [openBotThread]);

  const handleStreamEvent = useCallback((event: Record<string, unknown>) => {
    const type = String(event.type ?? "");
    if (type === "TEXT_MESSAGE_CONTENT") {
      const delta = String(event.delta ?? "");
      const msgId = String(event.messageId ?? `assistant-${Date.now()}`);
      if (!delta) return;
      setMessages((prev) => {
        const existingIdx = prev.findIndex((m) => m.id === msgId);
        if (existingIdx >= 0) {
          return prev.map((m, idx) =>
            idx === existingIdx
              ? { ...m, content: m.content + delta, streaming: true }
              : m,
          );
        }
        return [
          ...prev,
          {
            id: msgId,
            role: "assistant",
            content: delta,
            createdAt: new Date().toISOString(),
            streaming: true,
          },
        ];
      });
      return;
    }

    if (type === "TEXT_MESSAGE_END") {
      const msgId = String(event.messageId ?? "");
      setMessages((prev) =>
        prev.map((m) => (m.id === msgId ? { ...m, streaming: false } : m)),
      );
      return;
    }

    if (type === "RUN_FINISHED") {
      setRunning(false);
      setMessages((prev) => prev.map((m) => ({ ...m, streaming: false })));
      return;
    }

    if (type === "RUN_ERROR") {
      if (event.interrupted && turnRef.current) {
        setSyncTurn(turnRef.current);
        return;
      }
      setRunning(false);
      const errMsg = String(event.message ?? "执行出错，请稍后重试。");
      const lastPrompt = lastSubmittedPromptRef.current;
      setMessages((prev) => {
        const fallbackUserMsg = !lastPrompt
          ? [...prev].reverse().find((m) => m.role === "user")
          : undefined;
        const retryText = lastPrompt?.text ?? fallbackUserMsg?.content;
        const retryAttachments =
          lastPrompt?.attachments ?? fallbackUserMsg?.attachments;
        return [
          ...prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
          {
            id: `err-${Date.now()}`,
            role: "assistant",
            content: errMsg,
            createdAt: new Date().toISOString(),
            error: errMsg,
            ...(retryText ? { retryText } : {}),
            ...(retryAttachments && retryAttachments.length > 0
              ? { retryAttachments }
              : {}),
          },
        ];
      });
    }
  }, []);

  // Reopening a running thread may have missed its first chunks (or the entire original port).
  // Replace that partial view only with the server's settled history for this exact selection.
  useEffect(() => {
    const turn = turnRef.current;
    if (!turn || syncTurn !== turn || !selectedBot || !activeThreadId || threadStatus !== "ready") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const result = await rpc<{ ok: boolean; thread?: CompanionThreadResponse }>({
        type: "PANEL_OPEN_THREAD", botId: selectedBot.id, channelId: activeThreadId, refreshOnly: true,
      }).catch(() => null);
      if (cancelled || turnRef.current !== turn) return;
      if (!result?.thread || result.thread.threadId !== activeThreadId) {
        setThreadError("消息已接收，暂时无法同步回复。请重新加载这段对话。");
        setThreadStatus("error");
        setSyncTurn(null);
        return;
      }
      if (!result.thread.running) {
        setSyncTurn(null);
        setMessages(normalizeHistoryMessages(result.thread.messages ?? []));
        setRunning(false);
        return;
      }
      // Reconnection may have occurred between turns. A newly active turn
      // must have its own visible history and stop target.
      if (result.thread.runId && result.thread.runId !== turn.runId) {
        turn.runId = result.thread.runId;
        turn.streamId = result.thread.streamId;
        setMessages(normalizeHistoryMessages(result.thread.messages ?? []));
      }
      if (!running) setRunning(true);
      timer = setTimeout(refresh, 2500);
    };
    timer = setTimeout(refresh, running ? 2500 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [activeThreadId, selectedBot, running, threadStatus, syncTurn]);

  // 建立与 Service Worker 的长连接，接收状态同步与实时事件；SW 回收断连后自动指数退避重连
  useEffect(() => {
    let mounted = true;
    let activePort: ChromePort | null = null;
    let activeCleanup: (() => void) | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;

    const scheduleReconnect = () => {
      if (!mounted || reconnectTimer !== null) return;
      const delayMs = Math.min(5_000, 250 * 2 ** Math.min(reconnectAttempt, 4));
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectPort(true);
      }, delayMs);
    };

    const connectPort = (isReconnect: boolean) => {
      if (!mounted) return;
      let port: ChromePort;
      try {
        port = chrome.runtime.connect({ name: "sidepanel" });
      } catch {
        scheduleReconnect();
        return;
      }

      activePort = port;
      let snapshotReceived = false;
      let reconciled = false;

      const reconcileActiveTurn = () => {
        if (!isReconnect || reconciled || !mounted) return;
        reconciled = true;
        const activeTurn = turnRef.current;
        if (runningRef.current && activeTurn && !activeTurn.early) {
          setSyncTurn(activeTurn);
        }
      };

      const onMessage = (raw: unknown) => {
        if (!mounted || activePort !== port) return;
        const msg = raw as PanelPushMessage | null;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "STATE_SNAPSHOT") {
          snapshotReceived = true;
          reconnectAttempt = 0;
          setRuntime(msg.state);
          reconcileActiveTurn();
        } else if (
          msg.type === "LIVE_CARD_UPDATE" ||
          msg.type === "CHAT_STREAM_EVENT"
        ) {
          const turn = turnRef.current;
          if (!turn || (msg.channelId && msg.channelId !== turn.threadId)) {
            return;
          }
          if (msg.streamId && msg.streamId !== turn.streamId) return;
          if (msg.type === "LIVE_CARD_UPDATE") {
            if (msg.channelId || msg.card.botId === selectedBotIdRef.current) {
              setLiveCard(msg.card);
            }
            return;
          }
          if (
            msg.runId &&
            turn.runId &&
            turn.runId !== msg.runId &&
            !(
              msg.event.type === "CUSTOM" &&
              msg.event.name === "chisabot.execution"
            )
          ) {
            return;
          }
          if (msg.runId) turn.runId = msg.runId;
          if (turn.early) turn.early.push(msg.event);
          else handleStreamEvent(msg.event);
        } else if (msg.type === "PENDING_ACTION") {
          if (!handledActionIdsRef.current.has(msg.action.id)) {
            if (msg.action.error) {
              handledActionIdsRef.current.add(msg.action.id);
              setQuickActionNotice(msg.action.error);
              void rpc({
                type: "PANEL_ACK_PENDING_ACTION",
                actionId: msg.action.id,
              });
            } else {
              setPendingActions((prev) =>
                prev.some((item) => item.id === msg.action.id)
                  ? prev
                  : [...prev, msg.action],
              );
            }
          }
        }
      };

      const detachListeners = () => {
        port.onMessage.removeListener(onMessage);
        port.onDisconnect?.removeListener(onDisconnect);
      };

      const onDisconnect = () => {
        detachListeners();
        if (activePort === port) {
          activePort = null;
          activeCleanup = null;
        }
        if (mounted) {
          scheduleReconnect();
        }
      };

      activeCleanup = () => {
        detachListeners();
        try {
          port.disconnect();
        } catch {
          // 忽略已断开的端口异常
        }
      };

      port.onMessage.addListener(onMessage);
      port.onDisconnect?.addListener(onDisconnect);
      void rpc<{ ok: boolean; state?: CompanionRuntimeState }>({
        type: "PANEL_GET_STATE",
      })
        .then((res) => {
          if (!mounted || activePort !== port) return;
          if (res?.ok && res.state) {
            reconnectAttempt = 0;
            if (!snapshotReceived) {
              setRuntime(res.state);
            }
            reconcileActiveTurn();
          }
        })
        .catch(() => {});
    };

    connectPort(false);

    return () => {
      mounted = false;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      activeCleanup?.();
      activeCleanup = null;
      activePort = null;
    };
  }, [handleStreamEvent]);

  // 应用 ChisaBot 六套主题 × 深浅色 × 三档材质
  useEffect(() => {
    applyAppearanceToDocument(runtime.settings.appearance);
    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    if (!mq || runtime.settings.appearance.colorMode !== "system") {
      return undefined;
    }
    const listener = () =>
      applyAppearanceToDocument(runtime.settings.appearance);
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, [runtime.settings.appearance]);

  // 未登录时探测已打开的 ChisaBot 标签；已登录时自动拉取 bootstrap，恢复在线时自动重试失败的 bootstrap
  useEffect(() => {
    const prevWsState = prevWsStateRef.current;
    prevWsStateRef.current = runtime.wsState;

    const tokenKey = runtime.auth && `${runtime.auth.serverUrl}:${runtime.auth.deviceId}`;
    const switched = Boolean(bootstrappedRef.current && bootstrappedRef.current !== tokenKey);
    if (!tokenKey || switched) {
      bootstrappedRef.current = null;
      setDraftThreads([]);
      setDrawerOpen(false);
      setSettingsOpen(false);
      handledActionIdsRef.current.clear();
      bootstrapReqRef.current += 1;
      threadReqRef.current += 1;
      turnRef.current = null;
      setSyncTurn(null);
      lastThreadRequestRef.current = null;
      setClearDraftToken(null);
      setPrefillAction(null);
      setPendingActions([]);
      setBootstrapStatus("idle");
      setBootstrapError(null);
      setThreadStatus("idle");
      setThreadError(null);
      setSendError(null);
      lastSubmittedPromptRef.current = null;
      setSettingsSyncError(null);
      setSettingsSyncing(false);
      setQuickActionNotice(null);
      setBots([]);
      setSelectedBot(null);
      setThreads([]);
      setActiveThreadId(null);
      setMessages([]);
      setLiveCard(null);
      setRunning(false);
      if (!tokenKey) {
        void refreshDetectedTabs();
        return;
      }
    }

    const becameOnline =
      prevWsState !== "online" && runtime.wsState === "online";

    if (bootstrappedRef.current === tokenKey) return;

    if (switched || bootstrapStatus === "idle") {
      bootstrappedRef.current = tokenKey;
      void loadBootstrap();
      return;
    }

    if (bootstrapStatus === "error" && becameOnline) {
      bootstrappedRef.current = tokenKey;
      void loadBootstrap();
    }
  }, [
    runtime.auth,
    runtime.wsState,
    bootstrapStatus,
    loadBootstrap,
    refreshDetectedTabs,
  ]);

  // 新消息或实时进度变化时自动贴底（使用 instant 禁止平滑滚抖动）
  const scrollSignal = `${messages.length}:${liveCard?.stepLabel ?? ""}:${runtime.pendingApprovals.length}`;
  useEffect(() => {
    if (!scrollSignal) return;
    feedEndRef.current?.scrollIntoView({ behavior: "instant" });
  }, [scrollSignal]);

  const handleRetryBootstrap = useCallback(() => {
    if (!runtime.auth) return;
    const tokenKey = `${runtime.auth.serverUrl}:${runtime.auth.deviceId}`;
    bootstrappedRef.current = tokenKey;
    void loadBootstrap();
  }, [runtime.auth, loadBootstrap]);

  const handleRetryThread = useCallback(() => {
    const last = lastThreadRequestRef.current;
    const targetBot = last?.bot ?? selectedBot ?? bots[0] ?? null;
    if (!targetBot) return;
    void openBotThread(targetBot, last?.channelId, last?.fresh ?? false);
  }, [selectedBot, bots, openBotThread]);

  const handleLogout = useCallback(() => {
    setSettingsOpen(false);
    setDrawerOpen(false);
    setMessages([]);
    setLiveCard(null);
    setSendError(null);
    lastSubmittedPromptRef.current = null;
    setSettingsSyncError(null);
    setSettingsSyncing(false);
    setQuickActionNotice(null);
    void rpc({ type: "PANEL_LOGOUT" });
  }, []);

  const handleReconnect = useCallback(async () => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      await rpc({ type: "PANEL_RECONNECT" });
    } finally {
      setReconnecting(false);
    }
  }, [reconnecting]);

  const handleListOpenTabs = useCallback(async (): Promise<OpenTabOption[]> => {
    const resp = await rpc<{ ok: boolean; tabs?: OpenTabOption[] }>({
      type: "PANEL_LIST_OPEN_TABS",
    });
    return resp?.ok && Array.isArray(resp.tabs) ? resp.tabs : [];
  }, []);

  const handleChangeAttachedTabs = useCallback(
    (nextTabs: TabContextSummary[]) => {
      setRuntime((prev) => ({
        ...prev,
        attached: nextTabs.length > 0,
        attachedTabIds: nextTabs.map((item) => item.tabId),
        attachedTabs: nextTabs,
      }));
      void rpc({
        type: "PANEL_SET_ATTACHED_TABS",
        tabIds: nextTabs.map((item) => item.tabId),
      });
    },
    [],
  );

  const handleSend = useCallback(
    async (
      text: string,
      attachments?: ComposerAttachment[],
      attachedTabs?: TabContextSummary[],
    ): Promise<boolean> => {
      const clean = text.trim();
      const hasAttachments = Boolean(attachments && attachments.length > 0);
      if (!clean && !hasAttachments) return false;
      const botId = selectedBot?.id ?? bots[0]?.id;
      if (!botId) {
        setSendError({
          message: "助手尚未就绪，请先等待加载完成或重试。",
          retryText: clean,
          ...(hasAttachments ? { retryAttachments: attachments } : {}),
        });
        return false;
      }
      if (!activeThreadId || threadStatus !== "ready" || running || turnRef.current?.early) return false;
      const streamId = crypto.randomUUID();
      const turn: PanelTurn = { threadId: activeThreadId, streamId, early: [] };
      turnRef.current = turn;
      setSyncTurn(null);
      setSendError(null);
      setLiveCard(null);
      setRunning(true);
      try {
        const resp = await rpc<{ ok: boolean; error?: string; runId?: string; streamId?: string }>({
          type: "PANEL_SEND_MESSAGE",
          botId,
          channelId: activeThreadId,
          streamId,
          text: clean,
          ...(attachments && attachments.length > 0
            ? {
                attachments: attachments.map((att) => ({
                  name: att.name,
                  mimeType: att.mimeType,
                  data: att.data,
                  sizeBytes: att.sizeBytes,
                })),
              }
            : {}),
          ...(attachedTabs !== undefined ? { attachedTabs } : {}),
        });
        if (turnRef.current !== turn) return resp?.ok === true;
        const early = turn.early ?? [];
        turn.early = undefined;
        if (!resp?.ok) {
          setRunning(false);
          setSendError({
            message: resp?.error || "发送消息失败，请重试。",
            retryText: clean,
            ...(hasAttachments ? { retryAttachments: attachments } : {}),
          });
          return false;
        }
        turn.runId ??= resp.runId;
        lastSubmittedPromptRef.current = {
          text: clean,
          ...(hasAttachments ? { attachments } : {}),
        };
        setMessages((prev) => [
          ...prev,
          {
            id: streamId,
            role: "user",
            content: clean,
            ...(hasAttachments ? { attachments } : {}),
            createdAt: new Date().toISOString(),
          },
        ]);
        for (const event of early) handleStreamEvent(event);
        return true;
      } catch (err) {
        if (turnRef.current !== turn) return false;
        turn.early = undefined;
        setRunning(false);
        setSendError({
          message:
            err instanceof Error && err.message
              ? err.message
              : "发送消息失败，请重试。",
          retryText: clean,
          ...(hasAttachments ? { retryAttachments: attachments } : {}),
        });
        return false;
      }
    },
    [selectedBot, bots, activeThreadId, threadStatus, running, handleStreamEvent],
  );

  const handleRetrySend = useCallback(async () => {
    if (!sendError) return;
    const { retryText, retryAttachments } = sendError;
    const selection = threadReqRef.current;
    const ok = await handleSend(retryText, retryAttachments);
    if (ok && selection === threadReqRef.current) {
      setClearDraftToken((prev) => ({
        seq: (prev?.seq ?? 0) + 1,
        text: retryText,
        attachmentIds: retryAttachments?.map((att) => att.id),
      }));
    }
  }, [sendError, handleSend]);

  const handleRetryErrorBubble = useCallback(
    async (msg: ChatMessageItem) => {
      const retryText = msg.retryText ?? "";
      const retryAttachments = msg.retryAttachments;
      if (
        !retryText.trim() &&
        (!retryAttachments || retryAttachments.length === 0)
      ) {
        return;
      }
      await handleSend(retryText, retryAttachments);
    },
    [handleSend],
  );

  // 消费后台挂起的快捷动作（右键菜单 / 快捷键 / 划词工具栏）
  useEffect(() => {
    if (
      !runtime.auth ||
      runtime.wsState === "revoked" ||
      bootstrapStatus !== "ready" ||
      threadStatus !== "ready" ||
      !activeThreadId ||
      running ||
      pendingActions.length === 0
    ) {
      return;
    }
    const botId = selectedBot?.id ?? bots[0]?.id;
    if (!botId) return;
    const next = pendingActions[0];
    if (!next) return;
    if (handledActionIdsRef.current.has(next.id)) {
      setPendingActions((prev) => prev.slice(1));
      return;
    }
    handledActionIdsRef.current.add(next.id);
    setPendingActions((prev) => prev.slice(1));
    void rpc({ type: "PANEL_ACK_PENDING_ACTION", actionId: next.id });

    if (next.autoSend) {
      const needsAttach = !runtime.attached;
      const selectionSeq = threadReqRef.current;
      void (async () => {
        if (needsAttach) {
          await rpc({ type: "PANEL_SET_ATTACHED", attached: true }).catch(
            () => {},
          );
        }
        if (threadReqRef.current !== selectionSeq) return;
        await handleSend(next.prompt, next.attachments);
      })();
    } else {
      setPrefillAction(next);
    }
  }, [
    runtime.auth,
    runtime.wsState,
    runtime.attached,
    bootstrapStatus,
    threadStatus,
    activeThreadId,
    running,
    pendingActions,
    selectedBot,
    bots,
    handleSend,
  ]);

  const handleCaptureScreenshot = useCallback(
    async (
      mode: "viewport" | "full_page",
    ): Promise<ComposerAttachment | null> => {
      const resp = await rpc<{
        ok: boolean;
        attachment?: ComposerAttachment;
        error?: string;
      }>({
        type: "PANEL_CAPTURE_SCREENSHOT",
        mode,
      });
      if (!resp.ok || !resp.attachment) {
        throw new Error(resp.error || "页面截图失败，请稍后重试。");
      }
      return resp.attachment;
    },
    [],
  );

  const handleStop = useCallback(async () => {
    const turn = turnRef.current;
    if (!turn || !selectedBot || turn.early) return;
    const resp = await rpc<{ok: boolean; error?: string; stopped?: boolean}>({
      type: "PANEL_STOP_RUN",
      botId: selectedBot.id,
      channelId: turn.threadId,
      streamId: turn.streamId,
      runId: turn.runId,
    }).catch(() => ({ ok: false, error: "停止失败，请重试。" }));
    if (turnRef.current !== turn) return;
    if (!resp.ok) {
      setQuickActionNotice(resp.error || "停止失败，请重试。");
      return;
    }
    if ("stopped" in resp && resp.stopped === false) {
      setSyncTurn(turn);
      return;
    }
    setRunning(false);
    setMessages((prev) => prev.map((m) => m.streaming ? { ...m, streaming: false } : m));
  }, [selectedBot]);

  const handleUpdateSettings = useCallback(
    (patch: Partial<CompanionLocalSettings>) => {
      const reqId = ++settingsSyncReqRef.current;
      setRuntime((prev) => ({
        ...prev,
        settings: {
          ...prev.settings,
          ...patch,
          appearance: patch.appearance
            ? { ...prev.settings.appearance, ...patch.appearance }
            : prev.settings.appearance,
        },
      }));
      setSettingsSyncing(true);
      void rpc<{
        ok: boolean;
        settings?: CompanionLocalSettings;
        syncError?: string;
        error?: string;
      }>({ type: "PANEL_UPDATE_SETTINGS", patch })
        .then((resp) => {
          if (reqId !== settingsSyncReqRef.current) return;
          if (!resp?.ok) {
            setSettingsSyncError(
              resp?.error || "设置已在本地生效，但同步到服务器失败，请重试。",
            );
            return;
          }
          setSettingsSyncError(resp.syncError ?? null);
        })
        .catch((err) => {
          if (reqId !== settingsSyncReqRef.current) return;
          setSettingsSyncError(
            err instanceof Error && err.message
              ? err.message
              : "设置已在本地生效，但同步到服务器失败，请重试。",
          );
        })
        .finally(() => {
          if (reqId === settingsSyncReqRef.current) {
            setSettingsSyncing(false);
          }
        });
    },
    [],
  );

  const handleRetrySettingsSync = useCallback(() => {
    handleUpdateSettings({
      tier: runtime.settings.tier,
      blockedDomains: runtime.settings.blockedDomains,
      allowRemoteDispatch: runtime.settings.allowRemoteDispatch,
    });
  }, [
    handleUpdateSettings,
    runtime.settings.tier,
    runtime.settings.blockedDomains,
    runtime.settings.allowRemoteDispatch,
  ]);

  const handleOpenTab = useCallback((tabId?: number, url?: string) => {
    if (typeof tabId === "number") {
      void rpc({ type: "PANEL_FOCUS_TAB", tabId });
      return;
    }
    if (url && /^https?:\/\//i.test(url)) {
      void chrome.tabs.create({ url, active: true });
    }
  }, []);

  if (!runtime.auth) {
    return (
      <div className="sp-shell">
        <LoginView
          detectedTabs={detectedTabs}
          detecting={detecting}
          onRefreshDetect={() => void refreshDetectedTabs()}
          onClaimTab={async (tab) => {
            const resp = await rpc<{ ok: boolean; error?: string }>({
              type: "PANEL_CLAIM_TAB",
              tabId: tab.tabId,
              origin: tab.origin,
            });
            if (!resp.ok) throw new Error(resp.error || "免密认领失败。");
          }}
          onLoginPassword={async (input) => {
            const resp = await rpc<{ ok: boolean; error?: string }>({
              type: "PANEL_LOGIN_PASSWORD",
              ...input,
            });
            if (!resp.ok) throw new Error(resp.error || "账号密码登录失败。");
          }}
          onLoginPairing={async (input) => {
            const resp = await rpc<{ ok: boolean; error?: string }>({
              type: "PANEL_LOGIN_PAIRING",
              ...input,
            });
            if (!resp.ok) throw new Error(resp.error || "配对码绑定失败。");
          }}
        />
      </div>
    );
  }

  const botName = selectedBot?.name || runtime.activeBotName || "ChisaBot";
  const liveStripLabel =
    liveCard?.running ? liveCard.stepLabel : null;
  const canSend =
    bootstrapStatus === "ready" && threadStatus === "ready" && Boolean(activeThreadId && selectedBot?.id);
  const showRevokedBanner = runtime.wsState === "revoked";
  const showOfflineBanner = runtime.wsState === "offline";

  return (
    <div className="sp-shell">
      <TopBar
        runtime={runtime}
        botName={botName}
        drawerTriggerRef={drawerTriggerRef}
        settingsTriggerRef={settingsTriggerRef}
        onOpenDrawer={() => setDrawerOpen(true)}
        onOpenVoice={() =>
          void rpc({ type: "PANEL_OPEN_VOICE", botId: selectedBot?.id })
        }
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {showRevokedBanner ? (
        <div className="sp-recovery-banner" data-tone="danger" role="alert">
          <span className="sp-recovery-text">
            {runtime.wsError || "设备令牌已被撤销或失效，请重新登录。"}
          </span>
          <div className="sp-yield-actions">
            <button
              type="button"
              className="sp-btn sp-btn-danger sp-btn-sm"
              onClick={handleLogout}
            >
              重新登录
            </button>
          </div>
        </div>
      ) : showOfflineBanner ? (
        <div className="sp-recovery-banner" data-tone="warn" role="status">
          <span className="sp-recovery-text">
            {runtime.wsError || "与服务器的实时连接已断开，请尝试重新连接。"}
          </span>
          <div className="sp-yield-actions">
            <button
              type="button"
              className="sp-btn sp-btn-primary sp-btn-sm"
              disabled={reconnecting}
              onClick={() => void handleReconnect()}
            >
              {reconnecting ? "重连中…" : "立即重连"}
            </button>
          </div>
        </div>
      ) : null}

      {runtime.sessionState === "yielded_to_human" ? (
        <div className="sp-yield-banner" role="status">
          <span>
            {runtime.yieldReason || `已暂停接管，完成操作后可交还给 ${botName}`}
          </span>
          <div className="sp-yield-actions">
            <button
              type="button"
              className="sp-btn sp-btn-primary sp-btn-sm"
              onClick={() => void rpc({ type: "PANEL_RESUME_CONTROL" })}
            >
              继续交给 {botName}
            </button>
            <button
              type="button"
              className="sp-btn sp-btn-sm"
              onClick={() => void rpc({ type: "PANEL_ABORT_CONTROL" })}
            >
              结束接管
            </button>
          </div>
        </div>
      ) : null}

      <main className="sp-feed">
        {bootstrapStatus === "loading" || bootstrapStatus === "idle" ? (
          <section className="sp-empty" data-surface="panel" role="status">
            <div className="sp-spinner" aria-hidden="true" />
            <h2 className="sp-empty-title">正在加载助手…</h2>
            <p className="sp-empty-desc">
              正在同步你的助手列表与对话上下文，请稍候。
            </p>
          </section>
        ) : bootstrapStatus === "error" ? (
          <section
            className="sp-empty sp-empty-error"
            data-surface="panel"
            role="alert"
          >
            <h2 className="sp-empty-title">加载助手失败</h2>
            <p className="sp-empty-desc">
              {bootstrapError || "无法连接到 ChisaBot 服务，请检查网络后重试。"}
            </p>
            <button
              type="button"
              className="sp-btn sp-btn-primary sp-btn-sm"
              onClick={handleRetryBootstrap}
            >
              重试
            </button>
          </section>
        ) : threadStatus === "loading" ? (
          <section className="sp-empty" data-surface="panel" role="status">
            <div className="sp-spinner" aria-hidden="true" />
            <h2 className="sp-empty-title">正在加载 {botName} 的对话…</h2>
            <p className="sp-empty-desc">请稍候，正在同步当前会话历史。</p>
          </section>
        ) : threadStatus === "error" ? (
          <div className="sp-inline-error" role="alert">
            <span className="sp-recovery-text">
              {threadError || "加载对话历史失败，请重试。"}
            </span>
            <button
              type="button"
              className="sp-btn sp-btn-sm"
              onClick={handleRetryThread}
            >
              重试
            </button>
          </div>
        ) : messages.length === 0 && !liveCard ? (
          <section className="sp-empty" data-surface="panel">
            <div className="sp-empty-avatar">
              {selectedBot?.avatarUrl ? (
                <img src={selectedBot.avatarUrl} alt={botName} />
              ) : (
                botName.slice(0, 1)
              )}
            </div>
            <h2 className="sp-empty-title">你好，我是 {botName}</h2>
            <p className="sp-empty-desc">
              {bots.length === 0
                ? "暂无可用助手，请先在 ChisaBot 中创建或配置助手。"
                : runtime.attached
                  ? "已附着当前浏览器页面。直接提问，我会在专属标签组中与你协作浏览。"
                  : "当前未附着网页。打开下方附着开关即可让我读取或操作当前标签页。"}
            </p>
            {bots.length > 0 ? (
              <div className="sp-quick-prompts">
                {QUICK_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="sp-quick-chip"
                    data-surface="control"
                    disabled={running || runtime.wsState === "revoked"}
                    onClick={() => void handleSend(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        {messages.map((msg) => (
          <div key={msg.id} className="sp-msg-row" data-role={msg.role}>
            {msg.role === "user" ? (
              <div className="sp-bubble sp-bubble-user">
                {msg.attachments && msg.attachments.length > 0 ? (
                  <div className="sp-msg-attachments">
                    {msg.attachments.map((att) =>
                      att.kind === "image" && att.previewUrl ? (
                        <img
                          key={att.id}
                          className="sp-msg-att-img"
                          src={att.previewUrl}
                          alt={att.name}
                          title={att.name}
                        />
                      ) : (
                        <span key={att.id} className="sp-msg-att-file">
                          📄 {att.name}
                        </span>
                      ),
                    )}
                  </div>
                ) : null}
                {msg.content ? <div>{msg.content}</div> : null}
              </div>
            ) : (
              <div
                className={`sp-bubble${msg.error ? " sp-bubble-error" : ""}`}
                data-surface="bubble"
              >
                <SimpleMarkdown content={msg.content} />
                {msg.error &&
                (msg.retryText ||
                  (msg.retryAttachments && msg.retryAttachments.length > 0)) ? (
                  <div className="sp-bubble-error-actions">
                    <button
                      type="button"
                      className="sp-btn sp-btn-sm"
                      disabled={
                        running || !canSend || runtime.wsState === "revoked"
                      }
                      onClick={() => void handleRetryErrorBubble(msg)}
                    >
                      重试
                    </button>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        ))}

        {liveCard ? (
          <BrowserLiveCard card={liveCard} onOpenTab={handleOpenTab} />
        ) : null}

        {runtime.pendingApprovals.map((item) => (
          <ApprovalCard
            key={item.id}
            item={item}
            onDecide={async (id, decision) => {
              const resp = await rpc<{ ok: boolean; error?: string }>({
                type: "PANEL_DECIDE_APPROVAL",
                id,
                decision,
              });
              if (!resp?.ok) {
                throw new Error(resp?.error || "提交审批失败，请重试。");
              }
            }}
          />
        ))}

        <div ref={feedEndRef} />
      </main>

      {sendError ? (
        <div className="sp-send-error" role="alert">
          <span className="sp-recovery-text">{sendError.message}</span>
          <div className="sp-yield-actions">
            <button
              type="button"
              className="sp-btn sp-btn-sm"
              disabled={running || !canSend || runtime.wsState === "revoked"}
              onClick={() => void handleRetrySend()}
            >
              重试
            </button>
          </div>
        </div>
      ) : null}

      {quickActionNotice ? (
        <div className="sp-notice-banner" role="status">
          <span className="sp-recovery-text">{quickActionNotice}</span>
          <button
            type="button"
            className="sp-notice-close"
            aria-label="关闭提示"
            onClick={() => setQuickActionNotice(null)}
          >
            ×
          </button>
        </div>
      ) : null}

      <ChatComposer
        key={JSON.stringify([runtime.auth.serverUrl, runtime.auth.deviceId])}
        draftThread={activeThreadId && selectedBot ? { botId: selectedBot.id, id: activeThreadId } : undefined}
        onListDrafts={drawerOpen ? setDraftThreads : undefined}
        attached={runtime.attached}
        activeTab={runtime.activeTab}
        attachedTabs={runtime.attachedTabs ?? []}
        running={running}
        liveStepLabel={liveStripLabel}
        disabled={runtime.wsState === "revoked" || threadStatus === "loading" || threadStatus === "error"}
        canSend={canSend}
        clearDraftToken={clearDraftToken}
        prefillAction={prefillAction}
        onPrefillConsumed={() => setPrefillAction(null)}
        onToggleAttached={() =>
          void rpc({ type: "PANEL_SET_ATTACHED", attached: !runtime.attached })
        }
        onListOpenTabs={handleListOpenTabs}
        onChangeAttachedTabs={handleChangeAttachedTabs}
        onCaptureScreenshot={handleCaptureScreenshot}
        onSend={handleSend}
        onStop={() => void handleStop()}
      />

      <BotDrawer
        open={drawerOpen}
        bots={bots}
        selectedBotId={selectedBot?.id ?? null}
        threads={threads}
        drafts={draftThreads}
        activeThreadId={activeThreadId}
        returnFocusRef={drawerTriggerRef}
        onClose={() => setDrawerOpen(false)}
        onSelectBot={(bot) => void openBotThread(bot)}
        onNewThread={() => {
          setActiveThreadId(null);
          setMessages([]);
          setLiveCard(null);
          const targetBot = selectedBot ?? bots[0];
          if (targetBot) {
            void openBotThread(targetBot, undefined, true);
          }
        }}
        onSelectThread={(threadId) => {
          if (selectedBot) void openBotThread(selectedBot, threadId);
        }}
      />

      <SettingsPopover
        open={settingsOpen}
        auth={runtime.auth}
        settings={runtime.settings}
        syncError={settingsSyncError}
        syncing={settingsSyncing}
        returnFocusRef={settingsTriggerRef}
        onClose={() => setSettingsOpen(false)}
        onUpdateSettings={handleUpdateSettings}
        onRetrySync={handleRetrySettingsSync}
        onLogout={handleLogout}
      />
    </div>
  );
}
