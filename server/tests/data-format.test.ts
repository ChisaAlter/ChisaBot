import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  validateDataFormatReleaseRecord,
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

  test("released record matches DATA_FORMAT, package version, and the two-version rule", () => {
    const root = join(import.meta.dir, "..", "..");
    const released = JSON.parse(
      readFileSync(join(root, "server", "data-format-released.json"), "utf8"),
    ) as {
      version: string;
      writes: number;
      reads: number;
      previous?: { version: string; writes: number; reads: number };
    };
    const pkg = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as { version: string };
    expect(released.version).toBe(pkg.version);
    expect(released.writes).toBe(DATA_FORMAT.writes);
    expect(released.reads).toBe(DATA_FORMAT.reads);
    expect(validateDataFormatReleaseRecord(released)).toEqual([]);
  });

  test("release record validation rejects one-step writes bumps and accepts two-step bumps", () => {
    expect(
      validateDataFormatReleaseRecord({
        version: "0.1.226",
        writes: 2,
        reads: 2,
        previous: { version: "0.1.225", writes: 1, reads: 1 },
      }),
    ).toEqual([expect.stringContaining("two-version rule violated")]);
    expect(
      validateDataFormatReleaseRecord({
        version: "0.1.227",
        writes: 2,
        reads: 2,
        previous: { version: "0.1.226", writes: 1, reads: 2 },
      }),
    ).toEqual([]);
    expect(
      validateDataFormatReleaseRecord({
        version: "0.1.226",
        writes: 1,
        reads: 1,
        previous: { version: "0.1.225", writes: 2, reads: 2 },
      }),
    ).toEqual([
      expect.stringContaining("writes must not decrease"),
      expect.stringContaining("reads must not decrease"),
    ]);
  });

  test("record script refuses a one-step writes bump and keeps the previous release", () => {
    const root = join(import.meta.dir, "..", "..");
    const dir = tempDir();
    try {
      const base = readPackageVersion(root);
      prepareRecordFixture(root, dir, "{ writes: 2, reads: 2 }", bumpPatch(base));
      const releasedPath = join(dir, "server", "data-format-released.json");
      const before = readFileSync(releasedPath, "utf8");
      const result = spawnRecordScript(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("two-version rule violated");
      expect(readFileSync(releasedPath, "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("record script accepts raising reads first and writes in the next release", () => {
    const root = join(import.meta.dir, "..", "..");
    const dir = tempDir();
    try {
      const base = readPackageVersion(root);
      const next = bumpPatch(base);
      prepareRecordFixture(root, dir, "{ writes: 1, reads: 2 }", next);
      const first = spawnRecordScript(dir);
      expect(first.status).toBe(0);
      const firstRecord = JSON.parse(
        readFileSync(join(dir, "server", "data-format-released.json"), "utf8"),
      );
      expect(firstRecord).toMatchObject({
        version: next,
        writes: 1,
        reads: 2,
        previous: { version: base, writes: 1, reads: 1 },
      });
      expect(spawnRecordScript(dir, ["--check"]).status).toBe(0);

      const after = bumpPatch(base, 2);
      prepareRecordFixture(root, dir, "{ writes: 2, reads: 2 }", after);
      const second = spawnRecordScript(dir);
      expect(second.status).toBe(0);
      const secondRecord = JSON.parse(
        readFileSync(join(dir, "server", "data-format-released.json"), "utf8"),
      );
      expect(secondRecord).toMatchObject({
        version: after,
        writes: 2,
        reads: 2,
        previous: { version: next, writes: 1, reads: 2 },
      });
      expect(spawnRecordScript(dir, ["--check"]).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("record script rejects a DATA_FORMAT change without a version bump", () => {
    const root = join(import.meta.dir, "..", "..");
    const dir = tempDir();
    try {
      prepareRecordFixture(
        root,
        dir,
        "{ writes: 1, reads: 2 }",
        readPackageVersion(root),
      );
      const result = spawnRecordScript(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("without bumping");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("--check rejects a hand-edited record that violates the two-version rule", () => {
    const root = join(import.meta.dir, "..", "..");
    const dir = tempDir();
    try {
      const base = readPackageVersion(root);
      const next = bumpPatch(base);
      prepareRecordFixture(root, dir, "{ writes: 2, reads: 2 }", next);
      writeFileSync(
        join(dir, "server", "data-format-released.json"),
        JSON.stringify({
          version: next,
          writes: 2,
          reads: 2,
          previous: { version: base, writes: 1, reads: 1 },
        }),
      );
      const result = spawnRecordScript(dir, ["--check"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("two-version rule violated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

function readPackageVersion(root: string): string {
  const pkg = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as { version: string };
  return pkg.version;
}

function bumpPatch(version: string, steps = 1): string {
  const parts = version.split(".").map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isSafeInteger(part))) {
    throw new Error(`unsupported package version: ${version}`);
  }
  parts[2] += steps;
  return parts.join(".");
}

function prepareRecordFixture(
  root: string,
  dir: string,
  dataFormat: string,
  version: string,
) {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "server", "src"), { recursive: true });
  copyFileSync(
    join(root, "scripts", "record-data-format.mjs"),
    join(dir, "scripts", "record-data-format.mjs"),
  );
  writeFileSync(
    join(dir, "server", "src", "data-format.ts"),
    `export const DATA_FORMAT = ${dataFormat} as const;\n`,
  );
  const releasedPath = join(dir, "server", "data-format-released.json");
  if (!existsSync(releasedPath)) {
    const base = readPackageVersion(root);
    writeFileSync(
      releasedPath,
      `${JSON.stringify(
        {
          version: base,
          writes: 1,
          reads: 1,
          previous: {
            version: bumpPatch(base, -1),
            writes: 1,
            reads: 1,
          },
        },
        null,
        2,
      )}\n`,
    );
  }
  const pkg = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as { version: string };
  pkg.version = version;
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  const nodeModules = join(dir, "node_modules");
  try {
    symlinkSync(
      join(root, "node_modules"),
      nodeModules,
      process.platform === "win32" ? "junction" : "dir",
    );
  } catch {
    // Already linked from an earlier call in the same temp directory.
  }
}

function spawnRecordScript(dir: string, args: string[] = []) {
  return spawnSync(
    process.execPath,
    [join(dir, "scripts", "record-data-format.mjs"), ...args],
    { encoding: "utf8" },
  );
}
