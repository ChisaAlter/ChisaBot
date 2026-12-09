/**
 * 1:1 机器人对话导出（Markdown / JSON）与只读快照链接（/s/<slug>/）共享类型与常量。
 */

export const SHARE_SLUG = /^[a-z0-9]{16}$/;

export const sharePath = (slug: string): string => `/s/${slug}/`;

export type ChannelExportFormat = "md" | "json";

export type ShareExpiryOption = "7d" | "30d" | "never";

export type TranscriptToolCallSummary = {
  name: string;
};

export type TranscriptMessage = {
  id: string;
  role: "user" | "assistant";
  speaker: string;
  text: string;
  createdAt: string | null;
  toolCalls?: TranscriptToolCallSummary[];
};

export type TranscriptExportJson = {
  version: 1;
  channelId: string;
  title: string;
  botName: string | null;
  exportedAt: string;
  messageCount: number;
  includeTimestamps: boolean;
  includeToolSummaries: boolean;
  messages: TranscriptMessage[];
};

export type ChannelShareSecretFinding = {
  rule: string;
  label: string;
  count: number;
};

export type ChannelShareView = {
  id: string;
  slug: string;
  /** /s/<slug>/ —— 浏览器自行拼接 location.origin。 */
  path: string;
  title: string;
  messageCount: number;
  createdAt: string;
  expiresAt: string | null;
};

export type ChannelShareSummaryResponse = {
  title: string;
  botName: string | null;
  messageCount: number;
  secretFindings: ChannelShareSecretFinding[];
  shares: ChannelShareView[];
};
