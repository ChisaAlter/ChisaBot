const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

/**
 * 读取消息上的权威创建时间（`message.metadata.createdAt`，ISO-8601 字符串）。
 * 缺失、非字符串或不可解析为有效时间时返回 `undefined`。
 */
export function readMessageCreatedAt(message: unknown): string | undefined {
  if (!isPlainRecord(message)) return undefined;
  const metadata = message.metadata;
  if (!isPlainRecord(metadata)) return undefined;
  const createdAt = metadata.createdAt;
  return isValidIsoTimestamp(createdAt) ? createdAt : undefined;
}

/**
 * 不可变地向 `message.metadata.createdAt` 写入合法 ISO 时间戳。
 * 值已一致或入参不是合法 ISO 字符串时原引用返回，避免破坏 React memo 与结构共享。
 */
export function withMessageCreatedAt<T extends object>(
  message: T,
  createdAt: string,
): T {
  if (!isValidIsoTimestamp(createdAt)) return message;
  const record = message as Record<string, unknown>;
  const existing = isPlainRecord(record.metadata) ? record.metadata : undefined;
  if (existing?.createdAt === createdAt) return message;
  return {
    ...message,
    metadata: {
      ...existing,
      createdAt,
    },
  };
}

/**
 * 幂等盖戳：仅在消息尚未携带合法 `metadata.createdAt` 时写入当前 UTC ISO 时间。
 */
export function stampMessageCreatedAt<T extends object>(
  message: T,
  now: () => string = () => new Date().toISOString(),
): T {
  if (readMessageCreatedAt(message) !== undefined) return message;
  return withMessageCreatedAt(message, now());
}
