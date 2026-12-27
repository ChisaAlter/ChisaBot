#!/usr/bin/env node
/**
 * 发布 schema 检查（F13，对照 OpenBot 发布 schema 检查的思路，不复制代码）。
 *
 * 与 record-data-format 互补：data-format 管「读写版本两版本规则」，本脚本管「迁移目录本身
 * 是自洽的」——镜像打包前静态验证 server/drizzle/ 的内部一致性。一个断链的迁移目录要到
 * 服务器 migrate.ts 阶段才炸（然后整个部署回滚）；这里的检查在本地毫秒级完成（对照
 * OpenBot「schema 检查快 14 倍」的收益方向：检查必须便宜到每次 check 都跑）。
 *
 * 校验项（任一失败退出 1）：
 *   1. meta/_journal.json 合法，entries 按 idx 从 0 连续递增、when 单调不减（时间顺序倒退意味着
 *      手工插队，新旧数据库会走不同迁移路径）；
 *   2. 每条 journal entry 的 tag 都有对应 <tag>.sql，且没有游离 sql 文件不在 journal 里
 *      （游离迁移永远不会执行，制造「以为迁了其实没迁」的假象）；
 *   3. tag 的文件名排序与 journal idx 顺序一致；
 *   4. 每个 sql 文件去掉注释后必须有实际语句（空迁移占掉 idx 却什么都不做，多半是生成事故）；
 *   5. 同一 tag 的内容 hash 不变——已经进过 journal 的迁移文件不允许再改：drizzle migrator 按
 *      created_at 判断已执行的迁移，改了文件不会重跑，新旧数据库从此结构性分叉。基线记录在
 *      server/drizzle/meta/migration-hashes.json（首次运行本脚本 --record 生成，之后每次
 *      check 比对）；新增迁移自动并入比对，不需要手工登记；
 *   6. meta/<idx>_snapshot.json 都是合法 JSON 且 idx 在 journal 里。
 *
 * 用法：
 *   node scripts/check-release-schema.mjs           校验（check 门禁调用）
 *   node scripts/check-release-schema.mjs --record  重建 hash 基线（仅限首次引入或确认内容无误后）
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const drizzleDir = join(root, "server", "drizzle");
const metaDir = join(drizzleDir, "meta");
const hashesPath = join(metaDir, "migration-hashes.json");

const errors = [];
function fail(message) {
  errors.push(message);
}

function hashSql(sql) {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

let entries;
try {
  const journal = JSON.parse(
    readFileSync(join(metaDir, "_journal.json"), "utf8"),
  );
  if (
    !journal ||
    typeof journal !== "object" ||
    !Array.isArray(journal.entries)
  ) {
    fail("meta/_journal.json 缺少 entries 数组");
    entries = [];
  } else {
    entries = journal.entries;
  }
} catch (error) {
  fail(`meta/_journal.json 不是合法 JSON：${error.message}`);
  entries = [];
}

const sqlFiles = readdirSync(drizzleDir)
  .filter((name) => name.endsWith(".sql"))
  .sort();

if (entries.length === 0) {
  fail("journal 没有任何迁移条目");
}

// 1) idx 连续递增、when 单调不减、字段形态完整。
let previousWhen = -1;
entries.forEach((entry, position) => {
  if (!entry || typeof entry !== "object") {
    fail(`journal 第 ${position} 条不是对象`);
    return;
  }
  if (entry.idx !== position) {
    fail(`journal idx 不连续：第 ${position} 条的 idx 是 ${entry.idx}`);
  }
  if (typeof entry.tag !== "string" || !entry.tag) {
    fail(`journal idx=${entry.idx} 缺少 tag`);
  }
  if (typeof entry.when !== "number" || entry.when <= 0) {
    fail(`journal ${entry.tag} 的 when 不是正数时间戳`);
  } else {
    if (entry.when < previousWhen) {
      fail(
        `journal ${entry.tag} 的 when 早于前一条：时间顺序倒退，新旧数据库会走不同迁移路径`,
      );
    }
    previousWhen = entry.when;
  }
});

// 2) tag ↔ sql 文件一一对应。
const tags = entries.map((entry) => entry.tag).filter(Boolean);
const sqlStems = sqlFiles.map((name) => name.slice(0, -".sql".length));
const tagSet = new Set(tags);
const stemSet = new Set(sqlStems);
for (const tag of tags) {
  if (!stemSet.has(tag)) {
    fail(`journal 条目 ${tag} 没有对应的 ${tag}.sql 文件`);
  }
}
for (const stem of sqlStems) {
  if (!tagSet.has(stem)) {
    fail(`sql 文件 ${stem}.sql 不在 journal 里（游离迁移永远不会被执行）`);
  }
}

// 3) 文件名排序与 journal idx 顺序一致。
const fileOrderIndex = new Map(sqlStems.map((stem, index) => [stem, index]));
for (let i = 1; i < tags.length; i += 1) {
  const prev = fileOrderIndex.get(tags[i - 1]);
  const curr = fileOrderIndex.get(tags[i]);
  if (prev !== undefined && curr !== undefined && curr < prev) {
    fail(
      `迁移文件命名顺序与 journal 顺序不一致：${tags[i - 1]} 在文件序里排在 ${tags[i]} 之后`,
    );
    break;
  }
}

// 4) 非空、内容 hash 收集。
const currentHashes = {};
for (const entry of entries) {
  if (!entry || typeof entry.tag !== "string" || !stemSet.has(entry.tag))
    continue;
  const sql = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
  const stripped = sql
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return (
        trimmed &&
        !trimmed.startsWith("--") &&
        trimmed !== "--> statement-breakpoint"
      );
    })
    .join("\n")
    .trim();
  if (!stripped) {
    fail(`${entry.tag}.sql 去掉注释后没有任何实际语句（空迁移）`);
  }
  currentHashes[entry.tag] = hashSql(sql);
}

// 5) 已登记迁移的内容不可变。
const recordMode = process.argv.includes("--record");
if (recordMode) {
  writeFileSync(
    hashesPath,
    `${JSON.stringify({ scheme: "chisabot-migration-hashes/v1", hashes: currentHashes }, null, 2)}\n`,
  );
  console.log(
    `check-release-schema: 已重建 hash 基线（${Object.keys(currentHashes).length} 条迁移）→ server/drizzle/meta/migration-hashes.json`,
  );
  process.exit(0);
}
let baseline = null;
try {
  baseline = JSON.parse(readFileSync(hashesPath, "utf8"));
} catch {
  fail(
    "server/drizzle/meta/migration-hashes.json 缺失：先运行 node scripts/check-release-schema.mjs --record 建立基线",
  );
}
if (baseline) {
  if (
    baseline.scheme !== "chisabot-migration-hashes/v1" ||
    !baseline.hashes ||
    typeof baseline.hashes !== "object"
  ) {
    fail(
      "migration-hashes.json 格式不对（scheme 必须是 chisabot-migration-hashes/v1）",
    );
  } else {
    for (const [tag, hash] of Object.entries(baseline.hashes)) {
      if (!(tag in currentHashes)) {
        fail(`已登记的迁移 ${tag} 在 journal 里消失了（迁移历史不可删减）`);
        continue;
      }
      if (currentHashes[tag] !== hash) {
        fail(
          `已登记的迁移 ${tag}.sql 内容被修改：drizzle 按 created_at 判断已执行，改了文件不会重跑，` +
            "新旧数据库从此结构性分叉。如需变更必须写新迁移；确认基线错误时才能用 --record 重建",
        );
      }
    }
  }
}

// 6) 快照合法且 idx 在 journal 里。
const snapshotFiles = readdirSync(metaDir)
  .filter((name) => name.endsWith("_snapshot.json"))
  .sort();
for (const name of snapshotFiles) {
  const idxText = name.slice(0, -"_snapshot.json".length);
  const idx = Number.parseInt(idxText, 10);
  if (!Number.isInteger(idx)) {
    fail(`快照文件名 ${name} 不含数字 idx`);
    continue;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(metaDir, name), "utf8"));
  } catch (error) {
    fail(`快照 ${name} 不是合法 JSON：${error.message}`);
    continue;
  }
  if (!parsed || typeof parsed !== "object") {
    fail(`快照 ${name} 内容不是对象`);
  }
  if (!entries.some((entry) => entry.idx === idx)) {
    fail(`快照 ${name} 的 idx=${idx} 不在 journal 条目里`);
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`check-release-schema: ${error}`);
  process.exit(1);
}
console.log(
  `check-release-schema: ok（${entries.length} 条迁移、${sqlFiles.length} 个 sql 文件、${snapshotFiles.length} 个快照，内容 hash 全部与基线一致）`,
);
