/**
 * 聊天记录两阶段导入（Preview + Commit）的共享类型、格式定义与边界常量。
 * 支持 ChatGPT（conversations.json / .zip）、Claude（conversations.json / .zip）、Open WebUI、LobeChat、Cherry Studio 及通用 JSON。
 */

export type ChatHistoryFormat =
  | "chatgpt"
  | "claude"
  | "open-webui"
  | "lobechat"
  | "cherry-studio"
  | "generic";

export const CHAT_HISTORY_FORMAT_LABELS: Record<ChatHistoryFormat, string> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  "open-webui": "Open WebUI",
  lobechat: "LobeChat",
  "cherry-studio": "Cherry Studio",
  generic: "通用 JSON",
};

export const CHAT_HISTORY_IMPORT_LIMITS = {
  /** 单次同步上传文件上限：25 MB */
  maxUploadBytes: 25 * 1024 * 1024,
  /** HTTP bodyLimit 上限（为 multipart 表单边界留余量） */
  maxRequestBodyBytes: 28 * 1024 * 1024,
  /** ZIP 解压单文件上限（防 zip-bomb） */
  maxZipUncompressedBytes: 128 * 1024 * 1024,
  /** ZIP 压缩包内最多扫描的条目数（ChatGPT 导出可能附带多张媒体图，仅扫描目录头不解压媒体） */
  maxZipEntries: 20_000,
  /** ZIP 解压膨胀比上限（当解压体积超过 20 MiB 时触发防 zip-bomb 拦截） */
  maxZipCompressionRatio: 120,
  /** ZIP 膨胀比检查触发阈值 */
  zipRatioCheckMinBytes: 20 * 1024 * 1024,
  /** 单次导入最多解析的会话数 */
  maxConversations: 5_000,
  /** 单段会话最多保留的消息条数 */
  maxMessagesPerConversation: 10_000,
  /** 单条消息最大文本字符数 */
  maxMessageTextChars: 200_000,
} as const;

export type ChatHistoryPreviewConversation = {
  /** 在本次解析结果中的 0-based 序号 */
  index: number;
  /** 确定性来源指纹（SHA-256 hex），用于跨次导入去重 */
  sourceDigest: string;
  /** 会话标题 */
  title: string;
  /** 规范化后的有效文本消息条数 */
  messageCount: number;
  /** 首条/会话创建时间（ISO-8601） */
  createdAt: string | null;
  /** 末条/会话更新时间（ISO-8601） */
  updatedAt: string | null;
  /** 当前用户是否已导入过同指纹会话 */
  isDuplicate: boolean;
  /** 若已存在重复项，返回对应线程 ID */
  existingThreadId?: string;
};

export type ChatHistoryImportPreview = {
  format: ChatHistoryFormat;
  fileName: string;
  fileSize: number;
  /** 上传文件原始字节的 SHA-256 hex，用于 commit 时校验文件一致性 */
  fileDigest: string;
  totalConversations: number;
  totalMessages: number;
  duplicateCount: number;
  conversations: ChatHistoryPreviewConversation[];
};

export type ChatHistoryImportCommitItem = {
  index: number;
  threadId: string;
  title: string;
  messageCount: number;
  updatedAt: string;
};

export type ChatHistoryImportCommitFailure = {
  index: number;
  title: string;
  reason: string;
};

export type ChatHistoryImportCommitResult = {
  agentId: string;
  format: ChatHistoryFormat;
  importedCount: number;
  skippedDuplicateCount: number;
  failedCount: number;
  imported: ChatHistoryImportCommitItem[];
  skippedDigests: string[];
  failed: ChatHistoryImportCommitFailure[];
  latestThreadId: string | null;
};
