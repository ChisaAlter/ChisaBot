import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const TESTS_DIR = path.join(ROOT, "server", "tests");

if (!existsSync(TESTS_DIR)) {
  console.error("Server tests directory not found: server/tests");
  process.exit(1);
}

function collectNonFormalTests(dirAbs: string): string[] {
  const out: string[] = [];
  const stack = [dirAbs];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (
        entry.isFile() &&
        entry.name.endsWith(".test.ts") &&
        !entry.name.startsWith("formal-")
      ) {
        out.push(path.relative(ROOT, full).split(path.sep).join("/"));
      }
    }
  }
  return out.sort();
}

function runDocker(args: string[], timeoutMs = 60_000) {
  const res = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function redactCredentials(text: string): string {
  return text.replace(/:\/\/([^:/@\s]+):[^@\s]+@/g, "://$1:<redacted>@");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      clearTimeout(timer);
      resolve();
    }, ms);
  });
}

async function waitForPostgres(
  containerName: string,
  url: string,
): Promise<void> {
  const { default: postgres } = await import("postgres");
  const deadline = Date.now() + 120_000;
  let lastError = "postgres not ready yet";
  while (Date.now() < deadline) {
    const running = runDocker([
      "inspect",
      "-f",
      "{{.State.Running}}",
      containerName,
    ]);
    if (running.stdout !== "true") {
      const logs = runDocker(["logs", "--tail", "30", containerName]);
      throw new Error(
        `Test Postgres container ${containerName} exited before becoming ready: ${redactCredentials(logs.stderr || logs.stdout)}`,
      );
    }
    const sql = postgres(url, {
      max: 1,
      prepare: false,
      connect_timeout: 5,
      onnotice: () => {},
    });
    try {
      await sql`SELECT 1`;
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      await sql.end({ timeout: 2 }).catch(() => undefined);
    }
    await sleep(500);
  }
  throw new Error(
    `Timed out waiting for Docker Postgres 16 to become ready: ${lastError}`,
  );
}

async function applyMigrations(databaseUrl: string): Promise<void> {
  const result = Bun.spawnSync(
    [process.execPath, "server/scripts/migrate.ts"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        CHISABOT_SKIP_SEARCH_BACKFILL: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Migrations failed on test PostgreSQL (exit ${result.exitCode}):\n${redactCredentials(
        result.stderr.toString("utf8") || result.stdout.toString("utf8"),
      )}`,
    );
  }
}

async function main(): Promise<void> {
  const files = collectNonFormalTests(TESTS_DIR);

  if (files.length === 0) {
    console.error(
      "No non-formal server test files found under server/tests (excluding formal-*.test.ts).",
    );
    process.exit(1);
  }

  let containerName: string | undefined;
  let pgUrl = process.env.CHISABOT_TEST_PG_URL?.trim() ?? "";

  try {
    if (!pgUrl) {
      const info = runDocker(["info", "--format", "{{.ServerVersion}}"], 20_000);
      if (info.status !== 0) {
        throw new Error(
          `CHISABOT_TEST_PG_URL is not set and Docker daemon is unavailable (${info.stderr || "docker info failed"}). Refusing to skip real-Postgres tests.`,
        );
      }
      const image = process.env.CHISABOT_TEST_PG_IMAGE || "pgvector/pgvector:pg16";
      const inspect = runDocker(["image", "inspect", image], 15_000);
      if (inspect.status !== 0) {
        const pull = runDocker(["pull", image], 300_000);
        if (pull.status !== 0) {
          throw new Error(`Failed to pull ${image}: ${pull.stderr}`);
        }
      }

      containerName = `chisabot-test-pg-${randomBytes(6).toString("hex")}`;
      const password = randomBytes(18).toString("hex");
      const dbUser = "chisabot_test";
      const dbName = "chisabot_test";
      const created = runDocker(
        [
          "run",
          "-d",
          "--name",
          containerName,
          "--label",
          "chisabot.test=server-pg",
          "-e",
          `POSTGRES_USER=${dbUser}`,
          "-e",
          `POSTGRES_PASSWORD=${password}`,
          "-e",
          `POSTGRES_DB=${dbName}`,
          "-p",
          "127.0.0.1:0:5432",
          image,
        ],
        60_000,
      );
      if (created.status !== 0) {
        throw new Error(`Failed to start Docker Postgres 16: ${created.stderr}`);
      }
      const portOut = runDocker(["port", containerName, "5432/tcp"]);
      const mappedPort = Number(portOut.stdout.split(":").pop());
      if (!Number.isInteger(mappedPort) || mappedPort <= 0) {
        throw new Error(
          `Could not read mapped port for ${containerName}: ${portOut.stdout}`,
        );
      }
      pgUrl = `postgres://${dbUser}:${encodeURIComponent(password)}@127.0.0.1:${mappedPort}/${dbName}`;
      await waitForPostgres(containerName, pgUrl);
      console.log(
        `[test:server] Real PostgreSQL 16 container ready on 127.0.0.1:${mappedPort} (${image})`,
      );
    } else {
      console.log("[test:server] Using provided CHISABOT_TEST_PG_URL");
    }

    await applyMigrations(pgUrl);

    const { bunTestParallelArgs, resolveTestConcurrency } = await import(
      "./lib/test-batching"
    );
    console.log(
      `Running ${files.length} non-formal server test suite(s) (formal-*.test.ts excluded; run \`bun run test:formal\` or \`bun run check:full\` to include formal verification).`,
    );

    const concurrency = resolveTestConcurrency();
    const parallel = bunTestParallelArgs(concurrency);
    console.log(
      `[test:server] memory-aware parallelism: ${parallel.concurrency} lane(s)` +
        (parallel.args.length > 0
          ? ` (bun test ${parallel.args.join(" ")})`
          : " (serial single-process; low memory or CHISABOT_TEST_CONCURRENCY=1)"),
    );

    const extraArgs = process.argv.slice(2);
    const result = Bun.spawnSync(
      [
        process.execPath,
        "test",
        "--timeout",
        "60000",
        ...parallel.args,
        ...extraArgs,
        ...files,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, CHISABOT_TEST_PG_URL: pgUrl },
        stdio: ["inherit", "inherit", "inherit"],
      },
    );

    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode || 1;
    }
  } finally {
    if (containerName) {
      const removed = runDocker(["rm", "-fv", containerName], 60_000);
      if (removed.status !== 0) {
        console.error(
          `[test:server] WARNING: failed to remove test Postgres container ${containerName}: ${removed.stderr}`,
        );
        process.exitCode = process.exitCode || 1;
      } else {
        console.log(
          `[test:server] Removed test Postgres container ${containerName}`,
        );
      }
    }
  }
}

await main();
