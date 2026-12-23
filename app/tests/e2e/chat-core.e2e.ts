import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, type Page } from "playwright-core";
import { resolveChromiumExecutable } from "./render-budget.e2e.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

export type ChatCoreE2eOptions = {
  distDir?: string;
  executablePath?: string;
  screenshotDir?: string;
};

export type ChatCoreE2eMetrics = {
  serverBootMs: number;
  sendMs: number;
  stopMs: number;
  queueMs: number;
  approvalMs: number;
  confirmMs: number;
  screenshots: string[];
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Server did not become ready at ${url}: ${lastError}`);
}

function killServer(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // Best effort teardown.
  }
}

async function sendMessage(page: Page, text: string): Promise<void> {
  const input = page.locator('[aria-label="消息"]').first();
  await input.waitFor({ state: "visible", timeout: 30_000 });
  await input.click();
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}

async function waitForIdle(page: Page, threadId: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const state = await page.evaluate(async (id) => {
      const response = await fetch(
        `/api/conversations/threads/${encodeURIComponent(id)}/inbox`,
      );
      if (!response.ok) return null;
      return (await response.json()) as { running?: boolean };
    }, threadId);
    if (state && state.running === false) return;
    await page.waitForTimeout(250);
  }
  throw new Error("Conversation did not return to idle");
}

export async function runChatCoreE2eSuite(
  options: ChatCoreE2eOptions = {},
): Promise<ChatCoreE2eMetrics> {
  const distDir = options.distDir ?? path.join(REPO_ROOT, "app", "dist");
  if (!existsSync(path.join(distDir, "index.html"))) {
    throw new Error(
      `Missing built app at ${path.join(distDir, "index.html")}. Run "bun run --filter app build" first.`,
    );
  }
  const executablePath = resolveChromiumExecutable(options.executablePath, true);
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "chisabot-chat-core-e2e-"));
  const dbDir = path.join(tempRoot, "pg").replace(/\\/g, "/");
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const screenshots: string[] = [];
  if (options.screenshotDir) {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(options.screenshotDir, { recursive: true });
  }

  const serverLogs: string[] = [];
  const server = spawn(
    process.platform === "win32" ? "bun.cmd" : "bun",
    ["server/src/index.ts"],
    {
    cwd: REPO_ROOT,
    shell: process.platform === "win32",
    env: {
      ...process.env,
      DATABASE_URL: `pglite:///${dbDir}`,
      CHISABOT_RUNTIME_MODE: "local",
      CHISABOT_SINGLE_USER: "true",
      CHISABOT_BIND_HOST: "127.0.0.1",
      CHISABOT_HERMETIC_REPLAY: "1",
      CHISABOT_AGENT_KERNEL: "builtin",
      PORT: String(port),
      SERVER_PORT: String(port),
      TENANT_PACKAGE_DIR: "examples/zh-CN",
      KEY_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      SL_ENABLED: "false",
      DO_NOT_TRACK: "1",
      NODE_ENV: "test",
      APP_DIST_DIR: distDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    },
  );
  server.stdout?.on("data", (chunk) => serverLogs.push(String(chunk)));
  server.stderr?.on("data", (chunk) => serverLogs.push(String(chunk)));

  let browser: Browser | null = null;
  try {
    const bootStarted = Date.now();
    await waitForHttp(`${baseUrl}/api/version`, 120_000);
    const serverBootMs = Date.now() - bootStarted;

    const agentsResponse = await fetch(`${baseUrl}/api/agents`);
    const agentsBody = (await agentsResponse.json()) as {
      agents?: Array<{ id: string }>;
    };
    const agentId = agentsBody.agents?.[0]?.id;
    if (!agentId) throw new Error("No seeded agent available for E2E");
    await fetch(`${baseUrl}/api/settings/preferences`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ busySendMode: "queue" }),
    });
    await fetch(`${baseUrl}/api/me/onboarding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ completed: true }),
    });
    const createChannel = async (): Promise<{ id: string; threadId: string }> => {
      const response = await fetch(`${baseUrl}/api/channels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentIds: [agentId] }),
      });
      if (!response.ok) {
        throw new Error(`Channel creation failed: HTTP ${response.status}`);
      }
      const body = (await response.json()) as {
        channel?: { id: string; threadId: string };
      };
      if (!body.channel) throw new Error("Channel creation returned no channel");
      return body.channel;
    };

    browser = await chromium.launch({
      executablePath,
      headless: true,
      timeout: 30_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu-sandbox"],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    await context.addInitScript(() => {
      try {
        window.localStorage.setItem("chisabot.busy-send-mode", "queue");
      } catch {
        // Storage may be unavailable in a fresh context.
      }
      window.addEventListener("securitypolicyviolation", (event) => {
        try {
          const key = "__chisabot_csp_violations";
          const list = JSON.parse(
            window.sessionStorage.getItem(key) ?? "[]",
          ) as string[];
          list.push(
            `${event.effectiveDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber}:${event.columnNumber}`,
          );
          window.sessionStorage.setItem(key, JSON.stringify(list));
        } catch {
          // Storage may be unavailable in a fresh context.
        }
      });
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    const shot = async (name: string) => {
      if (!options.screenshotDir) return;
      const file = path.join(options.screenshotDir, name);
      await page.screenshot({ path: file });
      screenshots.push(file);
    };

    const openChannel = async (): Promise<{ id: string; threadId: string }> => {
      const channel = await createChannel();
      await page.goto(`${baseUrl}/channel/${channel.id}`, {
        waitUntil: "domcontentloaded",
      });
      try {
        await page.locator('[aria-label="消息"]').first().waitFor({
          state: "visible",
          timeout: 30_000,
        });
      } catch (error) {
        const diag = await page.evaluate(() => ({
          url: location.href,
          title: document.title,
          text: document.body?.textContent?.slice(0, 1200) ?? "",
        }));
        throw new Error(
          `Composer not visible: ${JSON.stringify(diag)} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      return channel;
    };
    const channel = await openChannel();

    // 1. Send a message and receive the deterministic streamed reply.
    const sendStarted = Date.now();
    await sendMessage(page, "[REPLAY:FAST_OK] 你好，验证核心聊天发送");
    await page
      .getByText("离线确定性快速回放成功", { exact: false })
      .first()
      .waitFor({ timeout: 30_000 });
    await waitForIdle(page, channel.threadId);
    const sendMs = Date.now() - sendStarted;
    await shot("01-send.png");

    // 2. Stop a slow streaming turn.
    const stopStarted = Date.now();
    const stopChannel = await openChannel();
    await sendMessage(page, "[REPLAY:SLOW_STOP] 长任务，验证停止");
    await page
      .getByText("慢速流式回放已启动", { exact: false })
      .first()
      .waitFor({ timeout: 30_000 });
    const stopButton = page.locator('[data-testid="composer-stop"]').first();
    await stopButton.waitFor({ state: "visible", timeout: 30_000 });
    await stopButton.click();
    await page
      .locator('[data-testid="composer-stop"]')
      .first()
      .waitFor({ state: "hidden", timeout: 30_000 });
    await waitForIdle(page, stopChannel.threadId);
    const stopMs = Date.now() - stopStarted;
    await shot("02-stop.png");

    // 3. Queue a message while busy, stop, reload, and clear the held queue.
    const queueStarted = Date.now();
    const queueChannel = await openChannel();
    await sendMessage(page, "[REPLAY:SLOW_STOP] 长任务，验证排队");
    await page
      .getByText("慢速流式回放已启动", { exact: false })
      .first()
      .waitFor({ timeout: 30_000 });
    await page
      .locator('[data-testid="composer-stop"]')
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
    await sendMessage(page, "队列消息：请稍后回答");
    await page
      .locator('[data-testid="queue-dock"]')
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
    const inboxBeforeStop = await page.evaluate(async (id) => {
      const response = await fetch(
        `/api/conversations/threads/${encodeURIComponent(id)}/inbox`,
      );
      return (await response.json()) as { items?: Array<{ status: string }> };
    }, queueChannel.threadId);
    if (!inboxBeforeStop.items || inboxBeforeStop.items.length === 0) {
      throw new Error("Queued message did not reach the server inbox");
    }
    await page.locator('[data-testid="composer-stop"]').first().click();
    await waitForIdle(page, queueChannel.threadId);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('[aria-label="消息"]').first().waitFor({
      state: "visible",
      timeout: 45_000,
    });
    await page
      .locator('[data-testid="queue-dock"]')
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
    const clearButton = page.locator('[data-testid="queue-dock-clear-held"]').first();
    if (await clearButton.isVisible().catch(() => false)) {
      await clearButton.click();
      await page
        .locator('[data-testid="queue-dock"]')
        .first()
        .waitFor({ state: "hidden", timeout: 30_000 });
    }
    const queueMs = Date.now() - queueStarted;
    await shot("03-queue.png");

    // 4. Approval card from a real tool call.
    const approvalStarted = Date.now();
    const approvalChannel = await openChannel();
    await sendMessage(page, "[REPLAY:APPROVAL_BOT] 请创建一个助手");
    const approvalCard = page
      .locator('[data-testid="upstream-approval-card"]')
      .first();
    await approvalCard.waitFor({ state: "visible", timeout: 45_000 });
    await approvalCard
      .locator('[data-testid="confirm-deny"]')
      .first()
      .click();
    await waitForIdle(page, approvalChannel.threadId);
    const approvalMs = Date.now() - approvalStarted;
    await shot("04-approval.png");

    // 5. Confirmation card (purchase) from a real tool call.
    const confirmStarted = Date.now();
    const confirmChannel = await openChannel();
    await sendMessage(page, "[REPLAY:CONFIRM_PURCHASE] 验证确认卡片");
    const confirmCard = page.locator('[data-testid="confirm-card"]').first();
    await confirmCard.waitFor({ state: "visible", timeout: 45_000 });
    await confirmCard.locator('[data-testid="confirm-deny"]').first().click();
    await waitForIdle(page, confirmChannel.threadId);
    const confirmMs = Date.now() - confirmStarted;
    await shot("05-confirm.png");

    const cspViolations = await page.evaluate(() => {
      try {
        return JSON.parse(
          window.sessionStorage.getItem("__chisabot_csp_violations") ?? "[]",
        ) as string[];
      } catch {
        return [];
      }
    });
    if (cspViolations.length > 0) {
      throw new Error(
        `CSP violations during E2E: ${cspViolations.join(" | ")}`,
      );
    }

    if (pageErrors.length > 0) {
      throw new Error(`Page errors during E2E: ${pageErrors.join(" | ")}`);
    }

    return {
      serverBootMs,
      sendMs,
      stopMs,
      queueMs,
      approvalMs,
      confirmMs,
      screenshots,
    };
  } catch (error) {
    const tail = serverLogs.join("").slice(-4000);
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n--- server log tail ---\n${tail}`,
    );
  } finally {
    await browser?.close().catch(() => {});
    killServer(server);
    await new Promise((resolve) => setTimeout(resolve, 500));
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
