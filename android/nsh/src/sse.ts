export type SseEvent = Record<string, unknown> & {
  type?: string;
  name?: string;
};

export function parseSseBlock(block: string): SseEvent | null {
  const data: string[] = [];
  for (const line of block.split(/\r\n|[\r\n]/)) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5);
    data.push(raw.startsWith(" ") ? raw.slice(1) : raw);
  }
  const payload = data.join("\n").trim();
  if (!payload || payload === "[DONE]") return null;
  return JSON.parse(payload) as SseEvent;
}

/** Incremental SSE parser. push() accepts decoded text and returns complete events. */
export function createSseParser() {
  let buffer = "";
  let previousEndedWithCR = false;
  const emit = (parts: readonly string[]): SseEvent[] => {
    const events: SseEvent[] = [];
    for (const part of parts) {
      if (!part.trim()) continue;
      const event = parseSseBlock(part);
      if (event) events.push(event);
    }
    return events;
  };
  return {
    push(text: string): SseEvent[] {
      if (!text) return [];
      // CR terminates a line immediately. A following LF may arrive in a later chunk.
      const chunk = previousEndedWithCR && text.startsWith("\n") ? text.slice(1) : text;
      previousEndedWithCR = text.endsWith("\r");
      buffer += chunk.replace(/\r\n?/g, "\n");
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";
      return emit(parts);
    },
    end(): SseEvent[] {
      const last = buffer;
      buffer = "";
      previousEndedWithCR = false;
      return emit([last]);
    },
  };
}

export type SseReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
};

/**
 * Drain an SSE byte stream through `createSseParser`, stopping cleanly as soon as
 * a terminal event is delivered or `signal` aborts without flushing trailing bytes.
 */
export async function consumeSseStream(options: {
  reader: SseReader;
  signal: AbortSignal;
  onEvent: (event: SseEvent) => void;
  isTerminal?: (event: SseEvent) => boolean;
}): Promise<{ terminal: boolean }> {
  const parser = createSseParser();
  const decoder = new TextDecoder();
  let terminal = false;
  const isTerminal =
    options.isTerminal ??
    ((event: SseEvent) =>
      event.type === "RUN_FINISHED" || event.type === "RUN_ERROR");
  const dispatch = (list: readonly SseEvent[]) => {
    for (const event of list) {
      if (options.signal.aborted || terminal) return;
      if (isTerminal(event)) {
        terminal = true;
      }
      options.onEvent(event);
    }
  };
  while (!options.signal.aborted && !terminal) {
    const { done, value } = await options.reader.read();
    if (done) break;
    if (value) {
      dispatch(parser.push(decoder.decode(value, { stream: true })));
    }
  }
  if (!options.signal.aborted && !terminal) {
    dispatch(parser.push(decoder.decode()));
  }
  if (!options.signal.aborted && !terminal) {
    dispatch(parser.end());
  }
  return { terminal };
}
