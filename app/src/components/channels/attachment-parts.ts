import { attachmentModality } from "@/components/channels/chat-messages";
import { attachmentUrl } from "@/lib/channels/attachments";
import type { Attachment } from "@/lib/chat/attachment-state";
import { chatFileUrl } from "../../../../shared/chat-files";
import { readImageDims } from "@/lib/image-dims";

export type UploadedAttachmentRef =
  | { kind: "attachment"; attachmentId: string; filename?: string }
  | { kind: "chat-file"; chatFileId: string; filename?: string };

export function uploadedAttachment(
  attachment: Attachment,
): UploadedAttachmentRef {
  const metadata = attachment.metadata as
    | {
        attachmentId?: unknown;
        chatFileId?: unknown;
        filename?: unknown;
        width?: unknown;
        height?: unknown;
      }
    | undefined;
  const filename =
    typeof metadata?.filename === "string" ? metadata.filename : undefined;
  const chatFileId = metadata?.chatFileId;
  if (typeof chatFileId === "string" && chatFileId.length > 0) {
    return filename
      ? { kind: "chat-file", chatFileId, filename }
      : { kind: "chat-file", chatFileId };
  }
  const attachmentId = metadata?.attachmentId;
  if (typeof attachmentId === "string" && attachmentId.length > 0) {
    return filename
      ? { kind: "attachment", attachmentId, filename }
      : { kind: "attachment", attachmentId };
  }
  throw new Error("附件缺少其上传的 ID。");
}

/** 将已上传的输入草稿附件转换为消息内容 part（供发送流与本地未落库直插预览共用）。 */
export function toAttachmentPart(attachment: Attachment) {
  const uploaded = uploadedAttachment(attachment);
  const { source } = attachment;
  const mimeType =
    source.type === "url" && source.mimeType ? source.mimeType : undefined;
  if (uploaded.kind === "chat-file") {
    return {
      type: attachmentModality(attachment.type, mimeType),
      source: {
        type: "url" as const,
        value: chatFileUrl(uploaded.chatFileId),
        ...(mimeType ? { mimeType } : {}),
      },
      metadata: {
        chatFileId: uploaded.chatFileId,
        ...(uploaded.filename ? { filename: uploaded.filename } : {}),
      },
    };
  }
  return {
    type: attachmentModality(attachment.type, mimeType),
    source: {
      type: "url" as const,
      value: attachmentUrl(uploaded.attachmentId),
      ...(mimeType ? { mimeType } : {}),
    },
    metadata: {
      attachmentId: uploaded.attachmentId,
      ...(uploaded.filename ? { filename: uploaded.filename } : {}),
      ...readImageDims(
        (attachment.metadata as { width?: unknown } | undefined)?.width,
        (attachment.metadata as { height?: unknown } | undefined)?.height,
      ),
    },
  };
}

/** 将用户输入正文与已上传附件组合成标准消息 content。 */
export function toMessageContent(
  trimmed: string,
  attachments: readonly Attachment[],
) {
  if (attachments.length === 0) return trimmed;
  const refs = attachments.map(toAttachmentPart);
  return trimmed ? [{ type: "text" as const, text: trimmed }, ...refs] : refs;
}
