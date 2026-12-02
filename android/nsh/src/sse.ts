export type SseEvent = Record<string, unknown> & {
  type?: string;
  name?: string;
};

export function parseSseBlock(block: string): SseEvent | null {
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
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
  let events: SseEvent[] = [];
  const emit = (parts: readonly string[]): SseEvent[] => {
    for (const part of parts) {
      if (!part.trim()) continue;
      const event = parseSseBlock(part);
      if (event) events.push(event);
    }
    const ready = events;
    events = [];
    return ready;
  };
  return {
    push(text: string): SseEvent[] {
      buffer += text;
      const normalized = buffer.replace(/\r\n/g, "\n");
      const parts = normalized.split("\n\n");
      buffer = parts.pop() ?? "";
      return emit(parts);
    },
    end(): SseEvent[] {
      const normalized = buffer.replace(/\r\n/g, "\n");
      buffer = "";
      return emit(normalized.split("\n\n"));
    },
  };
}
