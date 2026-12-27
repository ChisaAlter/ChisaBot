import type { ActivityMessage, Message, ToolCall } from "@ag-ui/core";
import { classifyAttachment } from "@/lib/channels/attachments";
import { readImageDims } from "@/lib/image-dims";
import {
  type MessageBranchInfo,
  readMessageBranch,
  sameMessageBranch,
} from "../../../../shared/message-branch";
import { readMessageCreatedAt } from "../../../../shared/message-timestamp";

/**
 * Transcript projection that pairs assistant tool calls with later tool-result messages.
 */

export type VisibleChatItem =
  | {
      kind: "text";
      id: string;
      role: "user" | "assistant";
      text: string;
      createdAt?: string | undefined;
      replyToMessageId?: string | undefined;
      replyToExcerpt?: string | undefined;
      originTaskId?: string | undefined;
      originTaskTitle?: string | undefined;
      /** 服务端结构化下发的版本化交互区块信封列表（经 `isInteractionBlockSpec` 校验后渲染）。 */
      interactionBlocks?: readonly unknown[] | undefined;
      /** 同一父节点下的分支版本元数据（存在多个同级分支时渲染内联版本切换器）。 */
      branch?: MessageBranchInfo | undefined;
    }
  | { kind: "reasoning"; id: string; text: string }
  | {
      kind: "tool";
      id: string;
      toolCall: ToolCall;
      createdAt?: string;
      /** The result, once there is one. Absent means the call is still in flight. */
      result?: string;
    }
  /**
   * Something a Bot is drawing rather than saying.
   *
   * Carried whole rather than projected into fields of our own, because what is inside an activity
   * belongs to whoever renders it: an interface a Bot generated arrives here as partial HTML that
   * grows on every chunk, and the renderer that paints it is the one that knows what a half-finished
   * one looks like. Reshaping it on the way past would mean this file had to understand every
   * activity type anybody registers.
   */
  | { kind: "activity"; id: string; message: ActivityMessage }
  /**
   * EVERY file a person attached to one turn, pulled out of the array form of its content.
   *
   * One item for the whole turn rather than one per file, because they are drawn as one row of
   * thumbnails and a row is a single thing to lay out, to animate and to anchor the scroller on.
   * Splitting them made three files into three stacked rows, each as wide as the transcript.
   *
   * Still separate from the text item rather than riding inside it: a screenshot pasted with no
   * caption is an array holding only attachment parts, and the text item only exists when there is
   * text to show.
   */
  | {
      kind: "attachments";
      id: string;
      attachments: readonly SentAttachment[];
      createdAt?: string | undefined;
    };

/** One file on a sent turn. `id` is unique across the transcript, so it is also the render key. */
export type SentAttachment = {
  id: string;
  attachmentId: string;
  url: string;
  filename?: string;
  modality: "image" | "audio" | "video" | "document";
  mimeType?: string;
  /** 图片的像素宽高（part 的 metadata，DESIGN.md §83.2）；没有就画的时候不留框。 */
  width?: number;
  height?: number;
};

/**
 * Open Generative UI 的工具名（已停用，Bot 不再拿到这个工具）。
 *
 * 仍保留：旧会话的历史里还存着这种调用，它的界面以 `open-generative-ui` 活动的形式另外保存并照常
 * 显示（见 chat-transcript.tsx），调用本身不应再画成一行空的工具卡片。
 */
const GENERATE_SANDBOXED_UI = "generateSandboxedUi";

/**
 * A content part this projection is willing to read, checked rather than trusted.
 *
 * THE TYPES SAY THIS CANNOT HAPPEN AND THE TYPES ARE NOT LOAD-BEARING HERE. A stored message is
 * parsed against a schema on its way out of the database; a LIVE one is whatever the run put in
 * the array the agent hands back, and nothing between that array and this function checks it. So
 * `[null]` and `[{ type: "image" }]` are both reachable, and both used to throw a TypeError —
 * `part.type` on the hole, `part.source.type` on the sourceless part.
 *
 * A THROW HERE IS NOT ONE BAD ROW. `toVisibleChatItems` runs inside `ChatTranscript`'s render, so
 * the exception escapes into React and takes the whole channel view down with it: one malformed
 * turn anywhere in a history and the conversation is a blank screen. Skipping the part instead
 * costs that part alone, which is the same caution the malformed-content bail below already takes
 * with the message as a whole.
 */
function isReadablePart(part: unknown): part is { type: string } {
  return (
    typeof part === "object" &&
    part !== null &&
    typeof (part as { type?: unknown }).type === "string"
  );
}

/**
 * The words of a text part, when it actually carries any.
 *
 * AN EMPTY STRING IS NOT "ANY", and saying so here rather than at the join is what keeps the two
 * in step. `""` is a text part in good standing as far as the wire is concerned — a composer that
 * sends a caption part alongside a screenshot produces one whenever nothing was typed — but it has
 * no words in it, so returning it made `.join("\n")` prefix the real caption with a blank line and
 * Streamdown render a person's own message with an empty first row.
 */
function readText(part: { type: string }): string | null {
  if (part.type !== "text") return null;
  const text = (part as { text?: unknown }).text;
  return typeof text === "string" && text !== "" ? text : null;
}

/**
 * The attachment id named by a url, for a part that did not carry a usable one in its metadata.
 *
 * THE QUERY STRING AND THE FRAGMENT ARE NOT PART OF THE ID. Cutting at the last slash alone left
 * them on — `/api/attachments/<id>?v=2` became `"<id>?v=2"` — which is a wrong value sitting in a
 * field named for an id, and the field is typed `string` so nothing downstream has any reason to
 * doubt it. Only `sameAttachmentRow` compares it today, and it compares two values built the same
 * wrong way, which is exactly why this went unnoticed and why it is worth cutting properly now
 * rather than when the first reader builds a url back out of it.
 *
 * A fallback at all, rather than an empty string, because the id IS in the url for every url this
 * projection accepts: `SentAttachmentTile` refuses anything that does not start with
 * `attachmentUrl("")`, so the last segment of a servable url is the id the route will be asked for.
 */
function attachmentIdFromUrl(url: string): string {
  const [path = ""] = url.split(/[?#]/);
  return path.split("/").at(-1) ?? "";
}

/**
 * The two fields a tile reads off a part's `metadata`, checked rather than cast.
 *
 * THE LAST UNCHECKED READ IN THIS FILE, and it was unchecked for the least good reason: it does not
 * throw, so nothing ever pointed at it. `isReadablePart` and `isReadableToolCall` above were both
 * written after a TypeError took the channel view down; `metadata` fails quietly instead. `?.`
 * covers a null and a non-object yields `undefined` for both keys, so a bad value does not crash —
 * it just arrives. `metadata: { attachmentId: 42 }` put a number in `SentAttachment.attachmentId`,
 * which is DECLARED `string` and compared for identity by `sameAttachmentRow`, and a number
 * `filename` passed the truthiness spread below into `title={filename}` and an `alt` template.
 *
 * The source is the same unvalidated live-run array everything else here guards against: a stored
 * message is parsed against a schema on its way out of the database, a live one is whatever the run
 * put in the array. The types are not load-bearing here, which is this file's whole thesis.
 *
 * An EMPTY string is refused alongside a non-string, for both fields. An `attachmentId` of `""`
 * names nothing and would beat the url fallback that does; a `filename` of `""` draws a tile with a
 * blank name where "Untitled file" is the honest answer.
 */
function readAttachmentMetadata(part: { type: string }): {
  attachmentId?: string;
  filename?: string;
  width?: number;
  height?: number;
} {
  const raw = (part as { metadata?: unknown }).metadata;
  if (typeof raw !== "object" || raw === null) return {};
  const { attachmentId, chatFileId, filename, width, height } = raw as {
    attachmentId?: unknown;
    chatFileId?: unknown;
    filename?: unknown;
    width?: unknown;
    height?: unknown;
  };
  const resolvedId =
    typeof attachmentId === "string" && attachmentId
      ? attachmentId
      : typeof chatFileId === "string" && chatFileId
        ? chatFileId
        : undefined;

  return {
    ...readImageDims(width, height),
    ...(resolvedId ? { attachmentId: resolvedId } : {}),
    ...(typeof filename === "string" && filename ? { filename } : {}),
  };
}

/**
 * The url a part points at and the type the SERVER gave the bytes behind it, or null when the part
 * does not point at a url at all.
 *
 * A `data` source is the ordinary reason for null — 服务端的附件解析器 swaps the bytes in as the run is
 * built, so one can exist on a live turn — and a source that is missing, or carries no `value`, is
 * the malformed reason. Both answer the same question the same way: there is nothing to draw.
 *
 * `mimeType` IS READ OFF THE SOURCE AND NOT OFF `metadata` BECAUSE IT IS A REAL FIELD OF THE
 * SOURCE. `AttachmentSource` in `shared/attachments.ts` declares it optional on the url member, and
 * AG-UI's own `InputContentUrlSourceSchema` has it as `z.string().optional()` — so unlike a sibling
 * key hung off `metadata`, which that file's comment notes would be silently stripped, it survives
 * the `RunAgentInputSchema.parse` every stored message is put through on its way back through a
 * run. It is a declared field, not one invented here.
 *
 * Returned together with the url rather than through a second reader, because both come off ONE
 * value that has to be proved an object first. Two readers meant validating `source` twice and left
 * it possible for a caller to take the url from a source whose type it never checked.
 *
 * OPTIONAL, AND NARROWED THE WAY `readAttachmentMetadata` NARROWS ITS TWO. The same unvalidated
 * live-run array feeds this, so a non-string is refused — and so is `""`, which matters more than
 * it looks: `classifyAttachment("")` answers `"unsupported"`, so an empty string taken as an answer
 * would draw a file card over a screenshot on the strength of a field that says nothing.
 */
function readUrlSource(part: { type: string }): {
  url: string;
  mimeType?: string;
} | null {
  const source = (part as { source?: unknown }).source;
  if (typeof source !== "object" || source === null) return null;
  const { type, value, mimeType } = source as {
    type?: unknown;
    value?: unknown;
    mimeType?: unknown;
  };
  /*
   * `""` IS THE "CARRIES NO `value`" CASE THIS DOC ALREADY PROMISED TO REFUSE, and `typeof` alone
   * let it through. What came out was a row rather than a skip: `attachmentIdFromUrl("")` answers
   * `""`, so `attachmentId` — a field named for an id, declared `string`, compared for identity by
   * `sameAttachmentRow` — held a value naming nothing, and `SentAttachmentTile` refuses any url
   * that does not start with `attachmentUrl("")`, so the reader was shown "This attachment is
   * unavailable." in the name of a file the server had never been asked about and had not lost.
   * That is the accusation the whole absent-file path is written to avoid, arrived at from a part
   * that simply had nothing in it.
   *
   * Narrowed the way every sibling in this file narrows: `readText`, both fields of
   * `readAttachmentMetadata`, and `mimeType` two lines below all refuse `""` as well as a
   * non-string, because an empty string is a value in good standing to `typeof` and an answer to
   * nobody.
   */
  if (type !== "url" || typeof value !== "string" || value === "") return null;
  return {
    url: value,
    ...(typeof mimeType === "string" && mimeType ? { mimeType } : {}),
  };
}

/**
 * WHAT A FILE IS DRAWN AS, DECIDED FROM THE BYTES WHEN THE BYTES HAVE BEEN READ, AND FROM THE
 * BROWSER'S GUESS ONLY WHEN THEY HAVE NOT.
 *
 * A staged attachment's `type` is a guess made before the file was uploaded and never revisited.
 * Verified against the installed SDK rather than assumed: `useAttachments.processFiles` sets
 * `type: getModalityFromMimeType(file.type)` on the placeholder, and that function maps everything
 * that is not `image/`, `audio/` or `video/` to `"document"`; when `onUpload` answers, the merge is
 * `{ ...att, source, status: "ready", thumbnail, metadata }`, which replaces the SOURCE and never
 * the `type`. So the stale guess and the server's answer sit side by side on the same object.
 *
 * THE DISAGREEMENT IS ENGINEERED, NOT EXOTIC. `composer/picked-files.ts` deliberately passes a
 * claim that names no format — `application/octet-stream`, or `""` — so that the server is the one
 * that decides, from `sniffMimeType` over the actual bytes. A PNG dragged out of an editor is
 * therefore an attachment whose `type` says `document` and whose source says `image/png`.
 *
 * IT IS NOT ONLY THE WRONG PICTURE, AND THE LOUD HALF IS THE ONE THAT MATTERS. A text file claimed
 * as an image draws an `<img>` the browser cannot decode, `onError` fires, and the tile asserts in
 * the file's own name that it is unavailable — telling somebody a file was deleted while it sits
 * there intact. That is the reason this function exists.
 *
 * The other direction used to be argued here as a cost and no longer is. `SentAttachmentTile` does
 * send a HEAD probe for a document and none for an image, and this paragraph claimed the probe
 * "costs the server the whole file out of Postgres", so that a mislabelled screenshot bought "a
 * megabyte read on every render of the transcript". The attachment route has since grown a HEAD
 * branch that selects `sizeBytes` and never the bytes, so what a mislabelled screenshot buys is one
 * cheap metadata round trip nobody needed. Still waste, not worth a sentence in this size — kept
 * only to say that the sentence it replaces is wrong, since two review rounds read it as current.
 *
 * `classifyAttachment` RATHER THAN `mimeType.startsWith("image/")`, and this is the load-bearing
 * choice. It is the same function `server/src/channels/attachment-parts.ts` gates on, so a picture
 * is drawn to the person exactly when a picture was put in front of the Bot; the two sides cannot
 * drift because they ask one question. It also settles HEIC correctly — an image by media type that
 * no `<img>` here can render, whose honest tile is the card naming the file.
 *
 * THE FALLBACK IS THE DECLARED TYPE, NOT `"document"`. `mimeType` is optional on both schemas, so a
 * part without one is well-formed rather than malformed, and today that is EVERY sent message: see
 * the note at the `modality` field in `toVisibleChatItems`. Collapsing them to file cards would
 * break every stored transcript that renders correctly now, which is a far larger population than
 * the mislabelled files this exists to fix.
 *
 * Exported because the QUEUE asks the same question of a parked message (`parkedTiles` in
 * `chat-transcript.tsx`) and a second copy of this rule is a second thing to get wrong. Those tiles
 * are meant to be the ones the turn will draw once it runs, so two rules that disagreed would show
 * as a tile changing shape at the moment of sending.
 */
export function attachmentModality(
  declaredType: string,
  mimeType?: string,
): "image" | "audio" | "video" | "document" {
  if (mimeType === undefined) {
    if (declaredType === "image") return "image";
    if (declaredType === "audio") return "audio";
    if (declaredType === "video") return "video";
    return "document";
  }
  if (classifyAttachment(mimeType) === "image") return "image";
  const normalized = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (normalized.startsWith("audio/")) return "audio";
  if (normalized.startsWith("video/")) return "video";
  return "document";
}

/**
 * A tool call with the three fields the transcript reads off it, checked rather than trusted.
 *
 * The same caution as `isReadablePart`, on the branch beside it: `toolCall.function.name` is read
 * three fields deep off whatever a live run put in the array, and the row it builds is keyed on the
 * id. Nothing between the run and here checks any of it.
 */
function isReadableToolCall(toolCall: unknown): toolCall is ToolCall {
  if (typeof toolCall !== "object" || toolCall === null) return false;
  const { id, function: called } = toolCall as {
    id?: unknown;
    function?: unknown;
  };
  if (typeof id !== "string") return false;
  if (typeof called !== "object" || called === null) return false;
  return typeof (called as { name?: unknown }).name === "string";
}

/** A tool result, as it arrives, its own message, pointing back at the call it answers. */
type ToolResultMessage = { role: "tool"; toolCallId: string; content?: string };

/**
 * A MESSAGE THAT IS AN OBJECT AT ALL AND CARRIES AN ID, which is a lower bar than any guard above
 * and was the one nobody had checked.
 *
 * Every other guard in this file defends the INSIDE of a message — a bad part, a bad tool call, a
 * `content` that is not what it claims. This defends the message itself, and it has to, because a
 * hole in the array throws EARLIER than any of them: `isToolResult` reads `.role` in the
 * results-gathering pass that runs before the projection begins, so `[null]` cost the whole array
 * rather than the one hole in it, and every careful skip below was bypassed on the way past.
 *
 * Same stakes the rest of the file was written for, and the same answer: `toVisibleChatItems` runs
 * inside `ChatTranscript`'s render, so the TypeError escapes into React and unmounts the channel
 * view. One malformed turn anywhere in a history and the conversation is a blank screen.
 *
 * Reachable for the reason `isReadablePart` gives: a stored message is parsed against a schema on
 * its way out of the database, but a LIVE one is whatever the run put in the array the agent hands
 * back, and nothing between that array and this function checks it.
 *
 * IT DOES NOT CHECK THE ID, AND `isDrawableMessage` BELOW IS WHERE THAT LIVES. Both passes need
 * the object check; only one of them keys anything on an id.
 */
function isReadableMessage(message: unknown): message is Readonly<Message> {
  return typeof message === "object" && message !== null;
}

/**
 * A MESSAGE THIS PROJECTION CAN KEY A ROW ON, which is the check `message.id` never had.
 *
 * IT IS THE FIELD THIS FILE WAS KEYED ON HARDEST WHILE TRUSTING IT MOST. `isReadableToolCall` below
 * has checked `toolCall.id` since the day it was written, with the reason in its own comment — "the
 * row it builds is keyed on the id". `message.id` is keyed on harder and was checked nowhere: it
 * becomes `VisibleChatItem.id`, which is DECLARED `string`, and downstream that one value is the
 * React key, `MessageScrollerItem`'s `messageId`, the turn-grouping key `anchorRowIds` and `turnOf`
 * cut apart at the last colon, and the memo key `createFirstPaintDelays` hangs an entrance delay
 * off.
 *
 * IT SURVIVED BECAUSE IT DOES NOT THROW — the same reason `readAttachmentMetadata` gives for its
 * own fields having gone unchecked, and the claim there that `metadata` was "the last unchecked
 * read in this file" was simply wrong; this was. A hole gets a text row `key={undefined}`, so React
 * warns and reconciles those rows by POSITION, and `data-message-id` is omitted so the scroller
 * never registers the row and it can never be a scroll anchor. The attachments row is quieter and
 * worse: `` `${message.id}:attachments` `` stringifies the hole, so every id-less turn in a history
 * collides on the literal `"undefined:attachments"` — one render key, one registration, one delay,
 * and two people's files drawn as one row.
 *
 * SEPARATE FROM `isReadableMessage` RATHER THAN FOLDED INTO IT, and the difference is which pass
 * runs it. The results-gathering pass above reads only `role`, `toolCallId` and `content` off a
 * tool result and keys the map on the TOOL CALL's id, which `isReadableToolCall` already checks; it
 * never keys anything on `message.id`. Refusing an id-less tool result there would drop the entry
 * from `results`, and the tool line it answers would then render as still-in-flight and shimmer for
 * ever — trading a real defect for a quieter one. So the object check guards both passes and the id
 * check guards only the pass that needs it.
 *
 * SKIPPING THE MESSAGE IS THE ANSWER RATHER THAN SYNTHESISING AN ID, because an id we invented
 * would be stable only within one render: `toVisibleChatItems` runs again on every chunk of a
 * streaming answer, so a counter or a `crypto.randomUUID()` would hand React a different key for
 * the same row on every frame and remount the message — entrance animation, scroll registration and
 * all — several times a second. A row nobody can key is a row this projection cannot draw, and
 * dropping it costs that row alone, which is the caution every other guard in this file takes.
 *
 * `""` IS REFUSED ALONGSIDE A NON-STRING, for the reason `readAttachmentMetadata` refuses an empty
 * `attachmentId`: it is a string, so a bare `typeof` admits it, and it names nothing. Two turns
 * carrying it collide on `":attachments"` exactly as two holes collide on `"undefined:attachments"`.
 */
function isDrawableMessage(message: Readonly<Message>): boolean {
  const { id } = message as { id?: unknown };
  return typeof id === "string" && id !== "";
}

const SIGNATURE_BLOCK_RE = /<signature\b[^>]*>[\s\S]*?<\/signature>/gi;
const OPEN_SIGNATURE_RE = /<signature\b[\s\S]*$/i;
const PARTIAL_SIGNATURE_PREFIX_RE =
  /<(?:s(?:i(?:g(?:n(?:a(?:t(?:u(?:r(?:e)?)?)?)?)?)?)?)?)?$/i;

/**
 * 流式安全剥离推理文本中的 `<signature>...</signature>` 及末尾半截 `<sig` 前缀（借鉴 DS-Bot `visibleReasoning`）。
 * 空内容或仅含加密签名无可读文本时返回空串，调用方据此跳过挂载空思考块（借鉴 Hermes）。
 */
export function visibleReasoningText(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const cleaned = raw
    .replace(SIGNATURE_BLOCK_RE, "")
    .replace(OPEN_SIGNATURE_RE, "")
    .replace(PARTIAL_SIGNATURE_PREFIX_RE, "")
    .trim();
  return cleaned;
}

function readMessageReplyMetadata(message: Readonly<Message>): {
  replyToMessageId?: string;
  replyToExcerpt?: string;
  originTaskId?: string;
  originTaskTitle?: string;
} {
  const raw = (message as { metadata?: unknown }).metadata;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const replyToMessageId =
    typeof record.replyToMessageId === "string" && record.replyToMessageId.trim()
      ? record.replyToMessageId.trim()
      : typeof record.originMessageId === "string" &&
          record.originMessageId.trim()
        ? record.originMessageId.trim()
        : undefined;
  const replyToExcerpt =
    typeof record.replyToExcerpt === "string" && record.replyToExcerpt.trim()
      ? record.replyToExcerpt.trim()
      : typeof record.originMessageExcerpt === "string" &&
          record.originMessageExcerpt.trim()
        ? record.originMessageExcerpt.trim()
        : undefined;
  const originTaskId =
    typeof record.originTaskId === "string" && record.originTaskId.trim()
      ? record.originTaskId.trim()
      : undefined;
  const originTaskTitle =
    typeof record.originTaskTitle === "string" && record.originTaskTitle.trim()
      ? record.originTaskTitle.trim()
      : undefined;
  return {
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(replyToExcerpt ? { replyToExcerpt } : {}),
    ...(originTaskId ? { originTaskId } : {}),
    ...(originTaskTitle ? { originTaskTitle } : {}),
  };
}

function isToolResult(
  message: Readonly<Message>,
): message is Readonly<Message> & ToolResultMessage {
  return message.role === "tool" && "toolCallId" in message;
}

type ToolCallSnapshot = {
  id: string;
  name: string;
  args: string;
};

type ToolCallContext = ToolCallSnapshot & {
  toolCall: ToolCall;
  rowId: string;
  result: string | undefined;
  hasResult: boolean;
};

type ProjectionCacheEntry = {
  content: unknown;
  createdAt: unknown;
  replyToMessageId: unknown;
  originMessageId: unknown;
  replyToExcerpt: unknown;
  originMessageExcerpt: unknown;
  originTaskId: unknown;
  originTaskTitle: unknown;
  interactionBlocks: unknown;
  ownBranch: MessageBranchInfo | undefined;
  branchIn: MessageBranchInfo | undefined;
  toolContext: ToolCallContext[] | null;
  activityRef: unknown;
  items: VisibleChatItem[];
};

const PROJECTION_CACHE_MAX_ENTRIES = 2048;
const projectionCache = new Map<string, ProjectionCacheEntry>();

function cacheSet(id: string, entry: ProjectionCacheEntry): void {
  projectionCache.set(id, entry);
  if (projectionCache.size > PROJECTION_CACHE_MAX_ENTRIES) {
    const oldest = projectionCache.keys().next().value;
    if (oldest !== undefined) projectionCache.delete(oldest);
  }
}

export function resetChatProjectionCacheForTest(): void {
  projectionCache.clear();
}

function readMetadataFields(message: Readonly<Message>): {
  createdAt: unknown;
  replyToMessageId: unknown;
  originMessageId: unknown;
  replyToExcerpt: unknown;
  originMessageExcerpt: unknown;
  originTaskId: unknown;
  originTaskTitle: unknown;
} {
  const raw = (message as { metadata?: unknown }).metadata;
  const record =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  return {
    createdAt: record?.createdAt,
    replyToMessageId: record?.replyToMessageId,
    originMessageId: record?.originMessageId,
    replyToExcerpt: record?.replyToExcerpt,
    originMessageExcerpt: record?.originMessageExcerpt,
    originTaskId: record?.originTaskId,
    originTaskTitle: record?.originTaskTitle,
  };
}

function entryMatchesMessage(
  entry: ProjectionCacheEntry,
  message: Readonly<Message>,
  content: unknown,
): boolean {
  const meta = readMetadataFields(message);
  return (
    entry.content === content &&
    entry.createdAt === meta.createdAt &&
    entry.replyToMessageId === meta.replyToMessageId &&
    entry.originMessageId === meta.originMessageId &&
    entry.replyToExcerpt === meta.replyToExcerpt &&
    entry.originMessageExcerpt === meta.originMessageExcerpt &&
    entry.originTaskId === meta.originTaskId &&
    entry.originTaskTitle === meta.originTaskTitle &&
    entry.interactionBlocks ===
      (message as { metadata?: { interactionBlocks?: unknown } }).metadata
        ?.interactionBlocks &&
    entry.activityRef === (message.role === "activity" ? message : undefined)
  );
}

function cacheMessage(
  message: Readonly<Message>,
  content: unknown,
  items: VisibleChatItem[],
  fields: {
    ownBranch?: MessageBranchInfo;
    branchIn?: MessageBranchInfo;
    toolContext?: ToolCallContext[] | null;
    activityRef?: unknown;
  } = {},
): void {
  cacheSet(message.id, {
    content,
    ...readMetadataFields(message),
    interactionBlocks: (
      message as { metadata?: { interactionBlocks?: unknown } }
    ).metadata?.interactionBlocks,
    ownBranch: fields.ownBranch,
    branchIn: fields.branchIn,
    toolContext: fields.toolContext ?? null,
    activityRef: fields.activityRef,
    items,
  });
}

export function toVisibleChatItems(
  messages: ReadonlyArray<Readonly<Message>>,
): VisibleChatItem[] {
  /*
   * 结果按「出现次序」配对，不按纯 id 索引（对照 DS-Bot #4787：UI 不能信任模型生成的 id 唯一性）。
   *
   * 某些模型每次调用都发同一个 `call_0`。网关按 turn:step 区分执行没错，但这里若用
   * `Map<toolCallId, content>`，第二个 `call_0` 的结果会覆盖第一个——第一行卡片拿到别人的结果
   * （卡片错位/答案错），按 id 消费的配对还会让先来的结果行被后到的同名行抢走。
   *
   * 改为 `Map<toolCallId, 有序队列>`：投影时第 N 次出现的调用消费该 id 队列里的第 N 个结果。
   * id 唯一时行为与原来完全一致（队列只有一个元素）；重复 id 时各归各，按位置不错配。
   */
  const resultQueues = new Map<string, (string | undefined)[]>();
  for (const message of messages) {
    if (!isReadableMessage(message)) continue;
    if (isToolResult(message)) {
      const queue = resultQueues.get(message.toolCallId);
      if (queue) queue.push(message.content);
      else resultQueues.set(message.toolCallId, [message.content]);
    }
  }

  let turnAssistantBranch: MessageBranchInfo | undefined;
  const callIdOccurrences = new Map<string, number>();
  const output: VisibleChatItem[] = [];

  for (const message of messages) {
    if (!isReadableMessage(message)) continue;
    if (!isDrawableMessage(message)) continue;

    const cacheKey = message.id;
    const cached = projectionCache.get(cacheKey);
    const content = "content" in message ? message.content : undefined;

    if (message.role === "assistant") {
      const ownBranch = readMessageBranch(message);
      const branchIn = turnAssistantBranch;
      if (ownBranch && ownBranch.branchCount > 1) {
        turnAssistantBranch = ownBranch;
      }
      const toolCallsRaw =
        "toolCalls" in message && Array.isArray(message.toolCalls)
          ? message.toolCalls
          : null;
      let toolContext: ToolCallContext[] | null = null;
      if (toolCallsRaw && toolCallsRaw.length > 0) {
        toolContext = [];
        for (const toolCall of toolCallsRaw) {
          if (!isReadableToolCall(toolCall)) continue;
          if (toolCall.function.name === GENERATE_SANDBOXED_UI) continue;
          const seen = (callIdOccurrences.get(toolCall.id) ?? 0) + 1;
          callIdOccurrences.set(toolCall.id, seen);
          const rowId = seen === 1 ? toolCall.id : `${toolCall.id}#${seen}`;
          const queue = resultQueues.get(toolCall.id);
          const hasResult = queue !== undefined && queue.length >= seen;
          toolContext.push({
            id: toolCall.id,
            name: toolCall.function.name,
            args: toolCall.function.arguments,
            toolCall,
            rowId,
            result: hasResult ? queue[seen - 1] : undefined,
            hasResult,
          });
        }
      }

      if (
        cached &&
        entryMatchesMessage(cached, message, content) &&
        sameMessageBranch(cached.ownBranch, ownBranch) &&
        sameMessageBranch(cached.branchIn, branchIn) &&
        sameToolContext(cached.toolContext, toolContext)
      ) {
        for (const item of cached.items) output.push(item);
        continue;
      }

      const items: VisibleChatItem[] = [];
      const createdAt = readMessageCreatedAt(message);
      const branch =
        ownBranch && ownBranch.branchCount > 1
          ? ownBranch
          : (turnAssistantBranch ?? ownBranch);
      const replyMeta = readMessageReplyMetadata(message);
      const rawBlocks = (
        message as { metadata?: { interactionBlocks?: unknown } }
      ).metadata?.interactionBlocks;
      const interactionBlocks =
        Array.isArray(rawBlocks) && rawBlocks.length > 0
          ? (rawBlocks as readonly unknown[])
          : undefined;
      const hasText =
        typeof message.content === "string" &&
        message.content.trim().length > 0;
      if (hasText || interactionBlocks) {
        items.push({
          kind: "text",
          id: message.id,
          role: "assistant",
          text: typeof message.content === "string" ? message.content : "",
          ...(createdAt ? { createdAt } : {}),
          ...replyMeta,
          ...(interactionBlocks ? { interactionBlocks } : {}),
          ...(branch ? { branch } : {}),
        });
      }
      if (toolContext) {
        for (const call of toolContext) {
          items.push({
            kind: "tool",
            id: call.rowId,
            toolCall: call.toolCall,
            ...(createdAt ? { createdAt } : {}),
            ...(call.hasResult ? { result: call.result } : {}),
          });
        }
      }
      cacheMessage(message, content, items, { ownBranch, branchIn, toolContext });
      for (const item of items) output.push(item);
      continue;
    }

    if (message.role === "activity") {
      if (
        cached &&
        entryMatchesMessage(cached, message, content) &&
        cached.ownBranch === undefined &&
        cached.branchIn === undefined
      ) {
        for (const item of cached.items) output.push(item);
        continue;
      }
      const items: VisibleChatItem[] = [
        { kind: "activity", id: message.id, message },
      ];
      cacheMessage(message, content, items, { activityRef: message });
      output.push(items[0] as VisibleChatItem);
      continue;
    }

    if (message.role === "reasoning") {
      if (
        cached &&
        entryMatchesMessage(cached, message, content) &&
        cached.ownBranch === undefined &&
        cached.branchIn === undefined
      ) {
        for (const item of cached.items) output.push(item);
        continue;
      }
      const text = visibleReasoningText(content);
      const items: VisibleChatItem[] = text
        ? [{ kind: "reasoning", id: message.id, text }]
        : [];
      cacheMessage(message, content, items);
      for (const item of items) output.push(item);
      continue;
    }

    if (message.role !== "user") {
      if (
        cached &&
        entryMatchesMessage(cached, message, content) &&
        cached.ownBranch === undefined &&
        cached.branchIn === undefined
      ) {
        for (const item of cached.items) output.push(item);
        continue;
      }
      const items: VisibleChatItem[] = [];
      cacheMessage(message, content, items);
      continue;
    }

    turnAssistantBranch = undefined;
    const ownBranch = readMessageBranch(message);
    if (
      cached &&
      entryMatchesMessage(cached, message, content) &&
      sameMessageBranch(cached.ownBranch, ownBranch) &&
      cached.branchIn === undefined
    ) {
      for (const item of cached.items) output.push(item);
      continue;
    }

    const items: VisibleChatItem[] = [];
    if (typeof message.content !== "string" && !Array.isArray(message.content)) {
      // Malformed content: nothing drawable, but still a valid cache entry.
    } else if (typeof message.content === "string") {
      const createdAt = readMessageCreatedAt(message);
      if (message.content) {
        items.push({
          kind: "text",
          id: message.id,
          role: "user",
          text: message.content,
          ...(createdAt ? { createdAt } : {}),
          ...(ownBranch ? { branch: ownBranch } : {}),
        });
      }
    } else {
      const createdAt = readMessageCreatedAt(message);
      const text = message.content
        .map((part) => (isReadablePart(part) ? readText(part) : null))
        .filter((part) => part !== null)
        .join("\n");
      const attachments: SentAttachment[] = [];
      message.content.forEach((part, index) => {
        if (!isReadablePart(part)) return;
        const source = readUrlSource(part);
        if (source === null) return;
        const { url } = source;
        const metadata = readAttachmentMetadata(part);
        const attachmentId = metadata.attachmentId ?? attachmentIdFromUrl(url);
        attachments.push({
          id: `${message.id}:${index}`,
          attachmentId,
          url,
          ...(metadata.filename ? { filename: metadata.filename } : {}),
          ...(metadata.width && metadata.height
            ? { width: metadata.width, height: metadata.height }
            : {}),
          ...(source.mimeType ? { mimeType: source.mimeType } : {}),
          modality: attachmentModality(part.type, source.mimeType),
        });
      });
      if (attachments.length > 0) {
        items.push({
          kind: "attachments",
          id: `${message.id}:attachments`,
          attachments,
          ...(createdAt ? { createdAt } : {}),
        });
      }
      if (text) {
        items.push({
          kind: "text",
          id: message.id,
          role: "user",
          text,
          ...(createdAt ? { createdAt } : {}),
          ...(ownBranch ? { branch: ownBranch } : {}),
        });
      }
    }
    cacheMessage(message, content, items, { ownBranch });
    for (const item of items) output.push(item);
  }

  return output;
}

function sameToolContext(
  a: ToolCallContext[] | null,
  b: ToolCallContext[] | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      !left ||
      !right ||
      left.id !== right.id ||
      left.name !== right.name ||
      left.args !== right.args ||
      left.rowId !== right.rowId ||
      left.hasResult !== right.hasResult ||
      left.result !== right.result
    ) {
      return false;
    }
  }
  return true;
}
