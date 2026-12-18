import { expect, test } from "nsh/test";
import { createSseParser } from "./sse";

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
