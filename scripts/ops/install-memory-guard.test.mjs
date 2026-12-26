/**
 * install-memory-guard.sh 的行为测试（OpenBot #41630 借鉴）：
 * - 装了 cron.service 的宿主：drop-in 必须包含 MemoryHigh/MemoryMax/OOMScoreAdjust；
 * - 没装 cron.service 的宿主：静默跳过、不写文件、退出码 0；
 * - --remove：清掉 drop-in。
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const SCRIPT = resolve("scripts/ops/install-memory-guard.sh");

const tempRoots = [];
async function makeTempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
after(async () => {
  for (const dir of tempRoots) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeFakeSystemctl(root, { hasCron }) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const systemctl = join(bin, "systemctl");
  const script = `#!/bin/sh
if [ "$1" = "cat" ] && [ "$2" = "cron.service" ]; then
  ${hasCron ? "echo '[Service]' ; exit 0" : "exit 1"}
fi
if [ "$1" = "daemon-reload" ]; then exit 0; fi
exit 0
`;
  await writeFile(systemctl, script, "utf8");
  await chmod(systemctl, 0o755);
  return bin;
}

async function runGuard(env, args = []) {
  return await execFileP("sh", [SCRIPT, ...args], { env });
}

test("install-memory-guard: 有 cron.service 时写入 drop-in 并含内存限制", async () => {
  const root = await makeTempDir("memguard-with-cron-");
  const unitsDir = join(root, "units");
  await mkdir(unitsDir, { recursive: true });
  const bin = await makeFakeSystemctl(root, { hasCron: true });
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    CHISABOT_SYSTEMD_UNIT_DIR: unitsDir,
  };
  await runGuard(env);
  const dropin = await readFile(
    join(unitsDir, "cron.service.d", "50-chisabot-memory-guard.conf"),
    "utf8",
  );
  assert.match(dropin, /MemoryHigh=/);
  assert.match(dropin, /MemoryMax=/);
  assert.match(dropin, /OOMScoreAdjust=/);
});

test("install-memory-guard: 没有 cron.service 时静默跳过、不写文件", async () => {
  const root = await makeTempDir("memguard-no-cron-");
  const unitsDir = join(root, "units");
  await mkdir(unitsDir, { recursive: true });
  const bin = await makeFakeSystemctl(root, { hasCron: false });
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    CHISABOT_SYSTEMD_UNIT_DIR: unitsDir,
  };
  const { stdout } = await runGuard(env);
  assert.match(stdout, /skipping|cron\.service not present/i);
  // 不应该写 drop-in
  await assert.rejects(
    readFile(join(unitsDir, "cron.service.d", "50-chisabot-memory-guard.conf"), "utf8"),
  );
});

test("install-memory-guard --remove 清掉 drop-in", async () => {
  const root = await makeTempDir("memguard-remove-");
  const unitsDir = join(root, "units");
  await mkdir(join(unitsDir, "cron.service.d"), { recursive: true });
  await writeFile(
    join(unitsDir, "cron.service.d", "50-chisabot-memory-guard.conf"),
    "# fake",
    "utf8",
  );
  const bin = await makeFakeSystemctl(root, { hasCron: true });
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    CHISABOT_SYSTEMD_UNIT_DIR: unitsDir,
  };
  await runGuard(env, ["--remove"]);
  await assert.rejects(
    readFile(join(unitsDir, "cron.service.d", "50-chisabot-memory-guard.conf"), "utf8"),
  );
});
