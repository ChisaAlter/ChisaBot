export type SseFrame = {
  id?: string;
  event?: string;
  data: string;
  comment?: boolean;
};

export const SSE_RECONNECT_DELAYS_MS = [0, 100, 250] as const;

export function parseSseBlock(block: string): SseFrame | null {
  const lines = block.replace(/\r\n?/g, "\n").split("\n");
  const dataLines: string[] = [];
  let id: string | undefined;
  let event: string | undefined;
  let sawComment = false;
  for (const line of lines) {
    if (line.startsWith(":")) {
      sawComment = true;
      continue;
    }
    if (!line) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      dataLines.push(value);
    } else if (field === "id") {
      if (!value.includes("\0")) id = value;
    } else if (field === "event") {
      event = value;
    }
  }
  if (dataLines.length === 0 && id === undefined && event === undefined) {
    return sawComment ? { data: "", comment: true } : null;
  }
  return {
    ...(id !== undefined ? { id } : {}),
    ...(event !== undefined ? { event } : {}),
    data: dataLines.join("\n"),
    ...(sawComment && dataLines.length === 0 ? { comment: true } : {}),
  };
}

export async function readSseStream(
  response: Response,
  options: {
    signal?: AbortSignal;
    onFrame: (frame: SseFrame) => void;
  },
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const decoder = new TextDecoder();
    let buffer = "";
    const emit = (block: string) => {
      const frame = parseSseBlock(block);
      if (frame) options.onFrame(frame);
    };
    while (!options.signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const normalized = buffer.replace(/\r\n?/g, "\n");
      const parts = normalized.split("\n\n");
      buffer = parts.pop() ?? "";
      for (const part of parts) emit(part);
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const part of buffer.replace(/\r\n?/g, "\n").split("\n\n")) {
        if (part.trim().length > 0) emit(part);
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* reader already released */
    }
  }
}

function parseNumericEventId(id: string): bigint | null {
  return /^\d+$/.test(id) ? BigInt(id) : null;
}

/** Applies each SSE event id at most once, even when a reconnect replays a suffix. */
export class SseEventDeduper {
  private lastId: string | null = null;
  private lastNumericId: bigint | null = null;
  private readonly seen = new Set<string>();

  constructor(private readonly maxSeen = 2048) {}

  get lastEventId(): string | null {
    return this.lastId;
  }

  accept(id: string | undefined): boolean {
    if (id === undefined || id === "") return true;
    if (this.seen.has(id)) return false;
    const numeric = parseNumericEventId(id);
    if (
      numeric !== null &&
      this.lastNumericId !== null &&
      numeric <= this.lastNumericId
    ) {
      return false;
    }
    this.seen.add(id);
    this.lastId = id;
    if (numeric !== null) this.lastNumericId = numeric;
    if (this.seen.size > this.maxSeen) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }

  reset(): void {
    this.lastId = null;
    this.lastNumericId = null;
    this.seen.clear();
  }
}

export function isResyncRequiredEvent(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const record = event as { type?: unknown; name?: unknown };
  return record.type === "CUSTOM" && record.name === "chisabot.resync_required";
}

export class SseReplayUnavailableError extends Error {
  readonly code = "SSE_REPLAY_UNAVAILABLE";

  constructor(readonly reason?: string) {
    super(
      `premature close: SSE replay unavailable${reason ? ` (${reason})` : ""}; resync required`,
    );
    this.name = "SseReplayUnavailableError";
  }
}

export function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
