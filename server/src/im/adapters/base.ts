import type { ImPlatform } from "../../../../shared/im";
import { backoffMs, errorText } from "../text";
import type {
  AdapterContext,
  ImAdapter,
  ImDeliveryReceipt,
  ImInbound,
  ImReply,
  WsLike,
} from "../types";

/**
 * 所有适配器共用的「连上 → 断了 → 退避 → 再连」循环。
 *
 * 子类只写 `runOnce()`：建一次连接，连接结束（断开 / 出错）时返回或抛错。`stop()` 会叫醒正在等待
 * 的退避，关掉当前连接，循环退出。连上超过 60 秒才算「稳定」，退避计数清零。
 */
export abstract class LoopAdapter implements ImAdapter {
  abstract readonly platform: ImPlatform;
  abstract readonly maxChunk: number;
  abstract readonly markdown: boolean;
  protected stopped = true;
  protected socket: WsLike | null = null;
  private attempt = 0;
  private wake: (() => void) | null = null;
  private loopDone: Promise<void> | null = null;
  protected connectedAt = 0;
  /** 去重：平台偶尔会重投同一条消息。 */
  private seen = new Map<string, number>();
  /** 正在等待落库受理的消息，避免并发重复投递绕过去重或提前 ACK。 */
  private inFlight = new Map<string, Promise<boolean>>();

  constructor(protected readonly ctx: AdapterContext) {}

  protected abstract runOnce(): Promise<void>;
  abstract send(reply: ImReply): Promise<ImDeliveryReceipt | undefined>;

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.loopDone = this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    try {
      this.socket?.close(1000, "stop");
    } catch {
      /* ignore: socket already closed */
    }
    this.socket = null;
    this.onStop();
    this.wake?.();
    await Promise.race([
      this.loopDone,
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }

  /** 子类的清理（心跳计时器等）。 */
  protected onStop() {}

  protected markConnected(account?: string | null, detail?: string | null) {
    this.connectedAt = Date.now();
    this.ctx.setStatus({
      state: "connected",
      account: account ?? null,
      detail: detail ?? null,
    });
  }

  /** 收到一条消息：去重后交给服务，返回是否受理成功（供需要延迟 ACK 的平台判断）。 */
  protected emit(
    message: ImInbound,
    options?: { throwOnError?: boolean },
  ): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    const id = message.messageId;
    if (id) {
      if (this.seen.has(id)) return Promise.resolve(true);
      const pending = this.inFlight.get(id);
      if (pending) {
        return options?.throwOnError ? pending : pending.catch(() => false);
      }
    }
    const work = Promise.resolve()
      .then(() => this.ctx.onMessage(message))
      .then(() => {
        if (this.stopped) return false;
        if (id) {
          const now = Date.now();
          this.seen.set(id, now);
          if (this.seen.size > 500) {
            for (const [key, at] of this.seen) {
              if (now - at > 10 * 60_000 || this.seen.size > 400)
                this.seen.delete(key);
              else break;
            }
          }
        }
        return true;
      })
      .finally(() => {
        if (id && this.inFlight.get(id) === work) {
          this.inFlight.delete(id);
        }
      });
    if (id) this.inFlight.set(id, work);
    if (options?.throwOnError) return work;
    return work.catch((error) => {
      this.ctx.log("warn", `处理平台消息出错：${errorText(error)}`);
      return false;
    });
  }

  private async loop() {
    while (!this.stopped) {
      this.ctx.setStatus({
        state: "connecting",
        detail: this.attempt ? `第 ${this.attempt + 1} 次连接…` : "正在连接…",
      });
      try {
        await this.runOnce();
        if (!this.stopped) this.ctx.log("warn", "连接断开了，稍后重连");
      } catch (error) {
        if (this.stopped) break;
        const text = errorText(error);
        this.ctx.log("error", `连接出错：${text}`);
        this.ctx.setStatus({ state: "error", detail: text });
      }
      this.onStop();
      if (this.stopped) break;
      if (this.connectedAt && Date.now() - this.connectedAt > 60_000)
        this.attempt = 0;
      this.connectedAt = 0;
      const wait = this.retryDelay(this.attempt++);
      await this.sleep(wait);
    }
  }

  /** 子类可以改退避（例如授权过期时等很久）。 */
  protected retryDelay(attempt: number) {
    return backoffMs(attempt);
  }

  protected sleep(ms: number) {
    if (this.ctx.sleep) return this.ctx.sleep(ms);
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  /**
   * 打开一个 WebSocket，返回一个在它关闭时结束的 Promise。握手 20 秒没完成算失败。
   * `onOpen` / `onMessage` 里抛的错会关掉连接、让 Promise 失败。
   *
   * 应用层活性看门狗（DS-Bot #4495 同族坑位）：传输层 ping/pong（guarded-socket liveness）只能证明
   * TCP 对端进程活着，证明不了对端的应用层还在正常工作——协议端事件循环卡死、应用层逻辑挂起时，
   * WS 库照样自动回 pong，连接看起来「活着」但事件永远不再到达。这里监听下行帧：连接开着、平台
   * 没有自己的下行心跳或事件、超过 {@link silenceTimeoutMs}（默认 15 分钟）一帧都没来时主动断开
   * 重连。有协议自带下行心跳的平台（Discord op11 / 飞书 pong / 企微 pong / Slack 持续的事件流）
   * 永远不会触发；真正静默的平台（OneBot、微信这类无应用层下行心跳的）15 分钟无消息重连一次，
   * 代价是几秒断线，收益是僵尸连接最坏 15 分钟自愈而不是挂几天丢光消息。
   */
  protected openSocket(
    url: string,
    handlers: {
      onOpen?: (socket: WsLike) => void | Promise<void>;
      onMessage: (data: unknown, socket: WsLike) => void | Promise<void>;
      binary?: boolean;
      headers?: Record<string, string>;
      /** 覆盖应用层静默判定阈值（毫秒）；传 0 或 Infinity 关闭看门狗。NaN 等非有限值回退默认。 */
      silenceTimeoutMs?: number;
    },
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let silenceWatch: ReturnType<typeof setInterval> | null = null;
      let lastInboundAt = Date.now();
      const silenceTimeoutMs = Number.isFinite(handlers.silenceTimeoutMs)
        ? Number(handlers.silenceTimeoutMs)
        : handlers.silenceTimeoutMs === Infinity
          ? 0
          : 15 * 60_000;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshake);
        if (silenceWatch) {
          clearInterval(silenceWatch);
          silenceWatch = null;
        }
        if (error) reject(error);
        else resolve();
      };
      let socket: WsLike;
      try {
        socket = this.ctx.ws(
          url,
          handlers.headers ? { headers: handlers.headers } : undefined,
        );
      } catch (error) {
        reject(error);
        return;
      }
      this.socket = socket;
      if (handlers.binary) socket.binaryType = "arraybuffer";
      const handshake = setTimeout(() => {
        try {
          socket.close();
        } catch {
          /* ignore: socket already closed */
        }
        finish(new Error("连接超时（20 秒没有握手成功）"));
      }, 20_000);
      const fail = (error: unknown) => {
        try {
          socket.close(4000, "error");
        } catch {
          /* ignore: socket already closed */
        }
        finish(error);
      };
      socket.onopen = () => {
        clearTimeout(handshake);
        if (silenceTimeoutMs > 0) {
          lastInboundAt = Date.now();
          // 检查间隔取阈值的 1/3（夹 [1s, 60s]）：阈值 15 分钟的生产配置每 60 秒看一次，
          // 测试用小阈值也能在 3 倍阈值内触发。间隔短于阈值不会误报——判定读的是 lastInboundAt。
          const intervalMs = Math.min(
            60_000,
            Math.max(1_000, Math.floor(silenceTimeoutMs / 3)),
          );
          silenceWatch = setInterval(() => {
            if (this.stopped || socket.readyState !== 1) return;
            const silentFor = Date.now() - lastInboundAt;
            if (silentFor > silenceTimeoutMs) {
              this.ctx.log(
                "warn",
                `连接 ${Math.round(silentFor / 60_000)} 分钟没有任何下行帧，按僵尸连接断开重连`,
              );
              try {
                socket.close(4000, "silence watchdog");
              } catch {
                /* ignore: socket already closed */
              }
              finish(new Error("连接长时间没有下行数据（疑似僵尸连接）"));
            }
          }, intervalMs);
          silenceWatch.unref?.();
        }
        Promise.resolve(handlers.onOpen?.(socket)).catch(fail);
      };
      socket.onmessage = (event) => {
        lastInboundAt = Date.now();
        Promise.resolve(handlers.onMessage(event.data, socket)).catch(
          (error) => {
            this.ctx.log("warn", `处理平台消息出错：${errorText(error)}`);
          },
        );
      };
      socket.onerror = () => {
        // 细节在随后的 close 里；有的运行时 error 之后不再发 close。
        setTimeout(() => finish(new Error("WebSocket 出错")), 1000);
      };
      socket.onclose = (event) => {
        if (this.socket === socket) this.socket = null;
        if (
          event?.code &&
          event.code !== 1000 &&
          event.code !== 1005 &&
          !this.stopped
        )
          finish(
            new Error(
              `连接被关闭（${event.code}${event.reason ? ` ${event.reason}` : ""}）`,
            ),
          );
        else finish();
      };
    });
  }

  protected sendJson(payload: unknown) {
    const socket = this.socket;
    if (socket?.readyState !== 1) throw new Error("还没有连上平台");
    socket.send(JSON.stringify(payload));
  }
}

/** WebSocket 收到的数据 → 字符串。 */
export function dataText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer)
    return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data))
    return new TextDecoder().decode(data as Uint8Array);
  return String(data);
}

/** WebSocket 收到的数据 → 字节。 */
export function dataBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(
      (data as Uint8Array).buffer,
      (data as Uint8Array).byteOffset,
      (data as Uint8Array).byteLength,
    );
  if (typeof data === "string") return new TextEncoder().encode(data);
  throw new Error("收到不认识的二进制数据");
}

export const randomId = () =>
  crypto.randomUUID().replace(/-/g, "").slice(0, 16);
