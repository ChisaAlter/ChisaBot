import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfiles, type Profiles } from "../src/profiles";

/**
 * 崩溃标签的故障隔离行为回归（R4-4.2，OpenBot #42037 同类）。
 *
 * 真实 Chromium 驱动：`chrome://crash` 让渲染进程真的崩溃，验证失败域留在这一页——
 *   1. 崩溃页不再是操作目标：下一次 `page()` 在同一个浏览器里换活页/开新页，其他标签原样存活；
 *   2. 崩溃页从标签列表消失、不占 MAX_TABS 名额；
 *   3. 整台浏览器（进程内其他 Bot 的会话、本 Bot 的其他标签）不因一个标签崩溃而重启。
 */

const chromiumCandidates = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  "/usr/local/bin/chromium",
  "/usr/bin/google-chrome",
].filter((candidate): candidate is string => Boolean(candidate));
const chromiumPath = chromiumCandidates.find((candidate) =>
  existsSync(candidate),
);

const tempDirs: string[] = [];
async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function crashPage(page: {
  goto(url: string): Promise<unknown>;
}): Promise<void> {
  // chrome://crash 让渲染进程立即崩溃；goto 本身会抛（target crashed），崩溃事件异步送达。
  await page.goto("chrome://crash").catch(() => undefined);
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

describe("tab crash isolation (real Chromium)", () => {
  test.skipIf(!chromiumPath)(
    "a crashed tab never becomes a whole-browser failure: page() retargets inside the same browser, other tabs survive",
    async () => {
      const prevExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = chromiumPath;
      let profiles: Profiles | undefined;
      try {
        const root = await makeTempDir("cb-crash-profiles-");
        const api = createProfiles(root, () => undefined);
        profiles = api;
        const botId = "crashbot";

        // 开两个标签：一个保持存活，一个送去崩溃。
        const first = await api.page(botId);
        const survivor = await api.openTab(botId);
        const victim = await api.openTab(botId);
        expect(first.isClosed()).toBe(false);

        await crashPage(victim);

        // 等崩溃事件送达并打上标记：标签列表里不再有这个页面。
        const victimId = await (async () => {
          const before = await api.tabs(botId);
          return before.tabs.find((tab) => tab.active)?.id;
        })();
        const crashed = await waitFor(async () => {
          const view = await api.tabs(botId);
          return (
            victimId !== undefined &&
            !view.tabs.some((tab) => tab.id === victimId)
          );
        });
        expect(crashed).toBe(true);

        // 崩溃页不再是操作目标：page() 在同一个浏览器里返回一张活页，而不是重启浏览器。
        const next = await api.page(botId);
        expect(next.isClosed()).toBe(false);
        expect(
          (await api.tabs(botId)).tabs.some((tab) => tab.id === victimId),
        ).toBe(false);

        // 其他标签原样存活——浏览器没有因为一个标签崩溃而推倒重来。
        expect(survivor.isClosed()).toBe(false);
        const view = await api.tabs(botId);
        expect(view.tabs.length).toBeGreaterThanOrEqual(1);
        expect(view.running).toBe(true);

        // 崩溃的标签不占 MAX_TABS 名额：还能继续开新标签。
        const extra = await api.openTab(botId);
        expect(extra.isClosed()).toBe(false);
      } finally {
        if (profiles) await profiles.closeAll().catch(() => undefined);
        if (prevExecutable === undefined) {
          delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
        } else {
          process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = prevExecutable;
        }
      }
    },
    { timeout: 90_000 },
  );

  test.skipIf(!chromiumPath)(
    "closeTab on a crashed tab returns instead of wedging the tab queue",
    async () => {
      const prevExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = chromiumPath;
      let profiles: Profiles | undefined;
      try {
        const root = await makeTempDir("cb-close-profiles-");
        const api = createProfiles(root, () => undefined);
        profiles = api;
        const botId = "closebot";
        await api.page(botId);
        const victim = await api.openTab(botId);
        const victimId = (await api.tabs(botId)).tabs.find(
          (tab) => tab.active,
        )?.id;
        expect(victimId).toBeDefined();

        await crashPage(victim);
        // 等崩溃标记落地，再关这个标签：close 必须返回（有界等待），而不是永远卡住。
        await waitFor(async () => {
          const view = await api.tabs(botId);
          return !view.tabs.some((tab) => tab.id === victimId);
        });

        const startedAt = Date.now();
        if (victimId === undefined) throw new Error("victim tab id missing");
        const remaining: unknown = await api
          .closeTab(botId, victimId)
          .catch((error: unknown) => error);
        const elapsed = Date.now() - startedAt;
        // 两种合法结局：标签已按崩溃清理（404），或关闭成功返回当前活页。
        // 唯一的非法结局是永久挂起——有界预算内必须返回。
        expect(elapsed).toBeLessThan(30_000);
        if (remaining instanceof Error) {
          expect(String(remaining.message)).toContain("已经关掉");
        } else if (
          remaining &&
          typeof remaining === "object" &&
          "isClosed" in remaining &&
          typeof remaining.isClosed === "function"
        ) {
          expect(remaining.isClosed()).toBe(false);
        } else {
          throw new Error("closeTab resolved with an unexpected shape");
        }

        // 浏览器仍然活着：还能开新标签、还能导航。
        const fresh = await api.openTab(botId);
        expect(fresh.isClosed()).toBe(false);
      } finally {
        if (profiles) await profiles.closeAll().catch(() => undefined);
        if (prevExecutable === undefined) {
          delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
        } else {
          process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = prevExecutable;
        }
      }
    },
    { timeout: 90_000 },
  );
});
