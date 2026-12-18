import {
  cleanup,
  effect,
  host,
  List,
  lifecycle,
  mount,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import {
  Button,
  createNavStack,
  Input,
  NavPage,
  NavStack,
  TextView,
} from "nsh/base";
import { ApiError, apiFetch, apiJson, isUnauthorizedError } from "./src/api";
import {
  type ApprovalDecision,
  type ApprovalInbox,
  approvalCanAllowAlways,
  approvalIsHandOff,
  approvalTitle,
  emptyInbox,
  pendingApprovalFor,
  preview,
  questionForThread,
} from "./src/approvals";
import {
  type Admission,
  deliver,
  includeAccepted,
  prepareSubmission,
  type Submission,
} from "./src/delivery";
import {
  applyStreamEvent,
  type ChatAttachment,
  type ChatMessage,
  canRetryStoppedNotice,
  historyNewestFirst,
  mergeOlderHistory,
  retryPromptForStoppedNotice,
  STOPPED_EMPTY_REPLY_TEXT,
  uuid,
} from "./src/messages";
import {
  type Agent,
  type BotAttention,
  botUnreadCount,
  type Channel,
  formatMessageTime,
  isChannelUnread,
  isGroupChannel,
  parseBotAttention,
  parseHistoryPagination,
  relativeTime,
  resolveBotTarget,
  shouldPollInbox,
} from "./src/routing";
import { createSseParser, type SseEvent } from "./src/sse";

const INBOX_POLL_INTERVAL_MS = 3000;
const STOP_STREAM_TIMEOUT_MS = 8000;

type Route =
  | { name: "home" }
  | {
      name: "chat";
      agentId: string;
      agentName: string;
      channelId?: string;
      threadId?: string;
    };

type RosterRow =
  | { kind: "header"; id: string; title: string }
  | { kind: "channel"; id: string; channel: Channel }
  | { kind: "agent"; id: string; agent: Agent };

type RunPhase = "idle" | "sending" | "running" | "stopping";
type StreamContext =
  | { source: "run" }
  | { source: "connect"; startedRunGen: number };

type ChatRoute = Extract<Route, { name: "chat" }>;

type RestoredChat = {
  agentId?: unknown;
  agentName?: unknown;
  channelId?: unknown;
  threadId?: unknown;
};

function parseChatRoute(raw: unknown): ChatRoute | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as RestoredChat;
  if (
    typeof candidate.agentId !== "string" ||
    !candidate.agentId.trim() ||
    typeof candidate.agentName !== "string" ||
    !candidate.agentName.trim()
  ) {
    return null;
  }
  return {
    name: "chat",
    agentId: candidate.agentId,
    agentName: candidate.agentName,
    ...(typeof candidate.channelId === "string" && candidate.channelId.trim()
      ? { channelId: candidate.channelId }
      : {}),
    ...(typeof candidate.threadId === "string" && candidate.threadId.trim()
      ? { threadId: candidate.threadId }
      : {}),
  };
}

const initialChatRoute = parseChatRoute(host.params.chat ?? null);
const initialRoute: Route = initialChatRoute ?? { name: "home" };
const nav = createNavStack<Route>(
  initialChatRoute ? [{ name: "home" }, initialChatRoute] : [initialRoute],
);
const resumeSeq = signal(0);

function reconcileNavRouteForResume(target: ChatRoute) {
  const routes = nav.routes();
  const top = routes.at(-1);
  if (
    top?.name === "chat" &&
    top.agentId === target.agentId &&
    (top.channelId ?? "") === (target.channelId ?? "") &&
    (top.threadId ?? "") === (target.threadId ?? "")
  ) {
    return;
  }
  while (nav.routes().length > 1) {
    nav.pop();
  }
  nav.push(target);
}

function registerHostEventListener(
  name: string,
  handler: (payload: unknown) => void,
) {
  const bridge = host as unknown as {
    on?: (eventName: string, listener: (data: unknown) => void) => unknown;
  };
  if (typeof bridge.on !== "function") return;
  try {
    bridge.on(name, handler);
  } catch {
    // Gracefully degrade when host runtime does not support event subscriptions.
  }
}

registerHostEventListener("chisabot.nav.resume", (payload) => {
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  const target = parseChatRoute(record?.chat ?? null);
  if (target) {
    reconcileNavRouteForResume(target);
  }
  resumeSeq.update((seq) => seq + 1);
});

function safeHostPost(name: string, payload: Record<string, unknown>) {
  try {
    host.post(name, payload);
  } catch {
    // Gracefully degrade when embedded in a host that omits optional navigation handlers.
  }
}

function openChat(agentId: string, agentName: string, channel?: Channel) {
  nav.push({
    name: "chat",
    agentId,
    agentName,
    ...(channel ? { channelId: channel.id, threadId: channel.threadId } : {}),
  });
}

function openGroupInWebView(channel: Channel) {
  safeHostPost("chisabot.nav.webchat", {
    path: `/channel/${encodeURIComponent(channel.id)}`,
    title: channel.name || "群聊",
    channelId: channel.id,
    threadId: channel.threadId,
    isGroup: true,
  });
}

function openChannelFallbackInWebView(channelId: string, title: string) {
  safeHostPost("chisabot.nav.webchat", {
    path: `/channel/${encodeURIComponent(channelId)}`,
    title: title || "ChisaBot",
    channelId,
  });
}

async function markChannelRead(id: string): Promise<void> {
  if (!id) return;
  try {
    // Real v0.1.208 server route (`server/src/channels/routes.ts`): PUT /api/channels/:channelId/read -> 204.
    await apiFetch(`/api/channels/${encodeURIComponent(id)}/read`, {
      method: "PUT",
    });
  } catch {
    // Marking read is non-blocking; 401 refresh/expiry has already been handled by apiFetch.
  }
}

function asChannel(value: unknown): Channel | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<Channel>;
  if (
    typeof candidate.id !== "string" ||
    !candidate.id ||
    typeof candidate.threadId !== "string" ||
    !candidate.threadId ||
    !Array.isArray(candidate.agentIds)
  ) {
    return null;
  }
  return {
    id: candidate.id,
    threadId: candidate.threadId,
    agentIds: candidate.agentIds.filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    ),
    active: candidate.active !== false,
    name: typeof candidate.name === "string" ? candidate.name : "会话",
    summary: candidate.summary ?? null,
    lastMessage: candidate.lastMessage ?? null,
    lastMessageAt: candidate.lastMessageAt ?? null,
    lastMessageAgentId: candidate.lastMessageAgentId ?? null,
    lastReadAt: candidate.lastReadAt ?? null,
    ...(typeof candidate.pinned === "boolean"
      ? { pinned: candidate.pinned }
      : {}),
    ...(typeof candidate.busy === "boolean" ? { busy: candidate.busy } : {}),
  };
}

function HomePage() {
  const agents = signal<Agent[]>([]);
  const channels = signal<Channel[]>([]);
  const attention = signal<Map<string, BotAttention>>(new Map());
  const query = signal("");
  const loading = signal(true);
  const error = signal("");
  let loadGeneration = 0;
  let hasLoadedOnce = false;
  let openingTarget = false;

  const load = async (showSpinner: boolean) => {
    const generation = ++loadGeneration;
    if (showSpinner) loading.set(true);
    error.set("");
    try {
      const [agentBody, channelBody, attentionBody] = await Promise.all([
        apiJson("/api/agents"),
        apiJson("/api/channels"),
        apiJson("/api/bots/attention").catch((cause) => {
          if (isUnauthorizedError(cause)) throw cause;
          return { bots: [] };
        }),
      ]);
      if (generation !== loadGeneration) return;
      agents.set(
        ((agentBody.agents ?? []) as Agent[]).filter(
          (agent) => agent && typeof agent.id === "string",
        ),
      );
      const page = Array.isArray(channelBody.channels)
        ? channelBody.channels
        : [];
      channels.set(
        page
          .map(asChannel)
          .filter((channel): channel is Channel => channel !== null),
      );
      attention.set(parseBotAttention(attentionBody));
      hasLoadedOnce = true;
    } catch (cause) {
      if (generation !== loadGeneration) return;
      error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (generation === loadGeneration) {
        loading.set(false);
      }
    }
  };

  effect(() => {
    const isTopHome = nav.routes().at(-1)?.name === "home";
    const appActive = lifecycle() === "active";
    const _resume = resumeSeq();
    if (isTopHome && appActive) {
      void load(!hasLoadedOnce && _resume === 0);
    }
  });

  const openChannelRow = (channel: Channel) => {
    if (isGroupChannel(channel)) {
      openGroupInWebView(channel);
      return;
    }
    const agentId = channel.agentIds[0] ?? agents()[0]?.id ?? "";
    if (!agentId) {
      openChannelFallbackInWebView(channel.id, channel.name);
      return;
    }
    const agentName =
      agents().find((bot) => bot.id === agentId)?.name ?? channel.name;
    openChat(agentId, agentName, channel);
  };

  const openBotRow = async (agent: Agent) => {
    if (openingTarget) return;
    const target = resolveBotTarget(agent.id, channels(), attention());
    if (target.kind === "new") {
      openChat(agent.id, agent.name);
      return;
    }
    if (target.channel) {
      if (isGroupChannel(target.channel)) {
        openGroupInWebView(target.channel);
        return;
      }
      openChat(agent.id, agent.name, target.channel);
      return;
    }

    // Off-page `unreadChannelId` from `/api/bots/attention`: fetch metadata to route 1:1 vs group accurately.
    openingTarget = true;
    try {
      const body = await apiJson(
        `/api/channels/${encodeURIComponent(target.channelId)}`,
      );
      const resolved = asChannel(body.channel);
      if (!resolved) {
        openChannelFallbackInWebView(target.channelId, agent.name);
        return;
      }
      if (isGroupChannel(resolved)) {
        openGroupInWebView(resolved);
        return;
      }
      openChat(agent.id, agent.name, resolved);
    } catch (cause) {
      if (isUnauthorizedError(cause)) {
        error.set(cause instanceof Error ? cause.message : String(cause));
        return;
      }
      openChannelFallbackInWebView(target.channelId, agent.name);
    } finally {
      openingTarget = false;
    }
  };

  const rows = (): RosterRow[] => {
    const needle = query().trim().toLowerCase();
    const match = (...parts: (string | null | undefined)[]) =>
      !needle || parts.some((part) => part?.toLowerCase().includes(needle));
    const visibleChannels = channels().filter((channel) =>
      match(channel.name, channel.summary, channel.lastMessage),
    );
    const visibleAgents = agents().filter((agent) =>
      match(agent.name, agent.title),
    );
    const rowsOut: RosterRow[] = [];
    if (visibleChannels.length > 0) {
      rowsOut.push({ kind: "header", id: "h:channels", title: "会话" });
      rowsOut.push(
        ...visibleChannels.map((channel) => ({
          kind: "channel" as const,
          id: `c:${channel.id}`,
          channel,
        })),
      );
    }
    if (visibleAgents.length > 0) {
      rowsOut.push({ kind: "header", id: "h:agents", title: "机器人" });
      rowsOut.push(
        ...visibleAgents.map((agent) => ({
          kind: "agent" as const,
          id: `a:${agent.id}`,
          agent,
        })),
      );
    }
    return rowsOut;
  };

  return (
    <NavPage
      title="ChisaBot"
      headerRight={
        <Button
          onPress={() => safeHostPost("chisabot.nav.settings", {})}
          class="rounded-full px-3 py-2"
        >
          <Text class="text-sm text-primary">设置</Text>
        </Button>
      }
    >
      <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
        <View class="px-4 pb-2 pt-3">
          <Input
            value={query()}
            onChange={({ value }) => query.set(value)}
            placeholder="搜索会话和机器人"
            style={{
              height: 40,
              borderRadius: 20,
              backgroundColor: "#f3f4f6",
              paddingHorizontal: 16,
              fontSize: 15,
            }}
          />
        </View>
        {loading() ? (
          <View class="flex-1 items-center justify-center p-6">
            <Text class="text-base text-muted-foreground">正在载入工作区…</Text>
          </View>
        ) : error() ? (
          <View class="flex-1 items-center justify-center gap-4 p-6">
            <Text class="text-center text-base text-destructive">
              {error()}
            </Text>
            <Button
              onPress={() => void load(true)}
              class="rounded-xl bg-primary px-5 py-3"
            >
              <Text class="text-primary-foreground">重试</Text>
            </Button>
          </View>
        ) : (
          <List
            each={rows()}
            estimatedItemSize={68}
            keyExtractor={(row) => row.id}
            style={{ flex: 1 }}
            contentStyle={{
              paddingHorizontal: 12,
              paddingBottom: 18,
              rowGap: 4,
            }}
            empty={
              <View class="items-center p-8">
                <Text class="text-muted-foreground">没有找到匹配内容</Text>
              </View>
            }
          >
            {(row) => {
              const headerTitle = () =>
                (row() as Extract<RosterRow, { kind: "header" }>).title;
              const channel = () =>
                (row() as Extract<RosterRow, { kind: "channel" }>).channel;
              const agent = () =>
                (row() as Extract<RosterRow, { kind: "agent" }>).agent;
              const agentUnread = () =>
                botUnreadCount(agent().id, channels(), attention());
              return (
                <View class="w-full">
                  <If when={row().kind === "header"}>
                    <View class="px-2 pb-1 pt-4">
                      <Text class="text-xs font-semibold text-muted-foreground">
                        {headerTitle()}
                      </Text>
                    </View>
                  </If>
                  <If when={row().kind === "channel"}>
                    <View
                      testID={`channel:${channel().id}`}
                      onPress={() => openChannelRow(channel())}
                      role="button"
                      class="rounded-2xl px-3 py-3 active:bg-accent"
                    >
                      <View class="flex-row items-center gap-3">
                        <View class="h-11 w-11 items-center justify-center rounded-full bg-secondary">
                          <Text class="text-lg font-semibold text-secondary-foreground">
                            {channel().name.slice(0, 1)}
                          </Text>
                        </View>
                        <View class="min-w-0 flex-1">
                          <View class="flex-row items-center justify-between gap-2">
                            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                              <Text class="text-base font-semibold text-foreground">
                                {channel().name}
                              </Text>
                              <If when={isGroupChannel(channel())}>
                                <View class="rounded-full bg-secondary px-2 py-0.5">
                                  <Text class="text-[11px] font-medium text-secondary-foreground">
                                    群聊
                                  </Text>
                                </View>
                              </If>
                            </View>
                            <Text class="text-xs text-muted-foreground">
                              {relativeTime(channel().lastMessageAt)}
                            </Text>
                          </View>
                          <View class="flex-row items-center gap-2 pt-1">
                            <Text class="flex-1 text-sm text-muted-foreground">
                              {channel().summary ||
                                channel().lastMessage ||
                                (isGroupChannel(channel())
                                  ? "群聊 · 在完整网页端查看"
                                  : "开始新的对话")}
                            </Text>
                            <If when={isChannelUnread(channel())}>
                              <View class="h-2 w-2 rounded-full bg-primary" />
                            </If>
                          </View>
                        </View>
                      </View>
                    </View>
                  </If>
                  <If when={row().kind === "agent"}>
                    <View
                      testID={`agent:${agent().id}`}
                      onPress={() => void openBotRow(agent())}
                      role="button"
                      class="rounded-2xl px-3 py-3 active:bg-accent"
                    >
                      <View class="flex-row items-center gap-3">
                        <View class="h-11 w-11 items-center justify-center rounded-full bg-primary/10">
                          <Text class="text-lg font-semibold text-primary">
                            {agent().name.slice(0, 1)}
                          </Text>
                        </View>
                        <View class="min-w-0 flex-1">
                          <Text class="text-base font-semibold text-foreground">
                            {agent().name}
                          </Text>
                          <Text class="pt-1 text-sm text-muted-foreground">
                            {agent().title || "开始新对话"}
                          </Text>
                        </View>
                        <If when={agentUnread() > 0}>
                          <View class="min-w-5 items-center justify-center rounded-full bg-primary px-1.5 py-0.5">
                            <Text class="text-[11px] font-semibold text-primary-foreground">
                              {agentUnread() > 99
                                ? "99+"
                                : String(agentUnread())}
                            </Text>
                          </View>
                        </If>
                        <Text class="text-xl text-muted-foreground">›</Text>
                      </View>
                    </View>
                  </If>
                </View>
              );
            }}
          </List>
        )}
      </View>
    </NavPage>
  );
}

function AttachmentPlaceholderCard(props: {
  attachments: () => readonly ChatAttachment[];
  onOpenWebChat: () => void;
}) {
  return (
    <View class="mt-1.5 rounded-2xl border border-border bg-card px-3 py-2.5">
      <Each of={props.attachments()} key={(item) => item.id}>
        {(attachment) => (
          <Text class="text-xs font-medium text-foreground">
            {attachment().label}
          </Text>
        )}
      </Each>
      <Text class="pt-1 text-xs text-muted-foreground">
        原生聊天暂不支持直接预览图片或附件
      </Text>
      <Button
        testID="attachment-open-webchat"
        onPress={props.onOpenWebChat}
        class="mt-2 self-start rounded-full border border-border px-3 py-1.5"
      >
        <Text class="text-xs font-medium text-foreground">在网页端查看</Text>
      </Button>
    </View>
  );
}

function ChatPage(props: {
  agentId: string;
  agentName: string;
  channelId?: string;
  threadId?: string;
  isActiveRoute: () => boolean;
}) {
  const messages = signal<ChatMessage[]>([]);
  const draft = signal("");
  let draftRevision = 0;
  let composer: { setSelection(start: number, end: number): void; insertText(text: string): void } | undefined;
  const unresolved = signal<{
    submission: Submission;
    status: "unknown" | "notFound";
  } | null>(null);
  const channelId = signal(props.channelId ?? "");
  const threadId = signal(props.threadId ?? "");
  const olderCursor = signal("");
  const hasMore = signal(false);
  const loading = signal(Boolean(props.threadId));
  const loadingOlder = signal(false);
  const phase = signal<RunPhase>("idle");
  const error = signal("");
  const notice = signal("");
  const inbox = signal<ApprovalInbox>(emptyInbox());
  const decisionBusy = signal<Record<string, boolean>>({});
  const questionDraft = signal("");
  const questionBusy = signal(false);
  const actionSheetOpen = signal(false);
  let disposed = false;
  let abortInitial: AbortController | null = null;
  let abortResumeRefresh: AbortController | null = null;
  let abortRun: AbortController | null = null;
  let abortConnect: AbortController | null = null;
  let stopFallbackTimer: number | undefined;
  let stopRequested = false;
  let runGeneration = 0;
  let admittedUser: Submission["user"] | null = null;
  let loadingInbox = false;
  let activeRunId = "";
  let initialHistoryRequested = false;

  const clearStopFallbackTimer = () => {
    if (stopFallbackTimer !== undefined) {
      clearTimeout(stopFallbackTimer);
      stopFallbackTimer = undefined;
    }
  };

  const loadInitial = async (): Promise<"ok" | "unauthorized" | "error"> => {
    if (disposed || !threadId()) return "error";
    const abort = new AbortController();
    abortInitial = abort;
    loading.set(true);
    error.set("");
    try {
      const body = await apiJson(
        `/api/conversations/threads/${encodeURIComponent(threadId())}/messages?agentId=${encodeURIComponent(props.agentId)}&tail=20`,
        { signal: abort.signal },
      );
      if (disposed || abort.signal.aborted) return "error";
      messages.set(
        historyNewestFirst(Array.isArray(body.messages) ? body.messages : []),
      );
      const page = parseHistoryPagination(body);
      olderCursor.set(page.olderCursor);
      hasMore.set(page.hasMore);
      return "ok";
    } catch (cause) {
      if (disposed || abort.signal.aborted) return "error";
      if (cause instanceof ApiError && cause.status === 404 && channelId()) {
        // A channel can exist before its first turn creates a history row.
        const detail = await apiJson(
          `/api/channels/${encodeURIComponent(channelId())}`,
          { signal: abort.signal },
        ).catch(() => null);
        if (disposed || abort.signal.aborted) return "error";
        const channel = asChannel(detail?.channel);
        if (
          channel?.id === channelId() && channel.threadId === threadId() &&
          channel.active && channel.agentIds.includes(props.agentId) &&
          !channel.lastMessageAt && !channel.lastMessage
        ) return "ok";
        error.set("会话已不存在或无法访问，请返回会话列表刷新。");
        return "error";
      }
      error.set(cause instanceof Error ? cause.message : String(cause));
      return isUnauthorizedError(cause) ? "unauthorized" : "error";
    } finally {
      if (abortInitial === abort) abortInitial = null;
      if (!disposed) loading.set(false);
    }
  };

  const loadOlder = async () => {
    if (
      disposed ||
      !threadId() ||
      !hasMore() ||
      !olderCursor() ||
      loadingOlder()
    )
      return;
    loadingOlder.set(true);
    try {
      const before = olderCursor();
      const body = await apiJson(
        `/api/conversations/threads/${encodeURIComponent(threadId())}/messages?agentId=${encodeURIComponent(props.agentId)}&before=${encodeURIComponent(before)}&limit=20`,
      );
      if (disposed) return;
      const older = historyNewestFirst(
        Array.isArray(body.messages) ? body.messages : [],
      );
      messages.update((current) => mergeOlderHistory(current, older));
      const page = parseHistoryPagination(body);
      olderCursor.set(page.olderCursor);
      hasMore.set(page.hasMore);
    } catch (cause) {
      if (!disposed) {
        error.set(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (!disposed) loadingOlder.set(false);
    }
  };

  const loadInbox = async () => {
    if (disposed || loadingInbox) return;
    loadingInbox = true;
    try {
      const requests = new Map<string, ApprovalInbox["requests"][number]>();
      let questions: ApprovalInbox["questions"] = [];
      let cursor = "";
      do {
        const body = await apiJson(`/api/approvals?view=pending&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        if (disposed) return;
        if (!cursor && Array.isArray(body.questions)) questions = body.questions as ApprovalInbox["questions"];
        if (Array.isArray(body.requests)) {
          for (const item of body.requests as ApprovalInbox["requests"]) {
            if (item.status === "pending") requests.set(item.id, item);
          }
        }
        cursor = typeof body.nextCursor === "string" ? body.nextCursor : "";
      } while (cursor);
      inbox.set({ requests: [...requests.values()], questions });
    } catch {
      // Approval state is supplemental to the transcript; the next poll retries without replacing the chat with an error.
    } finally {
      loadingInbox = false;
    }
  };

  const handleEvent = (event: SseEvent, context: StreamContext) => {
    if (disposed) return;
    // While a foreground `/commands` run stream owns this turn, ignore duplicate frames or stale
    // snapshots emitted by a concurrent `/connect` sync stream.
    if (context.source === "connect" && (abortRun !== null || context.startedRunGen !== runGeneration)) return;

    if (
      event.type === "RUN_STARTED" &&
      typeof event.runId === "string" &&
      !event.runId.startsWith("connect:")
    ) {
      activeRunId = event.runId;
    }
    if (event.type === "CUSTOM" && event.name === "chisabot.admission") {
      const value = event.value as { runId?: unknown } | undefined;
      if (typeof value?.runId === "string") activeRunId = value.runId;
    }
    if (
      (event.type === "TEXT_MESSAGE_START" ||
        event.type === "TOOL_CALL_START") &&
      phase() !== "stopping"
    ) {
      phase.set("running");
    }
    messages.update((current) => {
      if (
        event.type === "MESSAGES_SNAPSHOT" &&
        Array.isArray(event.messages) &&
        event.messages.length === 0 &&
        current.length > 0
      ) {
        return current;
      }
      const next = applyStreamEvent(current, event);
      if (event.type === "MESSAGES_SNAPSHOT" && admittedUser) {
        return includeAccepted(next, admittedUser);
      }
      return next;
    });
    if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
      clearStopFallbackTimer();
      const wasStopping = stopRequested || phase() === "stopping";
      stopRequested = false;
      if (context.source === "connect") phase.set("idle");
      if (
        channelId() &&
        shouldPollInbox({
          isTopRoute: props.isActiveRoute(),
          lifecycleState: lifecycle(),
        })
      ) {
        void markChannelRead(channelId());
      }
      void loadInbox();
      if (event.type === "RUN_ERROR" && !wasStopping) {
        error.set(
          typeof event.message === "string"
            ? event.message
            : "这一轮运行失败。",
        );
      }
    }
  };

  const consumeSse = async (
    response: Response,
    abort: AbortController,
    context: StreamContext,
    requireTerminal = true,
  ) => {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("流式响应没有正文。");
    const parser = createSseParser();
    const decoder = new TextDecoder();
    let terminal = false;
    const events = (list: readonly SseEvent[]) => {
      for (const event of list) {
        if (abort.signal.aborted || terminal) return;
        if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
          terminal = true;
        }
        handleEvent(event, context);
      }
    };
    while (!abort.signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      events(parser.push(decoder.decode(value, { stream: true })));
      if (terminal) break;
    }
    events(parser.push(decoder.decode()));
    events(parser.end());
    if (
      requireTerminal &&
      !terminal &&
      !abort.signal.aborted &&
      !stopRequested
    ) {
      throw new Error("流式响应提前结束，没有收到完成事件。");
    }
  };

  const connectLive = async () => {
    if (disposed || !threadId() || abortConnect) return;
    const abort = new AbortController();
    abortConnect = abort;
    const context: StreamContext = {
      source: "connect",
      startedRunGen: runGeneration,
    };
    try {
      const response = await apiFetch(
        `/api/conversations/agent/${encodeURIComponent(props.agentId)}/connect`,
        {
          method: "POST",
          signal: abort.signal,
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify({
            threadId: threadId(),
            runId: uuid(),
            snapshotLimit: 20,
          }),
        },
      );
      if (disposed || abort.signal.aborted) return;
      if (!response.ok) throw new Error(`接入同步 HTTP ${response.status}`);
      await consumeSse(response, abort, context, false);
    } catch (cause) {
      if (!disposed && !abort.signal.aborted) {
        notice.set(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (abortConnect === abort) abortConnect = null;
    }
  };

  const ensureChannel = async (signal?: AbortSignal): Promise<string> => {
    if (threadId()) return threadId();
    const body = await apiJson("/api/channels", {
      method: "POST",
      body: { agentIds: [props.agentId] },
      ...(signal ? { signal } : {}),
    });
    const channel = asChannel(body.channel);
    if (!channel?.threadId) throw new Error("服务器没有返回会话。");
    if (disposed || signal?.aborted) {
      return channel.threadId;
    }
    channelId.set(channel.id);
    threadId.set(channel.threadId);
    void markChannelRead(channel.id);
    return channel.threadId;
  };

  const subscribeCommandEvents = async (
    tid: string,
    commandId: string,
    abort: AbortController,
  ) => {
    const eventsResponse = await apiFetch(
      `/api/conversations/${encodeURIComponent(tid)}/events`,
      {
        method: "POST",
        signal: abort.signal,
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({ commandId }),
      },
    );
    if (!eventsResponse.ok) {
      throw new Error(`事件流 HTTP ${eventsResponse.status}`);
    }
    await consumeSse(eventsResponse, abort, { source: "run" });
  };

  const recoverAdmittedRun = async (
    tid: string,
    admission: Admission,
    abort: AbortController,
  ) => {
    activeRunId = admission.runId;
    if (phase() !== "stopping") phase.set("running");
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (disposed || abort.signal.aborted) return;
      try {
        await subscribeCommandEvents(tid, admission.commandId, abort);
        return;
      } catch (cause) {
        lastError = cause;
      }
    }
    throw new Error(
      `连接中断，正在从会话快照恢复；这条消息已被服务器接纳，不要重发。${lastError instanceof Error ? ` ${lastError.message}` : ""}`,
    );
  };

  const send = async (
    overrideText?: string,
    mode: "send" | "check" | "retry" = "send",
  ) => {
    if (disposed || loading() || phase() !== "idle") return;
    const pending = unresolved();
    if (mode === "send" ? pending !== null : !pending) return;
    const text = (overrideText ?? draft()).trim();
    if (mode === "send" && !text) return;
    const revision = overrideText === undefined ? draftRevision : null;
    clearStopFallbackTimer();
    stopRequested = false;
    activeRunId = "";
    runGeneration += 1;
    phase.set("sending");
    error.set("");
    notice.set("");
    abortConnect?.abort();
    abortConnect = null;
    const abort = new AbortController();
    abortRun = abort;
    try {
      const tid = await ensureChannel(abort.signal);
      if (disposed || abort.signal.aborted) return;
      const submission = pending?.submission ??
        prepareSubmission(props.agentId, tid, messages(), text, revision);
      const result = await deliver(submission, mode, apiFetch, abort.signal);
      if (disposed || abort.signal.aborted || abortRun !== abort) return;
      if (result.kind === "rejected") {
        unresolved.set(null);
        error.set(result.message);
        return;
      }
      if (result.kind !== "accepted") {
        unresolved.set({ submission, status: result.kind });
        return;
      }

      // Only the matching receipt promotes this message to history. Never clear
      // edits made while opening a channel, sending or checking a lost receipt.
      unresolved.set(null);
      admittedUser = submission.user;
      activeRunId = result.admission.runId;
      messages.update((current) => includeAccepted(current, submission.user));
      if (submission.draftRevision === draftRevision) {
        // A composing IME defers controlled value changes. Clear the accepted
        // selection as a native edit too, so the next word starts a new message.
        composer?.setSelection(0, draft().length);
        composer?.insertText("");
        draft.set("");
      }
      phase.set("running");
      if (result.stream) {
        try {
          await consumeSse(result.stream, abort, { source: "run" });
          return;
        } catch (cause) {
          if (abort.signal.aborted) throw cause;
        }
      }
      await recoverAdmittedRun(tid, result.admission, abort);
    } catch (cause) {
      if (!disposed && !abort.signal.aborted) {
        error.set(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (abortRun === abort) {
        clearStopFallbackTimer();
        stopRequested = false;
        admittedUser = null;
        abortRun = null;
        if (!disposed) {
          phase.set("idle");
          void connectLive();
        }
      }
    }
  };

  const stop = async () => {
    if (disposed || !threadId() || phase() !== "running") return;
    const targetAbort = abortRun;
    const targetRunGeneration = runGeneration;
    stopRequested = true;
    phase.set("stopping");
    try {
      await apiJson(
        `/api/conversations/agent/${encodeURIComponent(props.agentId)}/stop/${encodeURIComponent(threadId())}`,
        { method: "POST", body: admittedUser ? { commandId: admittedUser.id } : { runId: activeRunId } },
      );
      // CB-150: keep the SSE stream open so the server can flush `stopped-empty-reply:<runId>`
      // and the terminal event; only arm a safety timeout to release a wedged stream.
      if (
        !disposed &&
        targetAbort &&
        abortRun === targetAbort &&
        runGeneration === targetRunGeneration &&
        !targetAbort.signal.aborted
      ) {
        clearStopFallbackTimer();
        stopFallbackTimer = setTimeout(() => {
          stopFallbackTimer = undefined;
          if (
            abortRun === targetAbort &&
            runGeneration === targetRunGeneration &&
            !targetAbort.signal.aborted
          ) {
            targetAbort.abort();
          }
          if (
            !disposed &&
            runGeneration === targetRunGeneration &&
            phase() === "stopping"
          ) {
            stopRequested = false;
            phase.set("idle");
          }
        }, STOP_STREAM_TIMEOUT_MS);
      } else if (
        !disposed &&
        runGeneration === targetRunGeneration &&
        phase() === "stopping"
      ) {
        stopRequested = false;
        phase.set("idle");
      }
    } catch (cause) {
      if (disposed) return;
      if (
        targetAbort &&
        abortRun === targetAbort &&
        runGeneration === targetRunGeneration
      ) {
        stopRequested = false;
        error.set(cause instanceof Error ? cause.message : String(cause));
        phase.set(!targetAbort.signal.aborted ? "running" : "idle");
      } else if (
        runGeneration === targetRunGeneration &&
        phase() === "stopping"
      ) {
        stopRequested = false;
        error.set(cause instanceof Error ? cause.message : String(cause));
        phase.set("idle");
      }
    }
  };

  const retryStoppedNotice = (noticeId: string) => {
    if (disposed || phase() !== "idle" || unresolved()) return;
    const prompt = retryPromptForStoppedNotice(messages(), noticeId);
    if (!prompt) return;
    void send(prompt);
  };

  effect(() => {
    untracked(() => {
      if (!initialHistoryRequested) {
        initialHistoryRequested = true;
        if (channelId()) {
          void markChannelRead(channelId());
        }
        if (threadId()) {
          void loadInitial().then((outcome) => {
            if (disposed || outcome === "unauthorized") return;
            void connectLive();
          });
        }
      }
    });
    cleanup(() => {
      disposed = true;
      clearStopFallbackTimer();
      abortInitial?.abort();
      abortResumeRefresh?.abort();
      abortRun?.abort();
      abortConnect?.abort();
    });
  });

  /**
   * Returning from WebScreen via Back: silently refresh the latest message tail,
   * approval inbox, read marker, and SSE live connection without clearing visible messages.
   */
  const refreshOnResume = async () => {
    if (disposed || !props.isActiveRoute()) return;
    if (channelId()) {
      void markChannelRead(channelId());
    }
    void loadInbox();
    const tid = threadId();
    if (!tid) return;
    abortResumeRefresh?.abort();
    const abort = new AbortController();
    abortResumeRefresh = abort;
    try {
      const body = await apiJson(
        `/api/conversations/threads/${encodeURIComponent(tid)}/messages?agentId=${encodeURIComponent(props.agentId)}&tail=20`,
        { signal: abort.signal },
      );
      if (disposed || abort.signal.aborted) return;
      messages.set(
        historyNewestFirst(Array.isArray(body.messages) ? body.messages : []),
      );
      const page = parseHistoryPagination(body);
      olderCursor.set(page.olderCursor);
      hasMore.set(page.hasMore);
      if (!abortConnect && !abortRun) {
        void connectLive();
      }
    } catch {
      // Silent background sync must not wipe the current transcript or block the user.
      if (!disposed && !abort.signal.aborted && !abortConnect && !abortRun) {
        void connectLive();
      }
    } finally {
      if (abortResumeRefresh === abort) abortResumeRefresh = null;
    }
  };

  let lastHandledResumeSeq = untracked(() => resumeSeq());
  effect(() => {
    const seq = resumeSeq();
    const active = props.isActiveRoute();
    if (!active) {
      actionSheetOpen.set(false);
      return;
    }
    if (seq === lastHandledResumeSeq) return;
    lastHandledResumeSeq = seq;
    untracked(() => {
      void refreshOnResume();
    });
  });

  effect(() => {
    const active = shouldPollInbox({
      isTopRoute: props.isActiveRoute(),
      lifecycleState: lifecycle(),
    });
    if (!active) return;
    void loadInbox();
    const inboxTimer = setInterval(
      () => void loadInbox(),
      INBOX_POLL_INTERVAL_MS,
    );
    cleanup(() => {
      clearInterval(inboxTimer);
    });
  });

  const decideApproval = (id: string, decision: ApprovalDecision) => {
    if (decisionBusy()[id]) return;
    decisionBusy.update((current) => ({ ...current, [id]: true }));
    void apiJson(`/api/approvals/${encodeURIComponent(id)}/decision`, {
      method: "POST",
      body: { decision },
    })
      .then(() => loadInbox())
      .catch((cause) => {
        error.set(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        decisionBusy.update((current) => ({ ...current, [id]: false }));
      });
  };

  const answerQuestion = (id: string) => {
    const response = questionDraft().trim();
    if (!response || questionBusy()) return;
    questionBusy.set(true);
    void apiJson(`/api/approvals/questions/${encodeURIComponent(id)}/respond`, {
      method: "POST",
      body: { response },
    })
      .then(() => {
        questionDraft.set("");
        return loadInbox();
      })
      .catch((cause) => {
        error.set(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => questionBusy.set(false));
  };

  const dismissQuestion = (id: string) => {
    if (questionBusy()) return;
    questionBusy.set(true);
    void apiJson(`/api/approvals/questions/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
      body: {},
    })
      .then(() => loadInbox())
      .catch((cause) => {
        error.set(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => questionBusy.set(false));
  };

  const currentQuestion = () =>
    questionForThread(inbox().questions, threadId());

  const openWebChat = () => {
    actionSheetOpen.set(false);
    const path = channelId()
      ? `/channel/${encodeURIComponent(channelId())}`
      : `/channel/new?agent=${encodeURIComponent(props.agentId)}`;
    safeHostPost("chisabot.nav.webchat", {
      path,
      title: props.agentName,
      agentId: props.agentId,
      agentName: props.agentName,
      channelId: channelId(),
      threadId: threadId(),
    });
  };

  const composerLabel = () => {
    if (phase() === "stopping") return "停止中…";
    if (phase() === "running") return "停止";
    if (phase() === "sending") return unresolved() ? "核对中…" : "发送中…";
    if (unresolved()) return "核对状态";
    return "发送";
  };

  const toolPrefix = (state: "running" | "done" | "error") => {
    if (state === "running") return "正在使用";
    if (state === "error") return "使用失败";
    return "已使用";
  };

  return (
    <NavPage title={props.agentName}>
      <View class="flex-1 bg-background pb-[env(keyboard-inset-height)]">
        {error() ? (
          <View class="border-b border-destructive/30 bg-destructive/10 px-4 py-2">
            <Text class="text-sm text-destructive">{error()}</Text>
          </View>
        ) : null}
        {notice() ? (
          <View class="border-b border-border bg-muted px-4 py-2">
            <Text class="text-sm text-muted-foreground">{notice()}</Text>
          </View>
        ) : null}
        {loading() ? (
          <View class="flex-1 items-center justify-center">
            <Text class="text-muted-foreground">正在恢复对话…</Text>
          </View>
        ) : (
          <View style={{ flex: 1, position: "relative" }}>
            <List
              each={[...messages()].reverse()}
              alignment="bottom"
              initialScrollAtEnd
              maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 72 }}
              estimatedItemSize={88}
              keyExtractor={(message) => message.id}
              style={{ flex: 1 }}
              contentStyle={{
                paddingHorizontal: 14,
                paddingVertical: 12,
                rowGap: 10,
              }}
              keyboardDismissMode="interactive"
              onLoadMoreAtStart={() => void loadOlder()}
              loadMoreAtStartThreshold={0.5}
              empty={
                <View class="items-center justify-center p-8">
                  <Text class="text-center text-base text-muted-foreground">
                    向 {props.agentName} 提问，结果会显示在这里
                  </Text>
                </View>
              }
            >
            {(message) => {
              const user = () =>
                message() as Extract<ChatMessage, { kind: "user" }>;
              const tool = () =>
                message() as Extract<ChatMessage, { kind: "tool" }>;
              const assistant = () =>
                message() as Extract<ChatMessage, { kind: "assistant" }>;
              const userTime = () => formatMessageTime(user().createdAt);
              const assistantTime = () =>
                formatMessageTime(assistant().createdAt);
              return (
                <View class="w-full">
                  <If when={message().kind === "user"}>
                    <View class="w-full items-end pl-12">
                      <If when={user().text.length > 0}>
                        <View class="rounded-2xl bg-primary px-3 py-2">
                          <Text class="text-sm leading-relaxed text-primary-foreground">
                            {user().text}
                          </Text>
                        </View>
                      </If>
                      <If when={(user().attachments?.length ?? 0) > 0}>
                        <AttachmentPlaceholderCard
                          attachments={() => user().attachments ?? []}
                          onOpenWebChat={openWebChat}
                        />
                      </If>
                      <If when={userTime().length > 0}>
                        <Text class="pt-1 text-[11px] text-muted-foreground">
                          {userTime()}
                        </Text>
                      </If>
                    </View>
                  </If>
                  <If when={message().kind === "tool"}>
                    <If
                      when={pendingApprovalFor(inbox().requests, tool().callId, threadId())}
                      else={
                        <View class="w-full flex-row justify-center">
                          <View class="max-w-[92%] rounded-full border border-border bg-muted px-3 py-1.5">
                            <Text class="text-xs text-muted-foreground">
                              {toolPrefix(tool().toolState)} {tool().toolName}
                              {tool().text ? ` · ${tool().text}` : ""}
                            </Text>
                          </View>
                        </View>
                      }
                    >
                      {(request) => (
                        <View class="w-full flex-row justify-center">
                          <View class="w-full max-w-[96%] rounded-2xl border border-border bg-card p-3">
                            <Text class="text-sm font-semibold text-foreground">
                              {approvalTitle(request())}
                            </Text>
                            <If when={preview(request().action.target)}>
                              <Text class="pt-1 text-sm text-foreground">
                                {preview(request().action.target)}
                              </Text>
                            </If>
                            <If when={request().action.scope}>
                              <Text class="pt-1 text-sm text-muted-foreground">
                                {request().action.scope}
                              </Text>
                            </If>
                            <If when={request().action.policy?.reason}>
                              <Text class="pt-1 text-xs text-muted-foreground">
                                {request().action.policy?.reason}
                              </Text>
                            </If>
                            <If when={preview(request().action.args)}>
                              <Text class="pt-2 text-xs text-muted-foreground">
                                {preview(request().action.args)}
                              </Text>
                            </If>
                            <View class="flex-row justify-end gap-2 pt-3">
                              <Button
                                disabled={decisionBusy()[request().id] === true}
                                onPress={() =>
                                  decideApproval(request().id, "deny")
                                }
                                class="rounded-full border border-border px-3 py-2 disabled:opacity-40"
                              >
                                <Text class="text-xs text-foreground">
                                  {approvalIsHandOff(request())
                                    ? "不要执行"
                                    : "取消"}
                                </Text>
                              </Button>
                              <If when={approvalCanAllowAlways(request())}>
                                <Button
                                  disabled={
                                    decisionBusy()[request().id] === true
                                  }
                                  onPress={() =>
                                    decideApproval(request().id, "allow_always")
                                  }
                                  class="rounded-full border border-border px-3 py-2 disabled:opacity-40"
                                >
                                  <Text class="text-xs text-foreground">
                                    始终允许
                                  </Text>
                                </Button>
                              </If>
                              <Button
                                disabled={decisionBusy()[request().id] === true}
                                onPress={() =>
                                  decideApproval(
                                    request().id,
                                    approvalIsHandOff(request())
                                      ? "handled"
                                      : "allow_once",
                                  )
                                }
                                class="rounded-full bg-primary px-3 py-2 disabled:opacity-40"
                              >
                                <Text class="text-xs font-semibold text-primary-foreground">
                                  {approvalIsHandOff(request())
                                    ? "我已自己完成"
                                    : "允许一次"}
                                </Text>
                              </Button>
                            </View>
                          </View>
                        </View>
                      )}
                    </If>
                  </If>
                  <If when={message().kind === "assistant"}>
                    <View class="w-full flex-row gap-2 pr-4">
                      <View class="mt-1 h-8 w-8 items-center justify-center rounded-full bg-primary/10">
                        <Text class="text-sm font-semibold text-primary">
                          {props.agentName.slice(0, 1)}
                        </Text>
                      </View>
                      <View class="min-w-0 flex-1">
                        <If
                          when={assistant().stoppedNotice === true}
                          else={
                            <View class="min-w-0 max-w-[100%] self-start rounded-2xl border border-border bg-muted px-3 py-2.5">
                              <If when={assistant().text.length > 0}>
                                <TextView
                                  markdown={assistant().text}
                                  options={{
                                    streaming: assistant().streaming === true,
                                  }}
                                  selectable
                                  links="open"
                                  streamingCaret={
                                    <If when={assistant().streaming === true}>
                                      <Text class="text-primary">▍</Text>
                                    </If>
                                  }
                                  class="text-sm text-foreground"
                                />
                              </If>
                              <If
                                when={
                                  (assistant().attachments?.length ?? 0) > 0
                                }
                              >
                                <AttachmentPlaceholderCard
                                  attachments={() =>
                                    assistant().attachments ?? []
                                  }
                                  onOpenWebChat={openWebChat}
                                />
                              </If>
                              <If when={assistantTime().length > 0}>
                                <Text class="pt-1 text-[11px] text-muted-foreground">
                                  {assistantTime()}
                                </Text>
                              </If>
                            </View>
                          }
                        >
                          <View class="rounded-2xl border border-border bg-muted px-3 py-2.5">
                            <View class="flex-row items-center justify-between gap-2">
                              <Text class="text-xs font-semibold text-muted-foreground">
                                已停止
                              </Text>
                              <If when={assistantTime().length > 0}>
                                <Text class="text-[11px] text-muted-foreground">
                                  {assistantTime()}
                                </Text>
                              </If>
                            </View>
                            <Text class="pt-1 text-sm leading-relaxed text-foreground">
                              {assistant().text || STOPPED_EMPTY_REPLY_TEXT}
                            </Text>
                            <If
                              when={canRetryStoppedNotice(
                                messages(),
                                assistant().id,
                              )}
                            >
                              <Button
                                testID={`retry:${assistant().id}`}
                                disabled={phase() !== "idle" || Boolean(unresolved())}
                                onPress={() =>
                                  retryStoppedNotice(assistant().id)
                                }
                                class="mt-2 self-start rounded-full border border-border bg-card px-3 py-1.5 disabled:opacity-40"
                              >
                                <Text class="text-xs font-medium text-foreground">
                                  重试
                                </Text>
                              </Button>
                            </If>
                          </View>
                        </If>
                      </View>
                    </View>
                  </If>
                </View>
              );
            }}
          </List>
            <If when={actionSheetOpen()}>
              <Button
                testID="action-sheet-backdrop"
                onPress={() => actionSheetOpen.set(false)}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: 0,
                }}
              >
                <View style={{ flex: 1 }} />
              </Button>
            </If>
          </View>
        )}
        {hasMore() && loadingOlder() ? (
          <Text class="pb-1 text-center text-xs text-muted-foreground">
            正在载入更早消息…
          </Text>
        ) : null}
        <If when={currentQuestion()}>
          {(question) => (
            <View class="border-t border-border bg-card px-4 py-3">
              <Text class="text-xs font-semibold text-muted-foreground">
                机器人提问
              </Text>
              <Text class="pt-1 text-sm font-medium text-foreground">
                {question().question}
              </Text>
              <If when={question().why}>
                <Text class="pt-1 text-xs text-muted-foreground">
                  {question().why}
                </Text>
              </If>
              <If when={question().fields}>
                <View class="pt-3">
                  <Text class="text-xs text-muted-foreground">
                    这是结构化表单问题。打开完整网页会话继续填写。
                  </Text>
                  <Button
                    onPress={openWebChat}
                    class="mt-2 self-start rounded-full border border-border px-3 py-2"
                  >
                    <Text class="text-xs text-foreground">在网页中填写</Text>
                  </Button>
                </View>
              </If>
              <If when={!question().fields}>
                <View class="pt-3">
                  <Input
                    value={questionDraft()}
                    onChange={({ value }) => questionDraft.set(value)}
                    placeholder="输入回答"
                    multiline
                    style={{
                      minHeight: 40,
                      maxHeight: 100,
                      borderRadius: 14,
                      backgroundColor: "#f3f4f6",
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      fontSize: 15,
                    }}
                  />
                  <View class="flex-row justify-end gap-2 pt-2">
                    <Button
                      disabled={questionBusy()}
                      onPress={() => dismissQuestion(question().id)}
                      class="rounded-full border border-border px-3 py-2 disabled:opacity-40"
                    >
                      <Text class="text-xs text-foreground">忽略</Text>
                    </Button>
                    <Button
                      disabled={questionBusy() || !questionDraft().trim()}
                      onPress={() => answerQuestion(question().id)}
                      class="rounded-full bg-primary px-3 py-2 disabled:opacity-40"
                    >
                      <Text class="text-xs font-semibold text-primary-foreground">
                        发送回答
                      </Text>
                    </Button>
                  </View>
                </View>
              </If>
            </View>
          )}
        </If>
        <View class="border-t border-border bg-background px-3 pb-[env(safe-area-inset-bottom)] pt-2">
          <If when={unresolved()}>
            {(pending) => (
              <View class="pb-2 px-2 gap-1">
                <Text class="text-sm text-foreground">
                  {pending().status === "notFound"
                    ? "服务器暂未查到这条消息。重试只会发送原文，保留新编辑。"
                    : "尚未确认送达。核对状态不会再次发送。"}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {preview(pending().submission.user.text, 80)}
                </Text>
                <If when={pending().status === "notFound"}>
                  <Button
                    testID="retry-original"
                    disabled={phase() !== "idle"}
                    onPress={() => void send(undefined, "retry")}
                    class="self-start min-h-11 items-center justify-center px-2 disabled:opacity-35"
                  >
                    <Text class="text-sm font-semibold text-primary">重试原文</Text>
                  </Button>
                </If>
              </View>
            )}
          </If>
          <If when={actionSheetOpen()}>
            <View
              testID="composer-action-sheet"
              class="mb-2 gap-1.5 rounded-2xl border border-border bg-card p-3"
            >
              <View class="flex-row items-center justify-between pb-1">
                <Text class="text-xs font-semibold text-muted-foreground">
                  更多对话操作
                </Text>
                <Button
                  testID="action-sheet-close"
                  onPress={() => actionSheetOpen.set(false)}
                  class="px-2 py-1"
                >
                  <Text class="text-xs text-muted-foreground">收起</Text>
                </Button>
              </View>
              <Button
                testID="action-sheet-upload"
                onPress={openWebChat}
                class="rounded-xl border border-border bg-background px-3 py-2.5"
              >
                <View class="gap-0.5">
                  <Text class="text-sm font-medium text-foreground">
                    上传图片或文件（网页版）
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    在网页端发送照片、文档或填写表单，返回后自动同步消息
                  </Text>
                </View>
              </Button>
              <Button
                testID="action-sheet-webchat"
                onPress={openWebChat}
                class="rounded-xl border border-border bg-background px-3 py-2.5"
              >
                <View class="gap-0.5">
                  <Text class="text-sm font-medium text-foreground">
                    在网页端打开完整会话
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    查看完整富媒体内容与网页工具，按系统返回键随时回到原生对话
                  </Text>
                </View>
              </Button>
            </View>
          </If>
          <View class="flex-row items-end gap-2 rounded-3xl border border-border bg-card px-2 py-1.5">
            <Button
              testID="open-webchat"
              onPress={() => actionSheetOpen.update((open) => !open)}
              class="h-10 w-10 items-center justify-center rounded-full"
            >
              <Text class="text-xl text-muted-foreground">
                {actionSheetOpen() ? "×" : "+"}
              </Text>
            </Button>
            <Input
              testID="composer-input"
              ref={(input) => { composer = input; }}
              value={draft()}
              onChange={({ value }) => {
                if (actionSheetOpen()) actionSheetOpen.set(false);
                draftRevision += 1;
                draft.set(value);
              }}
              onSubmit={() => void send(undefined, unresolved() ? "check" : "send")}
              multiline
              submitBehavior="submit"
              returnKeyType="send"
              placeholder={`问 ${props.agentName}`}
              style={{
                flex: 1,
                maxHeight: 120,
                paddingHorizontal: 2,
                paddingVertical: 8,
                fontSize: 16,
              }}
            />
            <Button
              testID="composer-action"
              disabled={
                loading() ||
                (phase() === "idle" && !unresolved() && !draft().trim()) ||
                phase() === "sending" ||
                phase() === "stopping"
              }
              onPress={() =>
                phase() === "running" ? void stop() : void send(undefined, unresolved() ? "check" : "send")
              }
              class="h-10 min-w-14 items-center justify-center rounded-full bg-primary px-3 disabled:opacity-35"
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {composerLabel()}
              </Text>
            </Button>
          </View>
        </View>
      </View>
    </NavPage>
  );
}

function App() {
  return (
    <NavStack state={nav} style={{ flex: 1 }}>
      {(route, index) => {
        if (route.name === "home") return <HomePage />;
        return (
          <ChatPage
            agentId={route.agentId}
            agentName={route.agentName}
            isActiveRoute={() => index() === nav.routes().length - 1}
            {...(route.channelId ? { channelId: route.channelId } : {})}
            {...(route.threadId ? { threadId: route.threadId } : {})}
          />
        );
      }}
    </NavStack>
  );
}

if (!host.available()) {
  console.warn("ChisaBot NSH pilot expects the Android host bridge.");
}

mount(App);
