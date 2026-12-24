/**
 * 审计日志导出（管理员，流式）。
 *
 * CSV / JSON / JSONL 三种格式，复用与列表相同的筛选条件（日期范围、操作者、目标、事件类型、
 * 发起者类型），按游标分页逐页读取并写入 ReadableStream，避免把整张审计表读进内存。
 * 导出内容只包含审计行本身（载荷在写入时已脱敏），不包含任何密钥或会话内容。
 */
import {
  type AuditEvent,
  type AuditEventQuery,
  AuditQueryError,
  type AuditReader,
} from "./audit";

export type AuditExportFormat = "csv" | "json" | "jsonl";

export const AUDIT_CSV_HEADER =
  "id,createdAt,actorUserId,initiatorKind,initiatorId,eventType,targetType,targetId,payload";

export function parseAuditExportFormat(
  raw: string | null | undefined,
): AuditExportFormat {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "csv") return "csv";
  if (value === "json") return "json";
  if (value === "jsonl" || value === "ndjson") return "jsonl";
  throw new AuditQueryError(
    'Query parameter "format" must be csv, json or jsonl.',
  );
}

export function auditExportContentType(format: AuditExportFormat): string {
  if (format === "csv") return "text/csv; charset=utf-8";
  if (format === "json") return "application/json; charset=utf-8";
  return "application/x-ndjson; charset=utf-8";
}

export function auditExportFilename(
  format: AuditExportFormat,
  now = new Date(),
): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const extension = format === "jsonl" ? "jsonl" : format;
  return `audit-events-${stamp}.${extension}`;
}

/** RFC 4180 单元格转义：含逗号、引号、换行时加引号，内部引号翻倍。 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "string" ? value : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function auditEventCsvRow(event: AuditEvent): string {
  return [
    event.id,
    event.createdAt,
    event.actorUserId ?? "",
    event.initiatorKind,
    event.initiatorId ?? "",
    event.eventType,
    event.targetType,
    event.targetId ?? "",
    JSON.stringify(event.payload ?? {}),
  ]
    .map(csvCell)
    .join(",");
}

export function streamAuditExport(options: {
  reader: AuditReader;
  query: AuditEventQuery;
  format: AuditExportFormat;
  batchSize?: number;
}): ReadableStream<Uint8Array> {
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 500, 2_000));
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        let cursor: string | undefined;
        let firstJson = true;
        if (options.format === "csv") {
          controller.enqueue(encoder.encode(`${AUDIT_CSV_HEADER}\r\n`));
        } else if (options.format === "json") {
          controller.enqueue(encoder.encode("["));
        }
        for (;;) {
          const page = await options.reader.list({
            ...options.query,
            cursor,
            limit: batchSize,
          });
          const events = page.events;
          if (events.length > 0) {
            if (options.format === "csv") {
              controller.enqueue(
                encoder.encode(
                  `${events.map(auditEventCsvRow).join("\r\n")}\r\n`,
                ),
              );
            } else if (options.format === "json") {
              const chunk = events
                .map((event) => JSON.stringify(event))
                .join(",");
              controller.enqueue(
                encoder.encode(firstJson ? chunk : `,${chunk}`),
              );
              firstJson = false;
            } else {
              controller.enqueue(
                encoder.encode(
                  `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
                ),
              );
            }
          }
          if (!page.nextCursor || events.length === 0) break;
          cursor = page.nextCursor;
        }
        if (options.format === "json") {
          controller.enqueue(encoder.encode("]"));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}
