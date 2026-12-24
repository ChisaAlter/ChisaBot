import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

async function runHostMonitor({
  dshEnabled,
  signals,
  signalsExit = 0,
  backupJson = '{"ok":true,"local":"ready","offsite":"ready"}',
}) {
  const root = await mkdtemp(join(tmpdir(), "cb-host-monitor-"));
  try {
    const updater = join(root, "updater");
    const compose = join(root, "compose");
    const bin = join(root, "bin");
    await mkdir(updater, { recursive: true });
    await mkdir(compose, { recursive: true });
    await mkdir(bin, { recursive: true });
    await copyFile(
      join(here, "../../deploy/updater/host-monitor-state.mjs"),
      join(updater, "host-monitor-state.mjs"),
    );
    await writeFile(
      join(updater, "config.env"),
      `${[
        `COMPOSE_DIR=${compose}`,
        "CONTAINER=fixture",
        "LOCAL_URL=http://127.0.0.1:3001",
        "CHISABOT_MONITOR_CERT_FILE=",
        "CHISABOT_DSH_NODE=node",
        "CHISABOT_MONITOR_DISK_PERCENT=80",
      ].join("\n")}\n`,
    );
    await writeFile(
      join(updater, "dsh-release.sh"),
      dshEnabled
        ? `dsh_enabled() { echo 1; }
dsh_available() { return 0; }
dsh_readiness() { return 0; }
dsh_ops() { printf '%s\\n' '${signals}'; return ${signalsExit}; }
`
        : `dsh_enabled() { echo 0; }
`,
    );
    await writeFile(
      join(updater, "complete-backup.sh"),
      `#!/bin/sh
echo '${backupJson}'
case '${backupJson}' in *'"ok":false'*) exit 1 ;; esac
`,
    );
    await chmod(join(updater, "complete-backup.sh"), 0o755);
    await writeFile(
      join(bin, "curl"),
      `#!/bin/sh
printf '200'
`,
    );
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh
exit 0
`,
    );
    await chmod(join(bin, "curl"), 0o755);
    await chmod(join(bin, "docker"), 0o755);
    const nodeDir = dirname(process.execPath);
    const result = spawnSync(
      "bash",
      [join(here, "../../deploy/updater/host-monitor.sh")],
      {
        env: {
          PATH: `${bin}:${nodeDir}:/usr/bin:/bin`,
          HOME: root,
          CHISABOT_UPDATER_HOME: updater,
          CHISABOT_DSH_NODE: process.execPath,
        },
        encoding: "utf8",
      },
    );
    const rows = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch (error) {
          throw new Error(`bad JSON line: ${line}\n${error}`);
        }
      });
    let state = null;
    try {
      state = JSON.parse(
        await readFile(
          join(updater, "spool", "state", "host-monitor.json"),
          "utf8",
        ),
      );
    } catch {
      // Some failure scenarios may not write state.
    }
    return { result, rows, state };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("DSH disabled reports assistant as neutral instead of failing", async () => {
  const { result, rows } = await runHostMonitor({ dshEnabled: false });
  assert.equal(result.status, 0, result.stderr);
  const byCheck = Object.fromEntries(rows.map((row) => [row.check, row]));
  assert.equal(byCheck.dsh.ok, true);
  assert.equal(byCheck.dsh.state, "not_selected");
  assert.equal(byCheck.assistant.ok, null);
  assert.equal(byCheck.assistant.state, "not_selected");
  assert.equal(byCheck.certificate.ok, null);
  assert.equal(byCheck.certificate.state, "unconfigured");
});

test("DSH enabled without a bound owner reports assistant as neutral", async () => {
  const { result, rows } = await runHostMonitor({
    dshEnabled: true,
    signals: '{"ok":null,"state":"not_bound","owners":0}',
  });
  assert.equal(result.status, 0, result.stderr);
  const assistant = rows.find((row) => row.check === "assistant");
  assert.equal(assistant.ok, null);
  assert.equal(assistant.details.state, "not_bound");
});

test("DSH enabled with a failing assistant signal fails the monitor", async () => {
  const { result, rows } = await runHostMonitor({
    dshEnabled: true,
    signals: '{"ok":false,"state":"needs_attention","owners":1}',
    signalsExit: 1,
  });
  assert.equal(result.status, 1);
  const assistant = rows.find((row) => row.check === "assistant");
  assert.equal(assistant.ok, false);
});

test("stale backup enters the incident while a fresh install does not", async () => {
  const stale = await runHostMonitor({
    dshEnabled: false,
    backupJson: '{"ok":false,"local":"stale","offsite":"missing"}',
  });
  assert.equal(stale.result.status, 1);
  assert.deepEqual(stale.state.incident.failures, ["backup"]);

  const fresh = await runHostMonitor({
    dshEnabled: false,
    backupJson: '{"ok":false,"local":"missing","offsite":"missing"}',
  });
  assert.equal(fresh.state.incident, null);
});
