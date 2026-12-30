import { IconAlertTriangle } from "@tabler/icons-react";
import { memo, useState } from "react";
import {
  EditAction,
  MessageEditor,
  WithdrawAction,
} from "@/components/chat/message-actions";
import {
  MessageFooter,
  MessageTimestamp,
} from "@/components/chat/message-footer";
import { LightboxTrigger } from "@/components/rich-previews/lightbox";
import { FileCard, ImagePile } from "@/components/rich-previews/rich-previews";
import { MessageContent, Message as MessageRow } from "@/components/ui/message";
import { useExternalConnection, useImageLoadState } from "@/hooks";
import {
  attachmentThumbUrl,
  attachmentUrl,
  pickAttachmentThumbWidth,
} from "@/lib/channels/attachments";
import { InlineMediaCard } from "@/lib/conversations/chat-file-tools";
import type { EditableAttachment } from "@/lib/conversations/regenerate";
import { t, useT } from "@/lib/i18n";
import { formatAbsoluteTime } from "@/lib/relative-time";
import { probeRemoteFile } from "@/lib/rich-previews/files";
import { imageUnavailableMessage } from "@/lib/rich-previews/image-state";
import { cn } from "@/lib/utils";
import { CHAT_FILE_URL_PREFIX } from "../../../../../shared/chat-files";
import type {
  MidTurnTriageInfo,
  TriageOverrideAction,
} from "../../../../../shared/interaction-protocol";
import type { SentAttachment } from "../chat-messages";
import { Arriving } from "./arriving";
import type { DirectDeliveryState } from "./transcript-rows";
import {
  DirectDeliveryHint,
  ReadMark,
  UserTriageHint,
} from "./transcript-rows";
export function sameSentAttachments(
  a: readonly SentAttachment[] | undefined,
  b: readonly SentAttachment[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === (b?.length ?? 0);
  if (a.length !== b.length) return false;
  return a.every((attachment, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      attachment.id === other.id &&
      attachment.attachmentId === other.attachmentId &&
      attachment.url === other.url &&
      attachment.filename === other.filename &&
      attachment.modality === other.modality &&
      attachment.mimeType === other.mimeType &&
      attachment.width === other.width &&
      attachment.height === other.height
    );
  });
}

export function toEditableAttachments(
  attachments: readonly SentAttachment[] | undefined,
): EditableAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  const items: EditableAttachment[] = [];
  for (const attachment of attachments) {
    const colon = attachment.id.lastIndexOf(":");
    const partIndex = colon >= 0 ? Number(attachment.id.slice(colon + 1)) : NaN;
    if (!Number.isInteger(partIndex) || partIndex < 0) continue;
    items.push({
      partIndex,
      label:
        attachment.filename ??
        (attachment.modality === "image"
          ? t("attachments.image")
          : attachment.modality === "audio"
            ? t("attachments.audio")
            : attachment.modality === "video"
              ? t("attachments.video")
              : t("attachments.file")),
    });
  }
  return items.length > 0 ? items : undefined;
}

export function sameTriage(
  a: MidTurnTriageInfo | undefined,
  b: MidTurnTriageInfo | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.messageId === b.messageId &&
    a.status === b.status &&
    a.confidence === b.confidence &&
    a.canOverride === b.canOverride &&
    a.recommendedOverride === b.recommendedOverride &&
    a.taskId === b.taskId &&
    a.taskTitle === b.taskTitle &&
    a.reason === b.reason &&
    a.updatedAt === b.updatedAt
  );
}

export function sameDelivery(
  a: DirectDeliveryState | undefined,
  b: DirectDeliveryState | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.status === b.status &&
    a.error === b.error &&
    a.retryLabel === b.retryLabel &&
    a.retryAriaLabel === b.retryAriaLabel &&
    a.withdrawLabel === b.withdrawLabel &&
    a.withdrawAriaLabel === b.withdrawAriaLabel &&
    a.onRetry === b.onRetry &&
    a.onWithdraw === b.onWithdraw
  );
}

/**
 * The one shape an attachment url is allowed to have, taken from the helper that builds it rather
 * than written out again, so the check cannot drift from the route that serves the file.
 */
export const ATTACHMENT_URL_PREFIX = attachmentUrl("");

/**
 * THE FILES A PERSON ATTACHED TO ONE TURN, drawn as a row where their own message would be.
 *
 * ALWAYS THE PERSON'S OWN, so it aligns end like their bubble does — `toVisibleChatItems` only ever
 * produces this kind from a user turn's content, and there is no assistant equivalent to confuse it
 * with. `justify-end` is what actually puts a short row against the right edge; `align="end"` gets
 * the row there, not the tiles inside it.
 *
 * SQUARE, AND ALL THE SAME SIZE. Three photos of different shapes drawn at their own aspect ratios
 * make a ragged row whose only signal is which camera took what, and a single tall screenshot drawn
 * at its own aspect pushed the rest of the turn off the screen. A grid of equal tiles says "three
 * files" at a glance, which is the thing worth saying here; the picture itself is one click away.
 */
export type AttachmentRowProps = {
  attachments: readonly SentAttachment[];
  createdAt?: string | undefined;
  delay: number;
  delivery?: DirectDeliveryState | undefined;
  messageId?: string | undefined;
  standalone?: boolean | undefined;
  triage?: MidTurnTriageInfo | undefined;
  onTriageOverride?:
    | ((
        messageId: string,
        override: TriageOverrideAction,
      ) => Promise<void> | void)
    | undefined;
};
export function sameAttachmentRow(
  previous: AttachmentRowProps,
  next: AttachmentRowProps,
): boolean {
  if (
    previous.createdAt !== next.createdAt ||
    previous.delay !== next.delay ||
    previous.messageId !== next.messageId ||
    previous.standalone !== next.standalone ||
    previous.onTriageOverride !== next.onTriageOverride ||
    !sameTriage(previous.triage, next.triage) ||
    !sameDelivery(previous.delivery, next.delivery)
  ) {
    return false;
  }
  return sameSentAttachments(previous.attachments, next.attachments);
}

export const TranscriptAttachments = memo(function TranscriptAttachments({
  attachments,
  createdAt,
  delay,
  delivery,
  messageId,
  onTriageOverride,
  standalone = false,
  triage,
}: AttachmentRowProps) {
  const [editing, setEditing] = useState(false);
  const [withdrawPending, setWithdrawPending] = useState(false);
  const hasTimestamp = Boolean(createdAt && formatAbsoluteTime(createdAt));
  if (standalone && editing && messageId) {
    return (
      <MessageRow align="end">
        <MessageContent className="w-full">
          <MessageEditor
            attachments={toEditableAttachments(attachments)}
            initial=""
            messageId={messageId}
            onClose={() => setEditing(false)}
          />
        </MessageContent>
      </MessageRow>
    );
  }
  return (
    <MessageRow align="end">
      <MessageContent>
        <Arriving delay={delay}>
          <AttachmentTiles attachments={attachments} />
          {standalone && (messageId || hasTimestamp || triage || delivery) ? (
            <>
              {delivery && (delivery.status !== "pending" || !triage) ? (
                <DirectDeliveryHint delivery={delivery} />
              ) : triage ? (
                <UserTriageHint onOverride={onTriageOverride} triage={triage} />
              ) : messageId ? (
                <ReadMark messageId={messageId} />
              ) : null}
              {!delivery || hasTimestamp ? (
                <MessageFooter
                  actions={
                    messageId && !delivery ? (
                      <>
                        <EditAction onEdit={() => setEditing(true)} />
                        <WithdrawAction
                          messageId={messageId}
                          onPendingChange={setWithdrawPending}
                        />
                      </>
                    ) : null
                  }
                  align="end"
                  pinned={withdrawPending}
                  timestamp={
                    hasTimestamp ? (
                      <MessageTimestamp createdAt={createdAt} />
                    ) : null
                  }
                />
              ) : null}
            </>
          ) : null}
        </Arriving>
      </MessageContent>
    </MessageRow>
  );
}, sameAttachmentRow);

/**
 * The tiles themselves, as one row.
 *
 * Its own component because the QUEUE draws this row too, faded, for a message parked mid-turn —
 * and two copies of a list of tiles is two places for the alignment below to be got right.
 *
 * `self-end` because `align="end"` does not reach this far on its own: both callers put this
 * inside a `flex w-full flex-col` — `Arriving` for a sent turn, `MessageContent` for a parked one —
 * so a block child stretches to the transcript's full width and its contents draw hard against the
 * LEFT edge, under the person's own right-aligned bubble, reading as though the Bot had sent them.
 * `Bubble` escapes this because it carries its own `group-data-[align=end]/message:self-end`.
 */
export function AttachmentTiles({
  attachments,
  className,
}: {
  attachments: readonly SentAttachment[];
  className?: string;
}) {
  useT();
  useT();
  /*
   * 本站的图片收成一张图卡 / 一摞（点开看大图：左右切换、缩放、下载，DESIGN.md §31）；文件和不可用的
   * 附件仍是一格一格。哪张图读不出来，它自己从一摞里退出。
   */
  const pictures = attachments.filter(
    (attachment) =>
      attachment.modality === "image" &&
      attachment.url.startsWith(ATTACHMENT_URL_PREFIX),
  );
  const rest = attachments.filter(
    (attachment) => !pictures.includes(attachment),
  );
  /*
   * 一摞 / 单张里画的是缩略图（`?w=` 档位，服务器用 sharp 缩成 WebP），点开看大图仍是原图（`src`）。
   * 单张最宽 320px、一摞里的卡片 220px（styles.css「图片：单张 / 一摞」），按屏幕像素密度挑够清楚的最小一档。
   */
  const thumbWidth = pickAttachmentThumbWidth(
    pictures.length === 1 ? 320 : 220,
    typeof window === "undefined" ? 1 : window.devicePixelRatio,
  );
  return (
    <ul
      className={cn(
        "flex w-full max-w-full flex-wrap items-start justify-end gap-2 self-end [container-type:inline-size]",
        className,
      )}
    >
      {pictures.length > 0 ? (
        <li className="w-full max-w-full" key="pictures">
          <ImagePile
            align="end"
            images={pictures.map((picture) => ({
              src: picture.url,
              thumb: attachmentThumbUrl(picture.url, thumbWidth),
              ...(picture.filename
                ? {
                    name: picture.filename,
                    alt: t("attachments.labelWithName", {
                      name: picture.filename,
                    }),
                  }
                : { alt: t("attachments.label") }),
              ...(picture.width && picture.height
                ? { width: picture.width, height: picture.height }
                : {}),
            }))}
          />
        </li>
      ) : null}
      {rest.map((attachment) => (
        <li key={attachment.id}>
          <SentAttachmentTile attachment={attachment} />
        </li>
      ))}
    </ul>
  );
}

/**
 * One tile in that row, and all three shapes are the same size on purpose.
 *
 * A document used to draw as a `ToolLine`, which was the right call while an attachment was a row
 * of its own: that component is one line for one thing a Bot did, and a filename beside a label is
 * exactly that shape. It is the wrong thing inside a ROW. `ToolLine` has no width of its own, so
 * two documents and a photo came out as a pair of bare sentences stretched across the empty half of
 * the line with the picture stranded at the end — the same tiles, laid out as if they were prose.
 *
 * So a document gets a card the height of a thumbnail instead. What the row is saying is "these
 * files came with this message", and it can only say it if every tile in it reads as a file.
 *
 * A BROKEN-IMAGE GLYPH SAYS NOTHING TO THE READER — the browser's placeholder tells them a box
 * failed to load, not that a file is gone. `onError` catches that and swaps it for a sentence in the
 * file's own name, in the same destructive vocabulary `Stopped` already uses for "the thing that was
 * supposed to be here isn't." It borrows the LOOK and not the urgency: see the missing tile below
 * for why the same absence is a note here and an alert there.
 */
/**
 * The probes currently outstanding, so that two tiles asking the same question ask it once.
 *
 * ONE TURN CAN CARRY THE SAME FILE TWICE — `toVisibleChatItems` keys tiles on the PART index
 * precisely so that it can — and a message parked mid-turn draws its files a second time beside the
 * sent row while the queue holds it. Each of those tiles mounts its own effect, and each one used
 * to send its own request for an answer that is the same by construction.
 *
 * WHAT THAT SHARING IS WORTH, CORRECTED. This comment used to say a duplicate probe was "a
 * duplicate megabyte read, not a duplicate status line", because at the time a HEAD reached a
 * handler whose single statement selected `attachments.bytes`. It does not any more: the route
 * grew a branch that answers a HEAD from `name, mimeType, sizeBytes` and never touches the bytes.
 * A duplicate probe is now exactly the duplicate status line this once said it was not.
 *
 * IT STILL EARNS ITS KEEP, FOR A REASON THAT DOES NOT DEPEND ON THE OLD COST. Nothing else in the
 * stack will coalesce these: the route serves `private, no-cache`, so the browser's HTTP cache is
 * required to revalidate every probe rather than answer one from the other, and two tiles for one
 * file are two components with two effects and no knowledge of each other. Without this map the
 * same question goes over the wire once per tile, every time the transcript mounts. It is a dozen
 * lines to ask it once, and cheap-per-answer is not the same as free-per-answer.
 *
 * IN FLIGHT ONLY, AND DELIBERATELY NOT A CACHE OF THE ANSWERS — and THIS is the half the old cost
 * model was never holding up. Holding onto "this file is still there" across remounts is exactly
 * the lie this hook exists to stop: a file deleted while the reader has the app open would go on
 * drawing as an intact card for as long as the tab lived, which is the "worse of the two lies" the
 * comment below names. That was the argument then and it is the whole argument now. Holding onto
 * "this file is GONE" is sound, deletion being terminal, but it buys nothing worth the branch.
 */
export type DocumentProbe = { missing: boolean; size: number | null };
export const probesInFlight = new Map<string, Promise<DocumentProbe>>();

/**
 * Asks the route whether this file is missing, and answers the SAME question only once at a time.
 *
 * Resolves true for 404 and false for every other answer; a fetch that never arrives rejects, and
 * the caller declines to draw a conclusion from it.
 */
export function probeDocument(url: string): Promise<DocumentProbe> {
  const existing = probesInFlight.get(url);
  if (existing) return existing;

  // 同一个 HEAD 顺便读 content-length，文件卡显示大小，不再另发一次请求（DESIGN.md §31）。
  const probe = probeRemoteFile(url).finally(() => {
    // Cleared however it settled, so the next mount asks again rather than inheriting an answer
    // that has had time to stop being true.
    probesInFlight.delete(url);
  });

  probesInFlight.set(url, probe);
  return probe;
}

/**
 * Whether the row behind a document has been deleted, asked of the server that serves it.
 *
 * A DOCUMENT HAS NO OTHER WAY TO FIND OUT. The picture beside it learns its file is gone by
 * fetching it: the `<img>` requests the url, the route answers 404, and `onError` fires. A document
 * tile is a filename and a label — it requests nothing, so no event about the file can ever reach
 * it — and `failedToLoad` was the only thing feeding the absent branch. A deleted document
 * therefore kept drawing as an intact card naming a file the server was answering 404 for, which
 * is the worse of the two lies: a broken picture at least looks broken.
 *
 * `HEAD` because the question is whether the row exists and the status line is the whole answer, so
 * the reader is not made to download a PDF to learn it is still there. AND IT IS NOW CHEAP ON THE
 * SERVER TOO, WHICH IT ONCE WAS NOT AND WHICH THIS COMMENT WENT ON ASSERTING AFTER IT STOPPED BEING
 * TRUE. The old paragraph was right about the mechanism — Hono does answer a HEAD by dispatching
 * the GET handler in full and dropping the body at the last step — and it concluded that the server
 * therefore still read the whole file out of Postgres, and that a route which could answer "is it
 * there" without the bytes "is not this file's to write". Somebody wrote it. The attachment route
 * now branches on the method INSIDE the handler Hono actually dispatches, selects `sizeBytes`
 * instead of `bytes`, and sets `Content-Length` by hand; the access join, the statuses and the
 * revalidation are the GET's exactly, so a probe still learns nothing a fetch would not tell you.
 *
 * That is recorded here rather than quietly deleted because this file spent two review rounds being
 * read as evidence that the cheap probe did not exist. A comment describing a path as broken, about
 * a path that works, costs more than no comment at all.
 *
 * A REQUEST THAT NEVER ARRIVED IS NOT A DELETED FILE, so a rejected fetch — offline, a dropped
 * connection, a proxy in the way — leaves the card alone rather than accusing the server of having
 * lost somebody's file.
 *
 * AND NEITHER IS A REQUEST THE SERVER REFUSED, which is the same rule and was the bug. This asked
 * `!response.ok`, which is every status outside 200-299, when exactly one of them means what the
 * tile then says. The route collapses "no such row", "channel deleted" and "not a channel of
 * yours" into 404 precisely so that probing ids learns nothing — that is the one status that means
 * "there is no file here for you". Everything else is a fact about the request:
 *
 *   - 401 is a session that expired while the channel sat open, and it turned EVERY document tile
 *     in the transcript into a red card asserting, in each file's own name, that somebody's files
 *     had been deleted. Nothing had been; they need to sign in again.
 *   - 500 is a bad moment on the server, and it stuck: the deps below are stable, so nothing asks
 *     again and the accusation stands until the component remounts.
 *   - 304 is the strongest proof of PRESENCE this route can give — the row was found AND the
 *     membership join passed — and `Response.ok` is false for it.
 *
 * That is the same lie this hook exists to stop, pointing the other way, and it is the louder one:
 * drawn in the destructive vocabulary, naming the file. So absence is claimed on 404 alone, which
 * also puts a document back in step with the picture beside it — an `<img>` handed a 401 shows a
 * broken image, not a sentence swearing the file was deleted.
 */
export function useDocumentIsGone(
  url: string,
  ask: boolean,
): { gone: boolean; size: number | null } {
  const [gone, setGone] = useState(false);
  const [size, setSize] = useState<number | null>(null);

  useExternalConnection(
    ask ? url || "__empty__" : false,
    (_activeKey, signal) => {
      // A tile reused at the same position for a different file starts the question over rather than
      // inheriting the previous file's answer.
      setGone(false);

      void probeDocument(url)
        .then(({ missing, size: bytes }) => {
          if (!signal.aborted && missing) {
            setGone(true);
          }
          if (!signal.aborted && bytes !== null) setSize(bytes);
        })
        .catch(() => {
          // Deliberately nothing: see above. Not knowing is not the same as knowing it is gone.
        });
    },
  );

  return { gone, size };
}

export function isServableAttachmentUrl(url: string): boolean {
  return (
    url.startsWith(ATTACHMENT_URL_PREFIX) ||
    url.startsWith(CHAT_FILE_URL_PREFIX)
  );
}

export function SentAttachmentTile({
  attachment,
}: {
  attachment: SentAttachment;
}) {
  useT();
  const { filename, modality, url } = attachment;
  /*
   * An off-site url is treated as a missing file, whatever kind of file it says it is.
   *
   * `toVisibleChatItems` passes on whatever a `url` source carried, and nothing between here and
   * the wire narrows it. A sent message only ever carries the relative form — `shared/attachments.ts`
   * says the url "is never fetched by a provider", and 服务端的附件解析器 swaps the source for the bytes
   * as the run is built — so an absolute url arriving here did not come from this app's composer,
   * and putting it in `src` would have the reader's browser fetch a third party the instant the
   * transcript drew, announcing to whoever owns it that this person opened this channel.
   */
  const servable = isServableAttachmentUrl(url);
  /*
   * ONLY OURS IS EVER ASKED ABOUT, and that is the same rule as the line above rather than a second
   * one: a probe is a request like any other, so asking a third party whether a file is still there
   * announces the reader exactly as fetching it would. An off-site url is already unavailable
   * without anybody being asked.
   */
  const { gone, size } = useDocumentIsGone(
    url,
    servable &&
      (modality === "document" || modality === "audio" || modality === "video"),
  );
  const {
    state: imageState,
    imgRef,
    onLoad,
    onError,
  } = useImageLoadState(servable && modality === "image" ? url : null);
  const unavailable = imageState === "failed" || gone || !servable;

  if (unavailable) {
    return (
      <div
        className="flex h-32 w-44 flex-col justify-center gap-2 rounded-xl border border-destructive border-dashed p-3 text-destructive"
        role="note"
      >
        <IconAlertTriangle className="size-6" />
        <p className="text-sm">{unavailableSentence(filename)}</p>
      </div>
    );
  }

  if (modality === "audio" || modality === "video") {
    return (
      <InlineMediaCard
        kind={modality}
        mimeType={attachment.mimeType}
        name={
          filename ??
          (modality === "video"
            ? t("attachments.video")
            : t("attachments.audio"))
        }
        size={size}
        testId={modality === "video" ? "user-video-card" : "user-audio-card"}
        url={url}
      />
    );
  }

  if (modality === "document") {
    // 文件卡：图标 + 文件名 + 类型 · 大小 + 下载（DESIGN.md §31）。
    return (
      <FileCard
        mimeType={attachment.mimeType}
        name={filename}
        probeSize={false}
        size={size}
        url={url}
      />
    );
  }

  return (
    <LightboxTrigger
      filename={filename}
      unavailableFallback={unavailableSentence(filename)}
      url={url}
    >
      <span
        aria-busy={imageState === "loading" ? true : undefined}
        className="rp-sent-thumb relative block size-32 overflow-hidden rounded-xl"
        data-load-state={imageState}
        data-surface="inset"
      >
        <img
          alt={
            filename
              ? t("attachments.labelWithName", { name: filename })
              : t("attachments.label")
          }
          className="size-32 rounded-xl object-cover"
          decoding="async"
          onError={onError}
          onLoad={onLoad}
          ref={imgRef}
          src={url}
        />
      </span>
    </LightboxTrigger>
  );
}

export function unavailableSentence(filename?: string): string {
  return imageUnavailableMessage([filename], 1, t("attachments.unavailable"));
}
