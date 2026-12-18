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
