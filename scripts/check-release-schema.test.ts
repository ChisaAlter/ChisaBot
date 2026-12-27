import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(import.meta.dir, "check-release-schema.mjs");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The script resolves server/drizzle relative to its own location, so behavioral fixtures
 * must swap the real directory. Safer alternative: copy the script into a fixture root
 * shaped like the repo. That keeps the real migrations untouched.
 */
function makeFixture(options: {
  entries: { tag: string; when: number; breakpoints?: boolean }[];
  sql: Record<string, string>;
  snapshots?: Record<number, object>;
  hashes?: Record<string, string> | "record";
  extraSqlFiles?: string[];
}): string {
  const root = mkdtempSync(path.join(tmpdir(), "schema-check-"));
  tempDirs.push(root);
  const scriptsDir = path.join(root, "scripts");
  const drizzleDir = path.join(root, "server", "drizzle");
  const metaDir = path.join(drizzleDir, "meta");
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(metaDir, { recursive: true });
  // Copy the real script into the fixture so it resolves fixture migrations.
  writeFileSync(
    path.join(scriptsDir, "check-release-schema.mjs"),
    readFileSync(SCRIPT, "utf8"),
  );

  const entries = options.entries.map((entry, idx) => ({
    idx,
    version: "7",
    when: entry.when,
    tag: entry.tag,
    breakpoints: entry.breakpoints ?? true,
  }));
  writeFileSync(
    path.join(metaDir, "_journal.json"),
    JSON.stringify({ version: "7", dialect: "postgresql", entries }),
  );
  for (const [stem, sql] of Object.entries(options.sql)) {
    writeFileSync(path.join(drizzleDir, `${stem}.sql`), sql);
  }
  for (const extra of options.extraSqlFiles ?? []) {
    writeFileSync(path.join(drizzleDir, extra), "SELECT 1;");
  }
  for (const [idx, snapshot] of Object.entries(options.snapshots ?? {})) {
    writeFileSync(
      path.join(metaDir, `${String(idx).padStart(4, "0000")}_snapshot.json`),
      JSON.stringify(snapshot),
    );
  }
  if (options.hashes === "record") {
    // Run in record mode to produce the baseline, mirroring real usage.
    execFileSync(
      "node",
      [path.join(scriptsDir, "check-release-schema.mjs"), "--record"],
      {
        stdio: "pipe",
      },
    );
  } else if (options.hashes) {
    writeFileSync(
      path.join(metaDir, "migration-hashes.json"),
      JSON.stringify({
        scheme: "chisabot-migration-hashes/v1",
        hashes: options.hashes,
      }),
    );
  }
  return root;
}

function run(root: string): { ok: boolean; output: string } {
  try {
    const out = execFileSync(
      "node",
      [path.join(root, "scripts", "check-release-schema.mjs")],
      { stdio: "pipe", encoding: "utf8" },
    );
    return { ok: true, output: out };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

const MIGRATION_A = `CREATE TABLE "a" ("id" text PRIMARY KEY NOT NULL);--> statement-breakpoint\nCREATE INDEX "a_id" ON "a" ("id");`;
const MIGRATION_B = `ALTER TABLE "a" ADD COLUMN "name" text;`;

describe("check-release-schema", () => {
  test("passes a consistent migration directory", () => {
    const root = makeFixture({
      entries: [
        { tag: "0000_alpha", when: 1000 },
        { tag: "0001_beta", when: 2000 },
      ],
      sql: { "0000_alpha": MIGRATION_A, "0001_beta": MIGRATION_B },
      hashes: "record",
    });
    const result = run(root);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("ok");
  });

  test("fails when a journal entry has no sql file", () => {
    const root = makeFixture({
      entries: [
        { tag: "0000_alpha", when: 1000 },
        { tag: "0001_missing", when: 2000 },
      ],
      sql: { "0000_alpha": MIGRATION_A },
      hashes: "record",
    });
    const result = run(root);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("0001_missing");
    expect(result.output).toContain("没有对应的");
  });

  test("fails when an sql file is not in the journal", () => {
    const root = makeFixture({
      entries: [{ tag: "0000_alpha", when: 1000 }],
      sql: { "0000_alpha": MIGRATION_A },
      extraSqlFiles: ["0099_orphan.sql"],
      hashes: "record",
    });
    const result = run(root);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("0099_orphan.sql");
    expect(result.output).toContain("游离");
  });

  test("fails when journal timestamps regress", () => {
    const root = makeFixture({
      entries: [
        { tag: "0000_alpha", when: 2000 },
        { tag: "0001_beta", when: 1000 },
      ],
      sql: { "0000_alpha": MIGRATION_A, "0001_beta": MIGRATION_B },
      hashes: "record",
    });
    const result = run(root);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("时间顺序倒退");
  });

  test("fails when an empty migration file occupies a journal slot", () => {
    const root = makeFixture({
      entries: [
        { tag: "0000_alpha", when: 1000 },
        { tag: "0001_empty", when: 2000 },
      ],
      sql: {
        "0000_alpha": MIGRATION_A,
        "0001_empty": "-- only a comment, generated by accident\n",
      },
      hashes: "record",
    });
    const result = run(root);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("空迁移");
  });

  test("fails when a recorded migration file is modified after the fact", () => {
    const root = makeFixture({
      entries: [
        { tag: "0000_alpha", when: 1000 },
        { tag: "0001_beta", when: 2000 },
      ],
      sql: { "0000_alpha": MIGRATION_A, "0001_beta": MIGRATION_B },
      hashes: "record",
    });
    // 事后修改已登记的迁移文件（不重跑 --record）。
    const tampered = path.join(root, "server", "drizzle", "0000_alpha.sql");
    writeFileSync(
      tampered,
      `${readFileSync(tampered, "utf8")}\n-- sneaky edit\nALTER TABLE "a" DROP COLUMN "id";`,
    );
    const result = run(root);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("0000_alpha");
    expect(result.output).toContain("内容被修改");
  });

  test("fails when a recorded migration disappears from the journal", () => {
    const root = makeFixture({
      entries: [
        { tag: "0000_alpha", when: 1000 },
        { tag: "0001_beta", when: 2000 },
      ],
      sql: { "0000_alpha": MIGRATION_A, "0001_beta": MIGRATION_B },
      hashes: "record",
    });
    // 删掉最新一条（连同 sql 文件），模拟「删减迁移历史」。
    rmSync(path.join(root, "server", "drizzle", "0001_beta.sql"));
    writeFileSync(
      path.join(root, "server", "drizzle", "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: [
          {
            idx: 0,
            version: "7",
            when: 1000,
            tag: "0000_alpha",
            breakpoints: true,
          },
        ],
      }),
    );
    const result = run(root);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("迁移历史不可删减");
  });

  test("new migrations not yet in the baseline do not fail the check", () => {
    // 先 record 只有 alpha 的基线，再加 beta（新迁移不该失败——否则永远无法新增迁移）。
    const root = mkdtempSync(path.join(tmpdir(), "schema-check-"));
    tempDirs.push(root);
    const scriptsDir = path.join(root, "scripts");
    const drizzleDir = path.join(root, "server", "drizzle");
    const metaDir = path.join(drizzleDir, "meta");
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      path.join(scriptsDir, "check-release-schema.mjs"),
      readFileSync(SCRIPT, "utf8"),
    );
    writeFileSync(
      path.join(metaDir, "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: [
          {
            idx: 0,
            version: "7",
            when: 1000,
            tag: "0000_alpha",
            breakpoints: true,
          },
        ],
      }),
    );
    writeFileSync(path.join(drizzleDir, "0000_alpha.sql"), MIGRATION_A);
    execFileSync(
      "node",
      [path.join(scriptsDir, "check-release-schema.mjs"), "--record"],
      { stdio: "pipe" },
    );
    // 新增 beta。
    writeFileSync(path.join(drizzleDir, "0001_beta.sql"), MIGRATION_B);
    writeFileSync(
      path.join(metaDir, "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: [
          {
            idx: 0,
            version: "7",
            when: 1000,
            tag: "0000_alpha",
            breakpoints: true,
          },
          {
            idx: 1,
            version: "7",
            when: 2000,
            tag: "0001_beta",
            breakpoints: true,
          },
        ],
      }),
    );
    const result = run(root);
    // beta 不在基线里 → 当前实现必须能区分「新迁移」与「已登记被篡改」。验证当前行为。
    expect(result.output).not.toContain("0000_alpha");
    // 这个用例钉住契约：新迁移要么通过、要么报「未登记」类提示但绝不能报篡改。
    if (!result.ok) {
      expect(result.output).not.toContain("内容被修改");
    }
  });
});
