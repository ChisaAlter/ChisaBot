import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  cleanupOwnedTempDir,
  createOwnedTempDir,
  isOwnedTempDirPath,
  resolveBrowserExecutable,
  runVerifyUi,
} from "../../scripts/verify-ui.mjs";

interface VerifyUiStageEntry {
  stage: string;
  detail?: string;
  status: string;
  durationMs: number;
  timeoutMs?: number;
  error?: string;
}

interface VerifyUiReport {
  ok: boolean;
  reason?: string;
  signal?: string;
  mode?: string;
  browserExecutable?: string;
  failedStage?: string;
  failedDetail?: string;
  lastStage?: string;
  error?: string;
  networkIdleSkipped?: boolean;
  stages?: VerifyUiStageEntry[];
  stageTimingsMs?: Record<string, number>;
  totalDurationMs?: number;
  closeWarnings?: string[];
  desktopScreenshotBytes?: number;
  mobileScreenshotBytes?: number;
  selfTestRenderedText?: string;
  consoleErrors?: string[];
  pageErrors?: string[];
  server5xx?: string[];
  tempDir?: string;
  tempDirCleaned?: boolean;
  desktopOverflow?: boolean;
  mobileOverflow?: boolean;
  exitCode?: number;
}

interface ControlledProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  report: VerifyUiReport | null;
  timedOut: boolean;
  sentSigterm: boolean;
  sentSigkill: boolean;
  elapsedMs: number;
  reachedStage: string | null;
}

const repoRoot = path.resolve(import.meta.dir, "../..");
const verifyUiModuleUrl = pathToFileURL(
  path.join(repoRoot, "scripts", "verify-ui.mjs"),
).href;

function parseReportFromStdout(stdout: string): VerifyUiReport | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as VerifyUiReport;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as VerifyUiReport;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractLastTracedStage(stderr: string): string | null {
  const matches = [
    ...stderr.matchAll(/\[verify-ui\]\s+(?:start|end)\s+([^\s]+)/g),
  ];
  const last = matches.at(-1);
  return last?.[1] ?? null;
}

async function readStreamWithObserver(
  stream: ReadableStream<Uint8Array>,
  onUpdate?: (accumulated: string) => void,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      output += decoder.decode(value, { stream: true });
      onUpdate?.(output);
    }
    output += decoder.decode();
    onUpdate?.(output);
    return output;
  } finally {
    reader.releaseLock();
  }
}

/**
 * 受控子进程超时驱动：在外部 Bun 测试超时前主动发送 SIGTERM 触发优雅关停，
 * 宽限到期后以 SIGKILL 兜底，并完整回收 stdout/stderr 与阶段诊断信息。
 */
async function runControlledVerifyUiProcess(
  cmd: string[],
  {
    cwd = repoRoot,
    softTimeoutMs = 23_000,
    killGraceMs = 5_500,
    stdinText,
    startTimeoutAfterStderrMatch,
    maxWaitBeforeTriggerMs = 10_000,
  }: {
    cwd?: string;
    softTimeoutMs?: number;
    killGraceMs?: number;
    stdinText?: string;
    startTimeoutAfterStderrMatch?: RegExp;
    maxWaitBeforeTriggerMs?: number;
  } = {},
): Promise<ControlledProcessResult> {
  const startedAt = Date.now();
  const proc = Bun.spawn(cmd, {
    cwd,
    stdin: stdinText === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  if (stdinText !== undefined && proc.stdin) {
    proc.stdin.write(stdinText);
    proc.stdin.end();
  }

  let timedOut = false;
  let sentSigterm = false;
  let sentSigkill = false;
  let softArmed = false;
  let softTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let fallbackArmTimer: ReturnType<typeof setTimeout> | undefined;

  const armSoftTimeout = () => {
    if (softArmed) return;
    softArmed = true;
    if (fallbackArmTimer) {
      clearTimeout(fallbackArmTimer);
      fallbackArmTimer = undefined;
    }
    softTimer = setTimeout(() => {
      timedOut = true;
      sentSigterm = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        // 子进程可能在定时器回调临界点刚退出，忽略重复信号错误。
      }
      killTimer = setTimeout(() => {
        sentSigkill = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // 进程已退出时无需额外处理。
        }
      }, killGraceMs);
    }, softTimeoutMs);
  };

  if (startTimeoutAfterStderrMatch) {
    fallbackArmTimer = setTimeout(() => {
      armSoftTimeout();
    }, maxWaitBeforeTriggerMs);
  } else {
    armSoftTimeout();
  }

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      readStreamWithObserver(proc.stderr, (acc) => {
        if (
          startTimeoutAfterStderrMatch &&
          !softArmed &&
          startTimeoutAfterStderrMatch.test(acc)
        ) {
          armSoftTimeout();
        }
      }),
      proc.exited,
    ]);

    const report = parseReportFromStdout(stdout);
    const reachedStage =
      report?.failedStage ??
      report?.lastStage ??
      extractLastTracedStage(stderr);

    return {
      exitCode,
      stdout,
      stderr,
      report,
      timedOut,
      sentSigterm,
      sentSigkill,
      elapsedMs: Date.now() - startedAt,
      reachedStage,
    };
  } finally {
    if (fallbackArmTimer) clearTimeout(fallbackArmTimer);
    if (softTimer) clearTimeout(softTimer);
    if (killTimer) clearTimeout(killTimer);
  }
}

function formatProcessDiagnostic(result: ControlledProcessResult): string {
  const parts = [
    `elapsedMs=${result.elapsedMs}`,
    `exitCode=${result.exitCode}`,
    `timedOut=${result.timedOut}`,
    `sentSigterm=${result.sentSigterm}`,
    `sentSigkill=${result.sentSigkill}`,
    `reachedStage=${result.reachedStage ?? "unknown"}`,
    `failedStage=${result.report?.failedStage ?? "none"}`,
    `stageTimingsMs=${JSON.stringify(result.report?.stageTimingsMs ?? {})}`,
    `tempDir=${result.report?.tempDir ?? "none"}`,
    `tempDirCleaned=${String(result.report?.tempDirCleaned ?? "unknown")}`,
    `stderr=${result.stderr.trim() || "<empty>"}`,
    `stdout=${result.stdout.trim() || "<empty>"}`,
  ];
  return parts.join(" | ");
}

function createFakeChromium(
  overrides: {
    hangOn?:
      | "launch"
      | "goto"
      | "networkidle"
      | "screenshot-desktop"
      | "screenshot-mobile"
      | "close-all";
    lateLaunchDelayMs?: number;
    onEnterStage?: (stage: string) => void;
    events?: string[];
  } = {},
) {
  const events = overrides.events ?? [];
  const waitForLoadStateCalls: string[] = [];
  let screenshotCount = 0;
  let browserKilled = false;
  let lateBrowserClosed = false;

  const never = () => new Promise<never>(() => {});

  const makeFakeBrowser = (isLate = false) => {
    const fakePage = {
      on: () => {},
      goto: async () => {
        events.push("page.goto");
        overrides.onEnterStage?.("goto");
        if (overrides.hangOn === "goto") return never();
      },
      waitForLoadState: async (state: string) => {
        waitForLoadStateCalls.push(state);
        events.push(`page.waitForLoadState:${state}`);
        overrides.onEnterStage?.("networkidle");
        if (overrides.hangOn === "networkidle") return never();
      },
      fill: async () => {
        events.push("page.fill");
      },
      click: async () => {
        events.push("page.click");
      },
      waitForFunction: async () => {
        events.push("page.waitForFunction");
      },
      locator: () => ({
        last: () => ({
          textContent: async () => "自验收实机回路正常",
        }),
      }),
      evaluate: async () => ({
        title: "受控假页面",
        interactiveCount: 2,
        horizontalOverflow: false,
      }),
      setViewportSize: async () => {
        events.push("page.setViewportSize");
      },
      waitForTimeout: async () => {},
      screenshot: async ({ path: outPath }: { path: string }) => {
        screenshotCount += 1;
        const label = screenshotCount === 1 ? "desktop" : "mobile";
        events.push(`page.screenshot:${label}`);
        overrides.onEnterStage?.(`screenshot:${label}`);
        if (
          (overrides.hangOn === "screenshot-desktop" && label === "desktop") ||
          (overrides.hangOn === "screenshot-mobile" && label === "mobile")
        ) {
          return never();
        }
        writeFileSync(outPath, Buffer.alloc(1500, 0x42));
      },
      close: async () => {
        events.push("page.close");
        if (overrides.hangOn === "close-all") return never();
      },
    };

    const fakeContext = {
      newPage: async () => fakePage,
      close: async () => {
        events.push("context.close");
        if (overrides.hangOn === "close-all") return never();
      },
    };

    return {
      newContext: async () => fakeContext,
      close: async () => {
        if (isLate) {
          lateBrowserClosed = true;
          events.push("lateBrowser.close");
          return;
        }
        events.push("browser.close");
        if (overrides.hangOn === "close-all") return never();
      },
      process: () => ({
        kill: (sig: string) => {
          browserKilled = true;
          events.push(`browser.process.kill:${sig}`);
        },
      }),
    };
  };

  const launchOptionsList: Array<Record<string, unknown>> = [];

  const chromiumApi = {
    launch: async (options: Record<string, unknown> = {}) => {
      launchOptionsList.push(options);
      events.push("chromium.launch");
      overrides.onEnterStage?.("launch");
      if (overrides.hangOn === "launch") {
        if (overrides.lateLaunchDelayMs) {
          await new Promise((resolve) =>
            setTimeout(resolve, overrides.lateLaunchDelayMs),
          );
          return makeFakeBrowser(true);
        }
        return never();
      }
      return makeFakeBrowser(false);
    },
  };

  return {
    chromiumApi,
    events,
    launchOptionsList,
    waitForLoadStateCalls,
    get browserKilled() {
      return browserKilled;
    },
    get lateBrowserClosed() {
      return lateBrowserClosed;
    },
  };
}

describe("verify-ui 驱动稳定性、阶段归因与临时目录回收", () => {
  test("实机浏览器 UI 自验收驱动可走通端到端交互、跳过 networkidle、采集阶段耗时与零临时目录残留", async () => {
    const installedBrowser = resolveBrowserExecutable();
    const result = await runControlledVerifyUiProcess(
      ["node", "scripts/verify-ui.mjs", "--self-test"],
      {
        cwd: repoRoot,
        softTimeoutMs: 23_000,
        killGraceMs: 5_500,
      },
    );

    if (result.timedOut) {
      if (result.report?.tempDir) {
        expect(existsSync(result.report.tempDir)).toBe(false);
      }
      throw new Error(
        `verify-ui 子进程在测试宽限前触发受控 SIGTERM 超时: ${formatProcessDiagnostic(result)}`,
      );
    }

    if (!result.report) {
      throw new Error(
        `verify-ui 输出非合法 JSON: ${formatProcessDiagnostic(result)}`,
      );
    }
    const report = result.report;

    if (!installedBrowser) {
      expect(result.exitCode).toBe(2);
      expect(report.ok).toBe(false);
      expect(report.reason).toBe("browser_not_found");
      return;
    }

    if (result.exitCode !== 0 || result.stderr.trim() !== "" || !report.ok) {
      if (report.tempDir) {
        expect(existsSync(report.tempDir)).toBe(false);
      }
      throw new Error(
        `verify-ui 自验收失败: ${formatProcessDiagnostic(result)}`,
      );
    }

    expect(result.stderr.trim()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.mode).toBe("self-test");
    expect(report.browserExecutable).toBe(installedBrowser);
    expect(report.networkIdleSkipped).toBe(true);
    expect(report.stages?.some((s) => s.stage === "networkidle")).toBe(false);
    expect(report.stageTimingsMs?.fixture).toBeGreaterThanOrEqual(0);
    expect(report.stageTimingsMs?.launch).toBeGreaterThanOrEqual(0);
    expect(report.stageTimingsMs?.goto).toBeGreaterThanOrEqual(0);
    expect(report.stageTimingsMs?.interact).toBeGreaterThanOrEqual(0);
    expect(report.stageTimingsMs?.screenshot).toBeGreaterThanOrEqual(0);
    expect(report.stageTimingsMs?.close).toBeGreaterThanOrEqual(0);
    expect(report.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(report.closeWarnings).toEqual([]);
    expect(report.selfTestRenderedText).toContain("自验收实机回路正常");
    expect(report.desktopOverflow).toBe(false);
    expect(report.mobileOverflow).toBe(false);
    expect(report.desktopScreenshotBytes).toBeGreaterThan(1000);
    expect(report.mobileScreenshotBytes).toBeGreaterThan(1000);
    expect(report.consoleErrors).toEqual([]);
    expect(report.pageErrors).toEqual([]);
    expect(report.server5xx).toEqual([]);
    expect(report.tempDirCleaned).toBe(true);
    if (report.tempDir) {
      expect(existsSync(report.tempDir)).toBe(false);
    }
  }, 30_000);

  test("--self-test 严格跳过 networkidle，而 --url 模式保留收敛的 networkidle 等待", async () => {
    const selfTestFake = createFakeChromium();
    const selfReport = (await runVerifyUi({
      selfTest: true,
      executablePath: "fake-browser",
      chromiumApi: selfTestFake.chromiumApi,
    })) as VerifyUiReport;

    expect(selfReport.ok).toBe(true);
    expect(selfReport.networkIdleSkipped).toBe(true);
    expect(selfTestFake.launchOptionsList[0]?.handleSIGINT).toBe(true);
    expect(selfTestFake.launchOptionsList[0]?.handleSIGTERM).toBe(true);
    expect(selfTestFake.waitForLoadStateCalls).toEqual([]);
    expect(selfReport.stages?.some((s) => s.stage === "networkidle")).toBe(
      false,
    );
    expect(selfReport.tempDirCleaned).toBe(true);
    expect(selfReport.tempDir ? existsSync(selfReport.tempDir) : false).toBe(
      false,
    );

    const urlFake = createFakeChromium({ hangOn: "networkidle" });
    const urlReport = (await runVerifyUi({
      url: "http://127.0.0.1:1/",
      selfTest: false,
      executablePath: "fake-browser",
      chromiumApi: urlFake.chromiumApi,
      timeouts: { networkIdleMs: 40 },
    })) as VerifyUiReport;

    expect(urlReport.ok).toBe(true);
    expect(urlReport.networkIdleSkipped).toBe(false);
    expect(urlFake.waitForLoadStateCalls).toEqual(["networkidle"]);
    const idleStage = urlReport.stages?.find((s) => s.stage === "networkidle");
    expect(idleStage?.status).toBe("timeout");
    expect(urlReport.tempDirCleaned).toBe(true);
    expect(urlReport.tempDir ? existsSync(urlReport.tempDir) : false).toBe(
      false,
    );
  });

  test("launch / goto / screenshot / close 阶段超时均精确归因并彻底回收资源与临时目录", async () => {
    // 1. launch 超时（并验证迟到 resolve 的浏览器会被自动关闭）
    const launchFake = createFakeChromium({
      hangOn: "launch",
      lateLaunchDelayMs: 90,
    });
    const launchReport = (await runVerifyUi({
      url: "http://127.0.0.1:1/",
      executablePath: "fake-browser",
      chromiumApi: launchFake.chromiumApi,
      timeouts: { launchMs: 40 },
    })) as VerifyUiReport;

    expect(launchReport.ok).toBe(false);
    expect(launchReport.exitCode).toBe(1);
    expect(launchReport.reason).toBe("stage_timeout");
    expect(launchReport.failedStage).toBe("launch");
    expect(launchReport.error).toContain("launch");
    expect(launchReport.stageTimingsMs?.launch).toBeGreaterThanOrEqual(30);
    expect(launchReport.tempDirCleaned).toBe(true);
    expect(
      launchReport.tempDir ? existsSync(launchReport.tempDir) : false,
    ).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(launchFake.lateBrowserClosed).toBe(true);

    // 2. goto 超时
    const gotoFake = createFakeChromium({ hangOn: "goto" });
    const gotoReport = (await runVerifyUi({
      url: "http://127.0.0.1:1/",
      executablePath: "fake-browser",
      chromiumApi: gotoFake.chromiumApi,
      timeouts: { gotoMs: 40 },
    })) as VerifyUiReport;

    expect(gotoReport.ok).toBe(false);
    expect(gotoReport.reason).toBe("stage_timeout");
    expect(gotoReport.failedStage).toBe("goto");
    expect(gotoReport.error).toContain("goto");
    expect(gotoFake.events).toContain("page.close");
    expect(gotoFake.events).toContain("context.close");
    expect(gotoFake.events).toContain("browser.close");
    expect(gotoReport.tempDirCleaned).toBe(true);
    expect(gotoReport.tempDir ? existsSync(gotoReport.tempDir) : false).toBe(
      false,
    );

    // 3. screenshot 超时（桌面与移动双子阶段）
    for (const variant of [
      { hangOn: "screenshot-desktop" as const, detail: "desktop" },
      { hangOn: "screenshot-mobile" as const, detail: "mobile" },
    ]) {
      const shotFake = createFakeChromium({ hangOn: variant.hangOn });
      const shotReport = (await runVerifyUi({
        selfTest: true,
        executablePath: "fake-browser",
        chromiumApi: shotFake.chromiumApi,
        timeouts: { screenshotMs: 40 },
      })) as VerifyUiReport;

      expect(shotReport.ok).toBe(false);
      expect(shotReport.reason).toBe("stage_timeout");
      expect(shotReport.failedStage).toBe("screenshot");
      expect(shotReport.failedDetail).toBe(variant.detail);
      expect(shotReport.error).toContain("screenshot");
      expect(shotReport.error).toContain(variant.detail);
      expect(shotFake.events).toContain("browser.close");
      expect(shotReport.tempDirCleaned).toBe(true);
      expect(shotReport.tempDir ? existsSync(shotReport.tempDir) : false).toBe(
        false,
      );
    }

    // 4. close 链路全部卡死时按收敛上界快速返回、强杀残留浏览器进程并清理临时目录
    const closeFake = createFakeChromium({ hangOn: "close-all" });
    const closeStart = Date.now();
    const closeReport = (await runVerifyUi({
      selfTest: true,
      executablePath: "fake-browser",
      chromiumApi: closeFake.chromiumApi,
      timeouts: {
        closePageMs: 40,
        closeContextMs: 40,
        closeBrowserMs: 50,
        closeServerMs: 500,
      },
    })) as VerifyUiReport;
    const closeElapsed = Date.now() - closeStart;

    expect(closeElapsed).toBeLessThan(3_000);
    expect(closeReport.ok).toBe(false);
    expect(closeReport.reason).toBe("stage_timeout");
    expect(closeReport.failedStage).toBe("close");
    expect(closeReport.error).toContain("close");
    expect(closeReport.closeWarnings?.length).toBe(3);
    expect(closeReport.closeWarnings?.some((w) => w.includes("page"))).toBe(
      true,
    );
    expect(closeReport.closeWarnings?.some((w) => w.includes("context"))).toBe(
      true,
    );
    expect(closeReport.closeWarnings?.some((w) => w.includes("browser"))).toBe(
      true,
    );
    expect(closeFake.browserKilled).toBe(true);
    expect(closeReport.tempDirCleaned).toBe(true);
    expect(closeReport.tempDir ? existsSync(closeReport.tempDir) : false).toBe(
      false,
    );
  });

  test("SIGTERM / SIGINT 信号触发有序关停与临时目录回收，且注销监听器无泄漏", async () => {
    for (const scenario of [
      {
        signal: "SIGTERM" as const,
        expectedExitCode: 143,
        hangOn: "screenshot-desktop" as const,
        triggerStage: "screenshot:desktop",
        expectedStage: "screenshot",
      },
      {
        signal: "SIGINT" as const,
        expectedExitCode: 130,
        hangOn: "goto" as const,
        triggerStage: "goto",
        expectedStage: "goto",
      },
    ]) {
      const signalTarget = new EventEmitter();
      const events: string[] = [];
      const fake = createFakeChromium({
        hangOn: scenario.hangOn,
        events,
        onEnterStage: (stage) => {
          if (stage === scenario.triggerStage) {
            queueMicrotask(() => {
              signalTarget.emit(scenario.signal);
            });
          }
        },
      });

      const report = (await runVerifyUi({
        selfTest: true,
        executablePath: "fake-browser",
        chromiumApi: fake.chromiumApi,
        registerSignalHandlers: true,
        signalTarget,
        timeouts: { gotoMs: 5_000, screenshotMs: 5_000 },
        afterTempDirCleanup: ({ tempDirCleaned }) => {
          events.push(`tempDir.cleaned:${tempDirCleaned}`);
        },
      })) as VerifyUiReport;

      expect(report.ok).toBe(false);
      expect(report.reason).toBe("signal");
      expect(report.signal).toBe(scenario.signal);
      expect(report.exitCode).toBe(scenario.expectedExitCode);
      expect(report.failedStage).toBe(scenario.expectedStage);
      expect(report.error).toContain(scenario.signal);
      expect(report.error).toContain(scenario.expectedStage);
      expect(report.tempDirCleaned).toBe(true);
      expect(report.tempDir ? existsSync(report.tempDir) : false).toBe(false);

      // 断言由 verify-ui 接管信号时关闭 Playwright 内置 SIGINT/SIGTERM 处理器，防止竞态抢断清理
      expect(fake.launchOptionsList[0]?.handleSIGINT).toBe(false);
      expect(fake.launchOptionsList[0]?.handleSIGTERM).toBe(false);

      // 断言关闭顺序严格先关浏览器链路、最后删除临时目录
      const pageIdx = events.indexOf("page.close");
      const ctxIdx = events.indexOf("context.close");
      const browserIdx = events.indexOf("browser.close");
      const tempIdx = events.indexOf("tempDir.cleaned:true");
      expect(pageIdx).toBeGreaterThan(-1);
      expect(ctxIdx).toBeGreaterThan(pageIdx);
      expect(browserIdx).toBeGreaterThan(ctxIdx);
      expect(tempIdx).toBeGreaterThan(browserIdx);

      // 断言监听器已注销，无泄漏
      expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
      expect(signalTarget.listenerCount("SIGINT")).toBe(0);
    }
  });

  test("cleanupOwnedTempDir 仅删除经 realpathSync 核验的自建目录并拒绝外部目录与联接", async () => {
    const sandboxBase = mkdtempSync(
      path.join(os.tmpdir(), "chisabot-verify-ui-guard-"),
    );
    const outsideDir = mkdtempSync(
      path.join(os.tmpdir(), "chisabot-verify-ui-outside-"),
    );

    try {
      const owned = createOwnedTempDir(sandboxBase);
      writeFileSync(path.join(owned.tempDir, "probe.txt"), "ok", "utf8");
      expect(
        isOwnedTempDirPath(
          owned.tempDir,
          owned.realTempDir,
          owned.baseRealTmpRoot,
        ),
      ).toBe(true);
      expect(
        await cleanupOwnedTempDir(
          owned.tempDir,
          owned.realTempDir,
          owned.baseRealTmpRoot,
        ),
      ).toBe(true);
      expect(existsSync(owned.tempDir)).toBe(false);

      // 前缀不符的目录禁止删除
      const foreignDir = path.join(sandboxBase, "other-prefix-dir");
      mkdirSync(foreignDir);
      const foreignReal = realpathSync(foreignDir);
      expect(
        await cleanupOwnedTempDir(
          foreignDir,
          foreignReal,
          realpathSync(sandboxBase),
        ),
      ).toBe(false);
      expect(existsSync(foreignDir)).toBe(true);

      // 目录联接 / 符号链接指向外部目录时禁止跟随或删除
      const linkPath = path.join(sandboxBase, "chisabot-verify-ui-link");
      symlinkSync(
        outsideDir,
        linkPath,
        process.platform === "win32" ? "junction" : "dir",
      );
      expect(
        await cleanupOwnedTempDir(
          linkPath,
          realpathSync(outsideDir),
          realpathSync(sandboxBase),
        ),
      ).toBe(false);
      expect(existsSync(outsideDir)).toBe(true);

      // 目录联接 / 符号链接即使指向 sandboxBase 内部合法前缀目录，也必须被 lstatSync().isSymbolicLink() 拦截
      const insideTarget = createOwnedTempDir(sandboxBase);
      writeFileSync(path.join(insideTarget.tempDir, "keep.txt"), "ok", "utf8");
      const insideLinkPath = path.join(
        sandboxBase,
        "chisabot-verify-ui-inside-link",
      );
      symlinkSync(
        insideTarget.tempDir,
        insideLinkPath,
        process.platform === "win32" ? "junction" : "dir",
      );
      expect(
        isOwnedTempDirPath(
          insideLinkPath,
          insideTarget.realTempDir,
          insideTarget.baseRealTmpRoot,
        ),
      ).toBe(false);
      expect(
        await cleanupOwnedTempDir(
          insideLinkPath,
          insideTarget.realTempDir,
          insideTarget.baseRealTmpRoot,
        ),
      ).toBe(false);
      expect(existsSync(insideTarget.tempDir)).toBe(true);
      expect(existsSync(path.join(insideTarget.tempDir, "keep.txt"))).toBe(
        true,
      );
    } finally {
      rmSync(sandboxBase, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("真实 Node 子进程契约：受控超时触发 SIGTERM 优雅清理、必要时 SIGKILL 兜底", async () => {
    // 子契约 1：验证挂在真实 Node process 上的 SIGTERM 清理钩子能完整收口并删除自建 tempDir
    const selfSignalScript = `
      import { runVerifyUi } from ${JSON.stringify(verifyUiModuleUrl)};
      const never = () => new Promise(() => {});
      const fakeChromium = {
        launch: async () => ({
          newContext: async () => ({
            newPage: async () => ({
              on() {},
              goto: async () => {},
              fill: async () => {},
              click: async () => {},
              waitForFunction: async () => {},
              locator: () => ({ last: () => ({ textContent: async () => "自验收实机回路正常" }) }),
              evaluate: async () => ({ title: "t", interactiveCount: 1, horizontalOverflow: false }),
              screenshot: async () => {
                setTimeout(() => process.emit("SIGTERM", "SIGTERM"), 30);
                return never();
              },
              close: async () => {},
            }),
            close: async () => {},
          }),
          close: async () => {},
          process: () => ({ kill() {} }),
        }),
      };
      const report = await runVerifyUi({
        selfTest: true,
        executablePath: "fake-browser",
        chromiumApi: fakeChromium,
        registerSignalHandlers: true,
        timeouts: { screenshotMs: 5_000 },
      });
      await new Promise((r) => process.stdout.write(JSON.stringify(report) + "\\n", r));
      process.exit(report.exitCode);
    `;

    const signalChild = await runControlledVerifyUiProcess(
      ["node", "--input-type=module"],
      {
        stdinText: selfSignalScript,
        softTimeoutMs: 5_000,
        killGraceMs: 1_000,
      },
    );

    expect(signalChild.timedOut).toBe(false);
    expect(signalChild.exitCode).toBe(143);
    expect(signalChild.report?.ok).toBe(false);
    expect(signalChild.report?.reason).toBe("signal");
    expect(signalChild.report?.signal).toBe("SIGTERM");
    expect(signalChild.report?.failedStage).toBe("screenshot");
    expect(signalChild.report?.tempDirCleaned).toBe(true);
    expect(
      signalChild.report?.tempDir
        ? existsSync(signalChild.report.tempDir)
        : false,
    ).toBe(false);

    // 子契约 2：POSIX 上跨进程 SIGTERM 由受控驱动发送并优雅回收；Windows 上验证受控软超时中止与阶段输出捕获
    const childTempRoot = mkdtempSync(
      path.join(os.tmpdir(), "chisabot-verify-ui-child-"),
    );
    try {
      const hangingChildScript = `
        import { runVerifyUi } from ${JSON.stringify(verifyUiModuleUrl)};
        const never = () => new Promise(() => {});
        const fakeChromium = {
          launch: async () => ({
            newContext: async () => ({
              newPage: async () => ({
                on() {},
                goto: async () => {},
                fill: async () => {},
                click: async () => {},
                waitForFunction: async () => {},
                locator: () => ({ last: () => ({ textContent: async () => "自验收实机回路正常" }) }),
                evaluate: async () => ({ title: "t", interactiveCount: 1, horizontalOverflow: false }),
                screenshot: async () => never(),
                close: async () => {},
              }),
              close: async () => {},
            }),
            close: async () => {},
            process: () => ({ kill() {} }),
          }),
        };
        const report = await runVerifyUi({
          selfTest: true,
          executablePath: "fake-browser",
          chromiumApi: fakeChromium,
          registerSignalHandlers: true,
          tempDirBase: ${JSON.stringify(childTempRoot)},
          timeouts: { screenshotMs: 10_000 },
          onStageChange: (ev) => {
            const label = ev.detail ? ev.stage + ":" + ev.detail : ev.stage;
            process.stderr.write("[verify-ui] " + ev.phase + " " + label + "\\n");
          },
        });
        await new Promise((r) => process.stdout.write(JSON.stringify(report) + "\\n", r));
        process.exit(report.exitCode);
      `;

      const controlled = await runControlledVerifyUiProcess(
        ["node", "--input-type=module"],
        {
          stdinText: hangingChildScript,
          startTimeoutAfterStderrMatch:
            /\[verify-ui\] start screenshot:desktop/,
          softTimeoutMs: 60,
          killGraceMs: 2_500,
        },
      );

      expect(controlled.timedOut).toBe(true);
      expect(controlled.sentSigterm).toBe(true);
      expect(controlled.reachedStage).toContain("screenshot");

      if (process.platform !== "win32") {
        // POSIX 下真实 SIGTERM 触发子进程优雅退出并自清 tempDir，无需 SIGKILL
        expect(controlled.sentSigkill).toBe(false);
        expect(controlled.exitCode).toBe(143);
        expect(controlled.report?.signal).toBe("SIGTERM");
        expect(controlled.report?.failedStage).toBe("screenshot");
        expect(controlled.report?.tempDirCleaned).toBe(true);
        expect(
          controlled.report?.tempDir
            ? existsSync(controlled.report.tempDir)
            : false,
        ).toBe(false);
      }
    } finally {
      rmSync(childTempRoot, { recursive: true, force: true });
    }

    // 子契约 3：当子进程无视 SIGTERM 时，宽限期后触发 SIGKILL 兜底防止测试挂死（POSIX）
    if (process.platform !== "win32") {
      const stubbornChildScript = `
        process.on("SIGTERM", () => {
          process.stderr.write("[verify-ui] start close:stubborn\\n");
        });
        process.stderr.write("[verify-ui] start launch\\n");
        setInterval(() => {}, 1_000);
      `;
      const killed = await runControlledVerifyUiProcess(
        ["node", "--input-type=module"],
        {
          stdinText: stubbornChildScript,
          startTimeoutAfterStderrMatch: /\[verify-ui\] start launch/,
          softTimeoutMs: 60,
          killGraceMs: 120,
        },
      );
      expect(killed.timedOut).toBe(true);
      expect(killed.sentSigterm).toBe(true);
      expect(killed.sentSigkill).toBe(true);
      expect(killed.elapsedMs).toBeLessThan(3_000);
    }
  });
});
