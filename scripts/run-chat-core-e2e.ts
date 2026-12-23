import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Playwright Chromium 驱动依赖 Node 标准多路 stdio 管道与 Upgrade Socket（规避 Bun#9882 与 Windows 管道限制），
// 当经 `bun scripts/run-chat-core-e2e.ts` 调用时透明交由本机 Node 原生执行同一 TS 入口。
if ("Bun" in globalThis) {
  const selfPath = fileURLToPath(import.meta.url);
  const res = spawnSync(
    "node",
    ["--no-warnings", selfPath, ...process.argv.slice(2)],
    { stdio: "inherit", env: process.env },
  );
  process.exit(res.status ?? 1);
}

const { runChatCoreE2eSuite } = await import(
  "../app/tests/e2e/chat-core.e2e.ts"
);

const screenshotDir =
  process.env.CHAT_CORE_E2E_SCREENSHOT_DIR?.trim() || undefined;
const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || undefined;

const started = Date.now();

try {
  const metrics = await runChatCoreE2eSuite({
    ...(screenshotDir ? { screenshotDir } : {}),
    ...(executablePath ? { executablePath } : {}),
  });
  console.log(
    JSON.stringify(
      {
        status: "PASS",
        elapsedMs: Date.now() - started,
        ...metrics,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
