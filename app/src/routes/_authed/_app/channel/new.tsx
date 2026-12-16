import type { Message } from "@ag-ui/core";
import {
  IconArrowsExchange,
  IconBrain,
  IconDeviceDesktop,
  IconMessageCircle,
  IconPlayerPlay,
  IconSparkles,
  IconStarFilled,
  IconWorld,
} from "@tabler/icons-react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { RegisterBotChat } from "@/components/agents/bot-chat-actions";
import { BotCoreReadinessAlert } from "@/components/agents/bot-core-selector";
import { LandingRedirect } from "@/components/agents/landing-redirect";
import { ModelPicker } from "@/components/agents/model-picker";
import { ModelSetupHint } from "@/components/agents/model-setup-hint";
import { ChannelAvatar } from "@/components/channels/avatar";
import { canSend, type Recipient } from "@/components/channels/compose-state";
import { ConversationView } from "@/components/channels/conversation-view";
import { PermissionChip } from "@/components/chat/permission-chip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  beginBotCoreAdmission,
  stashSeedBotCoreAdmission,
  takeSeedBotCoreAdmission,
  useBotCoreSaving,
  waitForBotCoreSave,
} from "@/lib/agent-core/core-admission";
import { useChatBotCoreReadiness } from "@/lib/agent-core/use-chat-core";
import { useIsBotDeleted } from "@/lib/agents/deleted-guard";
import { agentListQueryOptions, agentQueryOptions } from "@/lib/agents/queries";
import { setBotPausedMutationOptions } from "@/lib/bot-lifecycle/mutations";
import {
  botAttentionQueryOptions,
  botLifecycleQueryOptions,
} from "@/lib/bot-lifecycle/queries";
import {
  reclaimDraftText,
  switchNewChannelRecipient,
} from "@/lib/channels/draft-channel";
import { reusableEmptyChannelFor } from "@/lib/channels/latest";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { useStartChannel } from "@/lib/channels/start";
import { seedMessage } from "@/lib/channels/transcript-messages";
import {
  composerTargetPath,
  dispatchComposerPrefill,
  transferComposerInputs,
} from "@/lib/chat/quote-event";
import {
  addDraftFiles,
  stashDraftFiles,
  takeDraftFiles,
} from "@/lib/chat/ui-memory";
import { useBotComputerTab } from "@/lib/chat/use-bot-computer";
import { ClientError } from "@/lib/client";
import { usePromptTemplateCommands } from "@/lib/composer/prompt-template-commands";
import { objectConnectionKey } from "@/lib/connection-key";
import { useModelSelectionSaving } from "@/lib/model-selection/hooks";
import { assertModelSelectionNotSaving } from "@/lib/model-selection/mutations";
import { agentModelQueryOptions } from "@/lib/model-selection/queries";
import { newId } from "@/lib/new-id";
import { restampOverlayMarker } from "@/lib/overlay-back";
import { pageHead } from "@/lib/page-title";
import { useSkillCommands } from "@/lib/plugins/skill-commands";
import { useMainBot } from "@/lib/settings/message-list";
import { needsChatCredential } from "../../../../../../shared/model-selection";
import type { StarterPrompt } from "../../../../../../shared/starter-templates";

/**
 * A Bot's chat before its first conversation exists. There is no "new chat" any more: without
 * `?agent=` this forwards to the landing Bot, and with one whose one-to-one conversation already
 * exists it forwards there, so every "open this Bot" link lands in the same ongoing chat.
 *
 * Creates the channel on first send. The selected coworker stays in the URL so profile links and
 * reloads preserve the pending recipient without creating an empty channel.
 */
/** 空聊天里的「试试这样问」：都是问问题、不改任何东西的句子（成熟度扫查 F2，DESIGN.md §63.2）。 */
export const INTRO_TRIES = [
  "你能帮我做哪些事？",
  "帮我查一下今天的科技新闻要点",
  "怎么把我的电脑连上，让你帮我改文件？",
  "我想让你记住一些我的习惯，该怎么说？",
] as const;

const INTRO_TRY_TAGS = [
  "能力概览",
  "实时资讯",
  "电脑协同",
  "习惯记忆",
] as const;

export interface ResolvedIntroPrompt {
  tag: string;
  text: string;
}

function introPromptIcon(tag: string) {
  const Icon =
    tag === "能力概览"
      ? IconSparkles
      : tag === "实时资讯"
        ? IconWorld
        : tag === "电脑协同"
          ? IconDeviceDesktop
          : tag === "习惯记忆"
            ? IconBrain
            : IconMessageCircle;
  return <Icon aria-hidden className="size-[18px]" />;
}

/** 优先展示机器人自带的开场提问（最多 4 条），未配置时回退到默认 4 条推荐提问。 */
export function resolveIntroPrompts(
  starterPrompts?: readonly StarterPrompt[],
): ResolvedIntroPrompt[] {
  const custom = (starterPrompts ?? [])
    .filter((item) => item.text.trim().length > 0)
    .slice(0, 4)
    .map((item) => ({
      tag: item.tag?.trim() || "快速开始",
      text: item.text.trim(),
    }));
  if (custom.length > 0) return custom;
  return INTRO_TRIES.map((text, index) => ({
    tag: INTRO_TRY_TAGS[index] ?? "快速开始",
    text,
  }));
}

/** What `GET /api/agents/:id` answers for a Bot this person cannot see. */
const AGENT_NOT_FOUND = "Agent not found.";

export const Route = createFileRoute("/_authed/_app/channel/new")({
  head: () => pageHead("新对话"),
  validateSearch: (
    search: Record<string, unknown>,
  ): { agent?: string; topic?: "new"; watch?: boolean } => ({
    ...(typeof search.agent === "string" ? { agent: search.agent } : {}),
    // 新话题（DESIGN-v3 §5.3）：留在这个机器人的空聊天，不转跳到它已有的对话；第一条消息发出时才建会话。
    ...(search.topic === "new" ? { topic: "new" as const } : {}),
    // 旧 `/bot?watch=true`（打开机器人的浏览器）跳过来时带着，转到已有对话时一起带过去（CB-046）。
    ...(search.watch === true ? { watch: true } : {}),
  }),
  component: RouteComponent,
});

function RouteComponent() {
  const { agent, topic, watch } = Route.useSearch();
  if (!agent) return <LandingRedirect />;
  return (
    <BotChat
      agent={agent}
      fresh={topic === "new"}
      watch={watch === true}
      key={`${agent}:${topic ?? ""}`}
    />
  );
}

function BotChat({
  agent,
  fresh,
  watch,
}: {
  agent: string;
  fresh: boolean;
  watch: boolean;
}) {
  /*
   * 没发就离开的草稿对话（A1）：它藏着的页面要等这一页画完才卸载、回收，字那时才放回 `new:<agent>`，而下面输入框
   * 只在挂载时读一次草稿。所以挂上这一页时先同步把字挪回来（`reclaimDraftText`），输入框第一帧就有（#399 回归）。
   * 放在 useState 的初始化里：只在挂载时做一次，比任何子组件的渲染都早。
   */
  useState(() => reclaimDraftText(`new:${agent}`));
  const modelQueryClient = useQueryClient();
  const navigate = useNavigate();
  const channels = useInfiniteQuery(channelListQueryOptions());
  const { startChosen, startDraft, pending } = useStartChannel();
  const {
    data: profiles,
    dataUpdatedAt: profilesUpdatedAt,
    isError: rosterError,
  } = useQuery(agentListQueryOptions());
  const { mainBotId } = useMainBot();
  const lifecycle = useQuery({
    ...botLifecycleQueryOptions(agent),
    enabled: false,
  });
  const attention = useQuery({
    ...botAttentionQueryOptions(),
    enabled: false,
  });
  const resumeBot = useMutation(setBotPausedMutationOptions(modelQueryClient));

  const [error, setError] = useState<string | null>(null);
  const [pausedAgentError, setPausedAgentError] = useState<string | null>(null);
  // Optimistic seed shown before the first channel record exists.
  const [sent, setSent] = useState<Message | null>(null);

  // Always a new topic: a conversation that already has messages is never reopened from here
  // ("和它聊天" entries resolve the ongoing chat first, `useBotChat`). Only the Bot's most recent
  // channel, when nothing was said in it yet, is reused rather than leaving an empty one beside it.
  const existing =
    sent || fresh
      ? undefined
      : reusableEmptyChannelFor(agent, channels.data)?.id;
  useExternalConnection(
    existing
      ? `${agent}\0${existing}\0${watch ? 1 : 0}\0${objectConnectionKey(navigate)}`
      : false,
    () => {
      if (!existing) return;
      transferComposerInputs(
        composerTargetPath(undefined, `new:${agent}`),
        composerTargetPath(existing),
      );
      void navigate({
        to: "/channel/$channelId",
        params: { channelId: existing },
        search: watch ? { watch: true } : {},
        replace: true,
      });
    },
  );

  // 右栏「计算机」开关（DESIGN.md §79）：和对话页一样记在 `watch` 搜索参数里（刷新保留、后退关闭）。
  // 按机器人记住选的是哪个标签（DESIGN.md §88）：地址里没有 `watch` 时用上次的。
  const navigateHere = Route.useNavigate();
  const writeWatch = useCallback(
    (open: boolean, replace: boolean) =>
      void navigateHere({
        search: (previous) => ({ ...previous, watch: open ? true : undefined }),
        replace,
      }).then(() => {
        if (replace) restampOverlayMarker();
      }),
    [navigateHere],
  );
  const [isWatching, setWatching] = useBotComputerTab(
    // 马上要转到已有对话：交给那边记，这里不补地址（两次导航会互相顶掉）。
    existing ? undefined : agent,
    watch ? true : undefined,
    writeWatch,
  );

  // Stale or private `?agent=` values are ignored because the roster is permission-filtered.
  const agentDeleted = useIsBotDeleted(agent);
  const listed = profiles?.find((profile) => profile.id === agent);
  /**
   * Hidden coworkers are omitted from the roster but may still be valid recipients from a profile
   * link, so fetch the URL-selected coworker when it is absent from the visible list.
   */
  const {
    data: fetched,
    isError: detailError,
    error: detailFailure,
    isPending: detailPending,
  } = useQuery({
    ...agentQueryOptions(agent ?? ""),
    enabled:
      Boolean(agent) && !agentDeleted && profiles !== undefined && !listed,
    retry: false,
  });
  const chosen = agentDeleted
    ? undefined
    : (listed ?? (fetched?.id === agent ? fetched : undefined));
  const needsUrlAgentDetail =
    Boolean(agent) && !agentDeleted && profiles !== undefined && !listed;
  // The Bot is chosen in the left roster only (no "至：" picker here); `?agent=` carries the choice.
  const waitingForUrlAgent =
    needsUrlAgentDetail && detailPending && !detailError;
  const urlAgentDetailFailed = needsUrlAgentDetail && detailError && !fetched;
  const loadError =
    rosterError && profiles === undefined
      ? "机器人列表没有加载出来，请刷新重试。"
      : urlAgentDetailFailed
        ? /*
           * The server's 404 sentence (agents/routes.ts `mapStoreError`) means this person cannot see
           * the Bot: a shared Team Bot link lands here once it is unpublished or undescribed. Any
           * other failure is a load that can be retried, and says so.
           */
          detailFailure?.message === AGENT_NOT_FOUND
          ? "这个机器人不存在或已被删除。"
          : "这个机器人没有加载出来，请刷新重试。"
        : null;
  const recipients: Recipient[] = chosen
    ? [{ id: chosen.id, name: chosen.name }]
    : [];
  const skillCommands = useSkillCommands(chosen?.id ?? "");
  const promptTemplateCommands = usePromptTemplateCommands();
  const composerCommands = useMemo(
    () => [...promptTemplateCommands, ...skillCommands],
    [promptTemplateCommands, skillCommands],
  );
  const modelSaving = useModelSelectionSaving(chosen?.id ?? "");
  const coreSaving = useBotCoreSaving(chosen?.id ?? "");
  const sendLocked = modelSaving || coreSaving;
  const chosenId = chosen?.id;
  const { coreNotReady, coreBlockedMessage } = useChatBotCoreReadiness(
    chosenId,
    chosen,
    profilesUpdatedAt,
  );
  const modelState = useQuery(agentModelQueryOptions(chosenId ?? ""));
  const needsSetup = needsChatCredential(modelState.data, chosen?.coreEngine);
  const modelControl = useMemo(
    () =>
      chosenId ? (
        <span className="glass-composer-model-pills inline-flex min-w-0 shrink-0 items-center gap-1.5">
          <ModelPicker agentId={chosenId} />
        </span>
      ) : null,
    [chosenId],
  );

  const start = async (
    text: string,
    example = false,
    commandIds: readonly string[] = [],
  ) => {
    const recipient = recipients[0];
    // 正在建草稿对话（加了附件）：这段字会跟着草稿过去，不另建一段对话。
    if (attachingRef.current) return;
    if (!recipient || !canSend(recipients, text)) return;
    if (needsSetup || coreNotReady) {
      if (example) {
        dispatchComposerPrefill(text);
      } else if (coreNotReady) {
        toast.error(
          coreBlockedMessage ??
            "当前核心引擎暂时不可用，消息发送已暂停，请先完成上方修复后再发送。",
        );
      }
      return;
    }
    const admission = beginBotCoreAdmission(modelQueryClient, recipient.id);
    let handedOff = false;
    try {
      assertModelSelectionNotSaving(modelQueryClient, recipient.id);

      setError(null);
      setPausedAgentError(null);
      try {
        await waitForBotCoreSave(modelQueryClient, recipient.id, {
          sinceSeq: admission.seq,
        });
      } catch (caught) {
        setError(
          caught instanceof Error
            ? caught.message
            : "核心引擎切换未完成，请重试。",
        );
        throw caught;
      }
      setSent(seedMessage(text, newId()));

      try {
        // 把原接纳租约移交给新频道的 ChannelChat 首条消息消费，防止建会话期间核心 PUT 先失败后被重置序号漏过。
        stashSeedBotCoreAdmission(
          modelQueryClient,
          recipient.id,
          text,
          admission,
        );
        handedOff = true;
        const skillInstructions = commandIds
          .map(
            (id) => skillCommands.find((command) => command.id === id)?.prompt,
          )
          .filter((instruction): instruction is string => Boolean(instruction));
        // Recorded, then started: a coworker picked here is as much a choice as an `@` on the
        // home screen, and the trail has to say so for both.
        await startChosen(recipient.id, text, {
          watch: isWatching,
          skillInstructions,
        });
      } catch (caught) {
        if (handedOff) {
          const reclaimed = takeSeedBotCoreAdmission(
            modelQueryClient,
            recipient.id,
            text,
          );
          reclaimed?.release();
          handedOff = false;
        }
        // Preserve the unsent draft when channel creation fails.
        setSent(null);
        if (caught instanceof ClientError && caught.code === "AGENT_PAUSED") {
          setPausedAgentError(caught.message || "该机器人已暂停运行。");
        } else {
          setError(caught instanceof Error ? caught.message : "无法开始会话。");
        }
        throw caught;
      }
    } finally {
      if (!handedOff) {
        admission.release();
      }
    }
  };

  /**
   * 选文件、粘贴、拖入（A1）：这里还没有对话可上传，先建一段草稿对话，把字和文件交过去再跳过去。
   *
   * 和发送互斥：建草稿的请求还没回来时 `attaching` 为真，并进 `pending`（发送键不可用），`start` 也直接
   * 返回——否则回车会另建一段对话。反过来，第一条消息正在发（`pending`）或已经发出（`sent`）时也不建草稿。
   * 同一时间只建一段：建的那一下里再来的文件追加到 `queued`，草稿建好后和第一批一起放进同一个暂存，跳过去
   * 一起放上。草稿建好、地址还没换过去的那一下里再来的，跳转完成后追加到那段对话的输入框上（`addDraftFiles`）。
   */
  const [attaching, setAttaching] = useState(false);
  const attachingRef = useRef(false);
  const queued = useRef<File[]>([]);
  const attach = async (files: File[]) => {
    const recipient = recipients[0];
    if (!recipient || files.length === 0) return;
    if (attachingRef.current) {
      queued.current.push(...files);
      return;
    }
    if (pending || sent) return;
    attachingRef.current = true;
    setAttaching(true);
    queued.current = [...files];
    setError(null);
    setPausedAgentError(null);
    const pendingFiles = [
      ...takeDraftFiles(`new:${agent}`),
      ...queued.current.splice(0),
    ];
    try {
      const channelId = await startDraft(
        recipient.id,
        () => [...pendingFiles, ...queued.current.splice(0)],
        { fromKey: `new:${agent}`, watch: isWatching },
      );
      const late = queued.current.splice(0);
      if (late.length > 0) addDraftFiles(channelId, late);
    } catch (caught) {
      const unsent = [...pendingFiles, ...queued.current.splice(0)];
      if (unsent.length > 0) stashDraftFiles(`new:${agent}`, unsent);
      if (caught instanceof ClientError && caught.code === "AGENT_PAUSED") {
        setPausedAgentError(caught.message || "该机器人已暂停运行。");
      } else {
        setError(caught instanceof Error ? caught.message : "无法开始会话。");
      }
    } finally {
      queued.current = [];
      attachingRef.current = false;
      setAttaching(false);
    }
  };

  const attentionById = new Map(
    (attention.data ?? []).map((entry) => [entry.agentId, entry]),
  );
  const isCachePaused = Boolean(
    lifecycle.data?.paused || attentionById.get(agent)?.paused,
  );
  const showPausedGuide =
    !loadError && (pausedAgentError !== null || isCachePaused);
  const otherSwitchCandidates = (profiles ?? []).filter(
    (profile) => profile.id !== agent && !profile.hidden,
  );
  const fallbackCandidate = otherSwitchCandidates.find(
    (profile) => !attentionById.get(profile.id)?.paused,
  );
  const isMain = chosen?.id === mainBotId;

  const handleSwitchRecipient = async (targetAgentId: string) => {
    if (!targetAgentId || targetAgentId === agent) return;
    switchNewChannelRecipient(agent, targetAgentId);
    await navigate({
      to: "/channel/new",
      search: {
        agent: targetAgentId,
        ...(fresh ? { topic: "new" as const } : {}),
        ...(watch ? { watch: true } : {}),
      },
      replace: true,
    });
  };

  const handleResume = async () => {
    try {
      await resumeBot.mutateAsync({ agentId: agent, paused: false });
      setPausedAgentError(null);
      setError(null);
    } catch {
      // setBotPausedMutationOptions.onError 已统一弹出中文失败提示
    }
  };

  if (
    agentDeleted ||
    (profiles === undefined && !rosterError) ||
    channels.isPending ||
    existing
  )
    return null;

  return (
    <div className="relative flex h-full flex-col">
      {/*
       * 空聊天也是这个机器人的对话：右栏照样是「面板 | 计算机」（DESIGN.md §23 / §79）。计算机属于机器人、
       * 不属于某条对话，所以还没发第一条消息也能打开；发出第一条时 `watch` 跟着带进新对话。
       */}
      <RegisterBotChat
        agentId={chosen?.id}
        computerOpen={isWatching}
        freshTopic
        onComputerChange={setWatching}
      />
      {chosen && !sent ? (
        // Quiet identity of the Bot picked in the left column, until the first message replaces it.
        <div className="chat-intro">
          <div className="chat-intro-ava-frame">
            <ChannelAvatar participantIds={[chosen.id]} size={72} />
          </div>
          <h1 className="chat-intro-name flex items-center justify-center gap-1.5">
            <span>{chosen.name}</span>
            {isMain ? (
              <span
                className="lg-badge warn shrink-0"
                data-testid="new-channel-primary-badge"
              >
                <IconStarFilled aria-hidden className="size-2.5" />
                {"主机器人"}
              </span>
            ) : null}
          </h1>
          {chosen.title ? (
            <p className="chat-intro-sub">{chosen.title}</p>
          ) : null}
          {otherSwitchCandidates.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    className="mt-2"
                    data-testid="new-channel-switch-trigger"
                    size="xs"
                    type="button"
                    variant="outline"
                  />
                }
              >
                <IconArrowsExchange className="size-3.5" />
                {"切换机器人"}
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="center"
                className="glass-pop w-[220px] p-1.5"
              >
                <DropdownMenuLabel>{"切换对话机器人"}</DropdownMenuLabel>
                <DropdownMenuSeparator className="glass-sep" />
                {otherSwitchCandidates.map((candidate) => (
                  <DropdownMenuItem
                    className="glass-mi"
                    data-testid={`switch-recipient-${candidate.id}`}
                    key={candidate.id}
                    onClick={() => void handleSwitchRecipient(candidate.id)}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {candidate.name}
                    </span>
                    {candidate.id === mainBotId ? (
                      <span className="ml-2 shrink-0 text-[13px] text-warning">
                        {"主机器人"}
                      </span>
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {fresh ? (
            <p className="chat-intro-topic">
              {"新话题 · 之前的对话不会发给它"}
            </p>
          ) : null}
          {/* biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了 */}
          <div
            className="chat-intro-tries"
            role="group"
            aria-label={
              needsSetup || coreNotReady ? "选择示例填入草稿" : "试试这样问"
            }
          >
            {resolveIntroPrompts(chosen?.starterPrompts).map((prompt) => (
              <button
                className="chat-intro-try"
                disabled={
                  pending ||
                  sendLocked ||
                  Boolean(loadError) ||
                  waitingForUrlAgent
                }
                key={`${prompt.tag}:${prompt.text}`}
                onClick={() => void start(prompt.text, true).catch(() => undefined)}
                type="button"
              >
                <span className="chat-intro-try-icon">{introPromptIcon(prompt.tag)}</span>
                <span className="chat-intro-try-copy">
                  <span className="chat-intro-try-tag">{prompt.tag}</span>
                  <span className="chat-intro-try-text">{prompt.text}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <h1 className="sr-only">{chosen ? chosen.name : "新对话"}</h1>
      )}
      <ConversationView
        {...(chosen ? { agentId: chosen.id } : {})}
        modelControl={modelControl}
        leadingControl={chosen ? <PermissionChip agentId={chosen.id} /> : null}
        sendBlocked={sendLocked || needsSetup || coreNotReady}
        // Choosing a coworker answers the "To:" field, so the message is what remains: the caret
        // lands in the composer the moment a recipient exists, whether picked here or in the URL.
        autoFocus
        // 还没开对话前写的字也按机器人记着（DESIGN.md §88）。
        draftKey={`new:${agent}`}
        onAttachWithoutChannel={(files) => void attach(files)}
        // Commands must be loaded before the first channel message is sent.
        commands={composerCommands}
        disabled={
          Boolean(loadError) || waitingForUrlAgent || recipients.length === 0
        }
        messages={sent ? [sent] : []}
        // 按下发送这一帧就画「思考中」：建对话、跳转都还没完成，但人要马上看到发出去了。
        busy={sent !== null}
        notice={
          <>
            {chosen && coreNotReady ? (
              <BotCoreReadinessAlert agentId={chosen.id} className="mb-2" />
            ) : null}
            {loadError || error ? (
              <p
                className="pb-2 text-sm text-destructive break-words [overflow-wrap:anywhere]"
                role="alert"
              >
                {loadError ?? error}
              </p>
            ) : showPausedGuide ? (
              <div
                className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm"
                data-testid="paused-agent-banner"
                role="alert"
              >
                <span className="min-w-0 flex-[1_1_14rem] break-words [overflow-wrap:anywhere] text-foreground">
                  {pausedAgentError ??
                    `${chosen?.name ?? "当前机器人"}已暂停运行，请先恢复或切换其他机器人，已输入的草稿将保留。`}
                </span>
                <div className="flex max-w-full flex-wrap items-center gap-2">
                  <Button
                    className="shrink-0 whitespace-nowrap"
                    data-testid="paused-agent-resume"
                    disabled={resumeBot.isPending}
                    onClick={() => void handleResume()}
                    size="xs"
                    type="button"
                    variant="secondary"
                  >
                    <IconPlayerPlay className="size-3.5 shrink-0" />
                    {resumeBot.isPending ? "恢复中…" : "恢复运行"}
                  </Button>
                  {fallbackCandidate ? (
                    <Button
                      className="max-w-full shrink-0 whitespace-nowrap"
                      data-testid="paused-agent-switch"
                      onClick={() =>
                        void handleSwitchRecipient(fallbackCandidate.id)
                      }
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <IconArrowsExchange className="size-3.5 shrink-0" />
                      <span className="truncate">{`切换到 ${fallbackCandidate.name}`}</span>
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : needsSetup ? (
              <ModelSetupHint />
            ) : null}
          </>
        }
        onSubmit={(draft) => start(draft.text, false, draft.commandIds)}
        pending={pending || attaching}
      />
    </div>
  );
}
