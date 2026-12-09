import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  HANDOFF_SOURCES,
  type HandoffRequest,
} from "../../shared/computer-control";
import { isPlainBotId } from "./bot-id";

export type StoredControl = {
  version: 1;
  holder: "bot" | "human";
  since: string;
  resumeSnapshotRequired: boolean;
  recoveryRequired: boolean;
  currentRequestId?: string;
  requests: HandoffRequest[];
  aliases: Record<string, string>;
};
export type ControlStore = {
  load(): Promise<StoredControl | undefined>;
  save(state: StoredControl): Promise<void>;
  flush(): Promise<void>;
  pending(): boolean;
};
const statuses = new Set([
  "waiting",
  "taken",
  "completed",
  "cancelled",
  "expired",
  "interrupted",
]);
const sources = new Set<string>(HANDOFF_SOURCES);
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const timestamp = (v: unknown): v is string =>
  typeof v === "string" && Number.isFinite(Date.parse(v));

function validRequest(v: unknown): v is HandoffRequest {
  return (
    record(v) &&
    typeof v.id === "string" &&
    v.id.length > 0 &&
    v.id.length <= 200 &&
    typeof v.reason === "string" &&
    v.reason.length <= 500 &&
    typeof v.source === "string" &&
    sources.has(v.source) &&
    typeof v.status === "string" &&
    statuses.has(v.status) &&
    timestamp(v.createdAt) &&
    timestamp(v.updatedAt) &&
    (v.toolCallId === undefined ||
      (typeof v.toolCallId === "string" && v.toolCallId.length <= 200)) &&
    (v.expiresAt === undefined || timestamp(v.expiresAt)) &&
    (v.finishedAt === undefined || timestamp(v.finishedAt)) &&
    (v.interruption === undefined || typeof v.interruption === "string") &&
    (v.status !== "waiting" || timestamp(v.expiresAt)) &&
    /*
     * A waiting request has a deadline; a taken one now carries its own idle deadline too (the
     * hour after which an abandoned takeover goes back to the Bot). Terminal requests must not.
     */
    (v.status === "waiting" ||
      v.status === "taken" ||
      v.expiresAt === undefined) &&
    (v.status === "waiting" || v.status === "taken"
      ? v.finishedAt === undefined
      : timestamp(v.finishedAt))
  );
}

function validate(value: unknown): StoredControl {
  if (
    !record(value) ||
    value.version !== 1 ||
    !["bot", "human"].includes(String(value.holder)) ||
    !timestamp(value.since) ||
    typeof value.resumeSnapshotRequired !== "boolean" ||
    typeof value.recoveryRequired !== "boolean" ||
    !Array.isArray(value.requests) ||
    value.requests.length > 33 ||
    !value.requests.every(validRequest) ||
    !record(value.aliases) ||
    Object.keys(value.aliases).length > 256 ||
    (value.currentRequestId !== undefined &&
      typeof value.currentRequestId !== "string")
  )
    throw new Error("Corrupt computer control state.");
  const ids = new Set(value.requests.map((r) => r.id));
  if (
    ids.size !== value.requests.length ||
    (value.currentRequestId !== undefined &&
      !ids.has(value.currentRequestId)) ||
    Object.entries(value.aliases).some(
      ([key, id]) => key.length > 200 || typeof id !== "string" || !ids.has(id),
    )
  )
    throw new Error("Corrupt computer control request history.");
  const current = value.requests.find((r) => r.id === value.currentRequestId);
  if (
    (current?.status === "taken" && value.holder !== "human") ||
    (value.requests.length > 0 && !current) ||
    (value.holder === "human" &&
      current?.status !== "taken" &&
      current?.status !== "cancelled") ||
    value.requests.some(
      (r) =>
        (r.status === "waiting" || r.status === "taken") &&
        r.id !== value.currentRequestId,
    )
  )
    throw new Error("Corrupt computer control ownership.");
  return value as StoredControl;
}

/** Atomic replacement outside Chromium's profile. Never salvage corrupt data as success. */
export function createControlStore(
  profilesDirectory: string,
  botId: string,
): ControlStore {
  if (!isPlainBotId(botId)) throw new Error("That is not a usable bot id.");
  const directory = join(profilesDirectory, ".control");
  const path = join(directory, `${botId}.json`);
  let queuedPayload: string | undefined;
  let queuedWaiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  let activeRun: Promise<{ error?: unknown }> | undefined;

  async function writeAtomic(payload: string): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${path}.${crypto.randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
        handle = undefined;
      }
      await rename(temporary, path);
    } finally {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      // A write or rename that fails must not leave the copy behind; after a rename it is gone.
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  function startDrain(): Promise<{ error?: unknown }> {
    const run = (async (): Promise<{ error?: unknown }> => {
      let lastError: unknown;
      let hasError = false;
      try {
        while (queuedPayload !== undefined) {
          const payload = queuedPayload;
          const waiters = queuedWaiters;
          queuedPayload = undefined;
          queuedWaiters = [];
          try {
            await writeAtomic(payload);
            lastError = undefined;
            hasError = false;
            for (const waiter of waiters) waiter.resolve();
          } catch (error) {
            lastError = error;
            hasError = true;
            for (const waiter of waiters) waiter.reject(error);
          }
        }
        return hasError ? { error: lastError } : {};
      } finally {
        activeRun = undefined;
      }
    })();
    activeRun = run;
    return run;
  }

  function enqueue(payload: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      queuedPayload = payload;
      queuedWaiters.push({ resolve, reject });
      if (!activeRun) startDrain();
    });
  }

  return {
    async load() {
      let contents: string;
      try {
        contents = await readFile(path, "utf8");
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error as { code?: unknown }).code === "ENOENT"
        )
          return undefined;
        throw error;
      }
      if (contents.length > 256_000)
        throw new Error("Computer control state exceeds its size limit.");
      return validate(JSON.parse(contents));
    },
    async save(state) {
      validate(state);
      const payload = JSON.stringify(state);
      return await enqueue(payload);
    },
    async flush() {
      while (activeRun) {
        const result = await activeRun;
        if ("error" in result && result.error !== undefined) {
          throw result.error;
        }
      }
    },
    pending() {
      return activeRun !== undefined || queuedPayload !== undefined;
    },
  };
}

/** Delete a Bot's handoff history. Only for a computer that is being deleted for good. */
export async function forgetControlState(
  profilesDirectory: string,
  botId: string,
): Promise<void> {
  if (!isPlainBotId(botId)) return;
  await rm(join(profilesDirectory, ".control", `${botId}.json`), {
    force: true,
  });
}
