import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";
import type {
  ChannelExportFormat,
  ChannelShareSummaryResponse,
  ChannelShareView,
  ShareExpiryOption,
} from "../../../../shared/channel-export";

export const channelShareKeys = {
  summary: (channelId: string) => ["channels", "shares", channelId] as const,
};

export function channelShareSummaryQueryOptions(channelId: string) {
  return queryOptions({
    queryKey: channelShareKeys.summary(channelId),
    enabled: Boolean(channelId),
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }): Promise<ChannelShareSummaryResponse> => {
      const response = await client(
        `/api/channels/${encodeURIComponent(channelId)}/shares`,
        { fallback: "无法加载只读链接信息", signal },
      );
      return (await response.json()) as ChannelShareSummaryResponse;
    },
  });
}

export async function createChannelShare(
  channelId: string,
  expiresIn: ShareExpiryOption,
): Promise<ChannelShareView> {
  return client<ChannelShareView>(
    `/api/channels/${encodeURIComponent(channelId)}/shares`,
    "share",
    {
      method: "POST",
      body: { expiresIn },
      fallback: "创建只读链接失败",
    },
  );
}

export async function revokeChannelShare(
  channelId: string,
  shareId: string,
): Promise<void> {
  await client(
    `/api/channels/${encodeURIComponent(channelId)}/shares/${encodeURIComponent(shareId)}`,
    {
      method: "DELETE",
      fallback: "撤销只读链接失败",
    },
  );
}

function parseFilenameFromDisposition(
  header: string | null,
  fallback: string,
): string {
  if (!header) return fallback;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // fall through
    }
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (plainMatch?.[1]) return plainMatch[1];
  return fallback;
}

export async function fetchChannelExport(
  channelId: string,
  options: {
    format: ChannelExportFormat;
    includeTimestamps: boolean;
    includeToolSummaries: boolean;
    download?: boolean;
  },
): Promise<{ content: string; filename: string; contentType: string }> {
  const params = new URLSearchParams({
    format: options.format,
    timestamps: options.includeTimestamps ? "1" : "0",
    tools: options.includeToolSummaries ? "1" : "0",
    ...(options.download ? { download: "1" } : {}),
  });
  const response = await client(
    `/api/channels/${encodeURIComponent(channelId)}/export?${params.toString()}`,
    { fallback: "导出对话记录失败" },
  );
  const content = await response.text();
  const contentType =
    response.headers.get("content-type") ??
    (options.format === "json"
      ? "application/json; charset=utf-8"
      : "text/markdown; charset=utf-8");
  const filename = parseFilenameFromDisposition(
    response.headers.get("content-disposition"),
    `conversation.${options.format}`,
  );
  return { content, filename, contentType };
}

export function triggerTextFileDownload(
  filename: string,
  content: string,
  mimeType: string,
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
