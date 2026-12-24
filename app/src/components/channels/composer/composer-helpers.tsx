import { IconArrowUp, IconPlayerStopFilled } from "@tabler/icons-react";
import { isSegmentsEmpty, type Segment } from "prompt-area/helpers";
import type { ReactNode } from "react";
import { attachmentModality } from "@/components/channels/chat-messages";
import {
  classifyAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_EXTRACTED_CHARACTERS,
  mediaTypeOf,
  shouldClaimPaste,
} from "@/lib/channels/attachments";
import { releaseStagedAttachment } from "@/lib/channels/staged-attachment";
import type {
  Attachment,
  AttachmentsConfig,
} from "@/lib/chat/attachment-state";
import type { BusySendMode } from "@/lib/chat/busy-send-mode";
import { formatNumber, getLocale, t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Button } from "../../ui/button";
import { chatFileRowId, stagedRowId } from "./attachments";
import type { ComposerShape } from "./dock-geometry";
import {
  type CommandOption,
  type ComposerDraft,
  retractRestoredDraft,
} from "./draft";
import type { AgentOption } from "./triggers";
import {
  type createUploadProgressStore,
  useOverallUploadPercent,
} from "./upload-progress";

export function claimedClipboardFiles(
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
export type UploadFailure = Parameters<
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
export function stagedModality(attachment: Attachment) {
  const { source } = attachment;
  // Only a `url` source has been past the server, which sniffed the bytes. A `data` source's
  // `mimeType` is `file.type`: the same claim, not a second opinion on it.
  const corroborated =
    source.type === "url" && source.mimeType ? source.mimeType : undefined;
  return attachmentModality(attachment.type, corroborated);
}

/** 统一草稿与收件箱对账键：普通频道附件用原始 `attachmentId`，聊天文档用 `cf:<chatFileId>`。 */
export function draftTrackingId(
  carrier: { metadata?: unknown } | undefined,
): string | undefined {
  const rowId = stagedRowId(carrier);
  if (rowId !== undefined) return rowId;
  const chatFileId = chatFileRowId(carrier);
  return chatFileId !== undefined ? `cf:${chatFileId}` : undefined;
}

export const MAX_HEIGHT_PX = 220;

/**
 * Tracks the compact `text-sm` line box so PromptArea stays vertically centered in one row.
 */
export const COMPACT_MIN_HEIGHT_PX = 19;

export const COMPACT_MAX_HEIGHT_PX = 200;

/** 收起成横条时编辑器只留一行高（14px 字 × 1.5 行高 = 21px 行盒，与占位层严格同高居中）。 */
export const PILL_MIN_HEIGHT_PX = 21;

/**
 * 解析输入框占位文案：
 * - 竖屏 / 窄窗（`< 768px` 或手机）流式回复时改用短句「可直接输入插话…」，避免与右侧「■ 停止」按钮挤占单行 Pill 宽度导致折行裁切；
 * - 宽屏保留完整快捷键提示「正在回复，可直接输入插话…（Esc 停止）」。
 */
export function resolveComposerPlaceholder({
  agentName,
  composing,
  isBusy,
  canQueue,
  disabled,
  compact,
  portrait,
}: {
  agentName?: string | undefined;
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
      ? t("chat.composer.placeholder.busySmartPortrait")
      : t("chat.composer.placeholder.busySmart");
  }
  if (agentName)
    return t("chat.composer.placeholder.agent", { name: agentName });
  return compact
    ? t("chat.composer.placeholder.default")
    : t("chat.composer.placeholder.full");
}

/**
 * compact 输入框的「日常收起」是一个全局偏好而不是每段对话的状态：展开过一次，换频道、刷新都
 * 还是展开的，直到亲手点收起。测试里 happy-dom 也有 localStorage；没有就当收起。
 */
export const COMPOSER_EXPANDED_KEY = "chisabot.composer-expanded";
export const COMPOSER_NARROW_KEY = "chisabot.composer-narrow";

export function readComposerNarrow(): boolean {
  try {
    return window.localStorage.getItem(COMPOSER_NARROW_KEY) === "1";
  } catch {
    return false;
  }
}

export function readComposerExpanded(): boolean {
  try {
    return window.localStorage.getItem(COMPOSER_EXPANDED_KEY) === "1";
  } catch {
    return false;
  }
}

export type ComposerProps = {
  agentName?: string | undefined;
  workspaceControl?: ReactNode;
  /** 聊天页可切换单行和双行输入框，加号选择附件，工具按钮展开辅助操作。 */
  conversation?: boolean;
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
  onQueue?: (draft: ComposerDraft, mode?: BusySendMode) => void;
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
export function overCap(draft: ComposerDraft): boolean {
  return draft.attachments.length > MAX_ATTACHMENTS_PER_MESSAGE;
}

/** What the person is told when Send is held shut by the cap, and what to do about it. */
export function tooManyStagedReason(count: number): string {
  return t("composer.tooManyStaged", {
    count,
    max: MAX_ATTACHMENTS_PER_MESSAGE,
    extra: count - MAX_ATTACHMENTS_PER_MESSAGE,
  });
}

/**
 * One sentence per cause, and they say different things because different things happened.
 *
 * A merge names the cap, because that is the limit the person can work around — send fewer at once.
 * A removal names the removal and nothing else: there is no limit to explain, and inventing one
 * would send somebody hunting for a rule they never hit.
 */
export function droppedReason(cause: DroppedAttachmentCause): string {
  return cause === "merged-over-cap"
    ? t("composer.dropped.mergedOverCap", {
        max: MAX_ATTACHMENTS_PER_MESSAGE,
      })
    : t("composer.dropped.queuedRemoved");
}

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
export function unacceptedDropReason(
  cause: "cannot-send" | "no-conversation",
): string {
  return cause === "cannot-send"
    ? t("composer.unaccepted.cannotSend")
    : t("composer.unaccepted.noConversation");
}

/*
 * 不随渲染变的按钮内容和默认值放模块级（jank FIX-PLAN §5 / P2-1）：同一个元素 / 数组引用，
 * Composer 自己重渲（打字、上传）时 Button 和依赖 `agents` 的 memo 不会被白白刷新。
 */
export const NO_AGENTS: readonly AgentOption[] = [];

export const STOP_ICON = <IconPlayerStopFilled className="size-3" />;

export const SEND_ICON = <IconArrowUp className="size-[18px]" stroke={2.25} />;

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
export function discardStagedAttachment(attachmentId: string): void {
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
export function withMediaTypeOnly(file: File): File {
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

/**
 * 附件重试前先确认服务端收件箱：已排队就按已接纳处理；没有 commandId 的排队提交标记在确认未排队后清除，
 * 让附件按未发送恢复；带 commandId 的提交仍走回执核对，不能贸然清标记。
 */
export function retrySavedDecision<
  T extends { submission?: { commandId?: string; threadId?: string } },
>(
  saved: T,
  queued: boolean,
):
  | { status: "accepted" }
  | {
      status: "restore";
      saved: T | Omit<T, "submission">;
      clearedSubmission: boolean;
    } {
  if (queued) return { status: "accepted" };
  if (saved.submission && !saved.submission.commandId) {
    const { submission: _submission, ...rest } = saved;
    return { status: "restore", saved: rest, clearedSubmission: true };
  }
  return { status: "restore", saved, clearedSubmission: false };
}

/** CB-104: shown at once when the stop request fails (network, non-2xx, 5xx); pressing it asks again. */
export function StopFailedButton({
  className,
  onRetry,
}: {
  className?: string;
  onRetry: () => void;
}) {
  const t = useT();
  return (
    <Button
      aria-label={t("chat.composer.stopFailed")}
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
      {t("chat.composer.stopFailed")}
    </Button>
  );
}

/** 「上传中 63%」 beside a Send that is grey because of it. Subscribes to progress on its own. */
export function UploadingHint({
  progress,
  uploading,
}: {
  progress: ReturnType<typeof createUploadProgressStore>;
  uploading: readonly { key: string; size: number }[];
}) {
  const t = useT();
  const percent = useOverallUploadPercent(progress, uploading);
  return (
    <span
      className="whitespace-nowrap text-muted-foreground text-xs tabular-nums"
      data-testid="composer-upload-hint"
      role="status"
    >
      {percent === undefined
        ? t("chat.composer.uploading")
        : t("chat.composer.uploadingPercent", { percent })}
    </span>
  );
}

/** What a refused paste is called in the refusal list. */
export const PASTED_TEXT_NAME = "粘贴的文字";

export function pastedTextName(): string {
  return t("chat.composer.pastedText");
}

/** Why a paste longer than the model can read was not added. */
export function pasteTooLongReason(length: number): string {
  const locale = getLocale();
  return t(
    "chat.composer.pasteTooLong",
    {
      length: formatNumber(length, undefined, locale),
      limit: formatNumber(MAX_EXTRACTED_CHARACTERS, undefined, locale),
    },
    locale,
  );
}
