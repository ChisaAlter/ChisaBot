import { cleanup, effect, host, List, mount, signal, Text, View } from "nsh";
import {
  Button,
  createNavStack,
  Input,
  NavPage,
  NavStack,
  TextView,
} from "nsh/base";
import { apiFetch, apiJson } from "./src/api";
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
  applyStreamEvent,
  type ChatMessage,
  historyNewestFirst,
  uuid,
} from "./src/messages";
import { createSseParser, type SseEvent } from "./src/sse";

type Agent = { id: string; name: string; title?: string };
type Channel = {
  id: string;
  threadId: string;
  agentIds: string[];
  active: boolean;
  name: string;
  summary?: string | null;
  lastMessage?: string | null;
  lastMessageAt?: string | null;
  lastMessageAgentId?: string | null;
  lastReadAt?: string | null;
  pinned?: boolean;
  busy?: boolean;
};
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

type RestoredChat = {
  agentId?: unknown;
  agentName?: unknown;
  channelId?: unknown;
  threadId?: unknown;
};
const restoredChat = (host.params.chat ?? null) as RestoredChat | null;
const initialRoute: Route =
  typeof restoredChat?.agentId === "string" &&
  typeof restoredChat.agentName === "string"
    ? {
        name: "chat",
        agentId: restoredChat.agentId,
        agentName: restoredChat.agentName,
        ...(typeof restoredChat.channelId === "string"
          ? { channelId: restoredChat.channelId }
          : {}),
        ...(typeof restoredChat.threadId === "string"
          ? { threadId: restoredChat.threadId }
          : {}),
      }
    : { name: "home" };
const nav = createNavStack<Route>([initialRoute]);

function openChat(agentId: string, agentName: string, channel?: Channel) {
  nav.push({
    name: "chat",
    agentId,
    agentName,
    ...(channel ? { channelId: channel.id, threadId: channel.threadId } : {}),
  });
}

function relativeTime(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return "";
  const diff = Math.max(0, Date.now() - at);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return "刚刚";
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时`;
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天`;
  return new Date(at).toLocaleDateString();
}

function unread(channel: Channel): boolean {
  return Boolean(
    channel.lastMessageAgentId &&
      channel.lastMessageAt &&
      (!channel.lastReadAt || channel.lastMessageAt > channel.lastReadAt),
  );
}

function HomePage() {
  const agents = signal<Agent[]>([]);
  const channels = signal<Channel[]>([]);
  const query = signal("");
  const loading = signal(true);
  const error = signal("");

  const load = async () => {
    loading.set(true);
    error.set("");
    try {
      const [agentBody, channelBody] = await Promise.all([
        apiJson("/api/agents"),
        apiJson("/api/channels"),
      ]);
      agents.set(
        ((agentBody.agents ?? []) as Agent[]).filter(
          (agent) => agent && typeof agent.id === "string",
        ),
      );
      const page = (channelBody.channels ?? []) as Channel[];
      channels.set(
        page.filter(
          (channel) =>
            channel &&
            typeof channel.id === "string" &&
            typeof channel.threadId === "string",
        ),
      );
    } catch (cause) {
      error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    void load();
  });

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
          onPress={() => host.post("chisabot.nav.settings", {})}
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
              onPress={() => void load()}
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
                      onPress={() => {
                        const current = channel();
                        openChat(
                          current.agentIds[0] ?? agents()[0]?.id ?? "",
                          agents().find((bot) => bot.id === current.agentIds[0])
                            ?.name ?? current.name,
                          current,
                        );
                      }}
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
                            <Text class="flex-1 text-base font-semibold text-foreground">
                              {channel().name}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {relativeTime(channel().lastMessageAt)}
                            </Text>
                          </View>
                          <View class="flex-row items-center gap-2 pt-1">
                            <Text class="flex-1 text-sm text-muted-foreground">
                              {channel().summary ||
                                channel().lastMessage ||
                                "开始新的对话"}
                            </Text>
                            <If when={unread(channel())}>
                              <View class="h-2 w-2 rounded-full bg-primary" />
                            </If>
                          </View>
                        </View>
                      </View>
                    </View>
                  </If>
                  <If when={row().kind === "agent"}>
                    <View
                      onPress={() => openChat(agent().id, agent().name)}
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

function messageInputShape(message: ChatMessage) {
  if (message.kind !== "user" && message.kind !== "assistant") return null;
  return {
    id: message.id,
    role: message.mine ? "user" : "assistant",
    content: message.text,
  };
}

function ChatPage(props: {
  agentId: string;
  agentName: string;
  channelId?: string;
  threadId?: string;
}) {
  const messages = signal<ChatMessage[]>([]);
  const draft = signal("");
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
  let abortRun: AbortController | null = null;
  let abortConnect: AbortController | null = null;
  let activeRunId = "";
  let initialHistoryRequested = false;

  const loadInitial = async () => {
    if (!threadId()) return;
    loading.set(true);
    error.set("");
    try {
      const body = await apiJson(
        `/api/conversations/threads/${encodeURIComponent(threadId())}/messages?agentId=${encodeURIComponent(props.agentId)}&tail=20`,
      );
      messages.set(
        historyNewestFirst(Array.isArray(body.messages) ? body.messages : []),
      );
      olderCursor.set(
        typeof body.olderCursor === "string" ? body.olderCursor : "",
      );
      hasMore.set(
        body.hasMore === true || typeof body.olderCursor === "string",
      );
    } catch (cause) {
      error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      loading.set(false);
    }
  };

  const loadOlder = async () => {
    if (!threadId() || !olderCursor() || loadingOlder()) return;
    loadingOlder.set(true);
    try {
      const before = olderCursor();
      const body = await apiJson(
        `/api/conversations/threads/${encodeURIComponent(threadId())}/messages?agentId=${encodeURIComponent(props.agentId)}&before=${encodeURIComponent(before)}&limit=20`,
      );
      const older = historyNewestFirst(
        Array.isArray(body.messages) ? body.messages : [],
      );
      messages.update((current) => [...current, ...older]);
      olderCursor.set(
        typeof body.olderCursor === "string" ? body.olderCursor : "",
      );
      hasMore.set(
        body.hasMore === true || typeof body.olderCursor === "string",
      );
    } catch (cause) {
      error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      loadingOlder.set(false);
    }
  };

  const loadInbox = async () => {
    try {
      const body = await apiJson("/api/approvals");
      inbox.set({
        requests: Array.isArray(body.requests)
          ? (body.requests as ApprovalInbox["requests"])
          : [],
        questions: Array.isArray(body.questions)
          ? (body.questions as ApprovalInbox["questions"])
          : [],
      });
    } catch {
      // Approval state is supplemental to the transcript; the next poll retries without replacing the chat with an error.
    }
  };

  const handleEvent = (event: SseEvent) => {
    if (event.type === "RUN_STARTED" && typeof event.runId === "string")
      activeRunId = event.runId;
    if (event.type === "CUSTOM" && event.name === "chisabot.admission") {
      const value = event.value as { runId?: unknown } | undefined;
      if (typeof value?.runId === "string") activeRunId = value.runId;
    }
    if (
      event.type === "TEXT_MESSAGE_START" ||
      event.type === "TOOL_CALL_START"
    ) {
      phase.set("running");
    }
    messages.update((current) => applyStreamEvent(current, event));
    if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") {
      phase.set("idle");
      void loadInbox();
    }
    if (event.type === "RUN_ERROR") {
      error.set(
        typeof event.message === "string" ? event.message : "这一轮运行失败。",
      );
    }
  };

  const consumeSse = async (
    response: Response,
    abort: AbortController,
    requireTerminal = true,
  ) => {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("流式响应没有正文。");
    const parser = createSseParser();
    const decoder = new TextDecoder();
    let terminal = false;
    const events = (list: readonly SseEvent[]) => {
      for (const event of list) {
        if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR")
          terminal = true;
        handleEvent(event);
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
    if (requireTerminal && !terminal && !abort.signal.aborted) {
      throw new Error("流式响应提前结束，没有收到完成事件。");
    }
  };

  const connectLive = async () => {
    if (!threadId() || abortConnect) return;
    const abort = new AbortController();
    abortConnect = abort;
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
      if (!response.ok) throw new Error(`接入同步 HTTP ${response.status}`);
      await consumeSse(response, abort, false);
    } catch (cause) {
      if (!abort.signal.aborted) {
        notice.set(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (abortConnect === abort) abortConnect = null;
    }
  };

  const ensureChannel = async (): Promise<string> => {
    if (threadId()) return threadId();
    const body = await apiJson("/api/channels", {
      method: "POST",
      body: { agentIds: [props.agentId] },
    });
    const channel = body.channel as Channel | undefined;
    if (!channel?.threadId) throw new Error("服务器没有返回会话。");
    channelId.set(channel.id);
    threadId.set(channel.threadId);
    return channel.threadId;
  };

  type Admission = { commandId: string; runId: string };

  const deliveryUnknown = () =>
    new Error(
      "发送状态未知：服务器可能已经接纳这条消息。不要立即重发，等待会话同步恢复。",
    );

  const admissionFromReceipt = (
    value: unknown,
    expectedCommandId: string,
  ): Admission | null => {
    if (!value || typeof value !== "object") return null;
    const receipt = value as Record<string, unknown>;
    const commandId =
      typeof receipt.commandId === "string" ? receipt.commandId : "";
    const runId = typeof receipt.runId === "string" ? receipt.runId : "";
    return commandId === expectedCommandId && runId
      ? { commandId, runId }
      : null;
  };

  const lookupAdmission = async (
    tid: string,
    commandId: string,
  ): Promise<Admission | null> => {
    let response: Response;
    try {
      response = await apiFetch(
        `/api/conversations/${encodeURIComponent(tid)}/commands/${encodeURIComponent(commandId)}`,
      );
    } catch {
      throw deliveryUnknown();
    }
    if (response.status === 404) return null;
    if (!response.ok) throw deliveryUnknown();
    const body = await response.json().catch(() => ({}));
    return admissionFromReceipt(body, commandId);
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
    if (!eventsResponse.ok)
      throw new Error(`事件流 HTTP ${eventsResponse.status}`);
    await consumeSse(eventsResponse, abort);
  };

  const recoverAdmittedRun = async (
    tid: string,
    admission: Admission,
    abort: AbortController,
  ) => {
    activeRunId = admission.runId;
    phase.set("running");
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (abort.signal.aborted) return;
      try {
        await subscribeCommandEvents(tid, admission.commandId, abort);
        return;
      } catch (cause) {
        lastError = cause;
      }
    }
    void connectLive();
    throw new Error(
      `连接中断，正在从会话快照恢复；这条消息已被服务器接纳，不要重发。${lastError instanceof Error ? ` ${lastError.message}` : ""}`,
    );
  };

  const send = async () => {
    const text = draft().trim();
    if (!text || phase() !== "idle") return;
    phase.set("sending");
    error.set("");
    notice.set("");
    const user: ChatMessage = {
      kind: "user",
      id: uuid(),
      role: "user",
      text,
      mine: true,
    };
    messages.update((current) => [user, ...current]);
    draft.set("");
    const abort = new AbortController();
    abortRun = abort;
    try {
      const tid = await ensureChannel();
      const inputMessages = [...messages()]
        .reverse()
        .map(messageInputShape)
        .filter((message) => message !== null);
      const body = {
        agentId: props.agentId,
        input: {
          threadId: tid,
          runId: uuid(),
          messages: inputMessages,
          tools: [],
          context: [],
        },
      };
      let response: Response | undefined;
      try {
        response = await apiFetch(
          `/api/conversations/${encodeURIComponent(tid)}/commands`,
          {
            method: "POST",
            signal: abort.signal,
            headers: {
              "content-type": "application/json",
              accept: "text/event-stream, application/json",
            },
            body: JSON.stringify(body),
          },
        );
      } catch (cause) {
        if (abort.signal.aborted) throw cause;
      }

      if (!response) {
        const admission = await lookupAdmission(tid, user.id);
        if (!admission) throw deliveryUnknown();
        await recoverAdmittedRun(tid, admission, abort);
        return;
      }

      if (!response.ok) {
        if (response.status >= 500) {
          const admission = await lookupAdmission(tid, user.id);
          if (admission) {
            await recoverAdmittedRun(tid, admission, abort);
            return;
          }
          throw deliveryUnknown();
        }
        const failure = await response.json().catch(() => ({}));
        throw new Error(
          typeof failure.error === "string"
            ? failure.error
            : `HTTP ${response.status}`,
        );
      }

      phase.set("running");
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream")) {
        const headerCommandId = response.headers.get("x-chisabot-command-id");
        const headerRunId = response.headers.get("x-chisabot-run-id");
        const admission =
          headerCommandId === user.id && headerRunId
            ? { commandId: headerCommandId, runId: headerRunId }
            : null;
        if (admission) activeRunId = admission.runId;
        try {
          await consumeSse(response, abort);
        } catch (cause) {
          if (abort.signal.aborted) throw cause;
          const recovered = admission ?? (await lookupAdmission(tid, user.id));
          if (!recovered) throw deliveryUnknown();
          await recoverAdmittedRun(tid, recovered, abort);
        }
      } else {
        const receiptBody = await response.json().catch(() => ({}));
        const admission =
          admissionFromReceipt(receiptBody, user.id) ??
          (await lookupAdmission(tid, user.id));
        if (!admission) throw deliveryUnknown();
        await recoverAdmittedRun(tid, admission, abort);
      }
    } catch (cause) {
      if (!abort.signal.aborted) {
        error.set(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      phase.set("idle");
      if (abortRun === abort) abortRun = null;
    }
  };

  const stop = async () => {
    if (!threadId() || phase() !== "running") return;
    phase.set("stopping");
    try {
      await apiJson(
        `/api/conversations/agent/${encodeURIComponent(props.agentId)}/stop/${encodeURIComponent(threadId())}`,
        { method: "POST", body: { runId: activeRunId } },
      );
      abortRun?.abort();
    } catch (cause) {
      error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      phase.set("idle");
    }
  };

  effect(() => {
    if (!initialHistoryRequested) {
      initialHistoryRequested = true;
      void loadInitial().finally(() => void connectLive());
    }
    void loadInbox();
    const inboxTimer = setInterval(() => void loadInbox(), 3000);
    cleanup(() => {
      abortRun?.abort();
      abortConnect?.abort();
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
    const path = channelId()
      ? `/channel/${encodeURIComponent(channelId())}`
      : `/channel/new?agent=${encodeURIComponent(props.agentId)}`;
    host.post("chisabot.nav.webchat", {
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
    if (phase() === "sending") return "发送中…";
    return "发送";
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
          <List
            each={messages()}
            inverted
            estimatedItemSize={88}
            keyExtractor={(message) => message.id}
            style={{ flex: 1 }}
            contentStyle={{
              paddingHorizontal: 14,
              paddingVertical: 12,
              rowGap: 10,
            }}
            keyboardDismissMode="interactive"
            onLoadMore={() => void loadOlder()}
            loadMoreThreshold={0.5}
            empty={
              <View class="items-center justify-center p-8">
                <Text class="text-center text-base text-muted-foreground">
                  向 {props.agentName} 提问，结果会显示在这里
                </Text>
              </View>
            }
          >
            {(message) => {
              const userText = () =>
                (message() as Extract<ChatMessage, { kind: "user" }>).text;
              const tool = () =>
                message() as Extract<ChatMessage, { kind: "tool" }>;
              const assistant = () =>
                message() as Extract<ChatMessage, { kind: "assistant" }>;
              return (
                <View class="w-full">
                  <If when={message().kind === "user"}>
                    <View class="w-full flex-row justify-end pl-12">
                      <View class="rounded-2xl bg-primary px-3 py-2">
                        <Text class="text-sm leading-relaxed text-primary-foreground">
                          {userText()}
                        </Text>
                      </View>
                    </View>
                  </If>
                  <If when={message().kind === "tool"}>
                    <If
                      when={pendingApprovalFor(inbox().requests, tool().callId)}
                      else={
                        <View class="w-full flex-row justify-center">
                          <View class="max-w-[92%] rounded-full border border-border bg-muted px-3 py-1.5">
                            <Text class="text-xs text-muted-foreground">
                              {tool().toolState === "running"
                                ? "正在使用"
                                : "已使用"}{" "}
                              {tool().toolName}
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
                                    : "确认"}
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
                      <View class="min-w-0 flex-1 rounded-2xl px-1 py-1">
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
                      </View>
                    </View>
                  </If>
                </View>
              );
            }}
          </List>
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
          <View class="flex-row items-end gap-2 rounded-3xl border border-border bg-card px-2 py-1.5">
            <Button
              onPress={openWebChat}
              class="h-10 w-10 items-center justify-center rounded-full"
            >
              <Text class="text-xl text-muted-foreground">+</Text>
            </Button>
            <Input
              value={draft()}
              onChange={({ value }) => draft.set(value)}
              onSubmit={() => void send()}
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
              disabled={phase() === "idle" && !draft().trim()}
              onPress={() =>
                phase() === "running" ? void stop() : void send()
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
      {(route) => {
        if (route.name === "home") return <HomePage />;
        return (
          <ChatPage
            agentId={route.agentId}
            agentName={route.agentName}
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
