import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error -- The standalone DSH package ships this registry as plain ESM.
import { createDisposableSessionRegistry } from "../../runtime/dsh/src/disposable-sessions.mjs";

test("cold concurrent disposals share a complete registry, retry failed reads and verify real directories", async () => {
  const home = await mkdtemp(join(tmpdir(), "cb-dsh-"));
  try {
    const registryFile = join(home, "disposable-sessions.json");
    const sessions = join(home, "sessions");
    let indexed = true;
    const open = () => createDisposableSessionRegistry({
      sessionPersistence: {
        stat: async (id: string) => indexed ? { location: { path: join(sessions, id, "events") } } : null,
      },
    }, { home, ownerUserId: "test-owner" });
    const first = open();
    const inputs = ["alpha", "beta"].map((sessionId) => ({
      sessionId, runId: `run-${sessionId}`, sessions: new Map(),
    }));
    for (const input of inputs) {
      await mkdir(join(sessions, input.sessionId), { recursive: true });
      await first.recordBinding({ ...input, actorId: "test-owner" });
    }
    indexed = false;
    const cold = open();
    const snapshot = await readFile(registryFile);
    await writeFile(registryFile, "{");
    const disposeBoth = () => inputs.map((input) => cold.disposeSession(input));
    const failed = await Promise.allSettled(disposeBoth());
    expect(failed.map((item) => item.status)).toEqual(["rejected", "rejected"]);
    expect(await readdir(sessions)).toHaveLength(2);
    await writeFile(registryFile, snapshot);
    const results = await Promise.all(disposeBoth());
    for (const result of results) expect(result).toMatchObject({ disposed: true, removedDisk: true });
    expect(await readdir(sessions)).toEqual([]);
    expect(JSON.parse(await readFile(registryFile, "utf8"))).toEqual({});
    expect((await readdir(home)).filter((file) => file.endsWith(".tmp"))).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
