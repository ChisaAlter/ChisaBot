// Collect only bounded counters and health flags. Never archive raw Docker
// logs, requests, message contents, account identifiers or container env.
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const updater = process.env.CHISABOT_UPDATER_HOME || "/opt/chisabot-updater";
const directory = process.env.CHISABOT_OBSERVER_DIR || "/var/lib/chisabot-observer";
const gatewayContainer = process.env.CHISABOT_GATEWAY_CONTAINER || "chisabot-public-gateway";
const appContainer = process.env.CHISABOT_APP_CONTAINER || "chisabot-zh";
const checks = ["app", "dsh", "assistant", "backup", "certificate", "disk"];
const modes = new Set(["edit", "withdraw", "resend", "regenerate"]);

export function countLine(counters, source, line) {
  const add = (key) => {
    counters[key] = (counters[key] ?? 0) + 1;
  };
  if (source === "gateway") {
    const match = line.match(
      /^\S+ "[A-Z]+ ([^" ?]+)(?:\?[^" ]*)? HTTP\/[\d.]+" (\d{3}) \d+$/,
    );
    if (!match) return;
    const [, path, status] = match;
    if (path.endsWith("/truncate")) add(`truncate.${status}`);
    else if (status.startsWith("5")) {
      const route = path.startsWith("/auth/")
        ? "auth"
        : path.startsWith("/api/")
          ? "api"
          : "web";
      add(`${route}.${status}`);
    }
    return;
  }
  if (!line.includes('"type"')) return;
  let event;
  try {
    event = JSON.parse(line.slice(line.indexOf("{")));
  } catch {
    return;
  }
  if (event.type === "channel-summary-gave-up") {
    add(
      event.reason === "Thread not found"
        ? "summary.missing"
        : "summary.failed",
    );
  } else if (event.type === "thread-worker-cancel-failed") {
    add("worker.cancelFailed");
  } else if (event.type === "thread-truncate-failed" && modes.has(event.mode)) {
    const code = /^[0-9A-Z]{5}$/.test(event.code) ? event.code : "unknown";
    add(`history.${event.mode}.${code}`);
  }
}

async function run(command, args, consume) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code === 0));
  });
  for (const pipe of [child.stdout, child.stderr]) {
    const lines = createInterface({ input: pipe });
    lines.on("line", consume);
  }
  return done;
}

export function evaluateHealth(observations, lastCopy, now) {
  const status = Object.fromEntries(
    checks.map((key) => {
      const observation = observations[key];
      if (observation && observation.ok === null) return [key, null];
      return [key, observation?.ok === true];
    }),
  );
  const backup = observations.backup?.details;
  const completed = Date.parse(backup?.completedAt) / 1000;
  const verified =
    backup?.offsite === "ready" && backup?.local === "ready"
      ? completed
      : lastCopy;
  // Local backup and remote pull have separate schedules. Record a pending
  // copy without declaring an outage while yesterday's copy is still fresh.
  status.offsite = Number.isFinite(verified) && now - verified <= 30 * 3600;
  return {
    status,
    copiedAt: verified ?? null,
    latestCopied: backup?.offsite === "ready",
  };
}

async function collect() {
  await mkdir(directory, { mode: 0o700, recursive: true });
  const file = join(directory, "health.json");
  let history = [];
  try {
    history = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const previous = history.at(-1);
  const until = Math.floor(Date.now() / 1000) - 2;
  const since = Math.max(previous?.until ?? 0, until - 36 * 3600);
  const counters = {};
  const observations = {};
  const [gateway, app, monitor, admission] = await Promise.all([
    ...[gatewayContainer, appContainer].map((container, index) =>
      run(
        "docker",
        ["logs", "--since", String(since), "--until", String(until), container],
        (line) => countLine(counters, index ? "app" : "gateway", line),
      ),
    ),
    run("bash", [`${updater}/host-monitor.sh`], (line) => {
      try {
        const data = JSON.parse(line);
        if (data.type === "host-monitor" && checks.includes(data.check)) {
          observations[data.check] = data;
        }
      } catch {
        // Diagnostics from subprocesses must not enter the observation.
      }
    }),
    run(
      "docker",
      [
        "exec",
        "-e",
        "PATH=/command:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        appContainer,
        "/command/with-contenv",
        "/bin/sh",
        "-c",
        'test -n "$CHISABOT_DSH_ROOT" && test ! -e "$CHISABOT_DSH_ROOT/.maintenance"',
      ],
      () => {},
    ),
  ]);
  const health = evaluateHealth(observations, previous?.copiedAt, until);
  const row = {
    since,
    until,
    ...health,
    admission,
    monitor,
    logs: gateway && app,
    counters,
  };
  const retained = history.filter((item) => item.until > until - 14 * 86400);
  retained.push(row);
  const temp = `${file}.new`;
  await writeFile(temp, `${JSON.stringify(retained)}\n`, { mode: 0o600 });
  await rename(temp, file);
  console.log(JSON.stringify(row));
  if (
    !monitor ||
    !row.logs ||
    !admission ||
    Object.values(row.status).includes(false)
  )
    process.exitCode = 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await collect();
