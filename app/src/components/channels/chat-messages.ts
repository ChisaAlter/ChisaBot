import type { ActivityMessage, Message, ToolCall } from "@ag-ui/core";
import { classifyAttachment } from "@/lib/channels/attachments";
import { readImageDims } from "@/lib/image-dims";
import {
  type MessageBranchInfo,
  readMessageBranch,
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
    // Both passes over this array are guarded, not just this one: a guard on only the first would
    // move the throw into the flatMap below rather than remove it.
    if (!isReadableMessage(message)) continue;
    if (isToolResult(message)) {
      const queue = resultQueues.get(message.toolCallId);
      if (queue) queue.push(message.content);
      else resultQueues.set(message.toolCallId, [message.content]);
    }
  }

  let turnAssistantBranch: MessageBranchInfo | undefined;
  /*
   * 跨整条 transcript 的 toolCall.id 出现计数：不仅同一 assistant message 内的并行调用会撞 id，
   * 「每次调用都发 `call_0`」的模型跨消息、跨轮也发同一个 id。计数挂在整次投影上而不是单条
   * message 上，重复 id 的第 N 次出现无论在哪条 message 里都拿稳定的位置后缀。
   */
  const callIdOccurrences = new Map<string, number>();
  return messages.flatMap((message): VisibleChatItem[] => {
    if (!isReadableMessage(message)) return [];
    // Every row built below is keyed on `message.id`, including the one that keys on it by string
    // interpolation. See `isDrawableMessage` for why an unkeyable row is dropped rather than given
    // an id of our own.
    if (!isDrawableMessage(message)) return [];

    if (message.role === "assistant") {
      const items: VisibleChatItem[] = [];
      const createdAt = readMessageCreatedAt(message);
      const ownBranch = readMessageBranch(message);
      if (ownBranch && ownBranch.branchCount > 1) {
        turnAssistantBranch = ownBranch;
      }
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
      /*
       * `typeof`, NOT TRUTHINESS, and for the same reason the user branch below checks its own
       * content: a live turn is whatever the run produced, not whatever the type says. `[]` and
       * `{}` are both truthy, so both used to be pushed on as the `text` of a text item and handed
       * to the markdown renderer, which reads a string and throws on anything else — one flatMap
       * away from the throw the user branch was already defended against, and with the same cost:
       * the transcript renders this, so the exception unmounts the channel.
       * 过滤纯空白 assistant 文本（仅含空格/换行），但保留携带结构化 `interactionBlocks` 的消息。
       */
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
      // A `toolCalls` that is not a list is not iterable, and `for...of` reports that by throwing.
      for (const toolCall of Array.isArray(message.toolCalls)
        ? message.toolCalls
        : []) {
        // Read three fields deep off something nothing has validated: a hole in the array, or a
        // call with no `function`, threw before a single row could be drawn.
        if (!isReadableToolCall(toolCall)) continue;
        /*
         * 旧历史里的 `generateSandboxedUi` 调用不是单独一行，界面在旁边的活动消息里；跳过它，
         * 否则会留下一个空条目，在 `gap-6` 列里多出一道空隙。
         */
        if (toolCall.function.name === GENERATE_SANDBOXED_UI) continue;
        /*
         * 重复 id 的行键按位置唯一化（DS-Bot #4787 同族）：这个 id 是模型生成的，某些模型每次调用
         * 都发同一个 `call_0`。直接拿它当行键时，两行同 key —— React 按位置复用，滚动锚定 / 跳转 /
         * 去重集合（hidden / liveTools / supersededPageCalls）全部串行，卡片错位甚至消失。
         *
         * 规则：第一次出现保持原 id（id 唯一的正常情况零变化）；第 N 次（N≥2）出现加 `#序号` 后缀。
         * 后缀稳定在「出现次序」上而不是随机值上——流式重渲染同一批消息时次序不变，行键不漂移，
         * 不会每帧 remount。`#` 不出现在任何已知 provider 的 call id 字符集里，不会与真实 id 撞名。
         *
         * 结果消费同序：第 N 次出现消费该 id 结果队列的第 N 个（见上面 resultQueues 注释）。
         */
        const seen = (callIdOccurrences.get(toolCall.id) ?? 0) + 1;
        callIdOccurrences.set(toolCall.id, seen);
        const rowId = seen === 1 ? toolCall.id : `${toolCall.id}#${seen}`;
        const queue = resultQueues.get(toolCall.id);
        // 队列长度 ≥ seen 即第 N 个结果行存在（哪怕 content 本身是 undefined，同原 Map.has 语义）。
        const hasResult = queue !== undefined && queue.length >= seen;
        items.push({
          kind: "tool",
          // One assistant message can carry multiple tool calls.
          id: rowId,
          toolCall,
          ...(createdAt ? { createdAt } : {}),
          ...(hasResult ? { result: queue[seen - 1] } : {}),
        });
      }
      return items;
    }

    /*
     * Activities are their own messages, in order, beside the prose.
     *
     * Kept rather than dropped, which is what this projection used to do with every role it did not
     * name. A Bot that draws its own interface says nothing in `content` and calls no tool the
     * transcript can pair a result with — the whole answer is the activity. Falling through to the
     * bail below meant the turn rendered as silence.
     */
    if (message.role === "activity") {
      return [{ kind: "activity", id: message.id, message }];
    }

    if (message.role === "reasoning") {
      const text = visibleReasoningText(
        "content" in message ? message.content : undefined,
      );
      return text ? [{ kind: "reasoning", id: message.id, text }] : [];
    }

    if (message.role !== "user") return [];
    turnAssistantBranch = undefined;

    if (
      typeof message.content !== "string" &&
      !Array.isArray(message.content)
    ) {
      return [];
    }

    const createdAt = readMessageCreatedAt(message);
    const branch = readMessageBranch(message);

    if (typeof message.content === "string") {
      const text = message.content;
      return text
        ? [
            {
              kind: "text",
              id: message.id,
              role: "user",
              text,
              ...(createdAt ? { createdAt } : {}),
              ...(branch ? { branch } : {}),
            },
          ]
        : [];
    }

    const text = message.content
      .map((part) => (isReadablePart(part) ? readText(part) : null))
      .filter((part) => part !== null)
      .join("\n");

    /*
     * ATTACHMENTS FIRST, THEN THE CAPTION, which is the order they are read in and the order every
     * chat that carries files puts them in: the picture is what the sentence is about, so a
     * question that arrives above its own screenshot asks about something the reader has not seen
     * yet. This is the reverse of the parts' order inside the message — a composer sends the text
     * part first — and deliberately so; nothing downstream depends on matching the wire order, and
     * `anchorRowIds` picks whichever of these comes first, so a turn with a picture now anchors on
     * the picture.
     */
    const items: VisibleChatItem[] = [];

    /*
     * One row for all of them, with the caption appended after it (and absent rather than empty
     * when there is none). Only a `url` source ever reaches the browser this way —
     * 服务端的附件解析器 swaps in the `data` source later, building the run — but a part is skipped
     * rather than thrown on if one ever did arrive here, and so is a part that is not a part at
     * all: see `isReadablePart`, and the whole-message caution above it that it extends.
     */
    const attachments: SentAttachment[] = [];
    message.content.forEach((part, index) => {
      if (!isReadablePart(part)) return;
      /*
       * THE SOURCE IS THE GATE AND `part.type` IS NOT, WHICH IS THE RULE THE SERVER ALREADY
       * APPLIES TO THE SAME PART.
       *
       * This used to require `part.type` to be `image` or `document`, and
       * `attachmentIdFor` in `server/src/channels/attachment-parts.ts` deliberately does the
       * opposite — its comment names gating on those two as "the alternative and is worse". AG-UI's
       * part union is `text | image | audio | video | document | binary`, and a client writing its
       * own message content can send any of the six naming one of our urls. The server therefore
       * RESOLVES such a part: it inlines the bytes into the run and stamps `attachedAt`, so the
       * sweeper spares the row. This file dropped it. The file went to the model, stayed on the
       * shelf for ever, and was drawn to the person who sent it nowhere at all — the one shape of
       * bug where the two sides disagreeing is invisible from either side alone.
       *
       * `readUrlSource` below is now the whole gate, and it is the same question the server asks:
       * is there a `url` source with something in it. A `text` part is unaffected, and that is not
       * luck — a well-formed one carries no `source` key, including all three the server
       * substitutes for an attachment it could not send (`unavailableNote`, `notIncludedNote` and
       * `unreadableNote` each write `{ type: "text", text }` and nothing else), so they all still
       * fall to `readText` and become the caption.
       *
       * WHAT THE PART TYPE IS STILL GOOD FOR IS THE MODALITY, AND ONLY AS A FALLBACK. It is handed
       * to `attachmentModality` below, which prefers the type the SERVER sniffed off the bytes
       * whenever the part carries one. So an `audio` part gets the file card rather than an `<img>`
       * that cannot decode — the honest tile for a kind this app has no viewer for — and a declared
       * type is never given the chance to claim a picture the bytes do not support.
       */
      const source = readUrlSource(part);
      if (source === null) return;
      const { url } = source;

      const metadata = readAttachmentMetadata(part);
      const attachmentId = metadata.attachmentId ?? attachmentIdFromUrl(url);

      attachments.push({
        // The PART's index, not the attachment's, so the id survives a caption being added or
        // removed above it and stays unique when one turn carries the same file twice. Counted
        // over the whole array, malformed parts included: skipping them in the count would
        // renumber every file after one and change the render key of a row already on screen.
        id: `${message.id}:${index}`,
        attachmentId,
        url,
        // Already narrowed to a non-empty string, or absent: see `readAttachmentMetadata`.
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
        // `turnOf` reads the message id back off this by cutting at the last colon, which is why
        // the suffix is a word rather than something that could be mistaken for one.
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
        ...(branch ? { branch } : {}),
      });
    }

    return items;
  });
}
