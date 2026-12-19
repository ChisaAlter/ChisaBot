import { expect, test } from "nsh/test";
import { consumeSseStream, createSseParser, type SseEvent } from "./sse";

function chunkReader(chunks: readonly string[]) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    async read(): Promise<{ done: boolean; value?: Uint8Array }> {
      if (index >= chunks.length) return { done: true };
      const value = encoder.encode(chunks[index++]);
      return { done: false, value };
    },
  };
}

test("chat events survive every split across LF, CRLF and CR separators", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const stream = [
      ": keep-alive",
      'data: {"type":"TEXT_MESSAGE_CONTENT",',
      'data: "delta":"你好"}',
      "",
      'data: {"type":"RUN_FINISHED"}',
      "",
      "data: [DONE]",
      "",
      "",
    ].join(newline);
    for (let split = 0; split <= stream.length; split++) {
      const parser = createSseParser();
      const first = parser.push(stream.slice(0, split));
      const rest = parser.push(stream.slice(split));
      expect([...first, ...rest]).toEqual([
        { type: "TEXT_MESSAGE_CONTENT", delta: "你好" },
        { type: "RUN_FINISHED" },
      ]);
      expect(parser.end()).toEqual([]);
    }
  }
});

test("flushes an unterminated final event exactly once", () => {
  const parser = createSseParser();
  expect(parser.push('data: {"type":"RUN_ERROR"}')).toEqual([]);
  expect(parser.end()).toEqual([{ type: "RUN_ERROR" }]);
  expect(parser.end()).toEqual([]);
});

test("consumeSseStream stops on terminal event without parsing trailing malformed bytes", async () => {
  const seen: SseEvent[] = [];
  const abort = new AbortController();
  const result = await consumeSseStream({
    reader: chunkReader([
      'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"ok"}\n\n',
      'data: {"type":"RUN_FINISHED"}\n\ndata: {"truncated',
      'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"ignored"}\n\n',
    ]),
    signal: abort.signal,
    onEvent: (event) => seen.push(event),
  });
  expect(result.terminal).toBe(true);
  expect(seen).toEqual([
    { type: "TEXT_MESSAGE_CONTENT", delta: "ok" },
    { type: "RUN_FINISHED" },
  ]);
});

test("consumeSseStream flushes an unterminated terminal event at EOF and respects abort", async () => {
  const seen: SseEvent[] = [];
  const result = await consumeSseStream({
    reader: chunkReader(['data: {"type":"RUN_FINISHED"}']),
    signal: new AbortController().signal,
    onEvent: (event) => seen.push(event),
  });
  expect(result.terminal).toBe(true);
  expect(seen).toEqual([{ type: "RUN_FINISHED" }]);

  const abortedEvents: SseEvent[] = [];
  const abort = new AbortController();
  const abortedResult = await consumeSseStream({
    reader: chunkReader([
      'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"hi"}\n\ndata: {"truncated',
    ]),
    signal: abort.signal,
    onEvent: (event) => {
      abortedEvents.push(event);
      abort.abort();
    },
  });
  expect(abortedResult.terminal).toBe(false);
  expect(abortedEvents).toEqual([
    { type: "TEXT_MESSAGE_CONTENT", delta: "hi" },
  ]);
});
