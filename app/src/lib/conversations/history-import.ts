import { client } from "@/lib/client";
import type {
  ChatHistoryImportCommitResult,
  ChatHistoryImportPreview,
} from "../../../../shared/chat-history-import";

/**
 * 聊天记录两阶段导入 API 客户端（Preview + Commit）。
 * 所有请求统一经 `@/lib/client` 发出，严禁裸 fetch。
 */

export function previewChatHistoryImport(
  file: File,
): Promise<ChatHistoryImportPreview> {
  const form = new FormData();
  form.append("file", file, file.name);
  return client("/api/conversations/import/preview", "preview", {
    method: "POST",
    body: form,
    fallback: "无法解析该聊天记录文件，请确认文件格式与大小（≤ 25 MB）",
    timeoutMs: 60_000,
  });
}

export function commitChatHistoryImport(input: {
  file: File;
  agentId: string;
  selectedIndices: number[];
  fileDigest?: string;
  skipDuplicates?: boolean;
}): Promise<ChatHistoryImportCommitResult> {
  const form = new FormData();
  form.append("file", input.file, input.file.name);
  form.append("agentId", input.agentId);
  form.append("selectedIndices", JSON.stringify(input.selectedIndices));
  if (input.fileDigest) {
    form.append("fileDigest", input.fileDigest);
  }
  if (input.skipDuplicates !== undefined) {
    form.append("skipDuplicates", String(input.skipDuplicates));
  }
  return client("/api/conversations/import/commit", "result", {
    method: "POST",
    body: form,
    fallback: "导入聊天记录失败，请稍后重试",
    timeoutMs: 90_000,
  });
}
