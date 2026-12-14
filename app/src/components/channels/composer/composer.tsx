import {
  IconArrowUp,
  IconChevronUp,
  IconPlayerStopFilled,
  IconPlus,
  IconSparkles,
} from "@tabler/icons-react";
import { useRouter } from "@tanstack/react-router";
import { useReducedMotion } from "motion/react";
import type { PromptAreaHandle } from "prompt-area";
import {
  hasChips,
  isSegmentsEmpty,
  mergeAdjacentTextSegments,
  type Segment,
  segmentsToPlainText,
  text,
} from "prompt-area/helpers";
import {
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
  memo,
  type ClipboardEvent as ReactClipboardEvent,
  type ReactNode,
  type SubmitEvent,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  IDLE_MODEL_PICKER_OPEN_REQUEST,
  type ModelPickerOpenRequest,
  ModelPickerOpenRequestContext,
} from "@/components/agents/model-picker";
import {
  useModelSetupReturnTo,
  useOptionalModelAdmin,
} from "@/components/agents/model-setup-hint";
import { attachmentModality } from "@/components/channels/chat-messages";
import { syncActiveQuoteHighlights } from "@/components/chat/reply-quote";
import { GlassSweepOverlay, useGlassSweep } from "@/components/ui/liquid-glass";
import { toast } from "@/components/ui/toast";
import {
  useDocumentEvent,
  useElementEvent,
  useElementSync,
  useExternalConnection,
  useIsMobile,
  useTimeout,
  useWindowEvent,
} from "@/hooks";
import { useReportPendingAttachments } from "@/lib/activity";
import {
  attachmentUrl,
  classifyAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_EXTRACTED_CHARACTERS,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  mayBeTruncatedForModel,
  mediaTypeOf,
  shouldClaimPaste,
} from "@/lib/channels/attachments";
import { releaseStagedAttachment } from "@/lib/channels/staged-attachment";
import {
  type Attachment,
  type AttachmentsConfig,
  useAttachments,
} from "@/lib/chat/attachment-state";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import {
  mergeDraftAttachments,
  type PersistedDraftFile,
  readDraftAttachments,
  writeDraftAttachments,
} from "@/lib/chat/draft-attachment-store";
import { sendTargetsStaleChannel } from "@/lib/chat/pending-switch";
import {
  type ComposerQuotePayload,
  composerTargetPath,
  currentChatTargetPath,
  formatComposerQuotesForPrompt,
  mergeComposerQuotes,
  receiveComposerInputs,
} from "@/lib/chat/quote-event";
import {
  attachmentIdsInContent,
  currentDraftFileAccount,
  listenDraftFileSubmissions,
  listenDraftFiles,
  listenDraftFilesAccepted,
  listenSendLanded,
  markDraftRejected,
  markDraftSent,
  type RestoredQuotedSend,
  rememberedDraft,
  setThreadUi,
  stashDraftFiles,
  takeDraftFiles,
  threadUi,
  wasJustSent,
} from "@/lib/chat/ui-memory";
import { deleteChatFile } from "@/lib/chat-files";
import { tryClient } from "@/lib/client";
import { recordComposerHabit } from "@/lib/composer/mutations";
import { objectConnectionKey } from "@/lib/connection-key";
import { SendDeliveryUnknownError } from "@/lib/conversations/connection-drop";
import { shouldStopOnEscape } from "@/lib/conversations/held-supplements";
import { inboxState } from "@/lib/conversations/thread-inbox";
import { useHotkey } from "@/lib/hotkeys/use-hotkey";
import {
  getImageSizeTransition,
  type ImageSizeTransition,
  normalizePickedImages,
} from "@/lib/image-normalize";
import { useKeptVisibility } from "@/lib/kept-visible";
import { DURATION_MS } from "@/lib/motion";
import { newId } from "@/lib/new-id";
import { presenceRef } from "@/lib/presence-flag";
import { useCoarsePointer } from "@/lib/use-coarse-pointer";
import { cn } from "@/lib/utils";
import { chatFileUrl } from "../../../../../shared/chat-files";
import { Button } from "../../ui/button";
import { AttachmentStrip, type FailedUpload } from "./attachment-strip";
import {
  attachmentsConfigFor,
  chatFileRowId,
  FILE_PICKER_ACCEPT,
  FILE_PICKER_ACCEPT_WITH_DOCUMENTS,
  stagedRowId,
} from "./attachments";
import { ComposerCandidates } from "./candidate-strip";
import { Collapse } from "./collapse";
import { ComposerQuotes } from "./composer-quotes";
import { DictationButton, DictationSurface } from "./dictation-controls";
import { appendDictation } from "./dictation-draft";
import { useReportComposerShape } from "./dock";
import type { ComposerShape } from "./dock-geometry";
import {
  applyCommandChips,
  type CommandOption,
  type ComposerDraft,
  canSendDraft,
  enforceSingleAgent,
  insertTextAtSegmentOffset,
  type PromptTemplatePayload,
  retractRestoredDraft,
  toDraft,
} from "./draft";
import { InlineCompletionGhost } from "./inline-completion";
import {
  LONG_PASTE_CHARS,
  pastedTextFile,
  screenPickedFiles,
} from "./picked-files";
import { PortalPromptArea } from "./portal-prompt-area";
import { PromptTemplatePopover } from "./prompt-template-popover";
import { type RejectedFile, RejectedFiles } from "./rejected-files";
import { PLACEHOLDER_COMMANDS } from "./sources";
import { type AgentOption, buildTriggers } from "./triggers";
import { createUploadIdentity } from "./upload-identity";
import {
  createUploadProgressStore,
  useOverallUploadPercent,
} from "./upload-progress";
import { useDictation } from "./use-dictation";

function claimedClipboardFiles(
  event: ClipboardEvent,
  container: HTMLElement | null,
): File[] | null {
  const target = event.target as Node | null;
  if (!target || !container?.contains(target)) return null;
  const clipboard = event.clipboardData;
  if (!clipboard) return null;
  const files = Array.from(clipboard.items)
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  const claimed = shouldClaimPaste({
    kinds: files.map((file) => classifyAttachment(file.type)),
    plainText: clipboard.getData("text/plain"),
  });
  return claimed ? files : null;
}

/** Upload errors use the same attachment contract as the uploader. */
type UploadFailure = Parameters<
  NonNullable<AttachmentsConfig["onUploadFailed"]>
>[0];

/**
 * WHY A STAGED ATTACHMENT LEFT THE COMPOSER WITHOUT BEING SENT.
 *
 * Two different things push files down this channel and they want different words. The composer
 * used to build ONE sentence for both — "dropped when queued messages were merged into one: a
 * message can carry at most 8" — which was true of the first and false of the second: nothing is
 * merged when somebody removes a parked message, and no cap is hit. Telling them about a limit they
 * never reached is worse than saying nothing, because it sends them looking for a limit to work
 * around.
 *
 * `reduceQueue` reports the same `Attachment[]` either way, so the cause cannot be recovered from
 * the files. It is read off the queue ACTION instead, by `conversation-view.tsx`, which is the one
 * place that has both halves in hand.
 */
export type DroppedAttachmentCause =
  /** Several parked messages became one turn, and the joined message overran the per-message cap. */
  | "merged-over-cap"
  /** A parked message was taken back out of the queue, and it was carrying these. */
  | "queued-message-removed";

export type DroppedAttachments = {
  cause: DroppedAttachmentCause;
  attachments: readonly Attachment[];
};

/**
 * WHAT A STAGED ATTACHMENT ACTUALLY IS, rather than what the browser called it when it was picked
 * up. See the `images` memo for the whole account, and `attachmentModality` in `chat-messages.ts`
 * for the rule itself — the send path and the parked tiles ask this same question the same way, and
 * a second copy of the rule here would be a second thing to get wrong.
 *
 * A one-line function rather than an inline expression because BOTH halves of the strip call it and
 * they are complements: `images` keeps what this calls an image and `files` keeps everything else,
 * so the two must never be able to drift into disagreeing about one attachment.
 */
function stagedModality(attachment: Attachment) {
  const { source } = attachment;
  // Only a `url` source has been past the server, which sniffed the bytes. A `data` source's
  // `mimeType` is `file.type`: the same claim, not a second opinion on it.
  const corroborated =
    source.type === "url" && source.mimeType ? source.mimeType : undefined;
  return attachmentModality(attachment.type, corroborated);
}

/** 统一草稿与收件箱对账键：普通频道附件用原始 `attachmentId`，聊天文档用 `cf:<chatFileId>`。 */
function draftTrackingId(
  carrier: { metadata?: unknown } | undefined,
): string | undefined {
  const rowId = stagedRowId(carrier);
  if (rowId !== undefined) return rowId;
  const chatFileId = chatFileRowId(carrier);
  return chatFileId !== undefined ? `cf:${chatFileId}` : undefined;
}

const MAX_HEIGHT_PX = 220;
/**
 * Tracks the compact `text-sm` line box so PromptArea stays vertically centered in one row.
 */
const COMPACT_MIN_HEIGHT_PX = 19;
const COMPACT_MAX_HEIGHT_PX = 200;
/** 收起成横条时编辑器只留一行高（14px 字 × 1.5 行高 = 21px 行盒，与占位层严格同高居中）。 */
const PILL_MIN_HEIGHT_PX = 21;

/**
 * 解析输入框占位文案：
 * - 竖屏 / 窄窗（`< 768px` 或手机）流式回复时改用短句「可直接输入插话…」，避免与右侧「■ 停止」按钮挤占单行 Pill 宽度导致折行裁切；
 * - 宽屏保留完整快捷键提示「正在回复，可直接输入插话…（Esc 停止）」。
 */
export function resolveComposerPlaceholder({
  composing,
  isBusy,
  canQueue,
  disabled,
  compact,
  portrait,
}: {
  composing: boolean;
  isBusy: boolean;
  canQueue: boolean;
  disabled: boolean;
  compact: boolean;
  portrait: boolean;
}): string {
  if (composing) return "";
  if (isBusy && canQueue && !disabled) {
    return portrait
      ? "可直接输入插话…"
      : "正在回复，可直接输入插话…（Esc 停止）";
  }
  return compact ? "输入消息…" : "有什么想让 BOT 帮你做的？用 @ 指定 BOT";
}
/**
 * compact 输入框的「日常收起」是一个全局偏好而不是每段对话的状态：展开过一次，换频道、刷新都
 * 还是展开的，直到亲手点收起。测试里 happy-dom 也有 localStorage；没有就当收起。
 */
const COMPOSER_EXPANDED_KEY = "chisabot.composer-expanded";
export const EXPAND_COMPOSER_EVENT = "chisabot-expand-composer";

export function requestComposerExpand() {
  try {
    window.localStorage.setItem(COMPOSER_EXPANDED_KEY, "1");
  } catch {
    /* 存储不可用时仍触发当次页面展开。 */
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(EXPAND_COMPOSER_EVENT));
  }
}

function readComposerExpanded(): boolean {
  try {
    return window.localStorage.getItem(COMPOSER_EXPANDED_KEY) === "1";
  } catch {
    return false;
  }
}

export type ComposerProps = {
  className?: string;
  modelControl?: ReactNode;
  /** 输入框工具栏左侧、「+」后面的控件（机器人权限「请求批准 / 完全访问」，DESIGN.md §97）。 */
  leadingControl?: ReactNode;
  /** 输入框工具栏右侧、发送键前的「上下文」读数（DESIGN.md §25）。 */
  contextControl?: ReactNode;
  /** A model write blocks sending and parking without disabling draft editing. */
  sendBlocked?: boolean;
  /** 聊天模型尚未配置：保留输入框可自由打字存草稿，发送槽位切换为管理员「配置模型」主色 CTA 或非管理员提示。 */
  needsModelSetup?: boolean;
  /** 可选覆盖管理员判定（独立单测或无 QueryClient 宿主使用；缺省自动从当前认证用户读取）。 */
  isModelAdmin?: boolean;
  /** 可选自定义「配置模型」跳转处理器（缺省跳往 `/admin/models?open=1&returnTo=...`）。 */
  onConfigureModel?: (returnTo: string | undefined) => void;
  /** A homepage composer can expose a model only after its draft explicitly names one BOT. */
  onAgentChange?: (agentId: string | undefined) => void;
  /**
   * Classes for the editor itself rather than the frame. `className` styles the box — border,
   * background, width; the type inside it is PromptArea's, so changing it (a hero composer's
   * `text-lg`) goes through here, where tailwind-merge lets it beat the built-in `text-sm`.
   */
  editorClassName?: string;
  compact?: boolean;
  /** Agents that `@` can address. Empty means the mention menu reports an empty channel. */
  agents?: readonly AgentOption[];
  commands?: readonly CommandOption[];
  /**
   * Receives the whole draft rather than a string, so a mention or a command reaches the caller as
   * structured data instead of something it would have to re-parse out of the text.
   */
  onSubmit?: (draft: ComposerDraft) => void | Promise<void>;
  /**
   * Park this message until the turn in flight is over, instead of refusing the keystroke.
   *
   * Its presence is what lets a person type at a Bot that is already working. Without it the
   * composer goes on refusing mid-turn sends, which is still the right answer for a screen that has
   * nowhere to put a parked message — the compose screen creates the channel on send and then
   * navigates away, so anything parked there would be dropped on unmount, and a message that
   * silently disappears is worse than a send button that visibly will not go.
   *
   * Called instead of `onSubmit`, not as well as it, and it does not return a promise: parking is
   * a state change, and awaiting one would hold the composer's send lock for the length of somebody
   * else's turn and block the next correction.
   */
  onQueue?: (draft: ComposerDraft) => void;
  /** Stop the Bot mid-answer; while pending, the send button becomes a stop button. */
  onStop?: () => void;
  /**
   * The conversation cannot take another message at all, which is a property of the conversation
   * rather than of the moment: a channel whose coworker was deleted. This is the only thing that
   * stops a person typing.
   */
  disabled?: boolean;
  /**
   * A turn is in flight. It gates sending, not writing: a channel is `pending` while it is still
   * connecting and restoring its history, and the composer is on screen throughout.
   */
  pending?: boolean;
  /**
   * Put the caret in the editor the first moment it can take one, and then leave it alone. For the
   * screens where typing is the next thing a person does — choosing a coworker answers the "to"
   * field, and the message is what remains.
   *
   * Once, not on every change: it used to re-claim the caret whenever the editor became interactive
   * again, so a person who had clicked into something else — a search box, another channel's row —
   * had the cursor yanked back the moment a turn finished. A send of their own still returns the
   * caret, because that one they asked for.
   */
  autoFocus?: boolean;
  /**
   * The channel a picked file is uploaded to, and the one switch for the whole attachment feature.
   *
   * WITH NO `channelId` THIS COMPOSER BEHAVES EXACTLY AS IT DID BEFORE ATTACHMENTS EXISTED, which
   * is what keeps `/channel/new`, the home screen and the onboarding poster working untouched. No
   * config reaches `useAttachments`, so it installs no paste listener at all; the form takes no
   * drag handlers, no file input is rendered, and the `+` button goes on saying it has nothing to
   * offer. That is the right answer rather than a degraded one for a screen with nowhere to put an
   * upload: the compose screen creates its channel on send, so a file staged there would belong to
   * a channel that does not exist yet.
   */
  channelId?: string;
  /** 当前对话所属机器人 id；存在时允许直传 ≤20MB 的 PDF / DOCX 文档至 `/api/chat-files`。 */
  chatFileAgentId?: string | null;
  /**
   * 输入候选按哪个机器人出（习惯按机器人隔离）；`null` 只出快捷短语。
   * 不传（undefined）= 本表面完全关闭候选——默认值，也是测试与无 Provider 表面的安全态。
   */
  candidatesBotId?: string | null;
  /** AI 建议的对话上下文（PR5）：由有消息数据的表面传入；不传则 AI 建议不出。 */
  candidatesAiContext?: readonly { role: "user" | "bot"; text: string }[];
  /**
   * There is a run on the wire for Stop to reach.
   *
   * Not the same question as `pending`, and telling them apart is the whole reason this exists. A
   * turn is in flight from the moment somebody presses send; the run it becomes does not exist
   * until the caller has waited for whatever it has to wait for, which on a channel that is still
   * joining is up to a second and a half. A Stop button drawn in that window aborts a controller
   * nobody has made yet: the press is swallowed, the message goes anyway, and the one control the
   * whole affordance leans on has quietly lied.
   *
   * Defaults to `pending`, which is the right answer for a caller with no gap between the two.
   */
  stoppable?: boolean;
  /** CB-104: Stop was pressed and the turn is winding down; the button reads 「停止中…」. */
  stopping?: boolean;
  /** CB-104: the stop request failed; the button reads 「停止失败，重试」 and presses `onRetryStop`. */
  stopFailed?: boolean;
  onRetryStop?: () => void;
  initialValue?: string;
  /**
   * 这段对话的草稿记在哪（DESIGN.md §88）：通常是频道 id。给了它，输入框的字（含 @ / 命令小块）离开再回来、刷新后
   * 还在，选好的附件按账号保存在本机，回来或刷新后恢复。不给就和以前一样，什么都不记。
   */
  draftKey?: string;
  /**
   * 还没有对话、但可以马上建一段的页面（新话题页，A1）：没有 `channelId` 时，`+`、粘贴、拖入照样收文件，
   * 交给这里（调用方先建对话、把字和文件交过去、再跳转）。交出去之前把输入框里的字同步记进 `draftKey`。
   * 有 `channelId` 时不用它。
   */
  onAttachWithoutChannel?: (files: File[]) => void;
  /**
   * Files a caller's queue left behind, and WHY, reported so they read as a refusal rather than
   * vanishing.
   *
   * Two causes reach here and they are not interchangeable — see `DroppedAttachments` above.
   * Joining several parked messages into one drained turn can overflow
   * `MAX_ATTACHMENTS_PER_MESSAGE` in a way no per-draft check ever saw coming (see `reduceQueue`'s
   * `droppedAttachments` in `queue.ts`), and removing a parked message takes whatever it was
   * carrying with it. Either way those files are still staged server-side, so saying nothing is not
   * neutral: it is a person finding out from a 409 on their next upload, with nothing connecting
   * that refusal to the files that silently disappeared.
   *
   * A FRESH OBJECT EACH TIME SOMETHING IS DROPPED is what this relies on — see the effect below.
   * The caller builds one per event, which it has to do anyway to say which cause it was.
   */
  droppedAttachments?: DroppedAttachments;
  /**
   * HOW MANY ATTACHMENTS ARE SITTING IN THE CALLER'S QUEUE, BECAUSE THE SERVER IS STILL COUNTING
   * THEM AND THIS COMPOSER CANNOT SEE THEM.
   *
   * Parking a message takes its chips off the strip — the queue owns them now — but nothing about
   * the rows behind them changes: `attachedAt` is written only when the message is really sent, so
   * they stay `attached_at IS NULL` in this composer's `uploadGroup` for the whole life of the
   * in-flight turn, and the server's upload cap counts exactly that set. The strip is empty,
   * `screenPickedFiles` is told `alreadyStaged: 0`, the pick is accepted, the upload round-trips,
   * and the server answers 409 for a file the client had already said yes to. Park eight files
   * during a turn — or three messages carrying three each — and the next one is refused.
   *
   * A per-draft cap that ignores the queue cannot agree with a per-group cap that does not, so the
   * one number the client screens against has to include both halves.
   *
   * NOT THE CLOSED-TAB LOCKOUT, and worth saying so because the sentence is the same: parked files
   * are drawn in the transcript, come back if the message is taken out of the queue, and their rows
   * are stamped the moment the turn drains. The cost is a refusal that should have been instant and
   * in our words arriving after a round trip in the server's.
   *
   * The count rather than the attachments, because that is all the screen needs and the queue's
   * shape is the caller's business. `conversation-view.tsx` owns the queue and is the only thing
   * that can sum this; a caller with no queue leaves it out and nothing changes.
   */
  queuedAttachmentCount?: number;
  /** 形态在单行 pill 与展开/多行 card 间切换时通知调用方。 */
  onShapeChange?: (shape: ComposerShape) => void;
};

/**
 * A draft holding more files than one message may carry.
 *
 * A function rather than a comparison written twice, because the two readers must never disagree:
 * the button that refuses the press, and `submitDraft`, which refuses the Enter key that never
 * looks at the button. See `tooManyStaged` for how a strip gets over the cap at all.
 */
function overCap(draft: ComposerDraft): boolean {
  return draft.attachments.length > MAX_ATTACHMENTS_PER_MESSAGE;
}

/** What the person is told when Send is held shut by the cap, and what to do about it. */
function tooManyStagedReason(count: number): string {
  return (
    `已经选了 ${count} 个附件，一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个。` +
    `再去掉 ${count - MAX_ATTACHMENTS_PER_MESSAGE} 个才能发送。`
  );
}

/**
 * One sentence per cause, and they say different things because different things happened.
 *
 * A merge names the cap, because that is the limit the person can work around — send fewer at once.
 * A removal names the removal and nothing else: there is no limit to explain, and inventing one
 * would send somebody hunting for a rule they never hit.
 */
const DROPPED_REASON: Record<DroppedAttachmentCause, string> = {
  "merged-over-cap": `合并排队消息时去掉了：一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件。`,
  "queued-message-removed": "随排队消息一起去掉了。",
};

/**
 * WHAT A FILE DROPPED ON A COMPOSER THAT CANNOT TAKE IT IS TOLD, AND WHY IT IS TOLD ANYTHING.
 *
 * Catching the drop (see `refuseDragOver`/`refuseDrop` below) is what stops the browser from
 * navigating the app away, and that alone would be a fix. It would also be a file that vanished:
 * the person aimed a screenshot at the one box on the screen that takes screenshots, let go, and
 * got nothing back — no chip, no error, no cursor change that outlasts the gesture. That is the
 * exact failure `rejected` exists to end for every other door into this composer, and a drop is
 * not a lesser door than the `+` button.
 *
 * TWO SENTENCES, BECAUSE THE TWO REFUSALS ARE NOT THE SAME REFUSAL. One is a "not yet" with a next
 * step the person can take immediately; the other is a "not here, ever". Sharing one string
 * between them would either promise a send that will never work or hide the send that will.
 *
 * NEITHER NAMES A CAUSE THIS COMPONENT CANNOT SEE. `disabled` is a plain boolean prop —
 * `channel-chat.tsx` passes `!channel.active` and its own notice says the coworker was deleted,
 * but that is the CALLER'S knowledge, and a composer that repeated it would be guessing on behalf
 * of every future caller that disables it for some other reason. So this says only what is true of
 * all of them: nothing can be sent from here, so nothing can be attached to it either.
 *
 * The filename is not repeated inside the reason — `RejectedFiles` renders `<name>: <reason>` —
 * matching `DROPPED_REASON` above rather than `picked-files.ts`, whose strings quote the name a
 * second time.
 */
const UNACCEPTED_DROP_REASON = {
  "cannot-send": "没有附上：这个对话已经不能发消息了。",
  "no-conversation":
    "没有附上：还没有对话。先发出这条消息，再往打开的对话里附文件。",
} as const;

/*
 * 不随渲染变的按钮内容和默认值放模块级（jank FIX-PLAN §5 / P2-1）：同一个元素 / 数组引用，
 * Composer 自己重渲（打字、上传）时 Button 和依赖 `agents` 的 memo 不会被白白刷新。
 */
const NO_AGENTS: readonly AgentOption[] = [];
const STOP_ICON = <IconPlayerStopFilled className="size-3" />;
const SEND_ICON = <IconArrowUp className="size-[18px]" stroke={2.25} />;

function ComposerImpl({
  className,
  modelControl,
  leadingControl,
  contextControl,
  sendBlocked = false,
  needsModelSetup = false,
  isModelAdmin,
  onConfigureModel,
  onAgentChange,
  editorClassName,
  compact = false,
  agents = NO_AGENTS,
  commands = PLACEHOLDER_COMMANDS,
  onSubmit,
  onQueue,
  onStop,
  disabled = false,
  pending = false,
  autoFocus = false,
  channelId,
  chatFileAgentId,
  candidatesBotId,
  candidatesAiContext,
  stoppable,
  stopping = false,
  stopFailed = false,
  onRetryStop,
  initialValue,
  draftKey,
  onAttachWithoutChannel,
  droppedAttachments,
  // Nothing parked is the right answer for every caller without a queue, which is most of them.
  queuedAttachmentCount = 0,
  onShapeChange,
}: ComposerProps) {
  const accountId = currentDraftFileAccount();
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const conversationScope = useConversationScope();
  const router = useRouter({ warn: false });
  const detectedModelAdmin = useOptionalModelAdmin();
  const effectiveIsAdmin = isModelAdmin ?? detectedModelAdmin;
  const configureModelBtnRef = useRef<HTMLButtonElement | null>(null);
  const fileDraft = useRef(new Map<string, PersistedDraftFile>());
  const normalizedImageSizes = useRef(new Map<string, ImageSizeTransition>());
  const localPreviewUrls = useRef(
    new Map<string, { file: File; url: string }>(),
  );
  const revokePreviewUrl = useCallback((key: string) => {
    normalizedImageSizes.current.delete(key);
    const entry = localPreviewUrls.current.get(key);
    if (!entry) return;
    localPreviewUrls.current.delete(key);
    if (
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      try {
        URL.revokeObjectURL(entry.url);
      } catch {
        /* 浏览器/测试环境不支持 revokeObjectURL 时安全忽略 */
      }
    }
  }, []);
  const revokeAllPreviewUrls = useCallback(() => {
    for (const key of [...localPreviewUrls.current.keys()]) {
      revokePreviewUrl(key);
    }
  }, [revokePreviewUrl]);
  const ensurePreviewUrl = useCallback(
    (key: string, file: File) => {
      if (classifyAttachment(file.type) !== "image") return;
      if (
        typeof URL === "undefined" ||
        typeof URL.createObjectURL !== "function"
      ) {
        return;
      }
      const existing = localPreviewUrls.current.get(key);
      if (existing?.file === file) return;
      if (existing) revokePreviewUrl(key);
      try {
        localPreviewUrls.current.set(key, {
          file,
          url: URL.createObjectURL(file),
        });
      } catch {
        /* 受限环境无法创建 blob URL 时回退到占位骨架 */
      }
    },
    [revokePreviewUrl],
  );
  const fileDraftReadKey = useRef<string | null>(null);
  const lastSeenDraftKey = useRef<string | undefined>(draftKey);
  const fileDraftAlive = useRef(true);
  const restoringFiles = useRef(false);
  const acceptedDuringRestore = useRef(new Set<string>());
  const removedDuringRestore = useRef(new Set<string>());
  const activeRetries = useRef(new Map<string, object>());
  useExternalConnection(true, () => {
    fileDraftAlive.current = true;
    return () => {
      fileDraftAlive.current = false;
      revokeAllPreviewUrls();
    };
  });
  const storageErrorShown = useRef(false);
  const reportFileStorageError = useCallback(() => {
    if (storageErrorShown.current) return;
    storageErrorShown.current = true;
    toast.error("附件草稿未能保存在本机，请先发送或保留原文件后再刷新。");
  }, []);
  const persistFileDraft = useCallback(() => {
    if (!accountId || !draftKey) return Promise.resolve();
    const files = [...fileDraft.current.values()];
    const write = restoringFiles.current
      ? mergeDraftAttachments(accountId, draftKey, files, {
          removedIds: [...removedDuringRestore.current],
          acceptedTrackingIds: [...acceptedDuringRestore.current],
        })
      : writeDraftAttachments(accountId, draftKey, files);
    return write.catch(reportFileStorageError);
  }, [accountId, draftKey, reportFileStorageError]);
  const saveFileDraft = useCallback(() => {
    void persistFileDraft();
  }, [persistFileDraft]);
  const [value, setValue] = useState<Segment[]>(
    () =>
      rememberedDraft(
        draftKey,
        isPromptSegment,
        (segments) => toDraft(segments).text,
      ) ?? (initialValue ? [{ type: "text", text: initialValue }] : []),
  );
  /*
   * 草稿跟着打字记下来（§88）。第一次画出来的那一份不用写；发出去后输入框清空，记下的草稿也一起清掉。
   * 写进内存是同步的，落到 localStorage 合并 600ms（ui-memory.ts）。
   */
  const draftWritten = useRef<Segment[] | null>(value);
  useExternalConnection(
    draftKey ? `${draftKey}\0${objectConnectionKey(value)}` : false,
    () => {
      if (!draftKey || draftWritten.current === value) return;
      draftWritten.current = value;
      const restored = restoredQuotedSend.current;
      const persisted =
        uncertainDraft.current && restored
          ? (retractRestoredDraft(value, restored.bodyText) ?? value)
          : value;
      const keep =
        !isSegmentsEmpty(persisted) &&
        !wasJustSent(draftKey, toDraft(persisted).text);
      setThreadUi(draftKey, { draft: keep ? persisted : undefined });
    },
  );
  /*
   * 「没发出去」判错、这句其实落地了（channel-chat 的迟到对账 → sendLanded）：失败时塞回来的
   * 这份草稿是多余的——消息在对话里、回答可能正在写，留着它再按一次发送就是同一句话发两遍。
   * 只在「字没被动过」时收：塞回来之后他又编辑 / 续打了，那些是他自己的字，照 §88.4 的规矩不碰。
   */
  useExternalConnection(draftKey || null, (activeKey) =>
    listenSendLanded(activeKey, (landed) => {
      const restored = restoredQuotedSend.current;
      if (restored && landed.trim() === restored.fullText.trim()) {
        setValue(
          (current) =>
            retractRestoredDraft(current, restored.bodyText) ?? current,
        );
        if (
          restored.quotes &&
          JSON.stringify(replyQuotesRef.current) ===
            JSON.stringify(restored.quotes)
        ) {
          replyQuotesRef.current = [];
          setReplyQuotes([]);
        } else if (
          restored.quote &&
          replyQuotesRef.current.length === 1 &&
          replyQuotesRef.current[0] === restored.quote
        ) {
          replyQuotesRef.current = [];
          setReplyQuotes([]);
        }
        restoredQuotedSend.current = null;
        uncertainDraft.current = false;
        setThreadUi(activeKey, { restoredSend: undefined });
      } else {
        setValue((current) => retractRestoredDraft(current, landed) ?? current);
      }
    }),
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitInFlight = useRef(false);
  /**
   * 日常收起的横条 ⇄ 完整工具栏（只对 compact 分支生效；hero 输入框没有收起态）。
   * 状态是全局偏好：一次展开对所有 compact 输入框生效、跨刷新保留。
   */
  const [expanded, setExpandedState] = useState(readComposerExpanded);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  /**
   * 收起横条 ⇄ 展开卡片共用同一棵 `<form>` 与 `<PromptArea>`，仅在形态切换期间短暂挂
   * `data-morphing` 暂停液态玻璃重算（`glass-hold`），不再卸载编辑器或触发闪暗补间。
   */
  const [morphing, setMorphing] = useState(false);
  const modelPickerSeqRef = useRef(0);
  const [modelPickerOpenRequestId, setModelPickerOpenRequestId] = useState(0);
  const consumeModelPickerOpenRequest = useCallback(
    () => setModelPickerOpenRequestId(0),
    [],
  );
  const modelPickerOpenRequest = useMemo<ModelPickerOpenRequest>(
    () =>
      modelPickerOpenRequestId > 0
        ? {
            requestId: modelPickerOpenRequestId,
            consume: consumeModelPickerOpenRequest,
          }
        : IDLE_MODEL_PICKER_OPEN_REQUEST,
    [modelPickerOpenRequestId, consumeModelPickerOpenRequest],
  );
  const reduceMotion = useReducedMotion();
  const { sweeping, triggerSweep } = useGlassSweep();
  useTimeout(() => setMorphing(false), morphing ? DURATION_MS.normal : null);
  const setExpanded = useCallback(
    (next: boolean) => {
      if (!next) setModelPickerOpenRequestId(0);
      if (next === expandedRef.current) return;
      if (!reduceMotion) setMorphing(true);
      setExpandedState(next);
      try {
        window.localStorage.setItem(COMPOSER_EXPANDED_KEY, next ? "1" : "0");
      } catch {
        /* 存储不可用时只影响本次挂载，不挡切换。 */
      }
    },
    [reduceMotion],
  );
  useWindowEvent(EXPAND_COMPOSER_EVENT, () => {
    if (compact) setExpanded(true);
  });
  const composerFormRef = useMemo(() => presenceRef("has-composer"), []);
  const promptAreaRef = useRef<PromptAreaHandle>(null);
  /*
   * 本地输入候选（快捷短语 + 高频习惯）：跟着整份草稿的纯文本走，防抖 180ms 后按前缀问服务器。
   * 带 chip（@ / 命令）的草稿不出候选——填入是整框替换，chip 会被抹掉，宁可不出也不毁字。
   * 候选条只在文本稳定（防抖追平）时显示，打字中途不闪旧候选。
   */
  const acceptCandidate = useCallback((phrase: string) => {
    promptAreaRef.current?.setText(phrase);
    promptAreaRef.current?.focus();
  }, []);
  /*
   * 行内补全接受（PR6）：suffix 只追加——无 chip 是出 ghost 的前置条件，
   * 纯文本拼接不毁任何字；setText 之后焦点与 caret 回到编辑器末尾。
   */
  const acceptInlineCompletion = useCallback(
    (suffix: string) => {
      promptAreaRef.current?.setText(`${segmentsToPlainText(value)}${suffix}`);
      promptAreaRef.current?.focus();
    },
    [value],
  );
  const [hasCandidates, setHasCandidates] = useState(false);
  const [wrappedMultiline, setWrappedMultiline] = useState(false);
  const [pendingTemplate, setPendingTemplate] = useState<{
    template: PromptTemplatePayload;
    insertOffset: number;
  } | null>(null);
  const lastTemplateDraftKeyRef = useRef(draftKey);
  if (lastTemplateDraftKeyRef.current !== draftKey) {
    lastTemplateDraftKeyRef.current = draftKey;
    if (pendingTemplate !== null) {
      setPendingTemplate(null);
    }
  }
  const handleInsertPromptTemplate = useCallback(
    (resolvedText: string) => {
      const offset = pendingTemplate?.insertOffset ?? 0;
      setPendingTemplate(null);
      if (resolvedText) {
        setValue((current) =>
          insertTextAtSegmentOffset(current, offset, resolvedText),
        );
      }
      requestAnimationFrame(() => {
        promptAreaRef.current?.focus();
      });
    },
    [pendingTemplate],
  );
  const handleCancelPromptTemplate = useCallback(() => {
    setPendingTemplate(null);
    requestAnimationFrame(() => {
      promptAreaRef.current?.focus();
    });
  }, []);
  const reportDockShape = useReportComposerShape();
  /*
   * 候选条按表面显式启用（candidatesBotId !== undefined）：Composer 是叶子组件，
   * 没有 QueryClientProvider 的测试与表面照样渲染它，查询只在容器组件里发生。
   */
  const candidateStrip =
    candidatesBotId === undefined ? null : (
      <ComposerCandidates
        botId={candidatesBotId}
        {...(candidatesAiContext ? { aiContext: candidatesAiContext } : {})}
        hasChips={hasChips(value)}
        onAccept={acceptCandidate}
        onVisibilityChange={setHasCandidates}
        text={segmentsToPlainText(value).trim()}
      />
    );
  const [replyQuotes, setReplyQuotes] = useState<ComposerQuotePayload[]>(() => {
    const savedDraft = threadUi(draftKey);
    const initial =
      savedDraft?.quotes ?? (savedDraft?.quote ? [savedDraft.quote] : []);
    if (initial.length === 0) return [];
    const restoredList =
      savedDraft?.restoredSend?.quotes ??
      (savedDraft?.restoredSend?.quote
        ? [savedDraft.restoredSend.quote]
        : null);
    return restoredList &&
      JSON.stringify(initial) === JSON.stringify(restoredList)
      ? [...restoredList]
      : [...initial];
  });
  const replyQuotesRef = useRef(replyQuotes);
  const savedQuotesRef = useRef(replyQuotes);
  replyQuotesRef.current = replyQuotes;
  const quoteRevision = useRef(0);
  const restoredQuotedSend = useRef<RestoredQuotedSend | null>(
    threadUi(draftKey)?.restoredSend ?? null,
  );
  const uncertainDraft = useRef(false);
  useExternalConnection(
    draftKey ? `${draftKey}\0${objectConnectionKey(replyQuotes)}` : false,
    () => {
      if (!draftKey || savedQuotesRef.current === replyQuotes) return;
      savedQuotesRef.current = replyQuotes;
      const restored = restoredQuotedSend.current;
      const persistedQuotes =
        uncertainDraft.current &&
        restored?.quotes &&
        JSON.stringify(restored.quotes) === JSON.stringify(replyQuotes)
          ? []
          : replyQuotes;
      setThreadUi(draftKey, {
        quotes: persistedQuotes.length > 0 ? persistedQuotes : undefined,
      });
    },
  );
  const removeReplyQuote = useCallback((index: number) => {
    quoteRevision.current++;
    const next = replyQuotesRef.current.filter((_, idx) => idx !== index);
    replyQuotesRef.current = next;
    setReplyQuotes(next);
  }, []);
  const clearAllReplyQuotes = useCallback(() => {
    quoteRevision.current++;
    replyQuotesRef.current = [];
    setReplyQuotes([]);
  }, []);
  const visibility = useKeptVisibility();
  const targetPath = composerTargetPath(channelId, draftKey);
  const modelSetupReturnTo = useModelSetupReturnTo(targetPath);
  const handleConfigureModel = useCallback(() => {
    if (onConfigureModel) {
      onConfigureModel(modelSetupReturnTo);
      return;
    }
    const search = modelSetupReturnTo
      ? { open: "1" as const, returnTo: modelSetupReturnTo }
      : { open: "1" as const };
    if (router) {
      void router.navigate({ to: "/admin/models", search });
    } else if (typeof window !== "undefined") {
      const params = new URLSearchParams({ open: "1" });
      if (modelSetupReturnTo) params.set("returnTo", modelSetupReturnTo);
      window.location.assign(`/admin/models?${params.toString()}`);
    }
  }, [modelSetupReturnTo, onConfigureModel, router]);
  const highlightScopeKey = `${targetPath}\0${draftKey ?? ""}`;
  useExternalConnection(
    `${disabled ? 1 : 0}\0${highlightScopeKey}\0${objectConnectionKey(replyQuotes)}\0${objectConnectionKey(visibility)}`,
    () => {
      const sync = () => {
        const visible = !disabled && visibility.get();
        syncActiveQuoteHighlights(
          highlightScopeKey,
          visible ? replyQuotes : [],
        );
      };
      sync();
      const off = visibility.subscribe(sync);
      return () => {
        off();
        syncActiveQuoteHighlights(highlightScopeKey, []);
      };
    },
  );
  const activeComposer = () =>
    visibility.get() && currentChatTargetPath() === targetPath;
  const activeComposerRef = useRef(activeComposer);
  activeComposerRef.current = activeComposer;
  useExternalConnection(
    `${disabled ? 1 : 0}\0${targetPath}\0${objectConnectionKey(visibility)}`,
    () => {
      const receiver = receiveComposerInputs({
        targetPath,
        active: () => !disabled && activeComposerRef.current(),
        consume: (input) => {
          if (input.kind === "open-model-picker") {
            setExpanded(true);
            setModelPickerOpenRequestId(++modelPickerSeqRef.current);
            return;
          }
          let shouldFocusEditor = true;
          const addition =
            input.kind === "quote" ? input.quote.prompt?.trim() : input.text;
          if (input.kind === "quote") {
            shouldFocusEditor = input.quote.mode !== "append";
            const merged = mergeComposerQuotes(
              replyQuotesRef.current,
              input.quote,
            );
            if (
              merged.overBudget &&
              merged.quotes.length === replyQuotesRef.current.length
            ) {
              toast.info("引用内容已达 4000 字上限，请先精简已有引用。");
            } else if (!merged.duplicate) {
              quoteRevision.current++;
              replyQuotesRef.current = merged.quotes;
              setReplyQuotes(merged.quotes);
            }
          }
          if (addition) {
            setValue((current) =>
              mergeAdjacentTextSegments([
                ...current,
                text(isSegmentsEmpty(current) ? addition : `\n${addition}`),
              ]),
            );
          }
          if (shouldFocusEditor) {
            requestAnimationFrame(() => {
              if (!activeComposerRef.current()) return;
              promptAreaRef.current?.focus();
              promptAreaRef.current?.setCursorToEnd();
            });
          }
        },
      });
      const off = visibility.subscribe(() => {
        if (!visibility.get()) setModelPickerOpenRequestId(0);
        receiver.flush();
      });
      return () => {
        off();
        receiver.dispose();
        setModelPickerOpenRequestId(0);
      };
    },
  );
  /*
   * IME state, kept outside React.
   *
   * `prompt-area` renders the controlled `value` back into the contenteditable on every change. With
   * a Chinese/Japanese input method the first composing character arrives through `onChange` while
   * the composition is still open; writing it back into the DOM at that moment cancels the
   * composition, which is why the first character looked like it never reached the input. Hold the
   * change until `compositionend` instead, and let the editor's own DOM keep the composing text.
   */
  const composingRef = useRef(false);
  const pendingChangeRef = useRef<Segment[] | null>(null);
  /**
   * WHETHER THE PLACEHOLDER HAS TO STEP ASIDE, as React sees it. The ref above is what decides to
   * hold the change; this is only what the placeholder is drawn from.
   *
   * WHY IT IS NEEDED AT ALL: `prompt-area` draws its placeholder when the controlled `value` is
   * empty — and during a composition the value deliberately IS empty, because the composing text is
   * not committed until `compositionend`. The placeholder therefore sat on top of the pinyin the
   * input method was still drawing. Hiding it takes a render, and a render is safe here only
   * because nothing it changes touches the editor: `value` keeps its identity, so prompt-area's
   * write-back effect does not run, and the only thing that changes is the placeholder string.
   */
  const [composing, setComposing] = useState(false);
  /**
   * The composer's outer element, and the reason the hook's own `containerRef` is left on the
   * floor.
   *
   * `useAttachments` scopes its `document` paste listener with exactly this test — is the event's
   * target inside the element holding my ref — so an unheld ref is a listener that returns on
   * every paste. That is the point. This composer deliberately does its own paste handling (see
   * the listener below for why), and while ours claimed every paste carrying a file the SDK's
   * never got a look in. It does now, on the pastes we decline, and it does not decline them: a
   * spreadsheet cell was staged TWICE, once by us and once by it, and a Word paste that we
   * correctly let through as text had its picture attached anyway. Holding the ref ourselves is
   * what makes this composer the only thing in the app that decides what a paste means.
   */
  const containerRef = useRef<HTMLDivElement>(null);
  useHotkey(
    "focus-composer",
    () => {
      const el = containerRef.current;
      if (!el?.isConnected || el.closest("[inert],[hidden]")) return false;
      promptAreaRef.current?.focus();
    },
    {
      enabled: () => {
        const el = containerRef.current;
        return Boolean(el?.isConnected && !el.closest("[inert],[hidden]"));
      },
    },
  );
  /**
   * ON A TOUCH SCREEN, ENTER IS A NEWLINE (audit M4-1). A soft keyboard has no Shift, so with Enter
   * bound to send there was no way to type a second line; Send is the button. The keyboard's Enter
   * key is labelled to match through `enterkeyhint`, which PromptArea does not forward, so it is
   * set on the editable element directly.
   */
  const coarsePointer = useCoarsePointer();
  useElementSync(
    containerRef,
    { coarsePointer, compact },
    (container, next) => {
      const editor = container.querySelector("[contenteditable]");
      editor?.setAttribute(
        "enterkeyhint",
        next.coarsePointer ? "enter" : "send",
      );
    },
  );
  /** Dictation returns the caret once the editor can accept it. */
  const wantsFocus = useRef(false);
  const sendDictatedDraft = useRef(false);
  const dictation = useDictation((transcript, intent) => {
    setValue((current) => appendDictation(current, transcript));
    sendDictatedDraft.current = intent === "send";
    wantsFocus.current = true;
  }, disabled);
  /** `autoFocus` has been honoured once, and is not owed again for the life of this composer. */
  const claimedAutoFocus = useRef(false);
  /**
   * EVERY REFUSAL THIS COMPOSER HAS EVER MADE, BECAUSE NOTHING ELSE REMEMBERS THEM.
   *
   * An `Attachment` has no error state and the hook has no retry: a failed upload removes the
   * placeholder from the strip and calls `onUploadFailed` exactly once, so a refusal that is not
   * kept here is a file that vanished from the composer with nothing said about it. Our own
   * pre-check adds to the same list, so the two sources of "no" read as one list of reasons.
   */
  const [rejected, setRejected] = useState<RejectedFile[]>([]);

  const dismissRejections = useCallback(() => setRejected([]), []);
  /** How far each upload has got — outside React state, see `upload-progress.ts`. */
  const [progressStore] = useState(createUploadProgressStore);
  /**
   * Which upload is which: every per-upload record below is keyed by the attachment's own local id,
   * not its file name + size — see `upload-identity.ts`.
   */
  const [uploadIdentity] = useState(() => createUploadIdentity(newId));
  /**
   * Each in-flight upload's AbortController, keyed by local id like the progress store, so taking a
   * chip off mid-upload cancels ITS request (and only its) instead of letting a megabyte finish
   * going up for nothing. An entry leaves when its upload lands, fails or is cancelled.
   */
  const uploadAborts = useRef(new Map<string, AbortController>());
  /** Uploads cancelled on purpose: their rejection is the person's own doing, not news. */
  const abortedUploads = useRef(new Set<string>());
  /** The full text of each long paste that became a card, for its preview; see `handleRawPaste`. */
  const pastedTexts = useRef(new Map<string, string>());
  /** A pasted-text file's text until `stageFiles` gives it a local id to be filed under. */
  const pastedSources = useRef(new WeakMap<File, string>());
  /** Uploads that failed on the way to the server, kept as tiles with a retry (audit M4-3). */
  const [failedUploads, setFailedUploads] = useState<
    (Omit<FailedUpload, "name"> & { file: File; saved?: PersistedDraftFile })[]
  >([]);

  /**
   * `newId()` rather than `crypto.randomUUID()`, for the reason `uploadGroup` below sets out at
   * length: the function is ABSENT outside a secure context, so on a deployment served over plain
   * `http://<address>` this throws rather than returning something worse.
   *
   * The throw would land in the worst possible place. This is the SDK's `onUploadFailed`, called
   * from inside `processFiles` — so the report of a failed upload would itself fail, the file
   * would leave the strip the way a failed upload always does, and the sentence explaining it
   * would never arrive. Every upload refusal in the app comes through here.
   */
  const recordRejection = useCallback(
    (failure: UploadFailure) => {
      const failedKey = uploadIdentity.keyOfFile(failure.file);
      uploadIdentity.forget(failure.file);
      progressStore.clear(failedKey);
      uploadAborts.current.delete(failedKey);
      pastedTexts.current.delete(failedKey);
      revokePreviewUrl(failedKey);
      if (abortedUploads.current.delete(failedKey)) return;
      /*
       * A FAILED UPLOAD KEEPS ITS TILE (audit M4-3). The SDK has already taken the placeholder off the
       * strip, but the `File` is still in hand here, so it goes back on as a failed tile with the
       * reason and a retry rather than vanishing and leaving the person to find the file again.
       * Refusals of the file itself (type, size) are still news about a file that will never go, so
       * they stay in the refusal list.
       */
      if (failure.reason === "upload-failed") {
        const existing = fileDraft.current.get(failedKey);
        if (existing) {
          const { attachment: _attachment, ...rest } = existing;
          fileDraft.current.set(failedKey, {
            ...rest,
            failedReason: failure.message,
          });
        } else {
          fileDraft.current.set(failedKey, {
            id: failedKey,
            file: failure.file,
            failedReason: failure.message,
          });
        }
        saveFileDraft();
        setFailedUploads((current) => [
          ...current,
          { id: failedKey, file: failure.file, reason: failure.message },
        ]);
        return;
      }
      if (restoringFiles.current) removedDuringRestore.current.add(failedKey);
      fileDraft.current.delete(failedKey);
      saveFileDraft();
      setRejected((current) => [
        ...current,
        {
          id: newId(),
          name: failure.file.name,
          reason: failure.message,
        },
      ]);
    },
    [uploadIdentity, progressStore, saveFileDraft, revokePreviewUrl],
  );

  /**
   * THIS COMPOSER'S UPLOAD GROUP: one key, minted once, sent with every upload it makes.
   *
   * The per-message cap has two enforcers, and before this they counted different sets. The client
   * counts what is on its own screen; the server counted every unsent row this person had in this
   * channel. They agree only while nothing has been left behind — and a closed tab, a stopped run
   * or a removed queued message leaves exactly that. The client would then accept a pick the server
   * refused with a 409 naming files nobody could see, and eight orphans locked uploads in that
   * channel until the sweeper's 24-hour window expired. Grouping the rows by the composer that
   * staged them is what makes both sides count the same set.
   *
   * The upload group is per mount. Draft persistence separately retains originals and uploaded
   * references, so a reload can reuse surviving staged rows without reusing this upload group.
   *
   * `newId()` rather than `crypto.randomUUID()`, which does not exist outside a secure context —
   * on a deployment reached at plain `http://<address>` the call is not merely wrong, it throws,
   * and the throw here would abort the whole screening pass rather than fail one upload. See
   * `lib/new-id.ts`.
   *
   * Lazy `useState` rather than `useRef(newId())`, whose argument would be evaluated on every
   * render to be thrown away — cheap, but it would also mean the id nobody keeps is minted
   * hundreds of times per composer.
   */
  const [uploadGroup] = useState(newId);

  /**
   * EVERY SERVER ROW THIS COMPOSER HAS CREATED AND NOT YET ACCOUNTED FOR.
   *
   * A row leaves this set exactly one of two ways: a message takes ownership of it
   * (`releaseStagedRows`, on send and on queue), or the reconciler below finds it has no chip left
   * and gives it back to the server. Anything still in here is a row whose fate is undecided.
   *
   * A ref rather than state: nothing on screen is drawn from it, and a set that re-rendered the
   * composer on every upload would invalidate all four attachment memos for no visible reason.
   */
  const uploadedRows = useRef<Set<string>>(new Set());
  /** 与 `uploadedRows` 对称：记录本输入框直传至 `/api/chat-files`、尚未随消息发出的文档 id。 */
  const uploadedChatFiles = useRef<Set<string>>(new Set());

  const recordUpload = useCallback(
    (attachmentId: string, file: File) => {
      uploadedRows.current.add(attachmentId);
      // Landed: nothing left to cancel or to count up.
      const key = uploadIdentity.keyOfFile(file);
      uploadAborts.current.delete(key);
      abortedUploads.current.delete(key);
      progressStore.clear(key);
    },
    [uploadIdentity, progressStore],
  );

  const recordChatFileUpload = useCallback(
    (chatFileId: string, file: File) => {
      uploadedChatFiles.current.add(chatFileId);
      const key = uploadIdentity.keyOfFile(file);
      uploadAborts.current.delete(key);
      abortedUploads.current.delete(key);
      progressStore.clear(key);
    },
    [uploadIdentity, progressStore],
  );

  /**
   * These rows belong to a message now, not to this composer, so it must stop offering to delete
   * them. Called before the chips are taken off, on both paths where a draft carries its
   * attachments away — the send that became a message, and the parked message the queue now owns.
   *
   * Getting this wrong in the other direction is the expensive one: leave a row in the set and the
   * reconciler will notice the chip has gone and DELETE an attachment that has just been sent, or
   * that a queued message is still waiting to send.
   */
  const releaseStagedRows = useCallback(
    (released: readonly Attachment[], accepted = true) => {
      for (const attachment of released) {
        const rowId = stagedRowId(attachment);
        if (rowId !== undefined) {
          uploadedRows.current.delete(rowId);
        }
        const chatFileId = chatFileRowId(attachment);
        if (chatFileId !== undefined) {
          uploadedChatFiles.current.delete(chatFileId);
        }
        pastedTexts.current.delete(uploadIdentity.keyOf(attachment));
      }
      if (accepted) {
        if (restoringFiles.current) {
          for (const attachment of released) {
            const trackingId = draftTrackingId(attachment);
            if (trackingId) acceptedDuringRestore.current.add(trackingId);
            removedDuringRestore.current.add(uploadIdentity.keyOf(attachment));
          }
        }
        const releasedIds = new Set(
          released.map((attachment) => attachment.id),
        );
        for (const [key, saved] of fileDraft.current)
          if (saved.attachment && releasedIds.has(saved.attachment.id)) {
            if (restoringFiles.current) removedDuringRestore.current.add(key);
            fileDraft.current.delete(key);
            revokePreviewUrl(key);
          }
        saveFileDraft();
      }
    },
    [uploadIdentity, saveFileDraft, revokePreviewUrl],
  );

  const attachmentsConfig = useMemo(
    () =>
      channelId
        ? attachmentsConfigFor(
            channelId,
            uploadGroup,
            recordRejection,
            recordUpload,
            (file, fraction) =>
              progressStore.set(uploadIdentity.keyOfFile(file), fraction * 100),
            (file) => {
              const key = uploadIdentity.keyOfFile(file);
              const controller = new AbortController();
              // Its chip was taken off while it still waited in the SDK's queue: never send it.
              if (abortedUploads.current.has(key)) controller.abort();
              else uploadAborts.current.set(key, controller);
              return controller.signal;
            },
            chatFileAgentId,
            recordChatFileUpload,
          )
        : undefined,
    [
      channelId,
      uploadGroup,
      recordRejection,
      recordUpload,
      progressStore,
      uploadIdentity,
      chatFileAgentId,
      recordChatFileUpload,
    ],
  );

  /**
   * The queue just left these behind, and they need the same rejection treatment a pick-time
   * refusal gets — see `droppedAttachments` above for why staying quiet is not an option.
   *
   * Keyed on the object itself rather than on something derived from it, because the caller is
   * expected to hand over a fresh one only when a new drop actually happened; an empty one on
   * mount, or between drops, runs this once for nothing and then not again until the next real
   * drop.
   */
  useExternalConnection(
    droppedAttachments && droppedAttachments.attachments.length > 0
      ? `${objectConnectionKey(droppedAttachments)}\0${objectConnectionKey(releaseStagedRows)}`
      : false,
    () => {
      if (!droppedAttachments || droppedAttachments.attachments.length === 0) {
        return;
      }
      const reason = DROPPED_REASON[droppedAttachments.cause];
      releaseStagedRows(droppedAttachments.attachments);
      setRejected((current) => [
        ...current,
        ...droppedAttachments.attachments.map((attachment) => ({
          // `newId()` again, and this is the least survivable of the three sites: an effect body
          // that throws propagates out of React's commit, so on a deployment served over plain
          // `http://` a queue drop would answer by tearing down the tree that was about to explain
          // it — a blank conversation instead of a list of the files it just lost.
          id: newId(),
          name: attachment.filename ?? "附件",
          reason,
        })),
      ]);
    },
  );

  /**
   * Called unconditionally, with a config only when there is a channel to upload to. The hook
   * reads no React context — it is state, refs and one `document` paste listener that it does not
   * install while disabled — so an undefined config is a hook that does nothing, not a hook that
   * throws.
   */
  const {
    attachments,
    dragOver,
    enabled: attachmentsEnabled,
    fileInputRef,
    processFiles,
    handleDragOver,
    handleDragLeave,
    removeAttachment,
    restoreAttachments,
  } = useAttachments({ config: attachmentsConfig });
  // Every render, before anything reads a card's key: match new placeholders to their uploads.
  uploadIdentity.bind(attachments);

  /**
   * THERE IS A CHANNEL TO UPLOAD TO **AND** THIS CONVERSATION CAN STILL TAKE A MESSAGE.
   *
   * `disabled` used to gate sending and nothing else, so every one of the three doors — the drop,
   * the paste, and the `+` button with its input — went on accepting files for a channel whose
   * coworker has been deleted. Each one becomes a row staged server-side that counts against that
   * channel's cap and waits for the sweeper, attached to a message the screen has already said can
   * never be sent, with nothing connecting the two.
   *
   * Every door reads this rather than `attachmentsEnabled`, and `stageFiles` re-asks it besides:
   * `onImagePaste` is PromptArea's call and not ours, so the choke point has to answer for itself.
   */
  const canAttach = attachmentsEnabled && !disabled;
  /**
   * 新话题页（A1）：这里没有对话可上传，但调用方能马上建一段。三个入口照样收文件，原样交出去；筛选、
   * 上限、拒收的说法都在跳过去之后那个输入框里（它重新放上这些文件时走的就是 `stageFiles`）。
   */
  const handsOff =
    !attachmentsEnabled && !disabled && onAttachWithoutChannel !== undefined;
  const handOffInputRef = useRef<HTMLInputElement>(null);

  /**
   * THE ATTACHMENTS A SEND IN FLIGHT IS ALREADY CARRYING, HIDDEN FOR THE LENGTH OF THE RUN.
   *
   * `onSubmit` does not resolve until the whole run does, so between the press and the answer a
   * screenshot was on screen twice — once in the transcript and once still in the strip — and
   * `canSendDraft` unlocks on attachments alone, so the text box being empty did not disable
   * anything: one more press queued the identical attachment ids into a second message. That
   * duplicate is what this exists to close.
   *
   * THE OTHER WAY TO CLOSE IT, AND WHY NOT IT. Calling `consumeAttachments()` optimistically
   * alongside `setValue([])` is three lines and loses the strip whenever a send fails. This file
   * will not make that trade: a failed send already puts the words back, and files that vanished
   * from the composer at the same moment would be exactly the thing it never does quietly — the
   * whole `RejectedFiles` apparatus above exists because a file that disappears with nothing said
   * about it is the worst outcome here, and these ones are still staged server-side, so nothing on
   * screen would connect them to the 409 they later cause. So the send takes a snapshot of the ids
   * instead, they are hidden while it runs, and the catch hands them straight back with the words.
   *
   * State rather than a ref, because `images`, `files` and `draft` are memos keyed on the
   * attachments: a ref would not invalidate them, and the chips would sit there for the whole run,
   * which is the bug itself.
   */
  const [sending, setSending] = useState<readonly string[]>([]);

  /**
   * What is on the composer right now: everything staged, less whatever a send in flight already
   * took. Every reader goes through this — the per-message cap, both halves of the strip, and the
   * draft both buttons are enabled from — so there is no path left on which an attachment that has
   * already been sent can be counted, drawn, or sent again.
   */
  const staged = useMemo(
    () => attachments.filter((attachment) => !sending.includes(attachment.id)),
    [attachments, sending],
  );

  /**
   * 「有新版本，点此刷新」靠这个登记知道输入框还有未发送附件；本机存储失败时也保留刷新前的提醒。
   */
  useReportPendingAttachments(draftKey ?? channelId, staged.length);

  /**
   * Take a chip off the strip. That is all this does, and the row it stood for is deliberately
   * somebody else's problem — `reconcileStagedRows` below.
   *
   * IT USED TO DELETE THE ROW ITSELF, AND COULD ONLY EVER DO HALF THE JOB. It read the id off the
   * attachment, so it worked for a `ready` chip and did nothing at all for one whose upload was
   * still in flight — there is no id on that one yet. The comment said the in-flight case was the
   * sweeper's and treated it as harmless. It is not: `uploadGroup` is minted once per composer and
   * lives for the whole mount, so the row that lands a moment later is counted by the server
   * against THIS composer, while the chip it belonged to is gone from the strip. The screen counts
   * seven, the server counts eight, and the next pick comes back 409 naming a file nobody can see —
   * verbatim the failure `uploadGroup` was introduced to remove, reached through a Remove button
   * instead of through a closed tab.
   *
   * Splitting the answer across two functions is what left the gap, so there is one function now,
   * and it is the one that can see both halves.
   */
  const discardAttachment = useCallback(
    // Unconditional: the person asked for the chip to be gone, and nothing here is allowed to make
    // that wait on a round trip.
    (id: string) => {
      const attachment = attachments.find((each) => each.id === id);
      if (attachment) {
        const key = uploadIdentity.keyOf(attachment);
        pastedTexts.current.delete(key);
        // Still going up: cancel the request too, so the bytes stop and no row is left behind.
        // Still waiting its turn (the SDK uploads one at a time): mark it, so it is never sent.
        if (attachment.status === "uploading") {
          const controller = uploadAborts.current.get(key);
          uploadAborts.current.delete(key);
          abortedUploads.current.add(key);
          controller?.abort();
        }
      }
      if (attachment) {
        const key = uploadIdentity.keyOf(attachment);
        if (restoringFiles.current) removedDuringRestore.current.add(key);
        fileDraft.current.delete(key);
        revokePreviewUrl(key);
      }
      saveFileDraft();
      removeAttachment(id);
    },
    [
      attachments,
      removeAttachment,
      uploadIdentity,
      saveFileDraft,
      revokePreviewUrl,
    ],
  );

  /**
   * GIVE BACK EVERY ROW THAT NO LONGER HAS A CHIP — THE ONE PLACE THAT DECIDES THIS.
   *
   * A row this composer uploaded is either on the strip, or owned by a message, or nobody's. The
   * third is the leak, and it has two sources that used to be handled differently and one of them
   * not at all: a `ready` chip removed by hand, and a chip removed while its upload was still in
   * the air. Reconciling what was uploaded against what is drawn catches both without having to
   * know which happened.
   *
   * WHY IT CANNOT BE DONE AT THE MOMENT OF THE REMOVAL, WHICH IS THE OBVIOUS PLACE. `onUpload` is
   * handed a `File` and nothing else; the SDK mints the placeholder id itself and never says which
   * placeholder a given call belongs to. So at the moment somebody removes an uploading chip there
   * is no id to record, and when the upload lands there is no way to ask whether the chip it
   * belonged to is the one that went. Absence is the only signal that survives that, and it is a
   * complete one.
   *
   * WAITING FOR NOTHING TO BE UPLOADING IS THE WHOLE OF THE SAFETY. Between `onUpload` returning an
   * id and the SDK writing it onto its placeholder there is a window in which the row is known and
   * not yet drawn, and deleting there would destroy a live attachment. While that window is open
   * the placeholder is still `uploading` in committed state, so this gate closes exactly over it.
   * The gate is read off `attachments` rather than off the `staging` ref next to `stagedCount`
   * deliberately: a ref is not a render, so a ref-gated pass could skip the last commit and never
   * be woken again — a stale count self-corrects on the next commit, an un-deleted row does not.
   *
   * `attachments` and not `staged`: a send in flight only HIDES its attachments, and they are still
   * the composer's until the send becomes a message.
   */
  useExternalConnection(objectConnectionKey(attachments), () => {
    if (
      uploadedRows.current.size === 0 &&
      uploadedChatFiles.current.size === 0
    ) {
      return;
    }
    if (attachments.some((attachment) => attachment.status === "uploading")) {
      return;
    }
    const drawn = new Set<string>();
    const drawnChatFiles = new Set<string>();
    for (const attachment of attachments) {
      const rowId = stagedRowId(attachment);
      if (rowId !== undefined) {
        drawn.add(rowId);
      }
      const chatFileId = chatFileRowId(attachment);
      if (chatFileId !== undefined) {
        drawnChatFiles.add(chatFileId);
      }
    }
    for (const rowId of uploadedRows.current) {
      if (drawn.has(rowId)) {
        // Still on the strip. Left in the set on purpose: it may yet be removed, and this is the
        // only thing watching for that.
        continue;
      }
      uploadedRows.current.delete(rowId);
      discardStagedAttachment(rowId);
    }
    for (const chatFileId of uploadedChatFiles.current) {
      if (drawnChatFiles.has(chatFileId)) {
        continue;
      }
      uploadedChatFiles.current.delete(chatFileId);
      void deleteChatFile(chatFileId);
    }
  });

  /**
   * How many attachments the next screen must count, including any this tick has already accepted.
   *
   * `staged.length` is a number captured at render, and `stageFiles` is async, so two gestures in
   * one tick — two drops in a row, or a drop landing on a paste — both read the same stale count
   * and both accept a full cap's worth. Five files and five more went out as ten uploads against a
   * cap of eight, and the server refused the surplus: a 409 the person had been given no chance to
   * avoid, which is the exact failure this whole change exists to remove.
   *
   * A ref, because the correction has to be visible to the second caller in the SAME tick, and no
   * state update is.
   */
  const stagedCount = useRef(0);

  /**
   * How many accepted files are between `stageFiles` and their placeholders.
   *
   * This exists only to say when `stagedCount` may be resynced, and it is not optional: the hook
   * adds placeholders ONE AT A TIME, so mid-flight `staged.length` is a number that is still
   * climbing. Resyncing from it there would hand the reservation straight back — the first version
   * of this did, and the second gesture screened against 1 instead of 5.
   */
  const staging = useRef(0);

  /*
   * Every commit, and cheap: whenever nothing is in flight, the hook's own count is the truth, and
   * that is how a removal, a send taking its attachments off, or a file the SDK refused after we
   * accepted it all get back into the number.
   */
  useExternalConnection(
    `${staged.length}\0${staging.current}\0${stagedCount.current}`,
    () => {
      if (staging.current === 0) {
        stagedCount.current = staged.length;
      }
    },
  );

  /**
   * The one way a file gets from a person's hands into the upload queue.
   *
   * SCREENING HAPPENS HERE, BEFORE `processFiles`, AND THAT ORDER IS THE WHOLE POINT. The SDK
   * enforces `accept` and `maxSize` itself and phrases its refusals for a machine — `File
   * "logo.svg" is not accepted. Supported types: image/png,…` — where `screenPickedFiles` writes a
   * sentence naming the file and the limit it hit. Anything this refuses never reaches the SDK, so
   * a refused file produces exactly one reason, in our words.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: draftKey / uploadIdentity 等是有意的回调重建条件（上传身份换了筛文件的逻辑也换）
  const stageFiles = useCallback(
    async (picked: readonly File[]) => {
      // The last gate, and the only one `onImagePaste` passes: PromptArea decides on its own when
      // to hand an image over, so a door we do not own still arrives here.
      if (disabled) {
        return;
      }
      let filesToScreen: readonly File[] = picked;
      let normalizedTransitions: Map<File, ImageSizeTransition> | null = null;
      if (picked.some((file) => file.size > MAX_IMAGE_BYTES)) {
        const normalizedBatch = await normalizePickedImages(picked);
        if (disabledRef.current) {
          return;
        }
        filesToScreen = normalizedBatch.files;
        normalizedTransitions = normalizedBatch.transitions;
      }
      const screened = screenPickedFiles(filesToScreen, {
        // What is on the composer, not what the hook is holding: an attachment riding on a send
        // in flight belongs to that message's count, not to the one being built now.
        //
        // WHICH IS TRUE OF A SEND THAT LANDS AND NOT OF ONE THAT FAILS, and this number cannot
        // tell them apart at the moment it is read — the send is still out. A failure hands the
        // riding files back onto a strip that has filled up behind them, and the draft is then
        // over the cap however carefully this counted. `tooManyStaged` is what catches that,
        // because it asks about the strip as it actually is rather than predicting it.
        //
        // PLUS WHAT IS PARKED, which is on nobody's strip and is still counted by the server —
        // see `queuedAttachmentCount`. Without the second half the client accepts a pick the
        // server then refuses with a 409 the person was given no chance to avoid.
        alreadyStaged: stagedCount.current + queuedAttachmentCount,
        allowDocuments: Boolean(chatFileAgentId),
      });
      if (screened.rejected.length > 0) {
        setRejected((current) => [...current, ...screened.rejected]);
      }
      if (screened.accepted.length === 0) {
        return;
      }
      // Both bumps happen BEFORE the await, so a second gesture in this same tick screens against
      // a number that already includes these.
      stagedCount.current += screened.accepted.length;
      staging.current += screened.accepted.length;
      // Each file gets its own local id here, before the SDK draws its placeholder (see
      // `upload-identity.ts`); a long paste's preview text is filed under that id.
      const stagedEntries: { id: string; sent: File }[] = [];
      const outgoing = screened.accepted.map((file) => {
        const sent = withMediaTypeOnly(file);
        const id = uploadIdentity.assign(sent);
        stagedEntries.push({ id, sent });
        const sizeTransition =
          normalizedTransitions?.get(file) ?? getImageSizeTransition(file);
        if (sizeTransition) {
          normalizedImageSizes.current.set(id, sizeTransition);
        }
        fileDraft.current.set(id, { id, file });
        ensurePreviewUrl(id, file);
        const pasted = pastedSources.current.get(file);
        if (pasted !== undefined) pastedTexts.current.set(id, pasted);
        return sent;
      });
      saveFileDraft();
      try {
        await processFiles(outgoing);
      } catch (error) {
        for (const { id, sent } of stagedEntries) {
          uploadIdentity.forget(sent);
          const entry = fileDraft.current.get(id);
          if (entry && !entry.attachment && !entry.failedReason) {
            if (restoringFiles.current) removedDuringRestore.current.add(id);
            fileDraft.current.delete(id);
            revokePreviewUrl(id);
          }
        }
        saveFileDraft();
        throw error;
      } finally {
        staging.current -= screened.accepted.length;
      }
    },
    [
      disabled,
      processFiles,
      queuedAttachmentCount,
      chatFileAgentId,
      draftKey,
      uploadIdentity,
      saveFileDraft,
      triggerSweep,
    ],
  );
  const stageFilesRef = useRef(stageFiles);
  stageFilesRef.current = stageFiles;

  /** Put a failed upload back through the same door it came in by — screening, cap and all. */
  /** Tiles already retried: a double click must not put the same file up twice. */
  const retried = useRef(new Set<string>());
  const retryUpload = useCallback(
    (id: string) => {
      const failed = failedUploads.find((upload) => upload.id === id);
      if (!failed || retried.current.has(id)) return;
      if (!failed.saved && disabledRef.current) return;
      const original = fileDraft.current.get(id);
      const token = {};
      const startingDraftKey = draftKeyRef.current;
      let handedOffToStage = false;
      const stillOwned = () =>
        fileDraftAlive.current &&
        draftKeyRef.current === startingDraftKey &&
        activeRetries.current.get(id) === token &&
        (handedOffToStage ||
          original === undefined ||
          fileDraft.current.get(id) === original);
      retried.current.add(id);
      activeRetries.current.set(id, token);
      void (async () => {
        let status: "staged" | "accepted" | "missing" | "interrupted" =
          "interrupted";
        if (failed.saved) {
          const trackingId = draftTrackingId(failed.saved.attachment);
          const state = conversationScope?.threadId
            ? await inboxState(conversationScope.threadId)
            : undefined;
          if (trackingId && conversationScope?.threadId && !state)
            throw new Error("尚未确认附件的排队状态，联网后点重试。");
          const queued =
            trackingId &&
            state?.items.some((item) =>
              attachmentIdsInContent(item.message.content).includes(trackingId),
            );
          status = queued
            ? "accepted"
            : await restoreSavedRef.current(failed.saved);
        }
        if (!stillOwned()) return;
        const saved = failed.saved;
        const restoredAttachment = saved?.attachment;
        if (status === "staged" && saved && restoredAttachment) {
          setFailedUploads((current) =>
            current.filter((upload) => upload.id !== id),
          );
          if (!fileDraft.current.has(saved.id)) {
            fileDraft.current.set(saved.id, saved);
          }
          ensurePreviewUrl(saved.id, saved.file);
          uploadIdentity.restore(saved.file, saved.id, restoredAttachment.id);
          const rowId = stagedRowId(restoredAttachment);
          if (rowId) uploadedRows.current.add(rowId);
          const chatFileId = chatFileRowId(restoredAttachment);
          if (chatFileId) uploadedChatFiles.current.add(chatFileId);
          stagedCount.current++;
          restoreAttachments([restoredAttachment]);
          return;
        }
        if (status !== "accepted" && disabledRef.current) return;
        setFailedUploads((current) =>
          current.filter((upload) => upload.id !== id),
        );
        if (restoringFiles.current) removedDuringRestore.current.add(id);
        fileDraft.current.delete(id);
        revokePreviewUrl(id);
        saveFileDraft();
        if (status !== "accepted") {
          handedOffToStage = true;
          await stageFilesRef.current([failed.file]);
        }
      })()
        .catch((error) => {
          if (!stillOwned()) return;
          const reason =
            error instanceof Error
              ? error.message
              : handedOffToStage
                ? "上传失败，请重试。"
                : "附件状态暂时无法核对，请重试。";
          if (handedOffToStage) {
            if (restoringFiles.current) removedDuringRestore.current.delete(id);
            fileDraft.current.set(id, {
              id,
              file: failed.file,
              failedReason: reason,
            });
            saveFileDraft();
            setFailedUploads((current) =>
              current.some((upload) => upload.id === id)
                ? current.map((upload) =>
                    upload.id === id ? { ...upload, reason } : upload,
                  )
                : [...current, { id, file: failed.file, reason }],
            );
            return;
          }
          setFailedUploads((current) =>
            current.map((upload) =>
              upload.id === id ? { ...upload, reason } : upload,
            ),
          );
        })
        .finally(() => {
          if (activeRetries.current.get(id) === token) {
            activeRetries.current.delete(id);
          }
          retried.current.delete(id);
        });
    },
    [
      failedUploads,
      conversationScope?.threadId,
      uploadIdentity,
      restoreAttachments,
      saveFileDraft,
      ensurePreviewUrl,
      revokePreviewUrl,
    ],
  );
  const dismissFailedUpload = useCallback(
    (id: string) => {
      activeRetries.current.delete(id);
      if (restoringFiles.current) removedDuringRestore.current.add(id);
      fileDraft.current.delete(id);
      revokePreviewUrl(id);
      saveFileDraft();
      setFailedUploads((current) =>
        current.filter((upload) => upload.id !== id),
      );
    },
    [saveFileDraft, revokePreviewUrl],
  );
  const failedTiles = useMemo(
    () =>
      failedUploads.map(({ id, file, reason }) => ({
        id,
        name: file.name,
        reason,
      })),
    [failedUploads],
  );

  /**
   * LONG PASTES FOLD INTO A CARD (audit M4-11, like Hark). A paste over `LONG_PASTE_CHARS` becomes a
   * text attachment instead of thousands of characters in the editor: it still goes with the message
   * (the model reads text attachments), and the card opens to show the whole text.
   *
   * Three outcomes, by length:
   * - up to `LONG_PASTE_CHARS`, or when this composer cannot attach: typed into the box as usual;
   * - up to `MAX_EXTRACTED_CHARACTERS` (all of it is what the model reads): a card;
   * - longer: refused out loud with the length, never turned into a card the model would read only
   *   part of. (A paste that fits the character limit but not `MAX_FILE_BYTES` stays inline.)
   */
  const pasteCount = useRef(0);
  const handleRawPaste = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      const clipboard = event.clipboardData;
      const pasted = clipboard.getData("text/plain");
      if (
        pasted &&
        (clipboard.files.length ||
          Array.from(clipboard.items).some((item) => item.kind === "file"))
      ) {
        // PromptArea checks images before text. Give only its synthetic event a text payload:
        // native clipboard stays untouched, and the editor keeps selection, chips and undo.
        const textOnly = new DataTransfer();
        textOnly.setData("text/plain", pasted);
        event.clipboardData = textOnly;
        event.stopPropagation();
      }
      if (!canAttach) return;
      if (pasted.length <= LONG_PASTE_CHARS) return;
      /*
       * THE MODEL READS AT MOST MAX_EXTRACTED_CHARACTERS OF A TEXT ATTACHMENT, so a card made from a
       * longer paste would go out looking whole and arrive cut. Refused out loud instead, with the
       * length, so nobody sends a document believing all of it was read.
       */
      if (pasted.length > MAX_EXTRACTED_CHARACTERS) {
        event.preventDefault();
        setRejected((current) => [
          ...current,
          {
            id: newId(),
            name: PASTED_TEXT_NAME,
            reason: pasteTooLongReason(pasted.length),
          },
        ]);
        return;
      }
      if (new Blob([pasted]).size > MAX_FILE_BYTES) return;
      event.preventDefault();
      pasteCount.current += 1;
      const file = pastedTextFile(pasted, pasteCount.current);
      pastedSources.current.set(file, pasted);
      void stageFiles([file]);
    },
    [canAttach, stageFiles],
  );

  // Persist original files as soon as picked, then replace their upload references when ready.
  // A reload reuses a staged row; it never uploads another copy to discover whether Send landed.
  useExternalConnection(
    `${objectConnectionKey(attachments)}\0${objectConnectionKey(uploadIdentity)}\0${objectConnectionKey(saveFileDraft)}`,
    () => {
      let changed = false;
      for (const attachment of attachments) {
        const key = uploadIdentity.keyOf(attachment);
        const saved = fileDraft.current.get(key);
        if (
          !saved ||
          attachment.status !== "ready" ||
          saved.attachment === attachment
        )
          continue;
        const { failedReason: _failedReason, ...rest } = saved;
        fileDraft.current.set(key, { ...rest, attachment });
        changed = true;
      }
      if (changed) saveFileDraft();
    },
  );
  useExternalConnection(objectConnectionKey(saveFileDraft), () =>
    listenDraftFilesAccepted((ids) => {
      let changed = false;
      const accepted = new Set(ids);
      if (restoringFiles.current)
        for (const id of ids) acceptedDuringRestore.current.add(id);
      for (const [key, saved] of fileDraft.current) {
        const trackingId = draftTrackingId(saved.attachment);
        if (!trackingId || !accepted.has(trackingId)) continue;
        if (restoringFiles.current) removedDuringRestore.current.add(key);
        fileDraft.current.delete(key);
        revokePreviewUrl(key);
        const rowId = stagedRowId(saved.attachment);
        if (rowId) uploadedRows.current.delete(rowId);
        const chatFileId = chatFileRowId(saved.attachment);
        if (chatFileId) uploadedChatFiles.current.delete(chatFileId);
        changed = true;
      }
      if (changed) {
        saveFileDraft();
      }
    }),
  );
  useExternalConnection(
    accountId && draftKey
      ? `${accountId}\0${draftKey}\0${objectConnectionKey(persistFileDraft)}`
      : false,
    () =>
      listenDraftFileSubmissions(async (ids, submission) => {
        if (!accountId || !draftKey) return;
        const matching = new Set(ids);
        let changed = false;
        for (const [key, saved] of fileDraft.current) {
          const trackingId = draftTrackingId(saved.attachment);
          if (!trackingId || !matching.has(trackingId)) continue;
          fileDraft.current.set(key, { ...saved, submission });
          changed = true;
        }
        if (changed) {
          await persistFileDraft();
        }
      }),
  );

  const restoreSavedFile = useCallback(
    async (saved: PersistedDraftFile, signal?: AbortSignal) => {
      if (saved.submission?.commandId) {
        const { threadId, commandId } = saved.submission;
        const receipt = await tryClient(
          `/api/conversations/${encodeURIComponent(threadId)}/commands/${encodeURIComponent(commandId)}`,
          { signal },
        );
        if (receipt.ok) return "accepted" as const;
        // The original POST can still be committing while this independent lookup returns 404.
        throw new Error("尚未确认这条消息是否已接纳，联网后点重试。");
      }
      if (saved.submission)
        throw new Error("尚未确认附件的排队状态，联网后点重试。");
      const attachment = saved.attachment;
      if (!attachment) return "interrupted" as const;
      const chatFileId = chatFileRowId(attachment);
      if (chatFileId) {
        const response = await tryClient(chatFileUrl(chatFileId), {
          method: "HEAD",
          signal,
        });
        if (response.status === 404) return "missing" as const;
        if (!response.ok)
          throw new Error("尚未确认附件的发送状态，联网后点重试。");
        return "staged" as const;
      }
      const rowId = stagedRowId(attachment);
      if (!rowId) return "interrupted" as const;
      const response = await tryClient(attachmentUrl(rowId), {
        method: "HEAD",
        signal,
      });
      if (response.status === 404) return "missing" as const;
      if (!response.ok)
        throw new Error("尚未确认附件的发送状态，联网后点重试。");
      const status = response.headers.get("X-ChisaBot-Attachment-State");
      if (status === "attached") return "accepted" as const;
      if (status !== "staged")
        throw new Error("服务器尚未提供附件状态，请更新服务器后重试。");
      return "staged" as const;
    },
    [],
  );
  const restoreSavedRef = useRef(restoreSavedFile);
  restoreSavedRef.current = restoreSavedFile;
  useExternalConnection(
    draftKey && canAttach
      ? [
          accountId ?? "",
          draftKey,
          conversationScope?.threadId ?? "",
          objectConnectionKey(restoreSavedFile),
          objectConnectionKey(restoreAttachments),
          objectConnectionKey(uploadIdentity),
          objectConnectionKey(saveFileDraft),
          objectConnectionKey(reportFileStorageError),
        ].join("\0")
      : false,
    (_activeKey, signal) => {
      if (lastSeenDraftKey.current !== draftKey) {
        if (lastSeenDraftKey.current !== undefined) {
          fileDraft.current.clear();
          revokeAllPreviewUrls();
        }
        acceptedDuringRestore.current.clear();
        removedDuringRestore.current.clear();
        fileDraftReadKey.current = null;
        lastSeenDraftKey.current = draftKey;
      }
      if (!draftKey || !canAttach || fileDraftReadKey.current === draftKey)
        return;
      const stagedInMemory = takeDraftFiles(draftKey);
      if (stagedInMemory.length) {
        fileDraftReadKey.current = draftKey;
        void stageFilesRef.current(stagedInMemory);
        return;
      }
      if (!accountId) return;
      const activeDraftKey = draftKey;
      fileDraftReadKey.current = activeDraftKey;
      let alive = true;
      let completed = false;
      restoringFiles.current = true;
      const current = () => alive && !signal.aborted;
      void (async () => {
        const saved = await readDraftAttachments(accountId, activeDraftKey);
        if (!current()) return;
        if (!saved?.files.length) {
          if (fileDraft.current.size > 0) {
            restoringFiles.current = false;
            saveFileDraft();
          }
          return;
        }
        // Queued supplements can still be staged: consult the existing inbox before restoring.
        const state = conversationScope?.threadId
          ? await inboxState(conversationScope.threadId, { signal })
          : undefined;
        if (!current()) return;
        const queuedIds = new Set(
          state?.items.flatMap((item) =>
            attachmentIdsInContent(item.message.content),
          ) ?? [],
        );
        const restored: {
          entry: PersistedDraftFile;
          attachment: Attachment;
        }[] = [];
        const restoredDraft = new Map<string, PersistedDraftFile>();
        const interrupted: (Omit<FailedUpload, "name"> & {
          file: File;
          saved?: PersistedDraftFile;
        })[] = [];
        for (const entry of saved.files) {
          if (!current()) return;
          if (removedDuringRestore.current.has(entry.id)) continue;
          const trackingId = draftTrackingId(entry.attachment);
          if (
            trackingId &&
            (queuedIds.has(trackingId) ||
              acceptedDuringRestore.current.has(trackingId))
          ) {
            continue;
          }
          try {
            if (trackingId && conversationScope?.threadId && !state)
              throw new Error("尚未确认附件的排队状态，联网后点重试。");
            const status =
              entry.failedReason && !entry.attachment
                ? ("failed" as const)
                : await restoreSavedFile(entry, signal);
            if (!current()) return;
            if (status === "accepted") continue;
            if (
              removedDuringRestore.current.has(entry.id) ||
              (trackingId && acceptedDuringRestore.current.has(trackingId))
            ) {
              continue;
            }
            restoredDraft.set(entry.id, entry);
            if (status === "staged" && entry.attachment) {
              restored.push({ entry, attachment: entry.attachment });
            } else {
              interrupted.push({
                id: entry.id,
                file: entry.file,
                reason:
                  status === "failed" && entry.failedReason
                    ? entry.failedReason
                    : status === "missing"
                      ? "附件已失效，点击重试。"
                      : "上传尚未完成，点击重试。",
              });
            }
          } catch (error) {
            if (!current()) return;
            if (
              removedDuringRestore.current.has(entry.id) ||
              (trackingId && acceptedDuringRestore.current.has(trackingId))
            ) {
              continue;
            }
            restoredDraft.set(entry.id, entry);
            interrupted.push({
              id: entry.id,
              file: entry.file,
              saved: entry,
              reason:
                error instanceof Error
                  ? error.message
                  : "附件状态暂时无法核对，请重试。",
            });
          }
        }
        if (!current()) return;
        const mergedDraft = new Map<string, PersistedDraftFile>();
        const restoredIds = new Set<string>();
        for (const [key, entry] of restoredDraft) {
          if (removedDuringRestore.current.has(key)) continue;
          const trackingId = draftTrackingId(entry.attachment);
          if (trackingId && acceptedDuringRestore.current.has(trackingId))
            continue;
          if (fileDraft.current.has(key)) continue;
          mergedDraft.set(key, entry);
          restoredIds.add(key);
        }
        for (const [key, entry] of fileDraft.current) {
          mergedDraft.set(key, entry);
        }
        fileDraft.current = mergedDraft;
        const ready: Attachment[] = [];
        for (const { entry, attachment } of restored) {
          if (!restoredIds.has(entry.id)) continue;
          ensurePreviewUrl(entry.id, entry.file);
          uploadIdentity.restore(entry.file, entry.id, attachment.id);
          const rowId = stagedRowId(attachment);
          if (rowId) uploadedRows.current.add(rowId);
          const chatFileId = chatFileRowId(attachment);
          if (chatFileId) uploadedChatFiles.current.add(chatFileId);
          ready.push(attachment);
        }
        if (ready.length) {
          stagedCount.current += ready.length;
          restoreAttachments(ready);
        }
        if (interrupted.length) {
          const toAdd = interrupted.filter((entry) =>
            restoredIds.has(entry.id),
          );
          if (toAdd.length) {
            setFailedUploads((old) => {
              const existingIds = new Set(old.map((upload) => upload.id));
              const fresh = toAdd.filter(
                (upload) => !existingIds.has(upload.id),
              );
              return fresh.length ? [...old, ...fresh] : old;
            });
          }
        }
        restoringFiles.current = false;
        saveFileDraft();
      })()
        .catch(() => {
          if (alive && !signal.aborted) reportFileStorageError();
        })
        .finally(() => {
          if (!alive || signal.aborted) return;
          completed = true;
          restoringFiles.current = false;
          acceptedDuringRestore.current.clear();
          removedDuringRestore.current.clear();
        });
      return () => {
        alive = false;
        restoringFiles.current = false;
        if (completed) {
          acceptedDuringRestore.current.clear();
          removedDuringRestore.current.clear();
        } else if (fileDraftReadKey.current === activeDraftKey) {
          fileDraftReadKey.current = null;
        }
      };
    },
  );
  useExternalConnection(draftKey && canAttach ? draftKey : false, () =>
    draftKey
      ? listenDraftFiles(draftKey, (files) => void stageFilesRef.current(files))
      : undefined,
  );
  useExternalConnection(`${accountId ?? ""}\0${draftKey ?? ""}`, () => () => {
    // Account-scoped persistence owns the files; old in-memory handoffs must not replay them.
    if (accountIdRef.current) return;
    if (draftKey)
      stashDraftFiles(
        draftKey,
        [...fileDraft.current.values()].map((item) => item.file),
      );
  });

  const stagePastedImage = useCallback(
    (file: File) => {
      void stageFiles([file]);
    },
    [stageFiles],
  );

  // File-only pastes are captured before the attachment hook. They go through the same
  // size, type and count checks as the picker. Mixed text goes through handleRawPaste.
  const valueRef = useRef(value);
  valueRef.current = value;
  const handOff = useCallback(
    (files: File[]) => {
      if (!handsOff || files.length === 0) return;
      const finishHandOff = (candidateFiles: readonly File[]) => {
        // 先按 `stageFiles` 同样的规则筛一遍：全被拒（类型不支持、太大、太多）就不建草稿对话，拒收的说法留在这里。
        const screened = screenPickedFiles(candidateFiles, {
          alreadyStaged: 0,
          allowDocuments: Boolean(chatFileAgentId),
        });
        if (screened.rejected.length > 0) {
          setRejected((current) => [...current, ...screened.rejected]);
        }
        if (screened.accepted.length === 0) return;
        // 字先同步记下（平时是渲染后的 effect 写的），调用方接着就要把它挪到新对话的草稿键下。
        if (draftKey) {
          const current = valueRef.current;
          setThreadUi(draftKey, {
            draft: isSegmentsEmpty(current) ? undefined : current,
          });
        }
        onAttachWithoutChannel?.([...screened.accepted]);
      };
      if (files.some((file) => file.size > MAX_IMAGE_BYTES)) {
        void normalizePickedImages(files).then(({ files: normalized }) => {
          if (disabledRef.current) return;
          finishHandOff(normalized);
        });
        return;
      }
      finishHandOff(files);
    },
    [handsOff, draftKey, onAttachWithoutChannel, chatFileAgentId],
  );
  const handOffPastedImage = useCallback(
    (file: File) => handOff([file]),
    [handOff],
  );

  useDocumentEvent(
    "paste",
    handsOff
      ? (event: ClipboardEvent) => {
          const files = claimedClipboardFiles(event, containerRef.current);
          if (!files) return;
          event.preventDefault();
          event.stopPropagation();
          handOff(files);
        }
      : null,
    true,
  );

  useDocumentEvent(
    "paste",
    canAttach
      ? (event: ClipboardEvent) => {
          const files = claimedClipboardFiles(event, containerRef.current);
          if (!files) return;
          event.preventDefault();
          event.stopPropagation();
          void stageFiles(files);
        }
      : null,
    true,
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      /*
       * The hook's `dragOver` flag, put back down.
       *
       * NOTHING DRAWS IT TODAY, AND THIS IS STILL NOT DEAD CODE. `useAttachments` keeps a
       * `dragOver` boolean that its own chat components render a highlight from; this composer
       * does not destructure it and no border or overlay anywhere in `app/src` changes while a
       * file hovers. The comment that used to sit here said a missed drag-leave "would leave the
       * composer looking like a file is still hovering over it", which was describing a highlight
       * that does not exist — a reader chasing that sentence finds nothing.
       *
       * The call stays because the flag is the hook's, not ours: leaving it stuck at `true` after
       * a drop would hand a trap to whoever wires the highlight up, and they would have no reason
       * to suspect the drop path. It costs one function call per drop.
       */
      handleDragLeave(event);
      void stageFiles(Array.from(event.dataTransfer.files));
    },
    [handleDragLeave, stageFiles],
  );

  /**
   * The hook's leave handler, minus the leaves that are not leaves. `dragleave` fires every time the
   * pointer crosses into a CHILD of the drop zone, so the highlight drawn from `dragOver` would
   * flicker off and back on as a file moved over the editor and the toolbar.
   */
  const handleDropZoneLeave = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      handleDragLeave(event);
    },
    [handleDragLeave],
  );

  /**
   * THE DROP THIS COMPOSER CANNOT ACCEPT, CAUGHT ANYWAY — BECAUSE "NOT A DROP TARGET" IS NOT THE
   * SAME THING AS "IGNORES DROPS", AND THE DIFFERENCE IS THE WHOLE APP.
   *
   * An element becomes a drop target only when something calls `preventDefault` on its `dragover`.
   * With no handler at all — which is what `dropZone` used to spread whenever `canAttach` was
   * false — the composer is not a target, `drop` never fires on it, and the browser performs ITS
   * default for a file dropped on a document: it NAVIGATES THE TOP-LEVEL DOCUMENT TO THAT FILE.
   *
   * The comment this replaces called those "drag handlers it would only ignore". Ignoring is the
   * one thing that does not happen. The single-page app unloads and everything held in memory goes
   * with it: the sentence being typed on `/channel/new`, and on a `disabled` channel the entire
   * parked queue — whose own teardown effect in `conversation-view.tsx` never gets to run, because
   * the document is being REPLACED rather than unmounted, so the rows behind those parked messages
   * stay orphaned until the 24-hour sweep. The person sees their raw PNG on a blank page and
   * presses Back.
   *
   * ALWAYS INSTALLED; ONLY THE ACCEPTANCE IS CONDITIONAL. The states that reach here are the three
   * the `channelId` docblock names — `/channel/new`, the home screen, the onboarding poster — plus
   * every channel whose composer is `disabled`.
   *
   * THE APP-WIDE GUARD NOW EXISTS, AND THIS IS STILL NOT REDUNDANT. `useUnclaimedDropGuard` in
   * `routes/__root.tsx` refuses any drop nobody claimed, which covers the transcript, the sidebar,
   * the page margin and the onboarding poster's `pointer-events-none` composer — every surface a
   * leaf could never reach. It deliberately stands down the moment an event is already
   * `defaultPrevented`, because that is the browser's own signal that something in the tree owns
   * the drop. So the two do not fight, and they do different jobs: the root one can only refuse
   * silently, since it has no idea what the person was aiming at. This one KNOWS, and names the
   * file and the reason in `RejectedFiles`. Deleting it would turn a sentence into silence on the
   * one surface people actually aim files at.
   */
  const refuseDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    /*
     * `dropEffect = "none"` SO THE CURSOR TELLS THE TRUTH BEFORE THE PERSON LETS GO.
     *
     * `preventDefault` alone leaves the effect at its default, which draws the same copy-badge
     * cursor the working composer draws — so the guard would advertise an acceptance it is about
     * to refuse, and the refusal would then read as a bug rather than as an answer. "none" draws
     * the no-entry cursor and changes nothing else: the element is still a drop target, `drop`
     * still fires on it, and the browser still never gets the file.
     */
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "none";
    }
  }, []);

  const refuseDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      // FIRST, AND UNCONDITIONALLY. Everything below this line is the explanation; this line is
      // the fix, and no branch of the explanation may be able to skip it.
      event.preventDefault();
      // `?.` and `??` because a drag event can reach a handler with no `dataTransfer` — happy-dom
      // builds one only when a test supplies it — and a throw here would be a page saved and a
      // refusal never written down.
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) {
        /*
         * A dragged link, or a selection of text, or a drag from another app carrying no file.
         * The default is still refused above — a dropped URL navigates just as a dropped file does
         * — but there is nothing to name and nothing was attempted, so a refusal written here
         * would be one invented for a gesture nobody made.
         */
        return;
      }
      /*
       * CHOSEN BY WHAT IS DEAD, NOT BY WHAT IS MISSING.
       *
       * This asked `attachmentsEnabled` — is there a channel — and got one of the four states
       * wrong. A composer that is BOTH `disabled` and channel-less was told "there is no
       * conversation here yet. Send this message first, then attach to the one it opens", while
       * the Send button beside the sentence is shut and pressing it does nothing. Advice that
       * cannot be followed is worse than none: it sends somebody to a control that is already
       * refusing them, and they conclude the app is broken rather than that this conversation is
       * over.
       *
       * `disabled` is the question actually being answered — CAN THIS PERSON DO THE THING THE
       * SENTENCE WILL TELL THEM TO DO. It is also the only one of the two that can be true while
       * the other is: `canAttach` is `attachmentsEnabled && !disabled`, so reaching here means at
       * least one is against us, and `disabled` is the one that makes the next step impossible.
       * The three states that were already right are unchanged: a live channel-less composer still
       * gets the "not yet" sentence, and a disabled channel still gets "can no longer take
       * messages".
       */
      const reason =
        UNACCEPTED_DROP_REASON[disabled ? "cannot-send" : "no-conversation"];
      /*
       * `setRejected` directly rather than through `recordRejection`, which takes the SDK's
       * `UploadFailure` shape — a `file` plus a `message` — and would mean fabricating an upload
       * failure for a file no upload was ever attempted for. One line per file, matching every
       * other refusal on this composer: dropping two files on a dead channel is two files that did
       * not arrive, and folding them into one line loses which.
       */
      setRejected((current) => [
        ...current,
        ...files.map((file) => ({ id: newId(), name: file.name, reason })),
      ]);
    },
    [disabled],
  );

  const handlePickedFiles = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const picked = Array.from(event.target.files ?? []);
      // Emptied so that picking the same file again still fires a change event: a file refused by
      // the screen above is a file somebody may well pick a second time by mistake, and an input
      // still holding it would silently do nothing.
      event.target.value = "";
      void stageFiles(picked);
    },
    [stageFiles],
  );

  /**
   * PromptArea already draws an attachment strip, so these map onto its props rather than adding a
   * second one. An upload in flight has no preview to show — its placeholder source is an empty
   * string until `onUpload` answers — which is what `loading` covers.
   *
   * SPLIT ON WHAT THE FILE IS, NOT ON WHAT THE BROWSER CALLED IT — the same correction the send
   * path (`toAttachmentPart` in `channel-chat.tsx`) and the parked tiles (`parkedTiles` in
   * `chat-transcript.tsx`) already made, through the same shared `attachmentModality`.
   *
   * `attachment.type` is the SDK's modality, and the SDK derives it from `file.type`: the
   * browser's guess from a file extension, made before anything read a byte. A screenshot dragged
   * out of an app that names it `application/octet-stream` was drawn here as a grey file card and
   * then turned into a thumbnail the instant it was parked or sent — the same file, three
   * surfaces, two answers, and the tile visibly changing shape at the moment of sending. The other
   * direction is worse: a text file the browser calls `image/png` was handed to an `<img>` that
   * can never render it, which is a broken-image icon where a filename should be.
   *
   * ONLY A `url` SOURCE'S `mimeType` IS EVIDENCE, which is why the narrowing below is not
   * defensive noise. A `data` source's `mimeType` is `file.type` — the very claim being refused,
   * wearing the name of an answer — and only a `url` source has been past the server, which sniffs
   * the bytes. `attachmentModality` falls back to the declared type when there is nothing
   * corroborated, so an attachment still uploading is drawn exactly as it used to be and settles
   * onto the truth when the server answers. That settle is the one visible cost: a mislabelled
   * screenshot spends its upload as a file card. The alternative is holding every tile back until
   * the answer, which would make every ordinary attachment feel slower to spare a rare one a
   * flicker.
   */
  const images = useMemo(
    () =>
      staged
        .filter((attachment) => stagedModality(attachment) === "image")
        .map((attachment) => {
          const progressKey = uploadIdentity.keyOf(attachment);
          const sizeTransition = normalizedImageSizes.current.get(progressKey);
          return {
            id: attachment.id,
            url: attachment.source.value,
            previewUrl: localPreviewUrls.current.get(progressKey)?.url,
            alt: attachment.filename,
            size: attachment.size,
            ...(sizeTransition
              ? {
                  originalSize: sizeTransition.originalBytes,
                  compressedSize: sizeTransition.compressedBytes,
                }
              : {}),
            loading: attachment.status === "uploading",
            progressKey,
          };
        }),
    [staged, uploadIdentity],
  );

  /**
   * NO `type` HERE, BECAUSE NOTHING HAS EVER READ ONE. This carried
   * `type: attachment.source.mimeType`, `StagedFile` (`attachment-strip.tsx`) declares no such
   * field, and `AttachmentStrip` draws the same `IconFile` for every file whatever its type. It
   * survived because the array is a variable rather than a fresh object literal at the JSX site, so
   * TypeScript's excess-property check — the thing that would have caught it — never ran.
   *
   * Deleted rather than adopted. Adding `type` to `StagedFile` and drawing a per-format label off
   * it is a real improvement and a deliberately separate one: it is a design change to the tile,
   * not the removal of a line that pretends to feed something.
   *
   * The complement of `images` above, and it has to be read as one: whatever is not an image is a
   * card, so both halves must ask the same question of the same field or an attachment lands in
   * both strips or in neither.
   */
  const files = useMemo(
    () =>
      staged
        .filter((attachment) => stagedModality(attachment) !== "image")
        .map((attachment) => ({
          id: attachment.id,
          name: attachment.filename ?? "附件",
          size: attachment.size,
          mimeType: attachment.source.mimeType ?? attachment.type,
          loading: attachment.status === "uploading",
          preview: pastedTexts.current.get(uploadIdentity.keyOf(attachment)),
          progressKey: uploadIdentity.keyOf(attachment),
          /*
           * Warned, never refused. The server accepts the whole file and the
           * model reads its first MAX_EXTRACTED_CHARACTERS; mayBeTruncatedForModel
           * is exact in the safe direction (N bytes decode to at most N chars),
           * so a file at or under the ceiling cannot be cut. Only text reaches
           * the extraction path: images are excluded by the filter above, and an
           * unnamed pick whose type is still unknown gets no warning until the
           * server has sniffed it (then the strip re-renders off the url source).
           *
           * THE FILTER IS THE ONLY IMAGE TEST, DELIBERATELY. `attachment.type` is
           * the browser's claim, fixed at pick time and never revised; the filter
           * runs `stagedModality`, which prefers what the server sniffed. Testing
           * both would not narrow this to text, it would only subtract: a file the
           * browser called a PNG and the server read as text lands in this strip,
           * goes down the extraction path, and is exactly the one that gets cut.
           */
          mayTruncate:
            attachment.status !== "uploading" &&
            chatFileRowId(attachment) === undefined &&
            attachment.size !== undefined &&
            mayBeTruncatedForModel(attachment.size),
        })),
    [staged, uploadIdentity],
  );

  const isBusy = pending || isSubmitting;
  /*
   * STABLE EDITOR INPUTS (audit 01-chat-streaming #1).
   *
   * `prompt-area` re-runs its value-sync effect whenever `value`, `onChange` or anything its DOM
   * renderer closes over (`triggers`) changes identity, and that effect rewrites the editor's DOM
   * whenever the `value` it CLOSED OVER differs from the last thing the editor emitted. During a
   * stream every chunk re-rendered this component with a fresh `agents` array (the chat page builds
   * it inline), hence fresh `triggers` and a fresh `onChange`, so every chunk's commit left that
   * effect pending with the value of that moment. A keystroke arriving before the effect ran (a
   * busy main thread makes that the common case) made React flush it first: the stale value was
   * written back over the key just typed, the caret was clamped, and the next keys landed in the
   * wrong place — `abcdefghij` came out as `bcdefghija`, and backspaced characters reappeared and
   * went out with the next message.
   *
   * So the editor gets inputs whose identity never changes: the triggers are built once and read
   * the latest roster at search time, and `handleChange` (below) reads the latest commands from a
   * ref. Then the effect runs only when `value` itself changes, which is always in step with what
   * the editor emitted.
   */
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const triggers = useMemo(
    () =>
      buildTriggers({
        agents: () => agentsRef.current,
        commands: () => commandsRef.current,
      }),
    [],
  );
  const draft = useMemo(() => toDraft(value, staged), [staged, value]);
  useExternalConnection(
    onAgentChange
      ? `${draft.agentId ?? ""}\0${objectConnectionKey(onAgentChange)}`
      : false,
    () => {
      onAgentChange?.(draft.agentId ?? undefined);
    },
  );

  /**
   * MORE FILES ON THIS STRIP THAN ONE MESSAGE MAY CARRY — a state the screening is supposed to make
   * unreachable, and does not.
   *
   * HOW THE STRIP GETS HERE. `sending` hides an outgoing message's attachments from `staged`, and
   * `stagedCount` resyncs off `staged`, so while a send is out the client-side count reads zero and
   * a second full batch is accepted behind the first. That is deliberate and right for a send that
   * lands: those files belong to the message that went, not to the one being built now. It is only
   * wrong when the send FAILS, because the `finally` then hands the first batch back — onto a strip
   * that has since filled up — and one draft is holding two messages' worth of files.
   *
   * WHY THE CAP AND NOT `canSendDraft`. That function asks about upload status and emptiness, which
   * are facts about each attachment; this is a fact about the draft as a whole, and it belongs
   * beside the other thing the composer knows and the draft model does not — see `stageFiles`,
   * which screens against the same number.
   *
   * NOTHING IS DROPPED TO RESOLVE IT, and that is the whole reason this is a gate rather than a
   * slice. Trimming the strip back to the cap would delete files somebody picked, on a path they
   * did not ask for, with the rows behind them released behind their back — which is verbatim the
   * failure every other release in this file exists to avoid. So every chip stays, every one is
   * removable by hand, and Send says no with a sentence naming the limit until it is.
   */
  const tooManyStaged = overCap(draft);

  const handleChange = useCallback(
    (next: Segment[]) => {
      // See `composingRef`: the editor keeps the composing text in its own DOM until the IME closes.
      if (composingRef.current) {
        pendingChangeRef.current = next;
        return;
      }
      const { segments, actionEntries } = applyCommandChips(
        enforceSingleAgent(next),
        commandsRef.current,
      );
      setValue(segments);
      // Run after the commit so an action that navigates or opens a panel is not fighting the
      // editor's own state update for the same tick.
      for (const entry of actionEntries) {
        entry.run({
          openPromptTemplate: (template) => {
            setPendingTemplate({ template, insertOffset: entry.offset });
          },
        });
      }
    },
    // Deliberately empty: see "STABLE EDITOR INPUTS" above.
    [],
  );

  /**
   * Apply whatever the IME produced while the composition was open, once it closes.
   *
   * Command chips are resolved here rather than in `handleChange` so a slash command that was
   * typed as part of the composition takes effect on the committed text.
   */
  const flushPendingChange = useCallback(() => {
    const next = pendingChangeRef.current;
    pendingChangeRef.current = null;
    if (!next) return;
    const { segments, actionEntries } = applyCommandChips(
      enforceSingleAgent(next),
      commandsRef.current,
    );
    setValue(segments);
    for (const entry of actionEntries) {
      entry.run({
        openPromptTemplate: (template) => {
          setPendingTemplate({ template, insertOffset: entry.offset });
        },
      });
    }
  }, []);

  /**
   * COMPOSITION IS TRACKED ON THE DOM, NOT THROUGH REACT STATE, for the reason `composingRef`
   * records: a render mid-composition is exactly what cancelled it. `setComposing` below does not
   * contradict that — see its comment: it changes the placeholder only, never `value`.
   *
   * THE BLUR RESET IS NOT BELT AND BRACES. `compositionend` is the only event that clears the flag,
   * and an interrupted composition does not always deliver one — switching windows, clicking away,
   * an IME that cancels on focus loss. Without a second way out, the flag stayed true for the rest
   * of the session and every later keystroke was held instead of committed: the box would show the
   * text and send nothing of it, which is worse than the bug this file fixes. A blurred editor
   * cannot still be composing, and whatever it holds at that moment is committed text.
   */
  const imeRebindKey = compact ? 1 : 0;
  useElementEvent(
    containerRef,
    "compositionstart",
    () => {
      composingRef.current = true;
      setComposing(true);
    },
    true,
    imeRebindKey,
  );
  useElementEvent(
    containerRef,
    "compositionend",
    () => {
      composingRef.current = false;
      setComposing(false);
      flushPendingChange();
    },
    true,
    imeRebindKey,
  );
  useElementEvent(
    containerRef,
    "blur",
    () => {
      if (!composingRef.current) return;
      composingRef.current = false;
      setComposing(false);
      flushPendingChange();
    },
    true,
    imeRebindKey,
  );

  /**
   * The single submit path for Enter, the send button, and the form.
   *
   * `submitInFlight` is a ref rather than `isSubmitting` because a second Enter can land before
   * React has re-rendered with the new state, which would send the message twice.
   */
  const submitDraft = useCallback(
    async (segments: Segment[]) => {
      // `canSendDraft` rather than `isEmpty`: a screenshot with no words is a message, and an
      // upload still in flight is not one yet, whatever is typed alongside it.
      //
      // `overCap` is asked here as well as at the button, and not only there: Enter reaches this
      // function through prompt-area's own `onSubmit`, which has never looked at `canSend`. A gate
      // drawn on the button alone would refuse the press and accept the keystroke.
      const rawSubmitted = toDraft(segments, staged);
      if (
        !disabled &&
        needsModelSetup &&
        (canSendDraft(rawSubmitted) || replyQuotesRef.current.length > 0)
      ) {
        if (effectiveIsAdmin) {
          toast.info(
            "尚未配置聊天模型，草稿已保留，请先点击「配置模型」完成设置。",
          );
          configureModelBtnRef.current?.focus();
        } else {
          toast.info(
            "当前尚未配置聊天模型，草稿已保留，请联系管理员配置模型后再发送。",
          );
        }
        return;
      }
      if (
        !canSendDraft(rawSubmitted) ||
        overCap(rawSubmitted) ||
        needsModelSetup ||
        sendBlocked ||
        disabled ||
        dictation.session.getSnapshot().phase !== "idle" ||
        // 正在切会话：这个输入框属于旧会话，不发，草稿留着（FIX-PLAN P1-1）。
        sendTargetsStaleChannel(channelId)
      ) {
        return;
      }
      for (const attachment of rawSubmitted.attachments) {
        const key = uploadIdentity.keyOf(attachment);
        const original = fileDraft.current.get(key);
        if (original) fileDraft.current.set(key, { ...original, attachment });
      }

      const quoteLine = formatComposerQuotesForPrompt(replyQuotes);
      const submitted = quoteLine
        ? { ...rawSubmitted, text: `${quoteLine}${rawSubmitted.text}` }
        : rawSubmitted;
      const submittedQuotes = replyQuotes;
      const submittedQuoteRevision = quoteRevision.current;
      const clearSubmittedQuote = () => {
        uncertainDraft.current = false;
        restoredQuotedSend.current = null;
        replyQuotesRef.current = [];
        setReplyQuotes([]);
      };

      /*
       * A TURN IS IN FLIGHT, AND THIS IS THE FORK THE WHOLE AFFORDANCE HANGS ON.
       *
       * With somewhere to park it the message goes there and the box empties, so the person sees
       * their words land. Without, we are back to refusing, which is what every caller that does
       * not queue still gets.
       *
       * It returns before `submitInFlight` and `isSubmitting` are touched on purpose. Those guard
       * one send from starting twice; a send here is held open for the length of the whole run, so
       * borrowing them for a parked message would let the first turn lock out every correction
       * typed while it worked — the exact thing this exists to allow.
       */
      const submittedPlain = rawSubmitted.text;
      const clearSubmittedValue = () => {
        setValue((current) =>
          clearSubmittedDraftSegments(current, segments, submittedPlain),
        );
      };

      if (isBusy) {
        if (!onQueue) {
          return;
        }
        clearSubmittedQuote();
        clearSubmittedValue();
        markDraftSent(draftKey, submitted.text);
        dismissRejections();
        // 停在输入框里：插话是这里本来的用法（一段回答里可以连着补），点过发送按钮之后只要按字就行。
        promptAreaRef.current?.focus();
        // Taken off the composer as the message is parked, so the strip empties with the words
        // rather than leaving the files looking like they are still to be sent. Only these —
        // `consumeAttachments()` takes every `ready` attachment, including ones a send already
        // in flight is riding, and that send's own `finally` still needs them to hand back if it
        // fails. `submitted.attachments` is `staged`, which already excludes those.
        //
        // Released BEFORE the chips go, and this order is not cosmetic: the parked message owns
        // these rows now and will send them later, so the reconciler must be told before it sees
        // the chips disappear — otherwise it reads a queued message's attachments as abandoned and
        // deletes the rows out from under it.
        releaseStagedRows(submitted.attachments, false);
        for (const attachment of submitted.attachments) {
          removeAttachment(attachment.id);
        }
        triggerSweep();
        onQueue(submitted);
        return;
      }

      if (submitInFlight.current || !onSubmit) {
        return;
      }

      submitInFlight.current = true;
      triggerSweep();
      clearSubmittedQuote();
      setIsSubmitting(true);
      // Clear only the submitted draft prefix; preserve concurrent typing if any.
      clearSubmittedValue();
      // 记下的草稿当场清掉、记下这句发过了（§88.4）：哪怕下一刻就切走 / 刷新，也不会在输入框里复活。
      markDraftSent(draftKey, submitted.text);
      /*
       * The refusals go with them, and do NOT come back if the send fails. They are about files
       * that never made it onto this message, so the words being restored has nothing to do with
       * them; putting them back would be an old complaint reappearing next to a new attempt.
       */
      dismissRejections();
      /*
       * 点发送后立刻交回焦点；回答结束时不再重新抢回光标。
       *
       * 以前点发送按钮：焦点留在按钮上，编辑器失焦 → prompt-area 150ms 后把高度收成一行，输入框整块塌一下；
       * 回答跑完再 focus 一次又弹回来。人在这段时间里是想接着打字的（排队补话 / 下一句），光标就该在这里。
       */
      promptAreaRef.current?.focus();
      // The strip is cleared optimistically too, but by hiding rather than by consuming: these
      // ids leave the composer now, so nothing on screen can send them a second time, and the
      // `finally` below is what decides whether they come back.
      const riding = submitted.attachments.map((attachment) => attachment.id);
      setSending(riding);
      try {
        await onSubmit(submitted);
        // Only once the send has become a message, and only the ones that rode on it —
        // `consumeAttachments()` would also swallow anything attached while the run was in
        // flight, which belongs to the next message and has never been sent.
        //
        // Released first, for the reason the queue branch above gives: the message carries these
        // rows now, and a reconciler that saw the chips go without being told would delete
        // attachments that have just been sent.
        if (chatFileAgentId && rawSubmitted.text) {
          void recordComposerHabit({
            botId: chatFileAgentId,
            text: rawSubmitted.text,
          });
        }
        releaseStagedRows(submitted.attachments);
        for (const id of riding) {
          removeAttachment(id);
        }
      } catch (error) {
        /*
         * THE WORDS COME BACK IN FRONT OF WHATEVER ARRIVED WHILE THE SEND WAS OUT, NOT OVER IT.
         *
         * The editor is never disabled mid-turn, and that is deliberate — it is how a correction
         * gets typed at a Bot that is already working. So by the time a send fails the box may well
         * hold something newer than the message that failed. `setValue(segments)` wrote straight
         * over it: the failed message came back and the sentence typed after it was gone, with
         * nothing said about either. Both are somebody's words, so neither may be dropped; the
         * restored ones go ahead of the newer ones and the person edits the join.
         */
        const restoreQuote =
          submittedQuotes.length > 0 &&
          quoteRevision.current === submittedQuoteRevision;
        if (restoreQuote) {
          replyQuotesRef.current = submittedQuotes;
          setReplyQuotes(submittedQuotes);
        }
        // A newer quote belongs to the next draft; retain the failed quote inline instead.
        const restoredSegments =
          quoteLine && !restoreQuote
            ? mergeAdjacentTextSegments([text(quoteLine), ...segments])
            : segments;
        const restored: RestoredQuotedSend = {
          fullText: submitted.text,
          bodyText: toDraft(restoredSegments).text,
          quote: restoreQuote ? (submittedQuotes[0] ?? null) : null,
          quotes: restoreQuote ? submittedQuotes : null,
        };
        restoredQuotedSend.current = restored;
        uncertainDraft.current = error instanceof SendDeliveryUnknownError;
        if (!uncertainDraft.current) {
          markDraftRejected(draftKey, submitted.text);
          setThreadUi(draftKey, { restoredSend: restored });
          const rejectedIds = new Set(riding);
          for (const [key, saved] of fileDraft.current) {
            if (!saved.attachment || !rejectedIds.has(saved.attachment.id))
              continue;
            const { submission: _submission, ...draftFile } = saved;
            fileDraft.current.set(key, draftFile);
          }
          saveFileDraft();
        }
        setValue((current) => {
          // An attachment-only message has no words to restore, and putting an empty segment list
          // back would clear a box somebody has since typed into.
          if (isSegmentsEmpty(restoredSegments)) {
            return current;
          }
          if (isSegmentsEmpty(current)) {
            return restoredSegments;
          }
          return mergeAdjacentTextSegments([
            ...restoredSegments,
            text(" "),
            ...current,
          ]);
        });
        /*
         * NOT RETHROWN, AND THE RETHROW THIS REPLACES REACHED NOTHING.
         *
         * `submitDraft` has exactly two callers: `handleFormSubmit`, which does
         * `void submitDraft(value)`, and PromptArea's `onSubmit`, which calls it and ignores the
         * promise. Neither awaits and neither catches, so every failed send became an unhandled
         * rejection — and in this repository's test runner, a failure attributed to whichever test
         * happened to be running when it surfaced, which is why two composer suites carry notes
         * saying a failed send could not be driven from them at all.
         *
         * Nothing is hidden by stopping. The caller is the half that knows what went wrong and it
         * already reports it: `conversation-view.tsx` shows a failed turn through its own notice,
         * and its drain path catches this same rejection under a comment saying the composer's
         * throw exists only so the composer can put the words back. Putting the words back is what
         * this catch does, so there is nothing left for the throw to carry.
         */
      } finally {
        // Handed back to the composer either way: on success they are already gone from the
        // hook's own state, and on failure this is what puts the chips back beside the restored
        // words rather than leaving somebody to re-pick files that are still staged server-side.
        setSending([]);
        submitInFlight.current = false;
        setIsSubmitting(false);
        // Sending already returned focus synchronously. Completion must not steal it back
        // after the person has moved to another input or conversation.
      }
    },
    [
      channelId,
      chatFileAgentId,
      disabled,
      effectiveIsAdmin,
      needsModelSetup,
      sendBlocked,
      dictation.session,
      dismissRejections,
      isBusy,
      onQueue,
      onSubmit,
      releaseStagedRows,
      removeAttachment,
      replyQuotes,
      staged,
      draftKey,
      uploadIdentity,
      saveFileDraft,
      triggerSweep,
    ],
  );

  // Submit after the transcript has been committed to the latest draft. The ref is consumed
  // before invoking the normal send path, so rerenders and StrictMode cannot submit twice.
  useExternalConnection(
    `${objectConnectionKey(value)}\0${objectConnectionKey(submitDraft)}`,
    () => {
      if (!sendDictatedDraft.current) return;
      sendDictatedDraft.current = false;
      void submitDraft(value);
    },
  );

  const wasDictating = useRef(false);
  /**
   * Put the caret back the moment the composer can accept it again.
   *
   * Keyed off the editor becoming interactive rather than off the send resolving, so it survives
   * whatever the parent does with `pending` in between — and it runs after the commit, which is the
   * only point at which the element is enabled and focusable.
   *
   * Dictation may return focus when it finishes; `autoFocus` runs once for this visible composer.
   * Completion of an ordinary send does not move focus away from the person's current control.
   */
  useExternalConnection(
    `${autoFocus ? 1 : 0}\0${disabled ? 1 : 0}\0${isBusy ? 1 : 0}\0${dictation.busy ? 1 : 0}`,
    () => {
      if (wasDictating.current && !dictation.busy) wantsFocus.current = true;
      wasDictating.current = dictation.busy;
      if (
        disabled ||
        isBusy ||
        dictation.busy ||
        !activeComposerRef.current()
      ) {
        return;
      }
      const owed =
        wantsFocus.current || (autoFocus && !claimedAutoFocus.current);
      if (!owed) {
        return;
      }
      wantsFocus.current = false;
      claimedAutoFocus.current = true;
      promptAreaRef.current?.focus();
    },
  );

  const handleFormSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitDraft(value);
  };

  /**
   * There is a turn in flight and somewhere to park what is being typed.
   *
   * Not the same question as "is anything typed" — an empty composer mid-turn can queue nothing,
   * and the button it wants is Stop.
   */
  const canQueue = Boolean(onQueue) && isBusy && !disabled;
  /**
   * There is a message here to send or to park.
   *
   * `canSendDraft` rather than a local "is anything typed": it is the half of this answer that
   * knows about attachments — an image on its own is a message, and one still uploading is not
   * one yet. Both buttons read it, so Send and Queue can never disagree about whether there is
   * anything to do.
   */
  const sendable = canSendDraft(draft) && !tooManyStaged;
  /** Something to send, mid-turn, with a queue to put it in. */
  const parking = canQueue && sendable;
  const canSend =
    !disabled &&
    !sendBlocked &&
    !needsModelSetup &&
    !dictation.busy &&
    sendable &&
    (!isBusy || canQueue);
  const canSendRecording =
    !disabled &&
    !sendBlocked &&
    !needsModelSetup &&
    !tooManyStaged &&
    !draft.attachments.some(
      (attachment) => attachment.status === "uploading",
    ) &&
    (!isBusy || canQueue) &&
    Boolean(onSubmit || onQueue);
  /**
   * Stop is available only once there is a run for it to reach, and it gives way to Send the moment
   * there is something typed to park.
   *
   * `stoppable` rather than `pending`, because a turn is in flight before its run is, and a button
   * that cannot do the thing it names is worse than no button at all.
   *
   * One button, so one of the two has to yield. Send wins because the correction is the thing that
   * cannot wait: park it and the box empties, which brings Stop straight back — so stopping is
   * never more than one press away, and the press before it is the one that saves the sentence.
   * Showing both would be honest and would also put two round buttons in a row on a compact
   * composer that has room for one.
   */
  const canStopWhileRunning = Boolean(onStop) && Boolean(stoppable ?? pending);
  const canStop = canStopWhileRunning && !parking;
  /**
   * The same arrow either way, because it is the same gesture, but a screen reader is told which of
   * the two it is about to do.
   */
  const sendLabel = parking ? "插话发送" : "发送消息";
  const preventFocusLoss = (event: { preventDefault: () => void }) => {
    event.preventDefault();
  };
  /**
   * WHY SEND IS GREY WHILE A FILE IS UPLOADING, said next to it (audit M4-2). The button used to go
   * grey for twenty seconds on a slow link with nothing on screen explaining it.
   */
  const uploadingNow = useMemo(
    () =>
      draft.attachments
        .filter((attachment) => attachment.status === "uploading")
        .map((attachment) => ({
          key: uploadIdentity.keyOf(attachment),
          size: attachment.size ?? 0,
        })),
    [draft.attachments, uploadIdentity],
  );
  const uploadHint =
    uploadingNow.length > 0 ? (
      <UploadingHint progress={progressStore} uploading={uploadingNow} />
    ) : null;
  const actionClassName = "glass-composer-send";
  // CB-104: Esc in a focused composer stops the running turn (a menu that handles Esc prevents it).
  const handleEscapeStop = (event: KeyboardEvent<HTMLFormElement>) => {
    const running = Boolean(onStop) && Boolean(stoppable ?? pending);
    if (
      !shouldStopOnEscape({
        key: event.key,
        defaultPrevented: event.defaultPrevented,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.nativeEvent.keyCode,
        running,
        stopping,
      })
    )
      return;
    event.preventDefault();
    onStop?.();
  };
  const compactStopAction =
    parking && canStopWhileRunning ? (
      stopFailed && onRetryStop ? (
        <StopFailedButton
          className="glass-composer-icon"
          onRetry={onRetryStop}
        />
      ) : stopping ? (
        <Button
          aria-label={"停止中"}
          className="glass-composer-icon w-auto whitespace-nowrap px-2.5 text-xs"
          data-testid="composer-stopping"
          disabled
          onMouseDown={preventFocusLoss}
          size="sm"
          style={{ width: "auto" }}
          type="button"
          variant="ghost"
        >
          {"停止中…"}
        </Button>
      ) : (
        <Button
          aria-label={"停止机器人"}
          className="glass-composer-icon shrink-0"
          data-testid="composer-stop"
          onClick={onStop}
          onMouseDown={preventFocusLoss}
          size="icon"
          title={"停止回复 (Esc)"}
          type="button"
          variant="ghost"
        >
          {STOP_ICON}
        </Button>
      )
    ) : null;
  const primaryAction =
    stopFailed && onRetryStop && !parking ? (
      <StopFailedButton className={actionClassName} onRetry={onRetryStop} />
    ) : canStop && stopping ? (
      <Button
        aria-label={"停止中"}
        className={cn(
          actionClassName,
          "w-auto whitespace-nowrap px-3 text-xs font-medium",
        )}
        data-testid="composer-stopping"
        disabled
        onMouseDown={preventFocusLoss}
        size="sm"
        style={{ width: "auto", paddingInline: "12px", borderRadius: "999px" }}
        type="button"
      >
        {"停止中…"}
      </Button>
    ) : canStop ? (
      <Button
        aria-label={"停止机器人"}
        className={cn(
          actionClassName,
          "is-streaming w-auto gap-1.5 whitespace-nowrap px-3 text-xs font-medium",
        )}
        data-testid="composer-stop"
        onClick={onStop}
        onMouseDown={preventFocusLoss}
        size="sm"
        style={{ width: "auto", paddingInline: "12px", borderRadius: "999px" }}
        title={"停止回复 (Esc)"}
        type="button"
      >
        <span
          key="stop"
          className="ch-content-enter inline-flex items-center justify-center gap-1.5"
        >
          {STOP_ICON}
          <span>{"停止"}</span>
        </span>
      </Button>
    ) : !disabled && needsModelSetup ? (
      effectiveIsAdmin ? (
        <Button
          aria-label={"配置模型"}
          className="h-[34px] shrink-0 whitespace-nowrap rounded-full bg-[var(--accent)] px-3.5 font-semibold text-[var(--ink-on-accent)] text-xs shadow-sm transition-[opacity,transform] duration-150 hover:opacity-95"
          data-return-to={modelSetupReturnTo}
          data-testid="composer-configure-model-cta"
          onClick={handleConfigureModel}
          onMouseDown={preventFocusLoss}
          ref={configureModelBtnRef}
          size="sm"
          title={"前往配置聊天模型，保存后可一键返回继续发送草稿"}
          type="button"
        >
          {"配置模型"}
        </Button>
      ) : (
        <span
          className="inline-flex h-[32px] shrink-0 items-center whitespace-nowrap rounded-full border border-[var(--control-border)] bg-[var(--control-bg)] px-3 text-[var(--ink-3)] text-xs"
          data-surface="control"
          data-testid="composer-model-unconfigured-status"
          role="status"
        >
          {"请联系管理员配置模型"}
        </span>
      )
    ) : (
      <>
        {compactStopAction}
        <Button
          aria-label={sendLabel}
          className={cn(actionClassName, parking && "is-direct-insert")}
          data-testid="composer-send"
          disabled={!canSend}
          onMouseDown={preventFocusLoss}
          size="icon"
          title={parking ? "插话发送 (Enter)" : "发送消息 (Enter)"}
          type="submit"
        >
          <span
            key="send"
            className="ch-content-enter inline-flex items-center justify-center"
          >
            {SEND_ICON}
          </span>
        </Button>
      </>
    );

  /**
   * EVERY COMPOSER IS A DROP TARGET. What changes with `canAttach` is what happens to the file,
   * never whether the browser gets to keep it — see `refuseDragOver` above for what an
   * uninstalled `dragover` handler actually does to this app.
   *
   * SPREAD ON THE CONTAINER, NOT ON THE FORM, AND THE DIFFERENCE IS A REAL GAP THAT WAS OPEN. The
   * refusal strip renders ABOVE the form — `RejectedFiles` is a sibling, moved there so the reasons
   * sit next to the drop that caused them rather than below the box — so with the handlers on the
   * form, a file let go over a refusal was let go over nothing. The most likely second drop in the
   * whole app lands exactly there: somebody drops two files, reads why the first was refused, and
   * aims the retry at the sentence they are reading.
   *
   * The container is also the element `containerRef` is on, which is the boundary our own paste
   * listener already uses to decide whether a paste is ours. One element now answers both
   * questions, so "inside this composer" means the same thing for a file that arrives by clipboard
   * and for one that arrives by hand.
   *
   * No `onDragLeave` on the refusing branch, and that is not an omission: `handleDragLeave` only
   * puts the hook's `dragOver` flag back down, and the branch that never raises it has nothing to
   * put down. (Nothing renders that flag today — see `handleDrop` above, which says why the call
   * is kept anyway.)
   */
  const dropZone = canAttach
    ? {
        onDragLeave: handleDropZoneLeave,
        onDragOver: handleDragOver,
        onDrop: handleDrop,
      }
    : handsOff
      ? {
          onDragOver: (event: DragEvent<HTMLDivElement>) =>
            event.preventDefault(),
          onDrop: (event: DragEvent<HTMLDivElement>) => {
            event.preventDefault();
            handOff(Array.from(event.dataTransfer?.files ?? []));
          },
        }
      : {
          onDragOver: refuseDragOver,
          onDrop: refuseDrop,
        };

  /**
   * Rendered only with a channel behind it: without one there is nothing to upload to, and a file
   * dialog that leads nowhere is worse than no button.
   *
   * `FILE_PICKER_ACCEPT` RATHER THAN `attachmentsConfig?.accept`, WHICH THESE TWO NO LONGER SHARE.
   * The config's `accept` is a GATE the SDK enforces on every file we hand it, and it is a wildcard
   * now for the reason set out on `attachmentsConfigFor` — a second, stricter, machine-worded gate
   * behind `screenPickedFiles` refused the very files that screen exists to pass. A dialog filter is
   * a HINT: it greys files out, refuses nothing, and drag and paste never meet it. Spending one
   * string on both meant the honest widening of the gate would have widened the hint to "any file",
   * which helps nobody. Two names, two jobs.
   */
  const pickerAccept = chatFileAgentId
    ? FILE_PICKER_ACCEPT_WITH_DOCUMENTS
    : FILE_PICKER_ACCEPT;
  const filePicker = attachmentsEnabled ? (
    <input
      accept={pickerAccept}
      aria-label={"选择文件"}
      className="sr-only"
      // The input the `+` button clicks, shut along with it: a `click()` on a disabled input opens
      // no dialog, so the door is closed even to a caller that reaches past the button for the ref.
      disabled={disabled}
      multiple
      onChange={handlePickedFiles}
      ref={fileInputRef}
      type="file"
    />
  ) : handsOff ? (
    <input
      accept={pickerAccept}
      aria-label={"选择文件"}
      className="sr-only"
      multiple
      onChange={(event) => {
        const picked = Array.from(event.target.files ?? []);
        event.target.value = "";
        handOff(picked);
      }}
      ref={handOffInputRef}
      type="file"
    />
  ) : null;
  const openFilePicker = () =>
    (attachmentsEnabled ? fileInputRef : handOffInputRef).current?.click();

  /**
   * WHY SEND IS SHUT WITH A FULL STRIP IN FRONT OF IT — drawn wherever the refusals are, because it
   * is the same kind of sentence and answers the same question.
   *
   * NOT DISMISSABLE, unlike `RejectedFiles`. A refusal is news about a file that is already gone,
   * so it is read once and cleared; this is a live description of the strip, and it goes away by
   * removing a chip rather than by being acknowledged. A dismiss would leave a dead Send button
   * with nothing on screen explaining it.
   *
   * `role="status"` and not `alert`: nothing happened at this instant — the person did not just do
   * something refusable — and interrupting a screen reader mid-sentence to describe a button's
   * state is not what an alert is for.
   */
  const tooManyStagedNotice = (
    <Collapse className="pb-2" open={tooManyStaged}>
      {tooManyStaged ? (
        <p
          className="rounded-xl border border-[var(--control-border)] bg-[var(--control-bg)] px-3 py-1.5 text-xs text-[var(--ink-2)]"
          data-surface="control"
          role="status"
        >
          {tooManyStagedReason(draft.attachments.length)}
        </p>
      ) : null}
    </Collapse>
  );

  const replyQuoteOpen = replyQuotes.length > 0;
  const replyQuoteBar = (
    <ComposerQuotes
      onClearAll={clearAllReplyQuotes}
      onRemove={removeReplyQuote}
      quotes={replyQuotes}
    />
  );
  const focusComposerEditor = useCallback(() => {
    promptAreaRef.current?.focus();
  }, []);

  const plainText = segmentsToPlainText(value);
  const hasNewline = plainText.includes("\n");
  const hasAttachments =
    images.length > 0 || files.length > 0 || failedTiles.length > 0;

  // 自动换行检测（带迟滞）：一旦单行折行切入 card 形态，保持至清空避免 pill⇄card 宽度抖动。
  useElementSync(containerRef, plainText, (container, currentText) => {
    if (currentText.trim().length === 0) {
      setWrappedMultiline((prev) => (prev ? false : prev));
      return;
    }
    const editor = container.querySelector<HTMLElement>("[contenteditable]");
    if (!editor) return;
    const computedLineH = Number.parseFloat(
      window.getComputedStyle(editor).lineHeight,
    );
    const lineHeight =
      Number.isFinite(computedLineH) && computedLineH > 0 ? computedLineH : 22;
    if (editor.scrollHeight > lineHeight * 1.65) {
      setWrappedMultiline((prev) => (prev ? prev : true));
    }
  });

  // 显式形态机：仅纯单行、非展开、无引用、无附件、无候选条时为 pill（48px / r24）；其余一律 card（20px 圆角）。
  const shape: ComposerShape =
    compact &&
    !expanded &&
    !hasNewline &&
    !wrappedMultiline &&
    !replyQuoteOpen &&
    !hasAttachments &&
    !hasCandidates
      ? "pill"
      : "card";

  const onShapeChangeRef = useRef(onShapeChange);
  onShapeChangeRef.current = onShapeChange;
  useElementSync(containerRef, shape, () => {
    reportDockShape(shape);
    onShapeChangeRef.current?.(shape);
  });

  const renderAttachButton = (inToolbar: boolean) =>
    attachmentsEnabled || handsOff ? (
      <Button
        aria-label={"附加文件"}
        className={cn("glass-composer-icon", inToolbar && "cmp-attach-btn")}
        disabled={disabled}
        onClick={openFilePicker}
        size="icon"
        type="button"
        variant="ghost"
      >
        <IconPlus className={inToolbar ? "size-[16px]" : "size-[17px]"} />
      </Button>
    ) : compact ? (
      <Button
        aria-label={"更多消息选项不可用"}
        className={cn(
          "glass-composer-icon disabled:opacity-40",
          inToolbar && "cmp-attach-btn",
        )}
        disabled
        size="icon"
        type="button"
        variant="ghost"
      >
        <IconPlus className={inToolbar ? "size-[16px]" : "size-[17px]"} />
      </Button>
    ) : null;

  const expandToggle = compact ? (
    <Button
      aria-label={expanded ? "收起输入框选项" : "展开输入框选项"}
      className="glass-composer-icon shrink-0"
      data-testid={expanded ? "composer-collapse" : "composer-expand"}
      onClick={() => setExpanded(!expanded)}
      size="icon"
      title={expanded ? "收起输入框选项" : "展开输入框选项"}
      type="button"
      variant="ghost"
    >
      <IconChevronUp
        className={cn(
          "size-[16px] transition-transform duration-200 ease-out motion-reduce:transition-none",
          expanded && "rotate-180",
        )}
      />
    </Button>
  ) : null;

  const spotlightButton = (
    <Button
      aria-label={"助理快捷指令与随手问 (Alt+Space)"}
      className="glass-composer-icon cmp-tool-icon"
      data-testid="composer-spotlight-btn"
      disabled={disabled}
      onClick={() =>
        window.dispatchEvent(new CustomEvent("chisabot-spotlight"))
      }
      size="icon"
      title={"助理快捷指令与随手问 (Alt+Space)"}
      type="button"
      variant="ghost"
    >
      <IconSparkles className="size-[15px]" />
    </Button>
  );

  const portrait = useIsMobile();
  const placeholder = resolveComposerPlaceholder({
    composing,
    isBusy,
    canQueue,
    disabled,
    compact,
    portrait,
  });

  return (
    <ComposerShell
      attachmentsNode={
        <AttachmentStrip
          embedded
          failed={failedTiles}
          files={files}
          images={images}
          onDismissFailed={dismissFailedUpload}
          onRemove={discardAttachment}
          onRetry={retryUpload}
          onReturnFocusToEditor={focusComposerEditor}
          progress={progressStore}
        />
      }
      candidateStrip={candidateStrip}
      canSendRecording={canSendRecording}
      className={className}
      compact={compact}
      containerRef={containerRef}
      dictation={dictation}
      dragOver={canAttach && dragOver}
      dropZone={dropZone}
      templatePopover={
        pendingTemplate ? (
          <PromptTemplatePopover
            key={pendingTemplate.template.id}
            onCancel={handleCancelPromptTemplate}
            onInsert={handleInsertPromptTemplate}
            template={pendingTemplate.template}
          />
        ) : null
      }
      editorNode={
        <PortalPromptArea
          aria-label={"消息"}
          className={cn(
            "glass-composer-editor min-w-0 border-0 bg-transparent p-0 text-sm shadow-none",
            shape === "pill" ? "flex-1" : "w-full flex-1",
            editorClassName,
          )}
          disabled={disabled}
          maxHeight={compact ? COMPACT_MAX_HEIGHT_PX : MAX_HEIGHT_PX}
          minHeight={
            shape === "pill"
              ? PILL_MIN_HEIGHT_PX
              : compact
                ? COMPACT_MIN_HEIGHT_PX * 2
                : 46
          }
          onChange={handleChange}
          onImagePaste={
            canAttach
              ? stagePastedImage
              : handsOff
                ? handOffPastedImage
                : undefined
          }
          onRawPaste={handleRawPaste}
          onSubmit={submitDraft}
          placeholder={placeholder}
          ref={promptAreaRef}
          submitOnEnter={!coarsePointer}
          triggers={triggers}
          value={value}
        />
      }
      filePicker={filePicker}
      formRef={composerFormRef}
      inlineCompletion={
        candidatesBotId === undefined ? null : (
          <InlineCompletionGhost
            composing={composing}
            containerRef={containerRef}
            hasChips={hasChips(value)}
            onAccept={acceptInlineCompletion}
            text={plainText}
          />
        )
      }
      isBusy={isBusy}
      morphing={morphing}
      onFormKeyDown={handleEscapeStop}
      onFormSubmit={handleFormSubmit}
      pillLeading={renderAttachButton(false)}
      pillTrailing={
        <>
          {uploadHint}
          <DictationButton dictation={dictation} disabled={disabled} />
          {expandToggle}
          {primaryAction}
        </>
      }
      rejectedNotice={
        <>
          <RejectedFiles onDismiss={dismissRejections} rejected={rejected} />
          {tooManyStagedNotice}
        </>
      }
      replyQuoteBar={replyQuoteBar}
      shape={shape}
      sweeping={sweeping}
      toolbarEnd={
        <>
          {modelControl ? (
            <div className="glass-composer-model-group flex min-w-0 items-center">
              <ModelPickerOpenRequestContext value={modelPickerOpenRequest}>
                {modelControl}
              </ModelPickerOpenRequestContext>
            </div>
          ) : null}
          {contextControl}
          <DictationButton dictation={dictation} disabled={disabled} />
          {uploadHint}
          {expandToggle}
          {primaryAction}
        </>
      }
      toolbarStart={
        <>
          {renderAttachButton(true)}
          {spotlightButton}
          {leadingControl}
        </>
      }
    />
  );
}

export type ComposerShellProps = {
  shape: ComposerShape;
  compact: boolean;
  className?: string;
  containerRef: React.RefObject<HTMLDivElement | null>;
  formRef: React.Ref<HTMLFormElement>;
  dropZone: {
    onDragLeave?: (event: DragEvent<HTMLDivElement>) => void;
    onDragOver: (event: DragEvent<HTMLDivElement>) => void;
    onDrop: (event: DragEvent<HTMLDivElement>) => void;
  };
  isBusy: boolean;
  dragOver: boolean;
  morphing: boolean;
  sweeping: boolean;
  dictation: ReturnType<typeof useDictation>;
  canSendRecording: boolean;
  onFormSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  onFormKeyDown: (event: KeyboardEvent<HTMLFormElement>) => void;
  templatePopover?: ReactNode;
  rejectedNotice: ReactNode;
  filePicker: ReactNode;
  replyQuoteBar: ReactNode;
  attachmentsNode: ReactNode;
  candidateStrip: ReactNode;
  inlineCompletion: ReactNode;
  editorNode: ReactNode;
  pillLeading: ReactNode;
  pillTrailing: ReactNode;
  toolbarStart: ReactNode;
  toolbarEnd: ReactNode;
};

/**
 * 唯一统一输入骨架（Compact 与 Hero 100% 共用，彻底消除双分支漂移）：
 * - `shape="pill"`：单行 48px / r24 同心圆角横条（`+` · 编辑器 · 语音 · 展开 · 发送/停止）；
 * - `shape="card"`：20px 圆角卡片（无彩条引用条与附件内嵌顶部，工具栏沉底左右分区对齐）。
 */
export function ComposerShell({
  shape,
  compact,
  className,
  containerRef,
  formRef,
  dropZone,
  isBusy,
  dragOver,
  morphing,
  sweeping,
  dictation,
  canSendRecording,
  onFormSubmit,
  onFormKeyDown,
  templatePopover,
  rejectedNotice,
  filePicker,
  replyQuoteBar,
  attachmentsNode,
  candidateStrip,
  inlineCompletion,
  editorNode,
  pillLeading,
  pillTrailing,
  toolbarStart,
  toolbarEnd,
}: ComposerShellProps) {
  const isPill = shape === "pill";
  return (
    <div
      className={cn(
        "composer-frame flex flex-col",
        !compact && "w-full max-w-[var(--chat-composer-w,736px)]",
        !compact && className,
      )}
      data-shape={shape}
      ref={containerRef}
      {...dropZone}
    >
      {templatePopover}
      {rejectedNotice}
      <form
        aria-busy={isBusy}
        className={cn(
          "glass-composer composer-shell lg-surface flex flex-col",
          isPill && "glass-composer-pill",
          !compact && "glass-composer-hero",
          sweeping && "is-sweeping",
          compact && className,
        )}
        data-drag-over={dragOver ? "true" : undefined}
        data-morphing={morphing ? "" : undefined}
        data-shape={shape}
        data-surface="panel"
        onKeyDown={onFormKeyDown}
        onSubmit={onFormSubmit}
        ref={formRef}
      >
        <GlassSweepOverlay />
        {filePicker}
        <DictationSurface canSend={canSendRecording} dictation={dictation}>
          {replyQuoteBar}
          {attachmentsNode}
          {candidateStrip}
          {inlineCompletion}
          <div
            className={cn(
              "composer-editor-slot min-w-0",
              isPill ? "glass-composer-bar" : "flex min-h-0 flex-1 flex-col",
            )}
          >
            {isPill ? pillLeading : null}
            {editorNode}
            {isPill ? pillTrailing : null}
          </div>
          <Collapse open={!isPill}>
            {!isPill ? (
              <div className="glass-composer-toolbar">
                <div className="glass-composer-toolbar-start flex items-center gap-1">
                  {toolbarStart}
                </div>
                <div className="glass-composer-toolbar-end flex items-center gap-1">
                  {toolbarEnd}
                </div>
              </div>
            ) : null}
          </Collapse>
        </DictationSurface>
      </form>
    </div>
  );
}

/**
 * GIVE BACK THE STAGED ROW A REMOVED CHIP STOOD FOR — THE ONLY CALLER THIS ENDPOINT HAS.
 *
 * `removeAttachment` only filters client state, so until this existed, attach-then-change-your-mind
 * left the row staged with `attachedAt IS NULL` for good. The upload handler counts exactly those
 * rows per person per channel and refuses the ninth with "You already have 8 attachments waiting to
 * send in this channel." — naming files that are on nobody's screen, with no way back.
 *
 * BEST-EFFORT, AND DELIBERATELY UNINSPECTED. The chip is gone from the strip before this is called,
 * because that is what the person asked for; making that wait on a round trip, or reporting what
 * comes back, would put an error in front of somebody for a request they never made. There are two
 * such answers — 404 for a non-uploader, 409 for an attachment already sent — and neither is
 * actionable. `cull-staged-attachments.ts` is the backstop for whatever this misses.
 */
function discardStagedAttachment(attachmentId: string): void {
  releaseStagedAttachment(attachmentId);
}

/**
 * THE SECOND DOOR, SHUT.
 *
 * `processFiles` re-checks `accept` itself with an exact, CASE-SENSITIVE `file.type === filter`
 * comparison, while `classifyAttachment` — the rule the server also applies — normalises first.
 * Left alone, the two gates disagree, and a text file this composer accepted would be refused a
 * second time in the SDK's own machine wording.
 *
 * BOTH HALVES OF THE NORMALISATION, WHICH IS WHY THIS GOES THROUGH `mediaTypeOf` RATHER THAN DOING
 * ITS OWN SPLIT. It used to drop the parameter and leave the case, which closed the
 * `text/plain;charset=utf-8` half of the gap and left the other half open: a type differing from
 * the accept list only in case came back from the split unchanged, so this function decided nothing
 * needed doing and handed the SDK a file it was about to refuse. That case cannot be reproduced
 * with `new File(...)`, which lower-cases `type` per the Blob spec — but this function's whole
 * purpose is the files this app did not build.
 *
 * The new `File` is a handle onto the same bytes, not a copy of them.
 */
function withMediaTypeOnly(file: File): File {
  const mediaType = mediaTypeOf(file.type);
  if (mediaType === file.type) {
    return file;
  }
  return new File([file], file.name, {
    lastModified: file.lastModified,
    type: mediaType,
  });
}

/** localStorage 里读回来的草稿分段，结构对才用（DESIGN.md §88）。 */
export function isPromptSegment(value: unknown): value is Segment {
  if (!value || typeof value !== "object") return false;
  const segment = value as Record<string, unknown>;
  if (segment.type === "text") return typeof segment.text === "string";
  return (
    segment.type === "chip" &&
    typeof segment.trigger === "string" &&
    typeof segment.value === "string" &&
    typeof segment.displayText === "string"
  );
}

/**
 * 仅清除已提交草稿前缀，保留并发/异步提交期间用户继续输入的后续内容（借鉴 Orca）。
 */
export function clearSubmittedDraftSegments(
  current: Segment[],
  submitted: Segment[],
  submittedPlain: string,
): Segment[] {
  if (current === submitted || isSegmentsEmpty(current)) return [];
  const trimmed = submittedPlain.trim();
  if (!trimmed) return current;
  return retractRestoredDraft(current, trimmed) ?? [];
}

/** CB-104: shown at once when the stop request fails (network, non-2xx, 5xx); pressing it asks again. */
export function StopFailedButton({
  className,
  onRetry,
}: {
  className?: string;
  onRetry: () => void;
}) {
  return (
    <Button
      aria-label={"停止失败，重试"}
      className={cn(
        className,
        "w-auto whitespace-nowrap px-3 text-xs font-medium",
      )}
      data-testid="composer-stop-failed"
      onClick={onRetry}
      onMouseDown={(event) => event.preventDefault()}
      size="sm"
      style={{ width: "auto", paddingInline: "12px", borderRadius: "999px" }}
      type="button"
    >
      {"停止失败，重试"}
    </Button>
  );
}

/** 「上传中 63%」 beside a Send that is grey because of it. Subscribes to progress on its own. */
function UploadingHint({
  progress,
  uploading,
}: {
  progress: ReturnType<typeof createUploadProgressStore>;
  uploading: readonly { key: string; size: number }[];
}) {
  const percent = useOverallUploadPercent(progress, uploading);
  return (
    <span
      className="whitespace-nowrap text-muted-foreground text-xs tabular-nums"
      data-testid="composer-upload-hint"
      role="status"
    >
      {percent === undefined ? "上传中…" : `上传中 ${percent}%`}
    </span>
  );
}

/** What a refused paste is called in the refusal list. */
export const PASTED_TEXT_NAME = "粘贴的文字";

/** Why a paste longer than the model can read was not added. */
export function pasteTooLongReason(length: number): string {
  return `共 ${length.toLocaleString("en-US")} 字，超过 ${MAX_EXTRACTED_CHARACTERS.toLocaleString("en-US")} 字的部分模型读不到，所以没有粘贴。请分几次粘贴。`;
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
ComposerImpl.displayName = "Composer";
export const Composer = memo(ComposerImpl);
