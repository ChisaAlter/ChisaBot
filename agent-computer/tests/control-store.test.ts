import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControl, HUMAN_HOLD_TTL_MS } from "../src/control";
import {
  type ControlStore,
  createControlStore,
  forgetControlState,
  type StoredControl,
} from "../src/control-store";
import { createSessions } from "../src/sessions";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "control-store-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeState(overrides: Partial<StoredControl> = {}): StoredControl {
  return {
    version: 1,
    holder: "bot",
    since: "2026-01-01T00:00:00.000Z",
    resumeSnapshotRequired: false,
    recoveryRequired: false,
    requests: [],
    aliases: {},
    ...overrides,
  };
}

function makeWaitingState(
  id: string,
  reason: string,
  at = "2026-01-01T00:00:00.000Z",
): StoredControl {
  return makeState({
    since: at,
    currentRequestId: id,
    requests: [
      {
        id,
        reason,
        source: "model",
        status: "waiting",
        createdAt: at,
        updatedAt: at,
        expiresAt: new Date(Date.parse(at) + 10 * 60 * 1000).toISOString(),
      },
    ],
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("createControlStore (async per-bot queue)", () => {
  test("load returns undefined on ENOENT, enforces size limit, and validates", async () => {
    const dir = await makeTempDir();
    const store = createControlStore(dir, "bot-alpha");

    expect(await store.load()).toBeUndefined();
    expect(store.pending()).toBe(false);

    const controlDir = join(dir, ".control");
    await mkdir(controlDir, { recursive: true });
    const filePath = join(controlDir, "bot-alpha.json");

    await writeFile(filePath, "x".repeat(256_001), "utf8");
    await expect(store.load()).rejects.toThrow("exceeds its size limit");

    await writeFile(filePath, JSON.stringify({ version: 2 }), "utf8");
    await expect(store.load()).rejects.toThrow(
      "Corrupt computer control state",
    );
  });

  test("atomic write-then-rename persists state without leaving .tmp files", async () => {
    const dir = await makeTempDir();
    const store = createControlStore(dir, "bot-atomic");
    const state = makeWaitingState("req-1", "Need login");

    await store.save(state);
    await store.flush();

    expect(store.pending()).toBe(false);
    expect(await store.load()).toEqual(state);

    const entries = await readdir(join(dir, ".control"));
    expect(entries).toEqual(["bot-atomic.json"]);
  });

  test("cleans up .tmp file when rename fails", async () => {
    const dir = await makeTempDir();
    const controlDir = join(dir, ".control");
    // Place a directory at the target file path so atomic rename fails.
    await mkdir(join(controlDir, "bot-fail.json"), { recursive: true });

    const store = createControlStore(dir, "bot-fail");
    const [saveResult, flushResult] = await Promise.allSettled([
      store.save(makeState()),
      store.flush(),
    ]);

    expect(saveResult.status).toBe("rejected");
    expect(flushResult.status).toBe("rejected");
    expect(store.pending()).toBe(false);

    const entries = await readdir(controlDir);
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("coalesces concurrent save bursts in order so latest snapshot wins", async () => {
    const dir = await makeTempDir();
    const store = createControlStore(dir, "bot-burst");

    const burstCount = 50;
    const saves: Array<Promise<void>> = [];
    for (let i = 1; i <= burstCount; i += 1) {
      const ts = new Date(
        Date.parse("2026-01-01T00:00:00.000Z") + i * 1000,
      ).toISOString();
      saves.push(store.save(makeWaitingState(`req-${i}`, `Reason #${i}`, ts)));
    }
    expect(store.pending()).toBe(true);

    await Promise.all(saves);
    await store.flush();
    expect(store.pending()).toBe(false);

    const restored = await store.load();
    expect(restored?.currentRequestId).toBe(`req-${burstCount}`);
    expect(restored?.requests[0]?.reason).toBe(`Reason #${burstCount}`);

    const entries = await readdir(join(dir, ".control"));
    expect(entries).toEqual(["bot-burst.json"]);
  });

  test("does not block the event loop during sustained async saves", async () => {
    const dir = await makeTempDir();
    const store = createControlStore(dir, "bot-lag");

    const intervalMs = 10;
    let lastTick = performance.now();
    let maxDriftMs = 0;
    let ticks = 0;

    const timer = setInterval(() => {
      const now = performance.now();
      const drift = now - lastTick - intervalMs;
      if (drift > maxDriftMs) maxDriftMs = drift;
      lastTick = now;
      ticks += 1;
    }, intervalMs);

    try {
      for (let i = 1; i <= 40; i += 1) {
        const ts = new Date(
          Date.parse("2026-01-01T00:00:00.000Z") + i * 1000,
        ).toISOString();
        await store.save(makeWaitingState(`req-${i}`, `Burst ${i}`, ts));
      }
      await store.flush();
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      clearInterval(timer);
    }

    expect(ticks).toBeGreaterThan(0);
    expect(maxDriftMs).toBeLessThan(200);
  });
});

describe("createControl async persistence and fail-closed latching", () => {
  test("take() awaits durability and latches storageError if persistence fails", async () => {
    let failWrites = false;
    const failingStore: ControlStore = {
      async load() {
        return undefined;
      },
      async save() {
        await Promise.resolve();
        if (failWrites) throw new Error("EIO: disk full");
      },
      async flush() {
        await Promise.resolve();
        if (failWrites) throw new Error("EIO: disk full");
      },
      pending() {
        return false;
      },
    };

    const control = createControl(() => "2026-01-01T00:00:00.000Z", {
      store: failingStore,
    });

    const requested = control.requestHelp("Need 2FA");
    const requestId = requested.request?.id;
    expect(requestId).toBeDefined();
    if (!requestId) throw new Error("Expected request id");

    failWrites = true;
    await expect(control.take(requestId)).rejects.toThrow(
      "The handoff state could not be saved",
    );

    // Fail-closed: subsequent reads and bot admissions throw storageError.
    expect(() => control.get()).toThrow("The handoff state could not be saved");
    expect(() => control.admitBotAction(false)).toThrow(
      "The handoff state could not be saved",
    );
  });

  test("background write failure from expire() or noteHumanActivity() latches storageError without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      let currentTime = Date.parse("2026-01-01T00:00:00.000Z");
      let shouldFail = false;
      let pendingWrite: Promise<void> | undefined;

      const store: ControlStore = {
        async load() {
          return undefined;
        },
        save() {
          const p = new Promise<void>((resolve, reject) => {
            setTimeout(() => {
              if (shouldFail) reject(new Error("ENOSPC"));
              else resolve();
            }, 5);
          });
          pendingWrite = p;
          return p;
        },
        async flush() {
          if (pendingWrite) await pendingWrite;
        },
        pending() {
          return false;
        },
      };

      const control = createControl(() => new Date(currentTime).toISOString(), {
        store,
      });
      const requested = control.requestHelp("Sign in");
      const requestId = requested.request?.id;
      if (!requestId) throw new Error("Expected request id");
      await control.take(requestId);

      // Trigger background persist via noteHumanActivity() after >60s.
      shouldFail = true;
      currentTime += 65_000;
      control.noteHumanActivity();

      // Wait for async rejection to settle.
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
      expect(() => control.get()).toThrow(
        "The handoff state could not be saved",
      );
      expect(() => control.admitBotAction(false)).toThrow(
        "The handoff state could not be saved",
      );

      // Also verify background failure triggered from expire().
      currentTime = Date.parse("2026-01-01T00:00:00.000Z");
      shouldFail = false;
      const control2 = createControl(
        () => new Date(currentTime).toISOString(),
        { store },
      );
      const req2 = control2.requestHelp("Captcha");
      const req2Id = req2.request?.id;
      if (!req2Id) throw new Error("Expected request id");
      await control2.take(req2Id);

      shouldFail = true;
      currentTime += HUMAN_HOLD_TTL_MS + 1_000;
      // expire() runs inside humanMayDrive() and fires a background persist.
      expect(control2.humanMayDrive()).toBe(false);

      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
      expect(() => control2.get()).toThrow(
        "The handoff state could not be saved",
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("createSessions async loading, idle sweep, and flush", () => {
  test("deduplicates concurrent cold loads per botId", async () => {
    const dir = await makeTempDir();
    const store = createControlStore(dir, "bot-cold");
    await store.save(makeState({ since: "2026-01-02T00:00:00.000Z" }));
    await store.flush();

    let minted = 0;
    const sessions = createSessions({
      isLive: () => false,
      profilesDirectory: dir,
      mintRun: () => {
        minted += 1;
        return `run-${minted}`;
      },
    });

    const [a, b, c] = await Promise.all([
      sessions.for("bot-cold"),
      sessions.for("bot-cold"),
      sessions.for("bot-cold"),
    ]);

    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(minted).toBe(1);
    expect(a.control.get().since).toBe("2026-01-02T00:00:00.000Z");
  });

  test("forgetIdle skips sessions with pending persists and evicts once flushed", async () => {
    const dir = await makeTempDir();
    const sessions = createSessions({
      isLive: () => false,
      cap: 1,
      profilesDirectory: dir,
    });

    const first = await sessions.for("bot-one");
    // Trigger a persist whose state is terminal (not waiting/human), so only pending persist protects it.
    first.control.interrupt("reset");
    expect(first.control.hasPendingPersist()).toBe(true);

    // Loading a second bot triggers forgetIdle() because cap=1.
    await sessions.for("bot-two");
    expect(sessions.get("bot-one")).toBe(first);

    // After flushing, bot-one is truly idle and can be evicted on the next cap check.
    await sessions.flush("bot-one");
    expect(first.control.hasPendingPersist()).toBe(false);

    await sessions.for("bot-three");
    expect(sessions.get("bot-one")).toBeUndefined();
  });

  test("flush before forgetControlState prevents an in-flight write from recreating the file", async () => {
    const dir = await makeTempDir();
    const sessions = createSessions({
      isLive: () => false,
      profilesDirectory: dir,
    });

    const session = await sessions.for("bot-forget");
    session.control.requestHelp("Help me");
    session.control.interrupt("Resetting");
    await sessions.renewRun("bot-forget");

    await sessions.flush("bot-forget");
    sessions.forget("bot-forget");
    await forgetControlState(dir, "bot-forget");

    // Give any stray microtasks/timers time to settle.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const verifyStore = createControlStore(dir, "bot-forget");
    expect(await verifyStore.load()).toBeUndefined();
  });

  test("flushAll drains pending writes across all bots", async () => {
    const dir = await makeTempDir();
    const sessions = createSessions({
      isLive: () => false,
      profilesDirectory: dir,
    });

    const s1 = await sessions.for("bot-flush-1");
    const s2 = await sessions.for("bot-flush-2");
    s1.control.requestHelp("Task 1");
    s2.control.requestHelp("Task 2");

    await sessions.flushAll();

    expect(s1.control.hasPendingPersist()).toBe(false);
    expect(s2.control.hasPendingPersist()).toBe(false);

    const loaded1 = await createControlStore(dir, "bot-flush-1").load();
    const loaded2 = await createControlStore(dir, "bot-flush-2").load();
    expect(loaded1?.requests[0]?.reason).toBe("Task 1");
    expect(loaded2?.requests[0]?.reason).toBe("Task 2");
  });
});
