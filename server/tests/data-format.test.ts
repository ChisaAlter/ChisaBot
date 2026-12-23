import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDataFormatFileReadable,
  assertDataFormatTableReadable,
  DATA_FORMAT,
  DataFormatCorruptError,
  DataFormatTooNewError,
  dataFormatMarkerPath,
  readDataFormatFile,
  readDataFormatTable,
  writeDataFormatFile,
  writeDataFormatTable,
} from "../src/data-format";
import {
  createPgliteDatabase,
  parsePgliteDataDir,
} from "../src/db/pglite-client";
import { ensureDataFormatTable } from "../src/db/runtime-tables/data-format";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "chisabot-data-format-"));
}

function pgliteUrl(dir: string): string {
  return `pglite://${dir.replaceAll("\\", "/")}`;
}

describe("data format marker", () => {
  test("file marker is absent initially, written once, and never downgraded", () => {
    const dir = tempDir();
    try {
      expect(readDataFormatFile(dir)).toBeNull();
      expect(assertDataFormatFileReadable(dir)).toBeNull();

      const written = writeDataFormatFile(dir, "0.1.225");
      expect(written.format).toBe(DATA_FORMAT.writes);
      expect(written.writtenBy).toBe("0.1.225");
      expect(readDataFormatFile(dir)).toEqual(written);

      const higher = writeDataFormatFile(dir, "0.1.226", 2);
      expect(higher.format).toBe(2);
      const kept = writeDataFormatFile(dir, "0.1.227", 1);
      expect(kept.format).toBe(2);
      expect(readDataFormatFile(dir)?.format).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("file marker above reads fails closed with a clear error", () => {
    const dir = tempDir();
    try {
      writeDataFormatFile(dir, "0.1.300", DATA_FORMAT.reads + 1);
      expect(() => assertDataFormatFileReadable(dir)).toThrow(
        DataFormatTooNewError,
      );
      try {
        assertDataFormatFileReadable(dir);
        throw new Error("expected DataFormatTooNewError");
      } catch (error) {
        expect(error).toBeInstanceOf(DataFormatTooNewError);
        expect((error as Error).message).toContain("数据格式");
        expect((error as Error).message).toContain("0.1.300");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("corrupt file marker fails closed", () => {
    const dir = tempDir();
    try {
      writeFileSync(dataFormatMarkerPath(dir), "{not json");
      expect(() => readDataFormatFile(dir)).toThrow(DataFormatCorruptError);
      writeFileSync(
        dataFormatMarkerPath(dir),
        JSON.stringify({ format: "1", writtenBy: "x", writtenAt: "y" }),
      );
      expect(() => readDataFormatFile(dir)).toThrow(DataFormatCorruptError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PGlite startup refuses a data directory written by a newer format before opening it", async () => {
    const dir = tempDir();
    try {
      writeDataFormatFile(dir, "0.1.300", DATA_FORMAT.reads + 1);
      await expect(createPgliteDatabase(pgliteUrl(dir))).rejects.toBeInstanceOf(
        DataFormatTooNewError,
      );
      expect(readDataFormatFile(dir)?.format).toBe(DATA_FORMAT.reads + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    "PGlite startup records the marker file after opening a fresh data directory",
    async () => {
      const dir = tempDir();
      try {
        const handle = await createPgliteDatabase(pgliteUrl(dir), {
          version: "0.1.225",
        });
        await handle.close();
        const marker = readDataFormatFile(dir);
        expect(marker?.format).toBe(DATA_FORMAT.writes);
        expect(marker?.writtenBy).toBe("0.1.225");
        expect(parsePgliteDataDir(pgliteUrl(dir))).toBe(
          dir.replaceAll("\\", "/"),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test(
    "database marker round-trips and fails closed when newer than reads",
    async () => {
      const handle = await createPgliteDatabase("pglite://memory");
      try {
        const sql = handle.db.$client;
        await ensureDataFormatTable(sql);
        expect(await readDataFormatTable(sql)).toBeNull();
        const written = await writeDataFormatTable(sql, "0.1.225");
        expect(written.format).toBe(DATA_FORMAT.writes);
        expect(await readDataFormatTable(sql)).toEqual(written);
        expect(await assertDataFormatTableReadable(sql)).toEqual(written);

        await sql.unsafe(
          `UPDATE chisabot_data_format SET format = $1 WHERE id = 1`,
          [DATA_FORMAT.reads + 1],
        );
        await expect(assertDataFormatTableReadable(sql)).rejects.toBeInstanceOf(
          DataFormatTooNewError,
        );
        const kept = await writeDataFormatTable(sql, "0.1.226", 1);
        expect(kept.format).toBe(DATA_FORMAT.reads + 1);
      } finally {
        await handle.close();
      }
    },
    120_000,
  );

  test("released record matches DATA_FORMAT and package version", () => {
    const root = join(import.meta.dir, "..", "..");
    const released = JSON.parse(
      readFileSync(join(root, "server", "data-format-released.json"), "utf8"),
    ) as { version: string; writes: number; reads: number };
    const pkg = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as { version: string };
    expect(released.version).toBe(pkg.version);
    expect(released.writes).toBe(DATA_FORMAT.writes);
    expect(released.reads).toBe(DATA_FORMAT.reads);
    expect(DATA_FORMAT.reads).toBeGreaterThanOrEqual(released.reads);
    expect(DATA_FORMAT.writes).toBeGreaterThanOrEqual(released.writes);
    if (DATA_FORMAT.writes > released.writes) {
      expect(released.reads).toBeGreaterThanOrEqual(DATA_FORMAT.writes);
    }
  });
});
