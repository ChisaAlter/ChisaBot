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
  curlCode = "200",
  dockerState = null,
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
printf '%s' '${curlCode}'
`,
    );
    const dockerStub = dockerState
      ? `#!/bin/sh
if [ "$1" = "inspect" ]; then
  case "$3" in
    *StartedAt*) printf '%s\\n' '${dockerState.startedAt}' ;;
    *Status*) printf '%s\\n' '${dockerState.status}' ;;
  esac
fi
exit 0
`
      : `#!/bin/sh
exit 0
`;
    await writeFile(join(bin, "docker"), dockerStub);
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

test("startup stall surfaces when the container runs long without health", async () => {
  // 容器已经 running 20 分钟、health 仍 000：startup-stall 必须出现并失败（OpenBot #41615 借鉴）。
  const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const { result, rows } = await runHostMonitor({
    dshEnabled: false,
    curlCode: "000",
    dockerState: { startedAt: twentyMinutesAgo, status: "running" },
  });
  assert.equal(result.status, 1);
  const stall = rows.find((row) => row.check === "startup-stall");
  assert.ok(stall, "expected a startup-stall row");
  assert.equal(stall.ok, false);
  assert.equal(stall.state, "stuck");
  assert.ok(stall.runningSeconds >= 19 * 60);
});

test("no startup-stall when health is reachable", async () => {
  const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const { rows } = await runHostMonitor({
    dshEnabled: false,
    curlCode: "200",
    dockerState: { startedAt: twentyMinutesAgo, status: "running" },
  });
  const stall = rows.find((row) => row.check === "startup-stall");
  assert.equal(stall, undefined);
});

test("no startup-stall for a freshly started container still booting", async () => {
  // 容器刚起 1 分钟还没 listen：正常，不算卡死。
  const oneMinuteAgo = new Date(Date.now() - 60 * 1000).toISOString();
  const { rows } = await runHostMonitor({
    dshEnabled: false,
    curlCode: "000",
    dockerState: { startedAt: oneMinuteAgo, status: "running" },
  });
  const stall = rows.find((row) => row.check === "startup-stall");
  assert.equal(stall, undefined);
});
