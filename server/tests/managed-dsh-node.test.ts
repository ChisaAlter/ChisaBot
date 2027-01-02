import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDesktopLocalConfig } from "../src/config";
import {
  buildDshNodeProbeInvocation,
  createManagedDshRuntimes,
  isSupportedDshNodeVersion,
  parseNodeVersion,
  resolveDshNodeBinary,
} from "../src/conversations/managed-runtime";

test.skipIf(process.platform !== "darwin")(
  "desktop DSH probes standalone Node lazily when Finder's PATH has no suitable version",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "dsh-node-"));
    try {
      const binary = join(home, ".local/bin/node");
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      writeFileSync(binary, "");
      const environment = {
        HOME: home,
        CHISABOT_DESKTOP_LOCAL: "true",
        ELECTRON_RUN_AS_NODE: "1",
      };
      const probes: string[] = [];
      let pathVersion: string | null = null;
      const options = {
        root: home,
        gatewayUrl: "http://127.0.0.1",
        environment,
        probeNode: async (command: string) => {
          probes.push(command);
          return { version: command === binary ? "v24.22.3" : pathVersion };
        },
      };
      const runtime = createManagedDshRuntimes(options);
      await runtime.inspectPassive();
      expect(probes).toEqual([]);
      for (const version of [null, "v22.0.0", "v24.8.0"]) {
        pathVersion = version;
        const probe = await runtime.checkNodeVersion({ refresh: true });
        expect(probe.binary).toBe(binary);
        expect(probe.supported).toBe(true);
        expect(await runtime.checkNodeVersion()).toEqual(probe);
        expect(probes.splice(0)).toEqual(["node", binary]);
      }
      const pinned = createManagedDshRuntimes({
        ...options,
        node: "/pinned/node",
      });
      expect((await pinned.checkNodeVersion()).supported).toBe(false);
      expect(probes.splice(0)).toEqual(["/pinned/node"]);
      pathVersion = "v24.9.0";
      expect((await runtime.checkNodeVersion({ refresh: true })).binary).toBe(
        "node",
      );
      expect(probes).toEqual(["node"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("resolveDshNodeBinary prioritizes explicit option, then CHISABOT_DSH_NODE, then PATH node", () => {
  expect(
    resolveDshNodeBinary({
      node: " /pinned/node ",
      environment: { CHISABOT_DSH_NODE: "/env/node" },
    }),
  ).toBe("/pinned/node");
  expect(
    resolveDshNodeBinary({
      environment: { CHISABOT_DSH_NODE: " /env/node " },
    }),
  ).toBe("/env/node");
  expect(resolveDshNodeBinary({ environment: {} })).toBe("node");
  expect(
    resolveDshNodeBinary({ environment: { CHISABOT_DSH_NODE: "  " } }),
  ).toBe("node");
});

test("node version probe always runs in Electron Node mode with -v", () => {
  const invocation = buildDshNodeProbeInvocation(
    "/apps/ChisaBot/ChisaBot.exe",
    {
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "0",
    },
  );
  expect(invocation).toEqual({
    command: "/apps/ChisaBot/ChisaBot.exe",
    args: ["-v"],
    env: { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" },
  });
  const fromProcess = buildDshNodeProbeInvocation(process.execPath);
  expect(fromProcess.command).toBe(process.execPath);
  expect(fromProcess.args).toEqual(["-v"]);
  expect(fromProcess.env.ELECTRON_RUN_AS_NODE).toBe("1");
  expect(fromProcess.env.PATH).toBe(process.env.PATH);
});

test("default probe executes the resolved binary and parses its -v output", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-probe-real-"));
  try {
    const runtime = createManagedDshRuntimes({
      root: home,
      gatewayUrl: "http://127.0.0.1",
      node: process.execPath,
      environment: { ...process.env },
    });
    const probe = await runtime.checkNodeVersion({ refresh: true });
    expect(probe.binary).toBe(process.execPath);
    expect(probe.version ?? "").toMatch(/^v\d+\.\d+\.\d+$/);
    expect(probe.supported).toBe(isSupportedDshNodeVersion(probe.version));
    expect(parseNodeVersion(probe.version)?.version ?? null).toBe(
      probe.version,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CHISABOT_DSH_NODE pointing at process.execPath is served from the passive cache without spawning", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-passive-"));
  try {
    let probeCalls = 0;
    const runtime = createManagedDshRuntimes({
      root: home,
      gatewayUrl: "http://127.0.0.1",
      environment: { ...process.env, CHISABOT_DSH_NODE: process.execPath },
      probeNode: async () => {
        probeCalls += 1;
        return { version: "v24.22.3" };
      },
    });
    const passive = await runtime.inspectPassive();
    expect(probeCalls).toBe(0);
    expect(passive.nodeVersion).toBe(
      parseNodeVersion(process.versions.node)?.version ?? null,
    );
    expect(passive.nodeSupported).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("desktop-local sanitized config preserves CHISABOT_DSH_NODE for managed DSH", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-config-chain-"));
  try {
    const config = buildDesktopLocalConfig(
      {
        keyEncryptionKey: Buffer.alloc(32, 0x37).toString("base64"),
        localSessionToken: "e".repeat(64),
        databaseUrl: "pglite://memory",
      },
      {
        PATH: process.env.PATH,
        CHISABOT_DSH_NODE: process.execPath,
        CHISABOT_DSH_HOME: "/cloud/dsh-home",
        CHISABOT_DSH_ROOT: "/cloud/dsh-root",
      },
    );
    expect(config.environment.CHISABOT_DSH_NODE).toBe(process.execPath);
    expect(config.environment.CHISABOT_DSH_HOME).toBeUndefined();
    expect(config.environment.CHISABOT_DSH_ROOT).toBeUndefined();
    const probes: string[] = [];
    const runtime = createManagedDshRuntimes({
      root: home,
      gatewayUrl: "http://127.0.0.1",
      environment: config.environment,
      probeNode: async (command) => {
        probes.push(command);
        return { version: "v24.24.0" };
      },
    });
    const passive = await runtime.inspectPassive();
    expect(probes).toEqual([]);
    expect(passive.nodeVersion).toBe(
      parseNodeVersion(process.versions.node)?.version ?? null,
    );
    expect(passive.nodeSupported).toBe(true);
    const active = await runtime.checkNodeVersion({ refresh: true });
    expect(probes).toEqual([process.execPath]);
    expect(active.binary).toBe(process.execPath);
    expect(active.supported).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("spawns DSH Host with --expose-internals and ELECTRON_RUN_AS_NODE=1 in a real child process", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-spawn-"));
  let childPid = 0;
  try {
    const baseDir = join(root, "app");
    const dshSrc = join(baseDir, "runtime", "dsh", "src");
    mkdirSync(dshSrc, { recursive: true });
    const startPath = join(dshSrc, "start.mjs");
    writeFileSync(
      startPath,
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.CHISABOT_DSH_HOME;
writeFileSync(
  join(home, "child-probe.json"),
  JSON.stringify({
    pid: process.pid,
    argv: process.argv.slice(1),
    execArgv: process.execArgv,
    cwd: process.cwd(),
    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
    dshHome: home ?? null,
  }),
);
writeFileSync(join(home, "connection.json"), JSON.stringify({ endpoint: "ws://fake-host" }));
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(join(dshSrc, "client.mjs"), "export {};\n");
    writeFileSync(join(dshSrc, "readiness.mjs"), "export {};\n");

    const ownerUserId = "user-1";
    class FakeDshHostClient {
      static async connect(_endpoint: string, _options?: unknown) {
        return new FakeDshHostClient();
      }
      async health(_signal?: AbortSignal) {
        return {
          ok: true,
          ownerUserId,
          protocol: 1,
          version: "0.1.0",
          sessions: [],
        };
      }
      async close() {}
    }
    const runtime = createManagedDshRuntimes({
      root,
      gatewayUrl: "http://127.0.0.1",
      baseDir,
      runtimeEntry: startPath,
      node: process.execPath,
      environment: { ...process.env },
      probeNode: async () => ({ version: "v24.24.0" }),
      loadModule: async (filePath: string) =>
        filePath.endsWith("client.mjs")
          ? {
              DshHostClient: FakeDshHostClient,
              expandActiveAttempt: () => undefined,
            }
          : { inspectDshRuntime: async () => ({ ok: true }) },
    });

    const target = await runtime.targetFor(ownerUserId);
    const home = join(
      root,
      Buffer.from(ownerUserId, "utf8").toString("base64url"),
    );
    expect(target.connectionFile).toBe(join(home, "connection.json"));
    expect(existsSync(target.connectionFile)).toBe(true);

    const probe = JSON.parse(
      readFileSync(join(home, "child-probe.json"), "utf8"),
    ) as {
      pid: number;
      argv: string[];
      execArgv: string[];
      cwd: string;
      electronRunAsNode: string | null;
      dshHome: string | null;
    };
    childPid = probe.pid;
    expect(probe.execArgv).toContain("--expose-internals");
    expect(probe.argv).toEqual([startPath]);
    expect(realpathSync(probe.cwd)).toBe(realpathSync(home));
    expect(probe.electronRunAsNode).toBe("1");
    expect(probe.dshHome).toBe(home);
  } finally {
    if (childPid > 0) {
      try {
        process.kill(childPid, "SIGTERM");
      } catch {
        // ignore: the fake Host child may already have exited.
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
