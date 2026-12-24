import path from "node:path";

export type CheckStep = {
  name: string;
  cmd: string[];
  cwd?: string;
};

export type CheckStepResult = {
  name: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  cancelled: boolean;
};

export type RunCheckOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
};

export type RunCheckResult = {
  ok: boolean;
  results: CheckStepResult[];
  durationMs: number;
};

const ROOT = path.resolve(import.meta.dir, "..");

export const CHECK_STEPS: readonly CheckStep[] = [
  { name: "typecheck", cmd: ["bun", "run", "typecheck"] },
  { name: "lint", cmd: ["bun", "run", "lint"] },
  { name: "arch", cmd: ["bun", "run", "check:arch"] },
  { name: "i18n", cmd: ["bun", "run", "check:i18n"] },
  { name: "versions", cmd: ["bun", "run", "check:versions"] },
  { name: "leak", cmd: ["bun", "run", "check:leak"] },
  { name: "data-format", cmd: ["bun", "run", "check:data-format"] },
];

function writeBlock(write: (text: string) => void, text: string): void {
  if (!text) return;
  write(text.endsWith("\n") ? text : `${text}\n`);
}

/**
 * Runs independent check steps concurrently. Output stays readable by buffering each step and
 * printing only its status line on success, or its full output as soon as it fails; the first
 * failure cancels the remaining steps instead of waiting for slow ones.
 */
export async function runCheckSteps(
  steps: readonly CheckStep[],
  options: RunCheckOptions = {},
): Promise<RunCheckResult> {
  const out = options.stdout ?? ((text: string) => process.stdout.write(text));
  const err = options.stderr ?? ((text: string) => process.stderr.write(text));
  const cwd = options.cwd ?? ROOT;
  const env = options.env ?? process.env;
  const startedAt = performance.now();
  out(
    `[check] running ${steps.length} steps in parallel: ${steps.map((step) => step.name).join(", ")}\n`,
  );

  type Running = {
    step: CheckStep;
    proc: ReturnType<typeof Bun.spawn>;
    started: number;
    stdout: Promise<string>;
    stderr: Promise<string>;
  };
  const running: Running[] = [];
  const cancelled = new Set<Running>();
  const startupFailures: CheckStepResult[] = [];
  for (const step of steps) {
    try {
      const proc = Bun.spawn(step.cmd, {
        cwd: step.cwd ?? cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      running.push({
        step,
        proc,
        started: performance.now(),
        stdout: new Response(proc.stdout).text(),
        stderr: new Response(proc.stderr).text(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      err(`[check] ✗ ${step.name} failed to start: ${message}\n`);
      startupFailures.push({
        name: step.name,
        ok: false,
        exitCode: 127,
        durationMs: 0,
        stdout: "",
        stderr: message,
        cancelled: false,
      });
    }
  }

  let firstFailure = startupFailures.length > 0;
  if (firstFailure) {
    for (const other of running) {
      cancelled.add(other);
      try {
        other.proc.kill();
      } catch {
        /* already exited */
      }
    }
  }
  const results = [
    ...startupFailures,
    ...(await Promise.all(
      running.map(async (entry): Promise<CheckStepResult> => {
        const exitCode = await entry.proc.exited;
        const [stdout, stderr] = await Promise.all([
          entry.stdout,
          entry.stderr,
        ]);
        const wasCancelled = cancelled.has(entry);
        const ok = exitCode === 0 && !wasCancelled;
        const result: CheckStepResult = {
          name: entry.step.name,
          ok,
          exitCode,
          durationMs: Math.round(performance.now() - entry.started),
          stdout,
          stderr,
          cancelled: wasCancelled,
        };
        if (wasCancelled) {
          out(`[check] - ${result.name} cancelled (${result.durationMs}ms)\n`);
          return result;
        }
        if (ok) {
          out(`[check] ✓ ${result.name} (${result.durationMs}ms)\n`);
          return result;
        }
        err(
          `[check] ✗ ${result.name} failed (${result.durationMs}ms, exit ${exitCode})\n`,
        );
        if (stdout) {
          err(`--- ${result.name} stdout ---\n`);
          writeBlock(err, stdout);
        }
        if (stderr) {
          err(`--- ${result.name} stderr ---\n`);
          writeBlock(err, stderr);
        }
        if (!firstFailure) {
          firstFailure = true;
          for (const other of running) {
            if (other === entry || other.proc.exitCode !== null) continue;
            cancelled.add(other);
            try {
              other.proc.kill();
            } catch {
              /* already exited */
            }
          }
        }
        return result;
      }),
    )),
  ];

  const durationMs = Math.round(performance.now() - startedAt);
  const failed = results.filter((result) => !result.ok && !result.cancelled);
  if (failed.length > 0) {
    err(
      `[check] failed: ${failed.map((result) => result.name).join(", ")} (${(durationMs / 1000).toFixed(1)}s)\n`,
    );
    return { ok: false, results, durationMs };
  }
  out(
    `[check] all ${results.length} steps passed (${(durationMs / 1000).toFixed(1)}s)\n`,
  );
  return { ok: true, results, durationMs };
}

if (import.meta.main) {
  const result = await runCheckSteps(CHECK_STEPS);
  process.exit(result.ok ? 0 : 1);
}
