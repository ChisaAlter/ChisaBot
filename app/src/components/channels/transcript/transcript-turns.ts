import { readFiring } from "@/lib/channels/routine-firing";
import type { TranscriptItem } from "../browser-activity";
import { serverRowKind } from "./transcript-rows";

/**
 * Whether a text item is the person actually sending something, as opposed to a routine firing that
 * merely arrived wearing `role: "user"`.
 *
 * A FIRING IS NOT THE PERSON SPEAKING — `TranscriptMessage` already knows that and draws it as
 * `RoutineFiring` rather than as their bubble, via the same `readFiring` check used here. The scroll
 * machinery below was the one place left that had not caught up: it smooth-scrolled and anchored on
 * `role === "user"` alone, so a routine firing while somebody was reading back through the channel
 * yanked their viewport to the bottom as though they had just typed and sent something. They hadn't;
 * the schedule had. Exported so this can be checked without mounting anything.
 */
export function isPersonSentMessage(
  role: "user" | "assistant",
  text: string,
): boolean {
  return (
    role === "user" && readFiring(text) === null && serverRowKind(text) === null
  );
}

/**
 * The turn a row belongs to.
 *
 * The attachments row is identified as `${messageId}:attachments` by `toVisibleChatItems`, so that
 * it and the caption beneath it can be told apart while still belonging to one turn. The id of the
 * message they were sent in is the part before the last colon.
 */
export function turnOf(item: TranscriptItem): string {
  if (item.kind !== "attachments") {
    return item.id;
  }
  const separator = item.id.lastIndexOf(":");
  return separator === -1 ? item.id : item.id.slice(0, separator);
}

/**
 * Which rows the scroller may lift to the top of the viewport: THE FIRST ROW OF EACH TURN THE
 * PERSON SENT, and only that one.
 *
 * The scroller reads `data-scroll-anchor` off the rows appended in one go, takes the first it finds
 * and scrolls it to the top with a peek of the answer above it — but finding MORE THAN ONE among
 * that same batch it gives up on the ambiguity and jumps to the end instead. One turn is very often
 * several rows: a caption and its screenshot, or three files pasted together, all arrive at once.
 * So "every row a person sent" is not the rule; "the first row of every turn a person sent" is, and
 * the difference between them is the whole anchoring behaviour of an ordinary captioned message.
 *
 * A Bot's prose is never an anchor — the anchor exists to hold the QUESTION at the top while the
 * answer streams in underneath it — and neither is a routine firing, which arrived wearing
 * `role: "user"` without anybody having typed anything.
 *
 * Order is `toVisibleChatItems`' order, which puts a turn's attachments before its caption, so a
 * turn carrying a file is anchored on the first file and a plain one on its text. That is the right
 * end to hold: the picture is the top of what the person sent, and anchoring on the caption
 * underneath it would scroll the picture off the top of the pane.
 */
export function isCoupledAttachmentAt(
  items: readonly TranscriptItem[],
  index: number,
): boolean {
  const item = items[index];
  if (item?.kind !== "attachments" || !item.id.endsWith(":attachments")) {
    return false;
  }
  const parentId = item.id.slice(0, -":attachments".length);
  const next = items[index + 1];
  return Boolean(
    parentId &&
      next?.kind === "text" &&
      next.role === "user" &&
      next.id === parentId &&
      isPersonSentMessage(next.role, next.text),
  );
}

export function anchorRowIds(items: readonly TranscriptItem[]): Set<string> {
  const anchors = new Set<string>();
  const claimed = new Set<string>();

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item) continue;
    // 同轮图文已紧耦聚合在正文行内，跳过独立附件占位行，直接把锚点落在用户正文行上。
    if (isCoupledAttachmentAt(items, index)) continue;
    const sent =
      item.kind === "attachments" ||
      (item.kind === "text" && isPersonSentMessage(item.role, item.text));
    if (!sent) continue;

    const turn = turnOf(item);
    if (claimed.has(turn)) continue;
    claimed.add(turn);
    anchors.add(item.id);
  }

  return anchors;
}

/**
 * The only way to actually enforce exhaustiveness over `VisibleChatItem`: the
 * `item` parameter is typed `never`, so a branch that reaches here with a
 * member of the union still unhandled fails to compile, rather than a
 * trailing `: null` that accepts anything and renders nothing for it.
 */
export function assertNever(_item: never): null {
  return null;
}

/**
 * 历史里最后一轮是不是「人说了、后面什么都没有」——刷新之后错误卡和「重试」据此重建（P1，2026-10-20）。
 *
 * 只认最后一条：中间那些「人发了、没人回」的老消息不逐条弹卡（那是历史，重发从最后一条开始）。
 * 还在跑、有排队消息、或者这一轮本来是服务器放的（定时任务 / 任务结果）都不算；有「已停止」标记时也不算红色失败尾巴——空停止轮由 compactTurns 挂同位置的平静说明。
 * 纯函数，单测直接喂列表。
 */
export function unansweredTurn(
  items: readonly TranscriptItem[],
  busy: boolean,
  stoppedTurns: ReadonlySet<string> | undefined,
  queued = 0,
  awaitingPerson = false,
): TranscriptItem | null {
  if (busy || queued > 0 || awaitingPerson) return null;
  const last = items.at(-1);
  if (last?.kind !== "text" || last.role !== "user") return null;
  if (!isPersonSentMessage(last.role, last.text)) return null;
  if (stoppedTurns?.has(last.id)) return null;
  return last;
}

/**
 * 这一轮是不是还在进行。`threadLive` 来自服务端（running）或正在等人审批 / 确认；
 * 没有它时仍用 §68.4：busy 之后列表还没变，不算正在跑（避免发送键刚亮、人那条还没进列表时，
 * 上一轮已完成的结果气泡被当成进行中）。
 */
export function turnIsLive(
  busy: boolean,
  shape: { length: number; last: string | null },
  settled: { length: number; last: string | null } | null,
  threadLive = false,
): boolean {
  if (threadLive) return true;
  if (!busy) return false;
  return !(
    settled !== null &&
    settled.length === shape.length &&
    settled.last === shape.last
  );
}
