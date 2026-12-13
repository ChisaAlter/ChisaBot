import {
  classifyAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  mediaTypeOf,
  namesNoFormat,
  unreadablePhotoFormat,
  unsupportedImageReason,
} from "@/lib/channels/attachments";
import { newId } from "@/lib/new-id";
import {
  isChatDocumentFile,
  MAX_CHAT_FILE_BYTES,
} from "../../../../../shared/chat-files";
import { formatByteSize } from "../../../../../shared/format-bytes";
import type { RejectedFile } from "./rejected-files";

/**
 * Pure boundary between a raw file pick (drag, paste, or the file dialog) and what the composer
 * is willing to stage. Nothing here touches state or the network: it only sorts files the caller
 * already has in hand into what to keep and what to refuse, and why.
 */

/**
 * A paste longer than this many characters folds into a text attachment card instead of landing in
 * the editor (audit M4-11). Two thousand is roughly a page: past it, nobody is going to edit the
 * text in a 200px box, and the composer stays readable.
 */
export const LONG_PASTE_CHARS = 2000;

/** The file a long paste becomes. Numbered so two pastes in one draft are two distinct cards. */
export function pastedTextFile(text: string, n: number): File {
  return new File([text], `粘贴的文本 ${n}.txt`, { type: "text/plain" });
}

/**
 * Every reason below is written WITHOUT the file name: `RejectedFiles` already prints
 * 「名字: 原因」, so a reason that named the file again read 「a.svg: 'a.svg' 是 SVG…」 (audit M4-7).
 */
export type ScreenedFiles = {
  accepted: File[];
  rejected: RejectedFile[];
};

/**
 * Kind and size are judged before the per-message cap is ever consulted, and the cap only counts
 * files that already cleared both. A refused SVG (or an oversized image) must never eat a slot
 * that a real, acceptable file could have used — so a file that fails kind or size is rejected
 * before it can be charged against `MAX_ATTACHMENTS_PER_MESSAGE`, and the cap check only runs
 * against files that made it this far.
 */
export function screenPickedFiles(
  files: readonly File[],
  options: { alreadyStaged: number; allowDocuments?: boolean },
): ScreenedFiles {
  const accepted: File[] = [];
  const rejected: RejectedFile[] = [];

  for (const file of files) {
    /*
     * The same normalisation `classifyAttachment` runs, because the wording below has to be about
     * the same string the kind was decided from. It used to compare `file.type` raw, so an SVG off
     * a clipboard (`image/svg+xml;charset=utf-8`) was still refused — but with the generic image
     * sentence rather than the one that says why this format in particular is not accepted. The
     * server gives the specific reason for the same file, so the two refusals disagreed.
     */
    const mediaType = mediaTypeOf(file.type);
    const kind = classifyAttachment(file.type);

    /*
     * HEIC / HEIF / AVIF 照片按扩展名也认（审查 M9-2）：Windows 上的 Chrome 给 .heic 的类型是空字符串，
     * 下面「浏览器什么都没说就交给服务器看」那条路会放它过去，等上传完才收到服务器的 415。
     * 扩展名已经说清了格式，就在这里用同一句话拒绝，并告诉人转成 JPG / PNG。
     */
    if (
      kind === "unsupported-image" ||
      (kind === "unsupported" && unreadablePhotoFormat(file.name, file.type))
    ) {
      rejected.push(
        reject(
          file,
          unsupportedImageReason(file.name, mediaType).replace(
            `「${file.name}」`,
            "",
          ),
        ),
      );
      continue;
    }

    const isDocument =
      kind === "unsupported" && isChatDocumentFile(file.name, file.type);

    if (isDocument) {
      if (!options.allowDocuments) {
        rejected.push(reject(file, "当前对话暂不支持上传 PDF / DOCX 文档。"));
        continue;
      }
      if (file.size > MAX_CHAT_FILE_BYTES) {
        rejected.push(
          reject(
            file,
            `文档太大（上限 ${formatByteSize(MAX_CHAT_FILE_BYTES, { megabytesOnly: true, space: "" })}）。`,
          ),
        );
        continue;
      }
    } else {
      /*
       * THE BROWSER TOLD US NOTHING, SO THE SERVER GETS TO LOOK — AND ONLY THEN.
       *
       * A claim that names no format is not a refusal, it is an absence: `sniffMimeType` throws
       * exactly these claims away and reads the bytes, so the server accepts the plain text file
       * behind an `application/octet-stream` that this screen used to turn away with "not a file type
       * this chat accepts" — a sentence written by the half of the system that had not looked at it.
       *
       * A claim that DOES name a format is still refused here, because there the two halves already
       * agree: `sniffMimeType` hands such a name straight back for the server to refuse by name.
       *
       * The cost, stated because it is real: a genuinely unreadable file the browser could not name
       * now takes a round trip to be refused, in the server's words rather than ours. That is the
       * right way round. The server has the bytes; this screen has a string somebody else wrote.
       */
      const unnamed = kind === "unsupported" && namesNoFormat(mediaType);

      if (kind === "unsupported" && !unnamed) {
        rejected.push(reject(file, "不是这个对话能接受的文件类型。"));
        continue;
      }

      if (kind === "image" && file.size > MAX_IMAGE_BYTES) {
        rejected.push(
          reject(
            file,
            `图片太大（上限 ${formatByteSize(MAX_IMAGE_BYTES, { megabytesOnly: true, space: "" })}）。`,
          ),
        );
        continue;
      }

      if (kind === "text" && file.size > MAX_FILE_BYTES) {
        rejected.push(
          reject(
            file,
            `文本附件太大（上限 ${formatByteSize(MAX_FILE_BYTES, { megabytesOnly: true, space: "" })}）。`,
          ),
        );
        continue;
      }

      // The LOOSE ceiling for a file nobody has named yet, because this screen does not know which
      // of the two limits applies to it. Guessing the tight one would put back exactly the refusal
      // this branch exists to remove; the server applies the right limit once it has the bytes.
      if (unnamed && file.size > MAX_IMAGE_BYTES) {
        rejected.push(
          reject(
            file,
            `超过附件上限 ${formatByteSize(MAX_IMAGE_BYTES, { megabytesOnly: true, space: "" })}。`,
          ),
        );
        continue;
      }
    }

    if (
      options.alreadyStaged + accepted.length >=
      MAX_ATTACHMENTS_PER_MESSAGE
    ) {
      rejected.push(
        reject(
          file,
          `没有加上：一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件。`,
        ),
      );
      continue;
    }

    accepted.push(file);
  }

  return { accepted, rejected };
}

/**
 * `newId()` RATHER THAN `crypto.randomUUID()`, AND THE DIFFERENCE HERE IS NOT COSMETIC.
 *
 * `crypto.randomUUID` exists only in a secure context. On a deployment reached at plain
 * `http://<address>` it is not there at all, so the call does not return a worse id — it THROWS.
 * The throw comes out of `screenPickedFiles`, the single door every drag, paste and file dialog
 * goes through, and it takes the WHOLE PASS with it: one SVG in a drop of eight and the seven good
 * files beside it are never staged either, with no chip, no refusal, and nothing on screen saying
 * why the gesture did nothing. The one function whose entire purpose is that a refused file still
 * gets a sentence would be the function that swallowed the drop in silence. See `lib/new-id.ts`.
 */
function reject(file: File, reason: string): RejectedFile {
  return { id: newId(), name: file.name, reason };
}
