import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { FeishuAdapter } from "../src/im/adapters/feishu";
import {
  decodeFrame,
  encodeFrame,
  type FeishuFrame,
  headerOf,
} from "../src/im/feishu-proto";
import type {
  AdapterContext,
  FetchLike,
  ImInbound,
  WsLike,
} from "../src/im/types";

class InMemoryWs implements WsLike {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: Uint8Array[] = [];

  send(data: string | Uint8Array): void {
    this.sent.push(
      typeof data === "string" ? new TextEncoder().encode(data) : data,
    );
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  receive(bytes: Uint8Array) {
    this.onmessage?.({ data: bytes });
  }
}

describe("im/feishu-proto protobuf codec (fast-check + edge cases)", () => {
  test("fast-check round-trips arbitrary frames including 64-bit varints and negative int32", () => {
    const headerArb = fc.record({
      key: fc.string({ maxLength: 32 }),
      value: fc.string({ maxLength: 64 }),
    });
    const frameArb: fc.Arbitrary<FeishuFrame> = fc.record({
      SeqID: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }),
      LogID: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }),
      service: fc.integer({ min: -2147483648, max: 2147483647 }),
      method: fc.integer({ min: -2147483648, max: 2147483647 }),
      headers: fc.array(headerArb, { maxLength: 8 }),
      payloadEncoding: fc.option(fc.string({ maxLength: 16 }), {
        nil: undefined,
      }),
      payloadType: fc.option(fc.string({ maxLength: 24 }), { nil: undefined }),
      payload: fc.option(fc.uint8Array({ maxLength: 128 }), { nil: undefined }),
      LogIDNew: fc.option(fc.string({ maxLength: 32 }), { nil: undefined }),
    });

    fc.assert(
      fc.property(frameArb, (frame) => {
        const encoded = encodeFrame(frame);
        const decoded = decodeFrame(encoded);
        expect(decoded.SeqID).toBe(frame.SeqID);
        expect(decoded.LogID).toBe(frame.LogID);
        expect(decoded.service).toBe(frame.service);
        expect(decoded.method).toBe(frame.method);
        expect(decoded.headers).toEqual(frame.headers);
        expect(decoded.payloadEncoding).toBe(frame.payloadEncoding);
        expect(decoded.payloadType).toBe(frame.payloadType);
        expect(decoded.LogIDNew).toBe(frame.LogIDNew);
        if (frame.payload === undefined) {
          expect(decoded.payload).toBeUndefined();
        } else {
          expect(Array.from(decoded.payload ?? [])).toEqual(
            Array.from(frame.payload),
          );
        }
        for (const h of frame.headers) {
          const first = frame.headers.find((item) => item.key === h.key);
          expect(headerOf(decoded, h.key)).toBe(first?.value);
        }
      }),
      { numRuns: 150 },
    );
  });

  test("skips unknown protobuf wire types (0, 1, 2, 5) and rejects unknown wire, truncated buffers, and overlong varints", () => {
    const base = encodeFrame({
      SeqID: 9n,
      LogID: 10n,
      service: -5,
      method: 1,
      headers: [{ key: "type", value: "event" }],
    });
    // Append unknown fields using single-byte varint tags (field numbers 10..13 <= 15):
    // field 10 wire 0 (varint 1), field 11 wire 1 (8 bytes), field 12 wire 2 (len 2), field 13 wire 5 (4 bytes)
    const unknownFields = new Uint8Array([
      (10 << 3) | 0,
      0x01,
      (11 << 3) | 1,
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      (12 << 3) | 2,
      2,
      0xaa,
      0xbb,
      (13 << 3) | 5,
      9,
      10,
      11,
      12,
    ]);
    const combined = new Uint8Array(base.length + unknownFields.length);
    combined.set(base, 0);
    combined.set(unknownFields, base.length);
    const decoded = decodeFrame(combined);
    expect(decoded.SeqID).toBe(9n);
    expect(decoded.service).toBe(-5);
    expect(headerOf(decoded, "type")).toBe("event");

    // Unknown wire type 3 (single-byte tag for field 14) -> throws
    expect(() => decodeFrame(new Uint8Array([(14 << 3) | 3]))).toThrow(
      "不认识的类型",
    );

    // Truncated varint -> throws
    expect(() => decodeFrame(new Uint8Array([0x08, 0x80]))).toThrow("被截断");

    // Truncated length-delimited payload -> throws
    expect(() =>
      decodeFrame(new Uint8Array([(8 << 3) | 2, 10, 1, 2, 3])),
    ).toThrow("被截断");

    // Overlong varint (> 70 bits of continuation bytes) -> throws
    expect(() =>
      decodeFrame(
        new Uint8Array([
          0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80,
          0x80, 0x01,
        ]),
      ),
    ).toThrow("整数太长");
  });
});

describe("im/adapters/feishu fragment reassembly, pong interval, and biz_rt acks", () => {
  test("reassembles out-of-order fragments, evicts >10s stale fragments, updates pong interval, and sends 200/500 biz_rt acks", async () => {
    const received: ImInbound[] = [];
    let socket!: InMemoryWs;

    const fakeFetch: FetchLike = async (url) => {
      if (url.includes("/auth/v3/tenant_access_token/internal")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "tok", expire: 7200 }),
          { status: 200 },
        );
      }
      if (url.includes("/bot/v3/info")) {
        return new Response(
          JSON.stringify({
            code: 0,
            bot: { app_name: "TestBot", open_id: "ou_bot" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/callback/ws/endpoint")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              URL: "wss://feishu.local/ws?service_id=42",
              ClientConfig: { PingInterval: 60 },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected url ${url}`);
    };

    const ctx: AdapterContext = {
      connectionId: "im_fs_test",
      config: { appId: "cli_test" },
      secrets: { appSecret: "sec_test" },
      log: () => {},
      setStatus: () => {},
      onMessage: (inbound) => {
        received.push(inbound);
      },
      fetch: fakeFetch,
      ws: () => {
        socket = new InMemoryWs();
        queueMicrotask(() => socket.onopen?.());
        return socket;
      },
    };

    const adapter = new FeishuAdapter(ctx);
    await adapter.start();

    const realDateNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      // Wait for fake socket to open
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(socket).toBeDefined();

      // 1. Pong frame updates pingInterval
      socket.receive(
        encodeFrame({
          SeqID: 1n,
          LogID: 1n,
          service: 42,
          method: 0,
          headers: [{ key: "type", value: "pong" }],
          payload: new TextEncoder().encode(JSON.stringify({ PingInterval: 95 })),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((adapter as unknown as { pingInterval: number }).pingInterval).toBe(
        95_000,
      );

      // 2. Stale incomplete fragment gets evicted once > 10s elapses
      socket.receive(
        encodeFrame({
          SeqID: 2n,
          LogID: 2n,
          service: 42,
          method: 1,
          headers: [
            { key: "type", value: "event" },
            { key: "message_id", value: "stale-frag" },
            { key: "sum", value: "2" },
            { key: "seq", value: "0" },
          ],
          payload: new TextEncoder().encode('{"partial":'),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Advance clock by 11 seconds so stale-frag is evicted on next multi-part arrival
      fakeNow += 11_000;

      // 3. Out-of-order 2-part event reassembly (seq=1 arrives before seq=0) -> 200 ack with biz_rt
      const fullPayload = new TextEncoder().encode(
        JSON.stringify({
          header: { event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
            message: {
              message_id: "om_reassembled",
              chat_type: "p2p",
              chat_id: "oc_1",
              message_type: "text",
              content: JSON.stringify({ text: "hello from fragments" }),
            },
          },
        }),
      );
      const mid = Math.floor(fullPayload.length / 2);
      const part0 = fullPayload.subarray(0, mid);
      const part1 = fullPayload.subarray(mid);

      socket.receive(
        encodeFrame({
          SeqID: 3n,
          LogID: 3n,
          service: 42,
          method: 1,
          headers: [
            { key: "type", value: "event" },
            { key: "message_id", value: "frag-msg-1" },
            { key: "sum", value: "2" },
            { key: "seq", value: "1" },
          ],
          payload: part1,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Stale fragment was evicted
      expect(
        (adapter as unknown as { fragments: Map<string, unknown> }).fragments.has(
          "stale-frag",
        ),
      ).toBe(false);
      // Not yet complete -> no ack sent yet
      expect(socket.sent).toHaveLength(0);

      socket.receive(
        encodeFrame({
          SeqID: 4n,
          LogID: 4n,
          service: 42,
          method: 1,
          headers: [
            { key: "type", value: "event" },
            { key: "message_id", value: "frag-msg-1" },
            { key: "sum", value: "2" },
            { key: "seq", value: "0" },
          ],
          payload: part0,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 15));

      expect(received).toHaveLength(1);
      expect(received[0]?.text).toBe("hello from fragments");
      expect(socket.sent).toHaveLength(1);
      const ackOk = decodeFrame(socket.sent[0] ?? new Uint8Array());
      expect(headerOf(ackOk, "biz_rt")).toBeDefined();
      expect(JSON.parse(new TextDecoder().decode(ackOk.payload))).toEqual({
        code: 200,
      });

      // 4. Malformed JSON event payload -> sends 500 biz_rt ack without crashing
      socket.receive(
        encodeFrame({
          SeqID: 5n,
          LogID: 5n,
          service: 42,
          method: 1,
          headers: [
            { key: "type", value: "event" },
            { key: "message_id", value: "bad-json-1" },
            { key: "sum", value: "1" },
            { key: "seq", value: "0" },
          ],
          payload: new TextEncoder().encode("{not-valid-json"),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(socket.sent).toHaveLength(2);
      const ackErr = decodeFrame(socket.sent[1] ?? new Uint8Array());
      expect(headerOf(ackErr, "biz_rt")).toBeDefined();
      expect(JSON.parse(new TextDecoder().decode(ackErr.payload))).toEqual({
        code: 500,
      });
    } finally {
      Date.now = realDateNow;
      await adapter.stop();
    }
  });
});
