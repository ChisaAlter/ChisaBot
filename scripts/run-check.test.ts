import { describe, expect, test } from "bun:test";
import { runCheckSteps } from "./run-check";

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    options: {
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    },
  };
}

describe("parallel check runner", () => {
  test("runs independent steps concurrently and prints one readable status line each", async () => {
    const output = capture();
    const started = performance.now();
    const result = await runCheckSteps(
      [
        {
          name: "alpha",
          cmd: ["bun", "-e", "await Bun.sleep(300); console.log('alpha done')"],
        },
        {
          name: "beta",
          cmd: ["bun", "-e", "await Bun.sleep(300); console.log('beta done')"],
        },
      ],
      output.options,
    );
    const elapsed = performance.now() - started;
    expect(result.ok).toBe(true);
    expect(result.results.map((entry) => entry.name)).toEqual([
      "alpha",
      "beta",
    ]);
    expect(result.results.every((entry) => entry.ok)).toBe(true);
    expect(elapsed).toBeLessThan(550);
    const text = output.stdout.join("");
    expect(text).toContain("running 2 steps in parallel: alpha, beta");
    expect(text).toContain("[check] ✓ alpha");
    expect(text).toContain("[check] ✓ beta");
    expect(text).toContain("all 2 steps passed");
  });

  test("reports the first failure with its output and cancels slower steps", async () => {
    const output = capture();
    const started = performance.now();
    const result = await runCheckSteps(
      [
        {
          name: "broken",
          cmd: [
            "bun",
            "-e",
            "console.error('boom from broken'); process.exit(3)",
          ],
        },
        {
          name: "slow",
          cmd: ["bun", "-e", "await Bun.sleep(5000); console.log('too late')"],
        },
      ],
      output.options,
    );
    const elapsed = performance.now() - started;
    expect(result.ok).toBe(false);
    expect(elapsed).toBeLessThan(2000);
    const broken = result.results.find((entry) => entry.name === "broken");
    expect(broken).toMatchObject({ ok: false, exitCode: 3 });
    const slow = result.results.find((entry) => entry.name === "slow");
    expect(slow?.cancelled).toBe(true);
    const errText = output.stderr.join("");
    expect(errText).toContain("[check] ✗ broken failed");
    expect(errText).toContain("boom from broken");
    expect(errText).toContain("failed: broken");
    expect(output.stdout.join("")).toContain("[check] - slow cancelled");
  });

  test("reports a step that cannot start as a failure", async () => {
    const output = capture();
    const result = await runCheckSteps(
      [
        {
          name: "missing",
          cmd: ["/definitely/not/a/command"],
        },
      ],
      output.options,
    );
    expect(result.ok).toBe(false);
    expect(output.stderr.join("")).toContain("failed to start");
  });
});
