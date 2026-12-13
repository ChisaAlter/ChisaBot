#!/usr/bin/env node
/**
 * Shared DSH runtime & desktop embedded local-server staging verification.
 *
 * Runs four fail-fast checks locally and in CI (.github/workflows/chisabot.yml):
 *   1. `node deploy/dsh/compatibility.mjs --print` (Node >= 24.9 & DSH version alignment)
 *   2. ESM import smoke checks for `runtime/dsh/src/{client,readiness,plugin,start}.mjs`
 *      (without starting a long-lived DSH host)
 *   3. `node pc/scripts/stage-local-server.js --target <dir> [--extension-dir <path>]`
 *   4. `node pc/scripts/stage-local-server.js --verify-dir <dir> --target-platform <p> --target-arch <a>`
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildWinCmdInvocation,
  resolveBunCommand,
} from "../pc/scripts/stage-local-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const EXPECTED_START_GUARD_ERROR =
  "CHISABOT_DSH_HOME must name a dedicated account runtime directory.";

function readFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (
    value === undefined ||
    value.trim().length === 0 ||
    value.startsWith("-")
  ) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

export function parseArgs(argv) {
  let target = "";
  let targetPlatform = process.platform;
  let targetArch = process.arch;
  let extensionDir = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--target") {
      target = readFlagValue(argv, i, "--target");
      i += 1;
    } else if (arg === "--target-platform") {
      targetPlatform = readFlagValue(argv, i, "--target-platform");
      i += 1;
    } else if (arg === "--target-arch") {
      targetArch = readFlagValue(argv, i, "--target-arch");
      i += 1;
    } else if (arg === "--extension-dir") {
      extensionDir = readFlagValue(argv, i, "--extension-dir");
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { target, targetPlatform, targetArch, extensionDir };
}

export function resolveExtensionDir(rawExtensionDir) {
  if (!rawExtensionDir) return "";
  if (path.isAbsolute(rawExtensionDir)) return rawExtensionDir;
  const fromCwd = path.resolve(process.cwd(), rawExtensionDir);
  if (fs.existsSync(fromCwd)) return fromCwd;
  return path.resolve(REPO_ROOT, rawExtensionDir);
}

function runStep(label, command, args, options = {}) {
  console.log(`\n==> ${label}`);
  execFileSync(command, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    ...options,
  });
}

function resolveStageTarget(explicitTarget) {
  if (explicitTarget) {
    return { targetDir: path.resolve(explicitTarget), shouldCleanup: false };
  }
  const runnerTemp = process.env.RUNNER_TEMP?.trim();
  if (runnerTemp) {
    return {
      targetDir: path.join(path.resolve(runnerTemp), "local-server"),
      shouldCleanup: false,
    };
  }
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "chisabot-local-server-"),
  );
  return {
    targetDir: path.join(tempRoot, "local-server"),
    tempRoot,
    shouldCleanup: true,
  };
}

function buildEsmSmokeCode() {
  const clientUrl = pathToFileURL(
    path.join(REPO_ROOT, "runtime", "dsh", "src", "client.mjs"),
  ).href;
  const readinessUrl = pathToFileURL(
    path.join(REPO_ROOT, "runtime", "dsh", "src", "readiness.mjs"),
  ).href;
  const pluginUrl = pathToFileURL(
    path.join(REPO_ROOT, "runtime", "dsh", "src", "plugin.mjs"),
  ).href;
  const startUrl = pathToFileURL(
    path.join(REPO_ROOT, "runtime", "dsh", "src", "start.mjs"),
  ).href;

  return `
    const client = await import(${JSON.stringify(clientUrl)});
    if (typeof client.DshHostClient !== "function") {
      throw new Error("runtime/dsh/src/client.mjs did not export DshHostClient");
    }
    const readiness = await import(${JSON.stringify(readinessUrl)});
    if (typeof readiness.inspectDshRuntime !== "function") {
      throw new Error("runtime/dsh/src/readiness.mjs did not export inspectDshRuntime");
    }
    const plugin = await import(${JSON.stringify(pluginUrl)});
    if (typeof plugin.apply !== "function") {
      throw new Error("runtime/dsh/src/plugin.mjs did not export apply");
    }
    let startError = null;
    try {
      await import(${JSON.stringify(startUrl)});
    } catch (error) {
      startError = error;
    }
    if (!startError || startError.message !== ${JSON.stringify(EXPECTED_START_GUARD_ERROR)}) {
      throw startError ?? new Error("runtime/dsh/src/start.mjs did not fail fast without CHISABOT_DSH_HOME");
    }
    console.log("DSH ESM smoke check passed (client, readiness, plugin, start).");
  `;
}

function main() {
  const { target, targetPlatform, targetArch, extensionDir } = parseArgs(
    process.argv.slice(2),
  );
  const resolvedExtensionDir = resolveExtensionDir(extensionDir);
  const stageScript = path.join(
    REPO_ROOT,
    "pc",
    "scripts",
    "stage-local-server.js",
  );
  const compatScript = path.join(
    REPO_ROOT,
    "deploy",
    "dsh",
    "compatibility.mjs",
  );

  // 1. Verify Node >= 24.9 and installed @deepseek-ai/dsh manifest alignment.
  runStep("1/4 Verify DSH compatibility manifest", process.execPath, [
    compatScript,
    "--print",
  ]);

  // 2. Verify DSH ESM imports in Node (including start.mjs without starting a server)
  //    and in Bun (matching Dockerfile & desktop-entry.ts).
  const smokeEnv = { ...process.env };
  delete smokeEnv.CHISABOT_DSH_HOME;
  delete smokeEnv.CHISABOT_DSH_CONFIG;

  runStep(
    "2/4 Verify DSH ESM imports (Node)",
    process.execPath,
    ["--input-type=module", "-e", buildEsmSmokeCode()],
    { env: smokeEnv },
  );

  const clientUrl = pathToFileURL(
    path.join(REPO_ROOT, "runtime", "dsh", "src", "client.mjs"),
  ).href;
  const readinessUrl = pathToFileURL(
    path.join(REPO_ROOT, "runtime", "dsh", "src", "readiness.mjs"),
  ).href;
  const bun = resolveBunCommand();
  const args = [
    "-e",
    `await import(${JSON.stringify(clientUrl)}); await import(${JSON.stringify(readinessUrl)}); console.log("Bun DSH ESM smoke check passed (client, readiness).");`,
  ];
  const command = bun.useCmdShim
    ? buildWinCmdInvocation(bun.file, args)
    : { file: bun.file, args };
  runStep("2/4 Verify DSH ESM imports (Bun)", command.file, command.args, {
    env: smokeEnv,
    windowsVerbatimArguments: command.windowsVerbatimArguments,
  });

  // 3 & 4. Stage local embedded server and verify flat non-overlapping layout.
  const { targetDir, tempRoot, shouldCleanup } = resolveStageTarget(target);
  try {
    const stageArgs = [stageScript, "--target", targetDir];
    if (resolvedExtensionDir) {
      stageArgs.push("--extension-dir", resolvedExtensionDir);
    }
    runStep(
      `3/4 Stage local embedded server -> ${targetDir}`,
      process.execPath,
      stageArgs,
    );

    runStep(
      `4/4 Verify staged local server (${targetPlatform}/${targetArch})`,
      process.execPath,
      [
        stageScript,
        "--verify-dir",
        targetDir,
        "--target-platform",
        targetPlatform,
        "--target-arch",
        targetArch,
      ],
    );
  } finally {
    if (shouldCleanup && tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    console.error(
      `verify-desktop-staging failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
