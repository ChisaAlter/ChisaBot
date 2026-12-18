import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagedDshRuntimes } from "../src/conversations/managed-runtime";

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
