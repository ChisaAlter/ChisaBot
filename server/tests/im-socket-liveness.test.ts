import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type AddressInfo,
  createServer as createNetServer,
  type Socket,
} from "node:net";
import { openGuardedSocket } from "../../shared/net/guarded-socket";
import { LoopAdapter } from "../src/im/adapters/base";
import { backoffMs } from "../src/im/text";
import type {
  AdapterContext,
  FetchLike,
  ImDeliveryReceipt,
  ImReply,
  WsLike,
} from "../src/im/types";

const WS_TEST_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function buildWsAccept(rawHead: string): string {
  const match = /^sec-websocket-key:\s*(.+)$/im.exec(rawHead);
  const key = (match?.[1] ?? "").trim();
  return createHash("sha1")
    .update(key + WS_TEST_GUID)
    .digest("base64");
}

/** 读出一个完整的 WS 帧（测试服务端最小解析：无分片、无掩码）。 */
function readFrame(buf: Buffer): {
  opcode: number;
  payload: Buffer;
  rest: Buffer;
} | null {
  if (buf.length < 2) return null;
  const opcode = (buf[0] ?? 0) & 0x0f;
  const masked = ((buf[1] ?? 0) & 0x80) !== 0;
  let length = (buf[1] ?? 0) & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buf.length < 4) return null;
    length = buf.readUInt16BE(2);
    offset = 4;
  }
  const maskLength = masked ? 4 : 0;
  if (buf.length < offset + maskLength + length) return null;
  const payload = Buffer.from(
    buf.subarray(offset + maskLength, offset + maskLength + length),
  );
  if (masked) {
    const key = buf.subarray(offset, offset + 4);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (payload[i] ?? 0) ^ (key[i & 3] ?? 0);
    }
  }
  return {
    opcode,
    payload,
    rest: Buffer.from(buf.subarray(offset + maskLength + length)),
  };
}

function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  }
  return Buffer.concat([header, payload]);
}

type TestServerHandle = {
  port: number;
  sockets: Set<Socket>;
  receivedFrames: { opcode: number; payload: Buffer }[];
  /** 服务端是否回 pong（模拟不回 pong 的僵尸对端）。 */
  answerPings: boolean;
  close(): Promise<void>;
};

/** 起一个最小 WS 服务端：完成握手，按 answerPings 决定是否回 pong，记录收到的帧。 */
async function startWsTestServer(options?: {
  answerPings?: boolean;
  onFrame?: (
    frame: { opcode: number; payload: Buffer },
    socket: Socket,
  ) => void;
}): Promise<TestServerHandle> {
  const handle: TestServerHandle = {
    port: 0,
    sockets: new Set(),
    receivedFrames: [],
    answerPings: options?.answerPings ?? true,
    close: async () => {
      for (const socket of handle.sockets) socket.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    },
  };
  const srv = createNetServer((socket) => {
    handle.sockets.add(socket);
    socket.on("close", () => handle.sockets.delete(socket));
    let handshaken = false;
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaken) {
        const mark = buf.indexOf("\r\n\r\n");
        if (mark < 0) return;
        const accept = buildWsAccept(buf.subarray(0, mark).toString("latin1"));
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        handshaken = true;
        buf = Buffer.from(buf.subarray(mark + 4));
      }
      for (;;) {
        const frame = readFrame(buf);
        if (!frame) break;
        buf = frame.rest;
        handle.receivedFrames.push({
          opcode: frame.opcode,
          payload: frame.payload,
        });
        if (frame.opcode === 0x9 && handle.answerPings) {
          socket.write(encodeServerFrame(0xa, frame.payload));
        }
        if (frame.opcode === 0x8) {
          socket.write(encodeServerFrame(0x8, frame.payload));
          socket.end();
        }
        options?.onFrame?.(
          { opcode: frame.opcode, payload: frame.payload },
          socket,
        );
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  handle.port = (srv.address() as AddressInfo).port;
  return handle;
}

function waitMs(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  stepMs = 25,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitMs(stepMs);
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）`);
}

describe("im socket liveness（DS-Bot #4495 传输层 ping/pong 保活 + 僵尸连接检测）", () => {
  test("传输层 ping：连接打开后按间隔发 ping 帧，对端回 pong 保持活性", async () => {
    const server = await startWsTestServer();
    try {
      const ws = openGuardedSocket(`ws://127.0.0.1:${server.port}/ws`, {
        allowPrivate: true,
        handshakeTimeoutMs: 2000,
        liveness: { pingIntervalMs: 80, timeoutMs: 1_000 },
      });
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("连接失败"));
      });
      // 等足够几个 ping 周期
      await waitFor(
        () => server.receivedFrames.filter((f) => f.opcode === 0x9).length >= 2,
        3000,
      );
      const pings = server.receivedFrames.filter((f) => f.opcode === 0x9);
      expect(pings.length).toBeGreaterThanOrEqual(2);
      // 连接应该仍然活着（服务端在回 pong）
      expect(ws.readyState).toBe(1);
      ws.close();
    } finally {
      await server.close();
    }
  });

  test("僵尸检测：对端不回 pong 且再无下行帧，超过 timeoutMs 后按 1006 断开", async () => {
    const server = await startWsTestServer({ answerPings: false });
    try {
      const closeEvent = await new Promise<{ code?: number }>(
        (resolve, reject) => {
          const ws = openGuardedSocket(`ws://127.0.0.1:${server.port}/ws`, {
            allowPrivate: true,
            handshakeTimeoutMs: 2000,
            liveness: { pingIntervalMs: 80, timeoutMs: 250 },
          });
          ws.onopen = () => {};
          ws.onerror = () => {};
          ws.onclose = (event) => resolve(event);
          setTimeout(
            () => reject(new Error("僵尸连接没有在预期时间内断开")),
            5000,
          );
        },
      );
      expect(closeEvent.code).toBe(1006);
    } finally {
      await server.close();
    }
  });

  test("下行数据帧重置活性时钟：有持续入站流量时不误判僵尸", async () => {
    const server = await startWsTestServer({
      answerPings: false, // 即使不回 pong
      onFrame: (frame, socket) => {
        // 每收到一个 ping 就主动推一个文本帧（应用层流量）
        if (frame.opcode === 0x9) {
          socket.write(encodeServerFrame(0x1, Buffer.from("event", "utf8")));
        }
      },
    });
    try {
      let closed = false;
      const ws = openGuardedSocket(`ws://127.0.0.1:${server.port}/ws`, {
        allowPrivate: true,
        handshakeTimeoutMs: 2000,
        liveness: { pingIntervalMs: 80, timeoutMs: 400 },
      });
      const opened = await new Promise<boolean>((resolve) => {
        ws.onopen = () => resolve(true);
        ws.onerror = () => resolve(false);
      });
      expect(opened).toBe(true);
      ws.onmessage = () => {};
      ws.onclose = () => {
        closed = true;
      };
      // 等远超 timeoutMs 的时间：因服务端持续推文本帧，不应判死
      await waitMs(900);
      expect(closed).toBe(false);
      expect(ws.readyState).toBe(1);
      ws.close();
    } finally {
      await server.close();
    }
  });

  test("liveness 参数 NaN/Infinity 归一化：非有限值不崩溃且回退默认", async () => {
    const server = await startWsTestServer();
    try {
      const ws = openGuardedSocket(`ws://127.0.0.1:${server.port}/ws`, {
        allowPrivate: true,
        handshakeTimeoutMs: 2000,
        // NaN interval 必须回退默认 60s，不能进 setInterval 形成 NaN 忙等；
        // Infinity timeout 必须回退 interval*2.5。
        liveness: {
          pingIntervalMs: Number.NaN,
          timeoutMs: Number.POSITIVE_INFINITY,
        },
      });
      const opened = await new Promise<boolean>((resolve) => {
        ws.onopen = () => resolve(true);
        ws.onerror = () => resolve(false);
      });
      expect(opened).toBe(true);
      // 默认 60s 间隔意味着 300ms 内不应该发出任何 ping
      await waitMs(300);
      const pings = server.receivedFrames.filter(
        (f) => f.opcode === 0x9,
      ).length;
      expect(pings).toBe(0);
      expect(ws.readyState).toBe(1);
      ws.close();
    } finally {
      await server.close();
    }
  });

  test("不配 liveness 时保持旧行为（不发 ping）", async () => {
    const server = await startWsTestServer();
    try {
      const ws = openGuardedSocket(`ws://127.0.0.1:${server.port}/ws`, {
        allowPrivate: true,
        handshakeTimeoutMs: 2000,
      });
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("连接失败"));
      });
      await waitMs(200);
      expect(server.receivedFrames.filter((f) => f.opcode === 0x9).length).toBe(
        0,
      );
      ws.close();
    } finally {
      await server.close();
    }
  });
});

describe("backoffMs NaN/Infinity 防护（DS-Bot #4495 retry 加固）", () => {
  test("正常输入仍在预期区间", () => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const ms = backoffMs(attempt, () => 0.5);
      expect(Number.isFinite(ms)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(800);
      expect(ms).toBeLessThanOrEqual(60_000);
    }
  });

  test("attempt 为 NaN / Infinity / 负数时回退为首次退避，不产生 NaN/Infinity 延迟", () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -5,
      1.5e300,
    ]) {
      const ms = backoffMs(bad);
      expect(Number.isFinite(ms)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(800);
      expect(ms).toBeLessThanOrEqual(60_000);
    }
  });

  test("random() 返回 NaN / Infinity / 越界值时延迟仍有限且有限", () => {
    for (const badRandom of [
      () => Number.NaN,
      () => Number.POSITIVE_INFINITY,
      () => -1,
      () => 1e300,
    ]) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const ms = backoffMs(attempt, badRandom);
        expect(Number.isFinite(ms)).toBe(true);
        expect(ms).toBeGreaterThanOrEqual(800);
        expect(ms).toBeLessThanOrEqual(60_000);
      }
    }
  });

  test("超大 attempt 不溢出（2**attempt 不会变 Infinity）", () => {
    const ms = backoffMs(10_000);
    expect(Number.isFinite(ms)).toBe(true);
    expect(ms).toBeLessThanOrEqual(60_000);
  });
});

/** 应用层静默看门狗测试：用假 socket 驱动 LoopAdapter.openSocket。 */
class FakeSocket implements WsLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sentFrames: unknown[] = [];

  send(data: unknown): void {
    this.sentFrames.push(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }

  openUp() {
    this.readyState = 1;
    queueMicrotask(() => this.onopen?.({}));
  }

  pushMessage(data: unknown) {
    this.onmessage?.({ data });
  }
}

class WatchdogHarnessAdapter extends LoopAdapter {
  readonly platform = "onebot" as const;
  readonly maxChunk = 3000;
  readonly markdown = false;

  openForTest(
    url: string,
    handlers: {
      onOpen?: (socket: WsLike) => void | Promise<void>;
      onMessage: (data: unknown, socket: WsLike) => void | Promise<void>;
      silenceTimeoutMs?: number;
    },
  ): Promise<void> {
    return this.openSocket(url, handlers);
  }

  protected async runOnce(): Promise<void> {}

  async send(_reply: ImReply): Promise<ImDeliveryReceipt | undefined> {
    return undefined;
  }

  setRunning(running: boolean) {
    this.stopped = !running;
  }
}

function makeCtx(ws: WsLike, logs?: { warn: string[] }): AdapterContext {
  return {
    connectionId: "im_test",
    config: {},
    secrets: {},
    log: (level, text) => {
      if (level === "warn") logs?.warn.push(text);
    },
    setStatus: () => {},
    onMessage: () => {},
    fetch: (async () => {
      throw new Error("unexpected fetch");
    }) as FetchLike,
    ws: () => ws,
  };
}

describe("LoopAdapter 应用层静默看门狗（DS-Bot #4495 僵尸连接检测）", () => {
  test("下行帧断流超过 silenceTimeoutMs 后断开并报僵尸连接", async () => {
    const socket = new FakeSocket();
    const logs = { warn: [] as string[] };
    const adapter = new WatchdogHarnessAdapter(makeCtx(socket, logs));
    adapter.setRunning(true);

    const done = adapter.openForTest("ws://example.invalid/ws", {
      silenceTimeoutMs: 150,
      onMessage: () => {},
    });
    socket.openUp();
    const outcome = await done.then(
      () => ({ error: null as string | null }),
      (error: Error) => ({ error: error.message }),
    );
    expect(outcome.error).toContain("僵尸连接");
    expect(logs.warn.some((line) => line.includes("没有任何下行帧"))).toBe(
      true,
    );
  }, 10_000);

  test("持续下行消息不会触发看门狗", async () => {
    const socket = new FakeSocket();
    const logs = { warn: [] as string[] };
    const adapter = new WatchdogHarnessAdapter(makeCtx(socket, logs));
    adapter.setRunning(true);

    let finished = false;
    const done = adapter
      .openForTest("ws://example.invalid/ws", {
        silenceTimeoutMs: 200,
        onMessage: () => {},
      })
      .then(
        () => {
          finished = true;
        },
        () => {
          finished = true;
        },
      );
    socket.openUp();
    // 在远超 silenceTimeoutMs 的窗口内持续推消息
    for (let i = 0; i < 8; i += 1) {
      await waitMs(80);
      socket.pushMessage(`msg-${i}`);
    }
    expect(finished).toBe(false);
    expect(socket.readyState).toBe(1);
    socket.close(1000, "done");
    await done;
  });

  test("silenceTimeoutMs 传 Infinity / 0 关闭看门狗，NaN 回退默认不崩溃", async () => {
    for (const silenceTimeoutMs of [Number.POSITIVE_INFINITY, 0]) {
      const socket = new FakeSocket();
      const adapter = new WatchdogHarnessAdapter(makeCtx(socket));
      adapter.setRunning(true);
      let finished = false;
      const done = adapter
        .openForTest("ws://example.invalid/ws", {
          silenceTimeoutMs,
          onMessage: () => {},
        })
        .then(
          () => {
            finished = true;
          },
          () => {
            finished = true;
          },
        );
      socket.openUp();
      await waitMs(250);
      expect(finished).toBe(false);
      socket.close(1000, "done");
      await done;
    }
    // NaN 回退默认 15 分钟：短时间不触发，也不崩溃
    const socket = new FakeSocket();
    const adapter = new WatchdogHarnessAdapter(makeCtx(socket));
    adapter.setRunning(true);
    let finished = false;
    const done = adapter
      .openForTest("ws://example.invalid/ws", {
        silenceTimeoutMs: Number.NaN,
        onMessage: () => {},
      })
      .then(
        () => {
          finished = true;
        },
        () => {
          finished = true;
        },
      );
    socket.openUp();
    await waitMs(150);
    expect(finished).toBe(false);
    socket.close(1000, "done");
    await done;
  });
});
