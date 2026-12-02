#!/usr/bin/env node
/**
 * 零下载实机无头浏览器 UI 自验收驱动。
 *
 * 直接复用本机已安装的 Edge / Chrome / Chromium 与根依赖 playwright-core，
 * 在桌面（1440x900）与移动（390x844）双视口下完成页面渲染、交互闭环、
 * 控制台零报错与全页截图检查；全链路执行阶段收敛超时、精确阶段归因、
 * SIGTERM/SIGINT 优雅关停，并在 finally 中严格校验回收自有临时目录。
 */
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import {
  browserCandidates,
  headlessChromiumArgs,
  resolveBrowserExecutable,
} from "./browser-executable.mjs";

export { resolveBrowserExecutable };

const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const TEMP_DIR_PREFIX = "chisabot-verify-ui-";

export const DEFAULT_VERIFY_UI_TIMEOUTS = Object.freeze({
  fixtureMs: 3_000,
  launchMs: 18_000,
  contextMs: 5_000,
  gotoMs: 10_000,
  networkIdleMs: 5_000,
  interactMs: 5_000,
  screenshotMs: 8_000,
  closePageMs: 2_000,
  closeContextMs: 2_000,
  closeBrowserMs: 5_000,
  closeServerMs: 2_000,
});

export class VerifyUiStageTimeoutError extends Error {
  constructor(stage, timeoutMs, elapsedMs, detail, causeMessage) {
    const label = detail ? `${stage} (${detail})` : stage;
    const suffix = causeMessage ? `: ${causeMessage}` : "";
    super(
      `verify-ui 阶段 ${label} 超时（上限 ${timeoutMs}ms，已耗时 ${elapsedMs}ms）${suffix}`,
    );
    this.name = "VerifyUiStageTimeoutError";
    this.stage = stage;
    this.detail = detail;
    this.timeoutMs = timeoutMs;
    this.elapsedMs = elapsedMs;
  }
}

export class VerifyUiSignalAbortError extends Error {
  constructor(signal, stage, detail, elapsedMs) {
    const label = detail ? `${stage} (${detail})` : stage;
    super(
      `verify-ui 收到信号 ${signal} 中止，停留在阶段 ${label}（已耗时 ${elapsedMs}ms）`,
    );
    this.name = "VerifyUiSignalAbortError";
    this.signal = signal;
    this.stage = stage;
    this.detail = detail;
    this.elapsedMs = elapsedMs;
    this.exitCode = signal === "SIGINT" ? 130 : 143;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function createOwnedTempDir(baseTmpDir = os.tmpdir()) {
  const baseRealTmpRoot = realpathSync(baseTmpDir);
  const tempDir = mkdtempSync(path.join(baseRealTmpRoot, TEMP_DIR_PREFIX));
  const realTempDir = realpathSync(tempDir);
  return { tempDir, realTempDir, baseRealTmpRoot };
}

/**
 * 仅允许删除本次创建、非符号链接/目录联接、且经 realpathSync 核验位于临时根目录下的目录。
 */
export function isOwnedTempDirPath(
  candidateDir,
  expectedRealDir,
  expectedBaseRealRoot,
) {
  if (!candidateDir || !expectedRealDir || !expectedBaseRealRoot) {
    return false;
  }
  if (!existsSync(candidateDir)) {
    return false;
  }

  let stat;
  try {
    stat = lstatSync(candidateDir);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return false;
  }

  let actualRealDir;
  try {
    actualRealDir = realpathSync(candidateDir);
  } catch {
    return false;
  }

  const normActual = normalizePathForCompare(actualRealDir);
  const normExpected = normalizePathForCompare(expectedRealDir);
  const normBase = normalizePathForCompare(expectedBaseRealRoot);
  const basePrefix = normBase.endsWith(path.sep)
    ? normBase
    : `${normBase}${path.sep}`;
  const baseName = path.basename(actualRealDir);

  return (
    normActual === normExpected &&
    normActual.startsWith(basePrefix) &&
    baseName.startsWith(TEMP_DIR_PREFIX)
  );
}

export async function cleanupOwnedTempDir(
  candidateDir,
  expectedRealDir,
  expectedBaseRealRoot,
) {
  if (!candidateDir) return true;
  if (!existsSync(candidateDir)) return true;
  if (
    !isOwnedTempDirPath(candidateDir, expectedRealDir, expectedBaseRealRoot)
  ) {
    return false;
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    if (!existsSync(candidateDir)) return true;
    if (
      !isOwnedTempDirPath(candidateDir, expectedRealDir, expectedBaseRealRoot)
    ) {
      return false;
    }
    try {
      rmSync(expectedRealDir, { recursive: true, force: true });
      if (!existsSync(candidateDir)) return true;
    } catch {
      // Windows 下浏览器刚退出时目录句柄偶有极短释放延迟，稍候重试一次。
    }
    await sleep(60);
  }
  return !existsSync(candidateDir);
}

function isTimeoutLikeError(error) {
  if (error instanceof VerifyUiStageTimeoutError) return true;
  if (!error || typeof error !== "object") return false;
  const name = typeof error.name === "string" ? error.name : "";
  const message = typeof error.message === "string" ? error.message : "";
  return name === "TimeoutError" || /\btimeout\b|\btimed out\b/i.test(message);
}

/**
 * 为异步操作施加收敛超时边界，并响应外部中止信号；
 * 若原操作在超时/中止后迟到完成，立即通过 onLateResolve 回收资源且不产生未处理拒绝。
 */
export async function withStageTimeout(
  operation,
  { stage, detail, timeoutMs, abortSignal, onLateResolve },
) {
  const startedAt = Date.now();
  if (abortSignal?.aborted) {
    const reason = abortSignal.reason;
    if (reason instanceof VerifyUiSignalAbortError) {
      throw reason;
    }
    throw new VerifyUiSignalAbortError(
      typeof reason === "string" ? reason : "SIGTERM",
      stage,
      detail,
      0,
    );
  }

  let settled = false;
  let timer;
  let onAbort;

  const workPromise = Promise.resolve().then(operation);

  return await new Promise((resolve, reject) => {
    const cleanupListeners = () => {
      clearTimeout(timer);
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener("abort", onAbort);
      }
    };

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(
        new VerifyUiStageTimeoutError(
          stage,
          timeoutMs,
          Date.now() - startedAt,
          detail,
        ),
      );
    }, timeoutMs);

    if (abortSignal) {
      onAbort = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        const reason = abortSignal.reason;
        const signalName =
          reason instanceof VerifyUiSignalAbortError
            ? reason.signal
            : typeof reason === "string"
              ? reason
              : "SIGTERM";
        reject(
          new VerifyUiSignalAbortError(
            signalName,
            stage,
            detail,
            Date.now() - startedAt,
          ),
        );
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    workPromise.then(
      (value) => {
        if (settled) {
          Promise.resolve()
            .then(() => onLateResolve?.(value))
            .catch(() => {});
          return;
        }
        settled = true;
        cleanupListeners();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (isTimeoutLikeError(error)) {
          const message =
            error instanceof Error ? error.message : String(error);
          reject(
            new VerifyUiStageTimeoutError(
              stage,
              timeoutMs,
              Date.now() - startedAt,
              detail,
              message,
            ),
          );
          return;
        }
        reject(error);
      },
    );
  });
}

async function runBoundedCloseStep({
  detail,
  timeoutMs,
  action,
  onTimeout,
  closeWarnings,
  recordStage,
  onStageChange,
  tempDir,
}) {
  const startedAt = Date.now();
  onStageChange?.({
    phase: "start",
    stage: "close",
    detail,
    timeoutMs,
    tempDir,
  });
  let settled = false;
  let timer;

  const outcome = await new Promise((resolve) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, timedOut: true });
    }, timeoutMs);

    Promise.resolve()
      .then(action)
      .then(
        () => {
          if (settled) return;
          settled = true;
          resolve({ ok: true, timedOut: false });
        },
        (error) => {
          if (settled) return;
          settled = true;
          resolve({ ok: false, timedOut: false, error });
        },
      );
  }).finally(() => {
    clearTimeout(timer);
  });

  const durationMs = Date.now() - startedAt;
  if (outcome.timedOut) {
    try {
      await onTimeout?.();
    } catch {
      // 兜底终止子进程失败时不阻塞后续清理与临时目录回收。
    }
    const message = `verify-ui 阶段 close (${detail}) 超时（上限 ${timeoutMs}ms，已耗时 ${durationMs}ms）`;
    closeWarnings.push(message);
    recordStage({
      stage: "close",
      detail,
      status: "timeout",
      durationMs,
      timeoutMs,
      error: message,
    });
    return { timedOut: true, durationMs, message };
  }

  recordStage({
    stage: "close",
    detail,
    status: "ok",
    durationMs,
    timeoutMs,
  });
  return { timedOut: false, durationMs };
}

const SELF_TEST_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ChisaBot UI 自验收测试夹具</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, sans-serif; display: flex; min-height: 100vh; }
    aside { width: 240px; padding: 16px; border-right: 1px solid #ddd; background: #f5f6f8; }
    main { flex: 1; padding: 20px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
    ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; }
    li { padding: 10px 12px; border-radius: 8px; background: #eef2ff; }
    form { display: flex; gap: 8px; margin-top: auto; }
    input { flex: 1; min-width: 0; padding: 10px 12px; border: 1px solid #bbb; border-radius: 8px; }
    button { padding: 10px 16px; border: 0; border-radius: 8px; background: #1f4b99; color: #fff; cursor: pointer; }
    @media (max-width: 640px) { aside { display: none; } }
  </style>
</head>
<body>
  <aside aria-label="会话列表">ChisaBot 会话</aside>
  <main>
    <h1>对话工作区</h1>
    <ul data-testid="message-list">
      <li>系统：就绪，等待自验收消息</li>
    </ul>
    <form id="composer">
      <input data-testid="prompt-input" placeholder="输入验收消息" />
      <button type="submit" data-testid="send-btn">发送</button>
    </form>
  </main>
  <script>
    const form = document.getElementById("composer");
    const input = document.querySelector('[data-testid="prompt-input"]');
    const list = document.querySelector('[data-testid="message-list"]');
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = input.value.trim();
      if (!value) return;
      const item = document.createElement("li");
      item.textContent = value;
      list.appendChild(item);
      input.value = "";
    });
  </script>
</body>
</html>`;

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(SELF_TEST_HTML);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(undefined);
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("无法绑定本地自验收测试端口");
  }
  return { server, url: `http://127.0.0.1:${address.port}/` };
}

function innerPlaywrightTimeout(outerMs, marginMs = 300) {
  return outerMs > marginMs * 3 ? outerMs - marginMs : outerMs;
}

function closeLateBrowser(lateBrowser) {
  if (!lateBrowser) return;
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    lateBrowser.process?.()?.kill?.("SIGKILL");
  }, 1_000);
  Promise.resolve()
    .then(() => lateBrowser.close?.())
    .catch(() => {
      lateBrowser.process?.()?.kill?.("SIGKILL");
    })
    .finally(() => {
      settled = true;
      clearTimeout(timer);
    });
}

function closeHttpServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve(undefined));
  });
}

export async function runVerifyUi({
  url,
  selfTest = false,
  outDir,
  executablePath = resolveBrowserExecutable(),
  timeouts: customTimeouts,
  chromiumApi = chromium,
  registerSignalHandlers = false,
  signalTarget = process,
  onStageChange,
  tempDirBase,
  afterTempDirCleanup,
} = {}) {
  if (!executablePath) {
    return {
      ok: false,
      exitCode: 2,
      reason: "browser_not_found",
      candidates: browserCandidates(),
    };
  }

  if (!selfTest && !url) {
    throw new Error("必须提供 --url <http-url> 或 --self-test");
  }

  const timeouts = {
    ...DEFAULT_VERIFY_UI_TIMEOUTS,
    ...(customTimeouts ?? {}),
  };

  const startedAt = Date.now();
  const ownedTemp = createOwnedTempDir(tempDirBase);
  const { tempDir, realTempDir, baseRealTmpRoot } = ownedTemp;
  const artifactDir = outDir ? path.resolve(outDir) : tempDir;

  let fixture;
  let browser;
  let context;
  let page;

  const consoleErrors = [];
  const pageErrors = [];
  const server5xx = [];
  const stages = [];
  const stageTimingsMs = {};
  const closeWarnings = [];

  let currentStage = "init";
  let currentDetail;
  let receivedSignal = null;
  let signalTriggeredStage = null;
  let signalTriggeredDetail;
  let networkIdleSkipped = Boolean(selfTest);
  let targetUrl = url;
  let desktopMetrics;
  let mobileMetrics;
  let desktopScreenshotBytes = 0;
  let mobileScreenshotBytes = 0;
  let selfTestRenderedText = "";
  let failure = null;
  let tempDirCleaned = false;

  const abortController = new AbortController();

  const recordStage = (entry) => {
    stages.push(entry);
    stageTimingsMs[entry.stage] =
      (stageTimingsMs[entry.stage] ?? 0) + entry.durationMs;
    onStageChange?.({
      phase: "end",
      ...entry,
      tempDir,
    });
  };

  const runStage = async (
    stage,
    timeoutMs,
    operation,
    { detail, onLateResolve } = {},
  ) => {
    currentStage = stage;
    currentDetail = detail;
    const stageStart = Date.now();
    onStageChange?.({
      phase: "start",
      stage,
      detail,
      timeoutMs,
      tempDir,
    });

    try {
      const value = await withStageTimeout(operation, {
        stage,
        detail,
        timeoutMs,
        abortSignal: abortController.signal,
        onLateResolve,
      });
      recordStage({
        stage,
        detail,
        status: "ok",
        durationMs: Date.now() - stageStart,
        timeoutMs,
      });
      return value;
    } catch (error) {
      const durationMs = Date.now() - stageStart;
      const status =
        error instanceof VerifyUiStageTimeoutError
          ? "timeout"
          : error instanceof VerifyUiSignalAbortError
            ? "aborted"
            : "error";
      const message = error instanceof Error ? error.message : String(error);
      recordStage({
        stage,
        detail,
        status,
        durationMs,
        timeoutMs,
        error: message,
      });
      throw error;
    }
  };

  const handleTerminationSignal = (signal) => {
    if (receivedSignal) return;
    receivedSignal = signal;
    signalTriggeredStage = currentStage;
    signalTriggeredDetail = currentDetail;
    abortController.abort(
      new VerifyUiSignalAbortError(
        signal,
        currentStage,
        currentDetail,
        Date.now() - startedAt,
      ),
    );
  };

  const onSigterm = () => handleTerminationSignal("SIGTERM");
  const onSigint = () => handleTerminationSignal("SIGINT");

  if (registerSignalHandlers && signalTarget?.on) {
    signalTarget.on("SIGTERM", onSigterm);
    signalTarget.on("SIGINT", onSigint);
  }

  try {
    if (selfTest) {
      fixture = await runStage("fixture", timeouts.fixtureMs, () =>
        startFixtureServer(),
      );
      targetUrl = fixture.url;
    }

    browser = await runStage(
      "launch",
      timeouts.launchMs,
      () =>
        chromiumApi.launch({
          executablePath,
          headless: true,
          args: headlessChromiumArgs(),
          timeout: innerPlaywrightTimeout(timeouts.launchMs, 500),
          // 当由 verify-ui 接管终止信号时关闭 Playwright 内置 SIGINT/SIGTERM 处理器，
          // 防止其并发关闭或异步直调 process.exit(130) 抢断 finally 清理与输出落盘；
          // Playwright 的 process.on("exit") 仍无条件生效以兜底清杀残留浏览器进程树。
          handleSIGINT: !registerSignalHandlers,
          handleSIGTERM: !registerSignalHandlers,
        }),
      {
        onLateResolve: (lateBrowser) => {
          closeLateBrowser(lateBrowser);
        },
      },
    );

    context = await runStage(
      "launch",
      timeouts.contextMs,
      () => browser.newContext({ viewport: DESKTOP_VIEWPORT }),
      {
        detail: "newContext",
        onLateResolve: (lateContext) => {
          lateContext?.close?.().catch(() => {});
        },
      },
    );

    page = await runStage(
      "launch",
      timeouts.contextMs,
      () => context.newPage(),
      {
        detail: "newPage",
        onLateResolve: (latePage) => {
          latePage?.close?.().catch(() => {});
        },
      },
    );

    page.on?.("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on?.("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    page.on?.("response", (res) => {
      if (res.status() >= 500) {
        server5xx.push(`${res.status()} ${res.url()}`);
      }
    });

    await runStage("goto", timeouts.gotoMs, () =>
      page.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: innerPlaywrightTimeout(timeouts.gotoMs, 300),
      }),
    );

    if (selfTest) {
      networkIdleSkipped = true;
    } else {
      networkIdleSkipped = false;
      const idleStart = Date.now();
      currentStage = "networkidle";
      currentDetail = undefined;
      onStageChange?.({
        phase: "start",
        stage: "networkidle",
        timeoutMs: timeouts.networkIdleMs,
        tempDir,
      });
      try {
        await withStageTimeout(
          () =>
            page.waitForLoadState("networkidle", {
              timeout: timeouts.networkIdleMs,
            }),
          {
            stage: "networkidle",
            timeoutMs: timeouts.networkIdleMs,
            abortSignal: abortController.signal,
          },
        );
        recordStage({
          stage: "networkidle",
          status: "ok",
          durationMs: Date.now() - idleStart,
          timeoutMs: timeouts.networkIdleMs,
        });
      } catch (error) {
        if (error instanceof VerifyUiSignalAbortError) {
          recordStage({
            stage: "networkidle",
            status: "aborted",
            durationMs: Date.now() - idleStart,
            timeoutMs: timeouts.networkIdleMs,
            error: error.message,
          });
          throw error;
        }
        // 长连接/轮询页面可能永不触发 networkidle，收敛超时后继续后续检查。
        recordStage({
          stage: "networkidle",
          status: "timeout",
          durationMs: Date.now() - idleStart,
          timeoutMs: timeouts.networkIdleMs,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (selfTest) {
      selfTestRenderedText = await runStage(
        "interact",
        timeouts.interactMs,
        async () => {
          const sampleText = "自验收实机回路正常";
          await page.fill('[data-testid="prompt-input"]', sampleText, {
            timeout: timeouts.interactMs,
          });
          await page.click('[data-testid="send-btn"]', {
            timeout: timeouts.interactMs,
          });
          await page.waitForFunction(
            (expected) =>
              document
                .querySelector('[data-testid="message-list"]')
                ?.textContent?.includes(expected) ?? false,
            sampleText,
            { timeout: timeouts.interactMs },
          );
          return (
            (await page
              .locator('[data-testid="message-list"] li')
              .last()
              .textContent({ timeout: timeouts.interactMs })) ?? ""
          );
        },
      );
    }

    const desktopPng = path.join(artifactDir, "desktop.png");
    const desktopCapture = await runStage(
      "screenshot",
      timeouts.screenshotMs,
      async () => {
        const metrics = await page.evaluate(() => ({
          title: document.title,
          interactiveCount: document.querySelectorAll(
            'button, a, input, textarea, [role="button"]',
          ).length,
          horizontalOverflow:
            document.documentElement.scrollWidth > window.innerWidth + 2,
        }));
        await page.screenshot({
          path: desktopPng,
          fullPage: true,
          timeout: innerPlaywrightTimeout(timeouts.screenshotMs, 300),
        });
        return {
          metrics,
          bytes: readFileSync(desktopPng).length,
        };
      },
      { detail: "desktop" },
    );
    desktopMetrics = desktopCapture.metrics;
    desktopScreenshotBytes = desktopCapture.bytes;

    const mobilePng = path.join(artifactDir, "mobile.png");
    const mobileCapture = await runStage(
      "screenshot",
      timeouts.screenshotMs,
      async () => {
        await page.setViewportSize(MOBILE_VIEWPORT);
        await page.waitForTimeout(100);
        const metrics = await page.evaluate(() => ({
          horizontalOverflow:
            document.documentElement.scrollWidth > window.innerWidth + 2,
        }));
        await page.screenshot({
          path: mobilePng,
          fullPage: true,
          timeout: innerPlaywrightTimeout(timeouts.screenshotMs, 300),
        });
        return {
          metrics,
          bytes: readFileSync(mobilePng).length,
        };
      },
      { detail: "mobile" },
    );
    mobileMetrics = mobileCapture.metrics;
    mobileScreenshotBytes = mobileCapture.bytes;
  } catch (error) {
    if (error instanceof VerifyUiSignalAbortError) {
      failure = {
        reason: "signal",
        signal: error.signal,
        failedStage: error.stage,
        failedDetail: error.detail,
        error: error.message,
        exitCode: error.exitCode,
      };
    } else if (error instanceof VerifyUiStageTimeoutError) {
      failure = {
        reason: "stage_timeout",
        failedStage: error.stage,
        failedDetail: error.detail,
        error: error.message,
        exitCode: 1,
      };
    } else {
      const message = error instanceof Error ? error.message : String(error);
      failure = {
        reason: "error",
        failedStage: currentStage,
        failedDetail: currentDetail,
        error: `verify-ui 阶段 ${currentDetail ? `${currentStage} (${currentDetail})` : currentStage} 失败: ${message}`,
        exitCode: 1,
      };
    }
  } finally {
    const closeSteps = [];
    const closePageBudget = receivedSignal
      ? Math.min(timeouts.closePageMs, 1_000)
      : timeouts.closePageMs;
    const closeContextBudget = receivedSignal
      ? Math.min(timeouts.closeContextMs, 1_000)
      : timeouts.closeContextMs;
    const closeBrowserBudget = receivedSignal
      ? Math.min(timeouts.closeBrowserMs, 2_500)
      : timeouts.closeBrowserMs;
    const closeServerBudget = receivedSignal
      ? Math.min(timeouts.closeServerMs, 500)
      : timeouts.closeServerMs;

    currentStage = "close";
    currentDetail = undefined;

    if (page) {
      closeSteps.push(
        await runBoundedCloseStep({
          detail: "page",
          timeoutMs: closePageBudget,
          action: () => page.close(),
          closeWarnings,
          recordStage,
          onStageChange,
          tempDir,
        }),
      );
    }
    if (context) {
      closeSteps.push(
        await runBoundedCloseStep({
          detail: "context",
          timeoutMs: closeContextBudget,
          action: () => context.close(),
          closeWarnings,
          recordStage,
          onStageChange,
          tempDir,
        }),
      );
    }
    if (browser) {
      closeSteps.push(
        await runBoundedCloseStep({
          detail: "browser",
          timeoutMs: closeBrowserBudget,
          action: () => browser.close(),
          onTimeout: () => {
            browser.process?.()?.kill?.("SIGKILL");
          },
          closeWarnings,
          recordStage,
          onStageChange,
          tempDir,
        }),
      );
    }
    if (fixture?.server) {
      closeSteps.push(
        await runBoundedCloseStep({
          detail: "server",
          timeoutMs: closeServerBudget,
          action: () => closeHttpServer(fixture.server),
          closeWarnings,
          recordStage,
          onStageChange,
          tempDir,
        }),
      );
    }

    const cleanupStart = Date.now();
    tempDirCleaned = await cleanupOwnedTempDir(
      tempDir,
      realTempDir,
      baseRealTmpRoot,
    );
    recordStage({
      stage: "close",
      detail: "tempDir",
      status: tempDirCleaned ? "ok" : "error",
      durationMs: Date.now() - cleanupStart,
      error: tempDirCleaned
        ? undefined
        : `临时目录未能通过所有权校验或彻底删除: ${tempDir}`,
    });
    afterTempDirCleanup?.({ tempDir, tempDirCleaned });

    if (registerSignalHandlers && signalTarget?.off) {
      signalTarget.off("SIGTERM", onSigterm);
      signalTarget.off("SIGINT", onSigint);
    }

    if (!failure && receivedSignal) {
      const stageAtSignal = signalTriggeredStage ?? currentStage;
      const detailAtSignal = signalTriggeredDetail ?? currentDetail;
      const err = new VerifyUiSignalAbortError(
        receivedSignal,
        stageAtSignal,
        detailAtSignal,
        Date.now() - startedAt,
      );
      failure = {
        reason: "signal",
        signal: receivedSignal,
        failedStage: stageAtSignal,
        failedDetail: detailAtSignal,
        error: err.message,
        exitCode: err.exitCode,
      };
    }

    if (!failure && closeWarnings.length > 0) {
      const firstCloseTimeout = closeSteps.find((step) => step.timedOut);
      failure = {
        reason: "stage_timeout",
        failedStage: "close",
        failedDetail: stages.find(
          (entry) => entry.stage === "close" && entry.status === "timeout",
        )?.detail,
        error: firstCloseTimeout?.message ?? closeWarnings[0],
        exitCode: 1,
      };
    }
  }

  const totalDurationMs = Date.now() - startedAt;

  if (failure) {
    const failedReport = {
      ok: false,
      mode: selfTest ? "self-test" : "url",
      url: targetUrl,
      browserExecutable: executablePath,
      reason: failure.reason,
      signal: failure.signal,
      failedStage: failure.failedStage,
      failedDetail: failure.failedDetail,
      lastStage: currentStage,
      error: failure.error,
      networkIdleSkipped,
      stages,
      stageTimingsMs,
      totalDurationMs,
      closeWarnings,
      consoleErrors,
      pageErrors,
      server5xx,
      tempDir,
      tempDirCleaned,
      exitCode: failure.exitCode,
    };

    if (outDir && existsSync(artifactDir)) {
      writeFileSync(
        path.join(artifactDir, "report.json"),
        `${JSON.stringify(failedReport, null, 2)}\n`,
        "utf8",
      );
    }

    return failedReport;
  }

  const ok =
    tempDirCleaned &&
    consoleErrors.length === 0 &&
    pageErrors.length === 0 &&
    server5xx.length === 0 &&
    desktopScreenshotBytes > 1000 &&
    mobileScreenshotBytes > 1000 &&
    Boolean(desktopMetrics) &&
    Boolean(mobileMetrics) &&
    !desktopMetrics.horizontalOverflow &&
    !mobileMetrics.horizontalOverflow &&
    (!selfTest || selfTestRenderedText.includes("自验收实机回路正常"));

  const report = {
    ok,
    mode: selfTest ? "self-test" : "url",
    url: targetUrl,
    browserExecutable: executablePath,
    title: desktopMetrics?.title ?? "",
    interactiveCount: desktopMetrics?.interactiveCount ?? 0,
    desktopOverflow: desktopMetrics?.horizontalOverflow ?? true,
    mobileOverflow: mobileMetrics?.horizontalOverflow ?? true,
    desktopScreenshotBytes,
    mobileScreenshotBytes,
    selfTestRenderedText: selfTest ? selfTestRenderedText : undefined,
    networkIdleSkipped,
    lastStage: currentStage,
    stages,
    stageTimingsMs,
    totalDurationMs,
    closeWarnings,
    consoleErrors,
    pageErrors,
    server5xx,
    tempDir,
    tempDirCleaned,
    error: tempDirCleaned
      ? undefined
      : `临时目录未能通过所有权校验或彻底删除: ${tempDir}`,
    exitCode: ok ? 0 : 1,
  };

  if (outDir) {
    writeFileSync(
      path.join(artifactDir, "report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
  }

  return report;
}

async function writeStreamAndDrain(stream, text) {
  await new Promise((resolve) => {
    stream.write(text, () => resolve(undefined));
  });
}

async function main() {
  const cleanArgs = process.argv
    .slice(2)
    .filter((arg, index) => !(index === 0 && arg === "--"));

  const { values } = parseArgs({
    args: cleanArgs,
    options: {
      url: { type: "string" },
      "out-dir": { type: "string" },
      "self-test": { type: "boolean", default: false },
      "trace-stages": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help || (!values.url && !values["self-test"])) {
    await writeStreamAndDrain(
      process.stdout,
      "用法: node scripts/verify-ui.mjs (--self-test | --url <http-url> [--out-dir <dir>]) [--trace-stages]\n",
    );
    process.exit(values.help ? 0 : 1);
  }

  const report = await runVerifyUi({
    url: values.url,
    selfTest: values["self-test"],
    outDir: values["out-dir"],
    registerSignalHandlers: true,
    onStageChange: values["trace-stages"]
      ? (event) => {
          const label = event.detail
            ? `${event.stage}:${event.detail}`
            : event.stage;
          const extra =
            event.phase === "end"
              ? ` status=${event.status} durationMs=${event.durationMs}`
              : ` timeoutMs=${event.timeoutMs ?? ""}`;
          process.stderr.write(`[verify-ui] ${event.phase} ${label}${extra}\n`);
        }
      : undefined,
  });

  const finalized = {
    ...report,
    tempDirCleaned: report.tempDir ? !existsSync(report.tempDir) : true,
  };

  await writeStreamAndDrain(
    process.stdout,
    `${JSON.stringify(finalized, null, 2)}\n`,
  );
  if (!finalized.ok && finalized.error) {
    await writeStreamAndDrain(process.stderr, `${finalized.error}\n`);
  }
  process.exit(finalized.exitCode);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url &&
  path.basename(fileURLToPath(import.meta.url)) === "verify-ui.mjs";

if (isEntrypoint) {
  await main();
}
