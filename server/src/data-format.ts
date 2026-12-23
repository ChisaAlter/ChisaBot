import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DATA_FORMAT_SCHEMA_SQL,
  ensureDataFormatTable,
} from "./db/runtime-tables/data-format";
import type { UnsafeSqlRunner } from "./db/runtime-tables/types";

/**
 * On-disk / in-database data format marker.
 *
 * A release may only write data that the previous release can read. Raising `writes` takes two
 * releases: first ship a version that raises `reads` (it understands the new shape but still
 * writes the old one), then a later version raises `writes`. A rolled-back older release sees a
 * marker above its `reads` and refuses to start before touching any data.
 */
export const DATA_FORMAT = { writes: 1, reads: 1 } as const;

export type DataFormatReleaseRecord = {
  version: string;
  writes: number;
  reads: number;
  previous?: {
    version: string;
    writes: number;
    reads: number;
  };
};

/**
 * Validates a released data-format record, including the two-version rule:
 * a release may only raise `writes` when the previous release already raised `reads`
 * to at least the new `writes`.
 */
export function validateDataFormatReleaseRecord(
  record: DataFormatReleaseRecord,
): string[] {
  const errors: string[] = [];
  const checkPair = (label: string, writes: number, reads: number) => {
    if (!Number.isSafeInteger(writes) || writes < 1) {
      errors.push(`${label} writes must be a positive integer`);
    }
    if (!Number.isSafeInteger(reads) || reads < 1) {
      errors.push(`${label} reads must be a positive integer`);
    }
    if (
      Number.isSafeInteger(writes) &&
      Number.isSafeInteger(reads) &&
      reads < writes
    ) {
      errors.push(`${label} reads (${reads}) must be >= writes (${writes})`);
    }
  };
  checkPair("current", record.writes, record.reads);
  if (record.previous) {
    checkPair("previous", record.previous.writes, record.previous.reads);
    if (record.previous.version === record.version) {
      errors.push("previous release version must differ from current version");
    }
    if (record.writes < record.previous.writes) {
      errors.push(
        `writes must not decrease (previous ${record.previous.writes}, current ${record.writes})`,
      );
    }
    if (record.reads < record.previous.reads) {
      errors.push(
        `reads must not decrease (previous ${record.previous.reads}, current ${record.reads})`,
      );
    }
    if (
      record.writes > record.previous.writes &&
      record.previous.reads < record.writes
    ) {
      errors.push(
        `two-version rule violated: previous release ${record.previous.version} reads ${record.previous.reads}, but current writes ${record.writes}; raise reads in a prior release first`,
      );
    }
  } else if (record.writes > 1 || record.reads > 1) {
    errors.push(
      "previous release record is required once writes or reads exceed 1",
    );
  }
  return errors;
}

export const DATA_FORMAT_FILE = "data-format.json";

export type DataFormatMarker = {
  format: number;
  writtenBy: string;
  writtenAt: string;
};

export class DataFormatTooNewError extends Error {
  readonly code = "DATA_FORMAT_TOO_NEW";
  constructor(
    readonly marker: DataFormatMarker,
    readonly reads: number,
  ) {
    super(
      `数据由更新版本的 ChisaBot 写入（数据格式 ${marker.format}，当前版本最多读取 ${reads}，写入版本 ${marker.writtenBy}）。请升级到能读取该格式的版本，或从升级前备份恢复；不要用旧版本继续写入。`,
    );
    this.name = "DataFormatTooNewError";
  }
}

export class DataFormatCorruptError extends Error {
  readonly code = "DATA_FORMAT_CORRUPT";
  constructor(message: string) {
    super(message);
    this.name = "DataFormatCorruptError";
  }
}

function parseMarker(raw: unknown, source: string): DataFormatMarker {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DataFormatCorruptError(`${source} 不是有效的 JSON 对象。`);
  }
  const value = raw as Record<string, unknown>;
  const format = value.format;
  if (
    typeof format !== "number" ||
    !Number.isSafeInteger(format) ||
    format < 1
  ) {
    throw new DataFormatCorruptError(`${source} 的 format 必须是正整数。`);
  }
  const writtenBy =
    typeof value.writtenBy === "string" && value.writtenBy.trim()
      ? value.writtenBy
      : "unknown";
  const writtenAt =
    typeof value.writtenAt === "string" && value.writtenAt.trim()
      ? value.writtenAt
      : new Date(0).toISOString();
  return { format, writtenBy, writtenAt };
}

function assertReadable(
  marker: DataFormatMarker | null,
  reads: number,
): DataFormatMarker | null {
  if (marker && marker.format > reads) {
    throw new DataFormatTooNewError(marker, reads);
  }
  return marker;
}

export function dataFormatMarkerPath(dataDir: string): string {
  return join(dataDir, DATA_FORMAT_FILE);
}

export function readDataFormatFile(dataDir: string): DataFormatMarker | null {
  const path = dataFormatMarkerPath(dataDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DataFormatCorruptError(`${path} 不是有效的 JSON。`);
  }
  return parseMarker(parsed, path);
}

export function assertDataFormatFileReadable(
  dataDir: string,
  reads: number = DATA_FORMAT.reads,
): DataFormatMarker | null {
  return assertReadable(readDataFormatFile(dataDir), reads);
}

export function writeDataFormatFile(
  dataDir: string,
  writtenBy: string,
  format: number = DATA_FORMAT.writes,
): DataFormatMarker {
  const existing = readDataFormatFile(dataDir);
  if (existing && existing.format >= format) return existing;
  mkdirSync(dataDir, { recursive: true });
  const marker: DataFormatMarker = {
    format,
    writtenBy,
    writtenAt: new Date().toISOString(),
  };
  const path = dataFormatMarkerPath(dataDir);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  return marker;
}

function isMissingTableError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (code === "42P01") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /relation .* does not exist|no such table/i.test(message);
}

export async function readDataFormatTable(
  client: UnsafeSqlRunner,
): Promise<DataFormatMarker | null> {
  let rows: unknown;
  try {
    rows = await client.unsafe(
      `SELECT format, written_by, written_at FROM chisabot_data_format WHERE id = 1`,
    );
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
  const list = Array.isArray(rows) ? rows : [];
  const row = list[0] as
    | { format?: unknown; written_by?: unknown; written_at?: unknown }
    | undefined;
  if (!row) return null;
  const writtenAt =
    row.written_at instanceof Date
      ? row.written_at.toISOString()
      : typeof row.written_at === "string"
        ? row.written_at
        : new Date(0).toISOString();
  return parseMarker(
    {
      format: row.format,
      writtenBy: row.written_by,
      writtenAt,
    },
    "chisabot_data_format",
  );
}

export async function assertDataFormatTableReadable(
  client: UnsafeSqlRunner,
  reads: number = DATA_FORMAT.reads,
): Promise<DataFormatMarker | null> {
  return assertReadable(await readDataFormatTable(client), reads);
}

export async function writeDataFormatTable(
  client: UnsafeSqlRunner,
  writtenBy: string,
  format: number = DATA_FORMAT.writes,
): Promise<DataFormatMarker> {
  await ensureDataFormatTable(client);
  const existing = await readDataFormatTable(client);
  if (existing && existing.format >= format) return existing;
  const marker: DataFormatMarker = {
    format,
    writtenBy,
    writtenAt: new Date().toISOString(),
  };
  await client.unsafe(
    `INSERT INTO chisabot_data_format (id, format, written_by, written_at)
     VALUES (1, $1, $2, $3::timestamptz)
     ON CONFLICT (id) DO UPDATE
       SET format = EXCLUDED.format,
           written_by = EXCLUDED.written_by,
           written_at = EXCLUDED.written_at
       WHERE chisabot_data_format.format < EXCLUDED.format`,
    [marker.format, marker.writtenBy, marker.writtenAt],
  );
  return marker;
}

export { DATA_FORMAT_SCHEMA_SQL };
