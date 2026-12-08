import { randomBytes, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { isPgliteUrl } from "../db/pglite-client";

export const HERMETIC_REPLAY_MODEL_ID = "replay-dsh-v1" as const;

export const HERMETIC_REPLAY_DIRECTIVES = [
  "STREAM_THINK",
  "PARALLEL_2",
  "APPROVAL_BOT",
  "CONFIRM_PURCHASE",
  "SLOW_STOP",
  "SLOW_HOLD",
  "FAST_OK",
] as const;

export type HermeticReplayDirective =
  (typeof HERMETIC_REPLAY_DIRECTIVES)[number];

export class HermeticReplayGateError extends Error {
  readonly code = "hermetic_replay_gate_refused" as const;

  constructor(message: string) {
    super(message);
    this.name = "HermeticReplayGateError";
  }
}

export type HermeticReplayGateInput = {
  environment: Readonly<Record<string, string | undefined>>;
  bindHost: string;
  databaseUrl: string;
  singleUser: boolean;
  hasAuth: boolean;
};

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "::1", "[::1]"]);

/**
 * 5 重 Fail-Closed 启动安全门禁：
 * 仅允许在显式 `CHISABOT_HERMETIC_REPLAY=1`、非生产环境、本机环回监听、
 * PGlite 独立沙盒数据库且无多用户 OAuth 鉴权的本地隔离环境中启用。
 */
export function validateHermeticReplayGate(input: HermeticReplayGateInput): {
  readonly enabled: true;
} {
  const rawFlag = input.environment.CHISABOT_HERMETIC_REPLAY?.trim();
  if (rawFlag !== "1") {
    throw new HermeticReplayGateError(
      'Refusing to boot: CHISABOT_HERMETIC_REPLAY must be set to exact "1" (unset it to disable hermetic replay).',
    );
  }

  const nodeEnv = (input.environment.NODE_ENV ?? "").trim().toLowerCase();
  if (nodeEnv === "production") {
    throw new HermeticReplayGateError(
      "Refusing to boot: CHISABOT_HERMETIC_REPLAY=1 is strictly forbidden when NODE_ENV=production.",
    );
  }

  const host = input.bindHost.trim();
  if (!LOOPBACK_BIND_HOSTS.has(host)) {
    throw new HermeticReplayGateError(
      `Refusing to boot: CHISABOT_HERMETIC_REPLAY=1 requires a loopback bindHost (127.0.0.1 or ::1), received "${input.bindHost}".`,
    );
  }

  if (!isPgliteUrl(input.databaseUrl)) {
    throw new HermeticReplayGateError(
      "Refusing to boot: CHISABOT_HERMETIC_REPLAY=1 requires an isolated pglite:// DATABASE_URL.",
    );
  }

  if (!input.singleUser || input.hasAuth) {
    throw new HermeticReplayGateError(
      "Refusing to boot: CHISABOT_HERMETIC_REPLAY=1 requires single-user mode with no OAuth/auth providers configured.",
    );
  }

  return { enabled: true };
}

const DIRECTIVE_PATTERN =
  /\[REPLAY:(STREAM_THINK|PARALLEL_2|APPROVAL_BOT|CONFIRM_PURCHASE|SLOW_STOP|SLOW_HOLD|FAST_OK)\]/i;

export function extractHermeticReplayDirective(
  text: string,
): HermeticReplayDirective | null {
  const match = DIRECTIVE_PATTERN.exec(text);
  if (!match?.[1]) return null;
  return match[1].toUpperCase() as HermeticReplayDirective;
}

export type StartHermeticReplayOptions = {
  gate?: HermeticReplayGateInput;
  apiKey?: string;
  streamStepMs?: number;
  slowTickMs?: number;
  slowMaxTicks?: number;
  holdTicks?: number;
};

export type HermeticReplayStats = {
  readonly requests: number;
  readonly aborted: number;
  readonly lastDirective: HermeticReplayDirective | null;
};

export type HermeticReplayHandle = {
  readonly baseUrl: string;
  readonly port: number;
  readonly apiKey: string;
  readonly modelId: typeof HERMETIC_REPLAY_MODEL_ID;
  readonly stats: () => HermeticReplayStats;
  readonly close: () => Promise<void>;
};

type ReplayMessage = {
  role?: unknown;
  content?: unknown;
};

type ReplayCompletionRequest = {
  model?: unknown;
  stream?: unknown;
  messages?: unknown;
};

const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const record = part as { type?: unknown; text?: unknown };
    if (typeof record.text === "string") {
      parts.push(record.text);
    }
  }
  return parts.join("\n");
}

function isNegativeResolutionText(text: string): boolean {
  return (
    text.includes("取消") ||
    text.includes("拒绝") ||
    /declined|denied|cancelled|canceled/i.test(text)
  );
}

function isApprovalOrQuestionResumeText(text: string): boolean {
  return (
    text.includes("ChisaBot 已恢复并完成以下获授权操作") ||
    text.startsWith("In response to your question:") ||
    text.includes("\nIn response to your question:")
  );
}

/**
 * 收集最后一个 `assistant` / `tool` 边界之后的全部尾部 `role === "user"` 消息（按最新→最旧排序），
 * 避免真实 DSH 在新会话首轮或审批续跑尾部追加的上下文/提醒消息遮蔽前面的 `[REPLAY:...]` 指令或恢复回执。
 */
function collectTrailingUserTexts(
  messages: readonly ReplayMessage[],
): string[] {
  const texts: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role === "assistant" || role === "tool") break;
    if (role === "user") {
      texts.push(extractMessageText(messages[i]?.content));
    }
  }
  return texts;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function extractBearerOrApiKeyFromHeaders(headers: Headers): string | null {
  const authHeader = headers.get("authorization");
  if (authHeader) {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (match?.[1]) return match[1];
  }
  const xApiKey = headers.get("x-api-key");
  if (xApiKey?.trim()) {
    return xApiKey.trim();
  }
  return null;
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function buildNonStreamingReplyText(
  messages: readonly ReplayMessage[],
): string {
  const combined = messages
    .map((msg) => extractMessageText(msg.content))
    .join("\n");
  if (
    combined.includes('"verdict"') &&
    combined.includes("needs_approval") &&
    combined.includes("preApproved")
  ) {
    return JSON.stringify({
      verdict: "needs_approval",
      preApproved: false,
      safety: "none",
      reason: "Hermetic replay auto-review requests explicit user approval.",
    });
  }
  if (combined.includes("selectSkills") || combined.includes("JSON array")) {
    return "[]";
  }
  return "离线回放摘要";
}

function readNodeRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        reject(new Error("Request body exceeded 4 MiB limit."));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

type BunServeInstance = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void;
};

type GlobalWithBunServe = {
  Bun?: {
    serve?: (options: {
      hostname: string;
      port: number;
      idleTimeout?: number;
      fetch: (request: Request) => Promise<Response> | Response;
    }) => BunServeInstance;
  };
};

export async function startHermeticReplayModelServer(
  options: StartHermeticReplayOptions = {},
): Promise<HermeticReplayHandle> {
  if (options.gate) {
    validateHermeticReplayGate(options.gate);
  }

  const apiKey =
    options.apiKey?.trim() ||
    `hermetic-replay-${randomBytes(24).toString("hex")}`;
  const streamStepMs = Math.max(0, options.streamStepMs ?? 180);
  const slowTickMs = Math.max(10, options.slowTickMs ?? 400);
  const slowMaxTicks = Math.max(2, options.slowMaxTicks ?? 150);
  const holdTicks = Math.max(2, options.holdTicks ?? 20);

  let requests = 0;
  let aborted = 0;
  let lastDirective: HermeticReplayDirective | null = null;
  let closePromise: Promise<void> | null = null;

  const activeStreams = new Set<AbortController>();
  const encoder = new TextEncoder();

  const buildStreamingResponse = (
    requestSignal: AbortSignal,
    model: string,
    messages: readonly ReplayMessage[],
  ): Response => {
    const streamController = new AbortController();
    activeStreams.add(streamController);
    let streamCompletedNormally = false;
    let countedAbort = false;

    const markAborted = () => {
      if (streamCompletedNormally) return;
      if (!countedAbort) {
        countedAbort = true;
        aborted += 1;
      }
      if (!streamController.signal.aborted) {
        streamController.abort();
      }
    };

    requestSignal.addEventListener("abort", markAborted, { once: true });
    if (requestSignal.aborted) {
      markAborted();
    }

    const chunkId = `chatcmpl-replay-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const writeSsePayload = (payload: unknown): boolean => {
          if (streamController.signal.aborted) return false;
          try {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
            );
            return true;
          } catch {
            markAborted();
            return false;
          }
        };

        const writeDone = (): boolean => {
          if (streamController.signal.aborted) return false;
          try {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            return true;
          } catch {
            markAborted();
            return false;
          }
        };

        const emitDelta = (
          delta: Record<string, unknown>,
          finishReason: "stop" | "tool_calls" | null = null,
        ): boolean =>
          writeSsePayload({
            id: chunkId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta,
                finish_reason: finishReason,
              },
            ],
          });

        const emitToolCallsAndFinish = (
          calls: ReadonlyArray<{
            name: string;
            args: Record<string, unknown>;
          }>,
        ): boolean => {
          for (let index = 0; index < calls.length; index += 1) {
            const call = calls[index];
            if (!call) continue;
            const callId = `call_replay_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
            const argText = JSON.stringify(call.args);
            const mid = Math.max(1, Math.floor(argText.length / 2));
            if (
              !emitDelta({
                tool_calls: [
                  {
                    index,
                    id: callId,
                    type: "function",
                    function: { name: call.name, arguments: "" },
                  },
                ],
              })
            ) {
              return false;
            }
            if (
              !emitDelta({
                tool_calls: [
                  {
                    index,
                    function: { arguments: argText.slice(0, mid) },
                  },
                ],
              })
            ) {
              return false;
            }
            if (
              !emitDelta({
                tool_calls: [
                  {
                    index,
                    function: { arguments: argText.slice(mid) },
                  },
                ],
              })
            ) {
              return false;
            }
          }
          if (!emitDelta({}, "tool_calls")) return false;
          if (
            !writeSsePayload({
              id: chunkId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [],
              usage: {
                prompt_tokens: 48,
                completion_tokens: 32,
                total_tokens: 80,
              },
            })
          ) {
            return false;
          }
          return writeDone();
        };

        const finishTextStream = (): boolean => {
          if (!emitDelta({}, "stop")) return false;
          if (
            !writeSsePayload({
              id: chunkId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [],
              usage: {
                prompt_tokens: 36,
                completion_tokens: 28,
                total_tokens: 64,
              },
            })
          ) {
            return false;
          }
          return writeDone();
        };

        try {
          if (!emitDelta({ role: "assistant" })) return;

          const lastMessage = messages.at(-1);
          const lastRole =
            typeof lastMessage?.role === "string" ? lastMessage.role : "";

          if (lastRole === "tool") {
            const trailingToolTexts: string[] = [];
            for (let i = messages.length - 1; i >= 0; i -= 1) {
              const msg = messages[i];
              if (msg?.role !== "tool") break;
              trailingToolTexts.push(extractMessageText(msg.content));
            }
            const combinedToolText = trailingToolTexts.join("\n");
            const replyChunks = isNegativeResolutionText(combinedToolText)
              ? ["收到，", "已按你的决定取消本次操作，未执行后续变更。"]
              : ["工具执行回执已确认，", "离线确定性回放回合已正常收尾。"];
            for (const text of replyChunks) {
              if (
                !(await abortableDelay(streamStepMs, streamController.signal))
              ) {
                return;
              }
              if (!emitDelta({ content: text })) return;
            }
            if (finishTextStream()) {
              streamCompletedNormally = true;
              controller.close();
            }
            return;
          }

          const trailingUserTexts = collectTrailingUserTexts(messages);
          const resumeText = trailingUserTexts.find(
            isApprovalOrQuestionResumeText,
          );
          if (resumeText !== undefined) {
            const replyChunks = isNegativeResolutionText(resumeText)
              ? ["已收到你的拒绝决定，", "本次受控操作已安全中止。"]
              : ["获授权操作已恢复并执行完成，", "当前会话状态已同步。"];
            for (const text of replyChunks) {
              if (
                !(await abortableDelay(streamStepMs, streamController.signal))
              ) {
                return;
              }
              if (!emitDelta({ content: text })) return;
            }
            if (finishTextStream()) {
              streamCompletedNormally = true;
              controller.close();
            }
            return;
          }

          let directive: HermeticReplayDirective = "FAST_OK";
          for (const text of trailingUserTexts) {
            const matched = extractHermeticReplayDirective(text);
            if (matched) {
              directive = matched;
              break;
            }
          }
          lastDirective = directive;

          switch (directive) {
            case "STREAM_THINK": {
              const reasoningFrames = [
                "正在解析离线回放指令，",
                "核对会话上下文与核心租约，",
                "校验本地 PGlite 沙盒隔离边界，",
                "生成多帧思维链流式脉冲，",
                "驱动灵动岛实时波形动画，",
                "思维链推演完成。",
              ];
              for (const frame of reasoningFrames) {
                if (
                  !(await abortableDelay(streamStepMs, streamController.signal))
                ) {
                  return;
                }
                if (!emitDelta({ reasoning_content: frame })) return;
              }
              const contentFrames = [
                "你好！",
                "这是由本机环回离线回放桩生成的",
                "确定性流式响应。",
                "本轮依次验证：",
                "灵动岛 live 态波形、",
                "多帧正文实时渲染、",
                "以及结束后的 done 到 idle 平滑归位。",
                "流式验收完成。",
              ];
              for (const frame of contentFrames) {
                if (
                  !(await abortableDelay(streamStepMs, streamController.signal))
                ) {
                  return;
                }
                if (!emitDelta({ content: frame })) return;
              }
              if (finishTextStream()) {
                streamCompletedNormally = true;
                controller.close();
              }
              return;
            }

            case "PARALLEL_2": {
              if (
                !(await abortableDelay(streamStepMs, streamController.signal))
              ) {
                return;
              }
              if (
                !emitDelta({
                  reasoning_content:
                    "准备并发委派两个后台回放子任务，以验证 380px 窄宽灵动岛活动词夹紧。",
                })
              ) {
                return;
              }
              if (
                emitToolCallsAndFinish([
                  {
                    name: "delegate_task",
                    args: {
                      title: "并行回放子任务 A",
                      task: "[REPLAY:SLOW_HOLD] 执行离线并行回放子任务 A 并保持运行态供窄宽测量。",
                      plan: ["初始化沙盒上下文", "保持运行态测量", "交回结果"],
                    },
                  },
                  {
                    name: "delegate_task",
                    args: {
                      title: "并行回放子任务 B",
                      task: "[REPLAY:SLOW_HOLD] 执行离线并行回放子任务 B 并保持运行态供窄宽测量。",
                      plan: ["校验隔离环境", "同步并行计数", "交回结果"],
                    },
                  },
                ])
              ) {
                streamCompletedNormally = true;
                controller.close();
              }
              return;
            }

            case "APPROVAL_BOT": {
              if (
                !(await abortableDelay(streamStepMs, streamController.signal))
              ) {
                return;
              }
              if (
                !emitDelta({
                  reasoning_content:
                    "准备调用内置 create_bot 工具触发真实审批门禁挂起。",
                })
              ) {
                return;
              }
              if (
                emitToolCallsAndFinish([
                  {
                    name: "create_bot",
                    args: {
                      name: "回放验证助手",
                      title: "离线审批门禁核验伙伴",
                      roleDescription:
                        "用于在本地隔离沙盒中验证真实审批门禁、灵动岛提醒态、顶带琥珀点与原地批准续跑。",
                    },
                  },
                ])
              ) {
                streamCompletedNormally = true;
                controller.close();
              }
              return;
            }

            case "CONFIRM_PURCHASE": {
              if (
                !(await abortableDelay(streamStepMs, streamController.signal))
              ) {
                return;
              }
              if (
                !emitDelta({
                  reasoning_content:
                    "准备调用内置 confirm_action(purchase) 触发真实确认卡片。",
                })
              ) {
                return;
              }
              if (
                emitToolCallsAndFinish([
                  {
                    name: "confirm_action",
                    args: {
                      category: "purchase",
                      title: "离线沙盒付款确认演练",
                      target: "127.0.0.1",
                      details: [
                        { label: "金额", value: "¥0.01（沙盒演练）" },
                        { label: "环境", value: "本地离线回放桩" },
                      ],
                    },
                  },
                ])
              ) {
                streamCompletedNormally = true;
                controller.close();
              }
              return;
            }

            case "SLOW_STOP": {
              if (
                !emitDelta({
                  reasoning_content:
                    "已进入慢速流式回放模式，等待点击停止按钮…",
                })
              ) {
                return;
              }
              if (
                !emitDelta({
                  content:
                    "【慢速流式回放已启动】当前正在持续输出局部片段，请点击停止按钮验证中断收敛与恢复扫盘：",
                })
              ) {
                return;
              }
              for (let tick = 1; tick <= slowMaxTicks; tick += 1) {
                if (
                  !(await abortableDelay(slowTickMs, streamController.signal))
                ) {
                  return;
                }
                if (!emitDelta({ content: ` [片段#${tick}]` })) return;
              }
              if (finishTextStream()) {
                streamCompletedNormally = true;
                controller.close();
              }
              return;
            }

            case "SLOW_HOLD": {
              if (
                !emitDelta({
                  reasoning_content: "后台并行子任务持续运行中…",
                })
              ) {
                return;
              }
              if (!emitDelta({ content: "后台回放子任务运行中" })) return;
              for (let tick = 1; tick <= holdTicks; tick += 1) {
                if (
                  !(await abortableDelay(slowTickMs, streamController.signal))
                ) {
                  return;
                }
                if (!emitDelta({ content: "·" })) return;
              }
              if (!emitDelta({ content: " 已完成。" })) return;
              if (finishTextStream()) {
                streamCompletedNormally = true;
                controller.close();
              }
              return;
            }

            case "FAST_OK": {
              if (
                !(await abortableDelay(streamStepMs, streamController.signal))
              ) {
                return;
              }
              if (!emitDelta({ reasoning_content: "快速校验当前会话通路。" })) {
                return;
              }
              if (
                !emitDelta({
                  content: "离线确定性快速回放成功，当前会话无锁死、无报错。",
                })
              ) {
                return;
              }
              if (finishTextStream()) {
                streamCompletedNormally = true;
                controller.close();
              }
              return;
            }
          }
        } finally {
          requestSignal.removeEventListener("abort", markAborted);
          activeStreams.delete(streamController);
        }
      },
      cancel() {
        markAborted();
        requestSignal.removeEventListener("abort", markAborted);
        activeStreams.delete(streamController);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        "x-accel-buffering": "no",
      },
    });
  };

  const handleRequest = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      return jsonResponse(200, { ok: true, model: HERMETIC_REPLAY_MODEL_ID });
    }

    const providedKey = extractBearerOrApiKeyFromHeaders(request.headers);
    if (providedKey !== apiKey) {
      return jsonResponse(401, {
        error: {
          message: "Invalid hermetic replay API key.",
          type: "invalid_request_error",
        },
      });
    }

    if (
      request.method === "GET" &&
      (url.pathname === "/v1/models" || url.pathname === "/models")
    ) {
      return jsonResponse(200, {
        object: "list",
        data: [
          {
            id: HERMETIC_REPLAY_MODEL_ID,
            object: "model",
            created: 1735689600,
            owned_by: "chisabot-hermetic-replay",
            context_window: 128_000,
            max_output_tokens: 16_384,
          },
        ],
      });
    }

    if (
      request.method === "POST" &&
      (url.pathname === "/v1/chat/completions" ||
        url.pathname === "/chat/completions")
    ) {
      const rawText = await request.text();
      if (Buffer.byteLength(rawText, "utf8") > MAX_REQUEST_BODY_BYTES) {
        return jsonResponse(400, {
          error: {
            message: "Request body exceeded 4 MiB limit.",
            type: "invalid_request_error",
          },
        });
      }
      let parsedBody: unknown;
      try {
        parsedBody = rawText.trim() ? JSON.parse(rawText) : {};
      } catch (error) {
        return jsonResponse(400, {
          error: {
            message:
              error instanceof Error
                ? error.message
                : "Invalid JSON request body.",
            type: "invalid_request_error",
          },
        });
      }
      requests += 1;
      const body =
        parsedBody && typeof parsedBody === "object"
          ? (parsedBody as ReplayCompletionRequest)
          : {};
      const model =
        typeof body.model === "string" && body.model.trim()
          ? body.model.trim()
          : HERMETIC_REPLAY_MODEL_ID;
      const messages = Array.isArray(body.messages)
        ? (body.messages as ReplayMessage[])
        : [];

      if (body.stream === true) {
        return buildStreamingResponse(request.signal, model, messages);
      }

      const content = buildNonStreamingReplyText(messages);
      return jsonResponse(200, {
        id: `chatcmpl-replay-${randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 24,
          completion_tokens: 12,
          total_tokens: 36,
        },
      });
    }

    return jsonResponse(404, {
      error: { message: `Not found: ${url.pathname}`, type: "not_found" },
    });
  };

  const bunServe = (globalThis as unknown as GlobalWithBunServe).Bun?.serve;
  if (typeof bunServe === "function") {
    const server = bunServe({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: handleRequest,
    });

    const close = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = Promise.resolve().then(() => {
        for (const controller of activeStreams) {
          controller.abort();
        }
        activeStreams.clear();
        server.stop(true);
      });
      return closePromise;
    };

    return {
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      port: server.port,
      apiKey,
      modelId: HERMETIC_REPLAY_MODEL_ID,
      stats: () => ({
        requests,
        aborted,
        lastDirective,
      }),
      close,
    };
  }

  const sockets = new Set<Socket>();
  const server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      const reqAbort = new AbortController();
      const onDisconnect = () => {
        if (!res.writableEnded) {
          reqAbort.abort();
        }
      };
      req.on("aborted", onDisconnect);
      res.on("close", onDisconnect);

      try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
          } else if (typeof value === "string") {
            headers.set(key, value);
          }
        }
        const method = req.method ?? "GET";
        const bodyBuf =
          method === "GET" || method === "HEAD"
            ? undefined
            : await readNodeRequestBody(req);
        const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
          method,
          headers,
          ...(bodyBuf ? { body: new Uint8Array(bodyBuf) } : {}),
          signal: reqAbort.signal,
        });

        const webRes = await handleRequest(webReq);
        const outHeaders: Record<string, string> = {};
        webRes.headers.forEach((v, k) => {
          outHeaders[k] = v;
        });
        res.writeHead(webRes.status, outHeaders);
        res.flushHeaders();

        if (!webRes.body) {
          res.end();
          return;
        }

        const reader = webRes.body.getReader();
        const onCloseCancel = () => {
          if (!res.writableEnded) {
            reqAbort.abort();
            void reader.cancel().catch(() => {});
          }
        };
        res.once("close", onCloseCancel);
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done || reqAbort.signal.aborted || res.destroyed) break;
            res.write(Buffer.from(value));
          }
        } finally {
          res.off("close", onCloseCancel);
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        }
      } catch (error) {
        if (!res.headersSent && !res.destroyed) {
          const errBody = JSON.stringify({
            error: {
              message:
                error instanceof Error
                  ? error.message
                  : "Internal replay error.",
              type: "server_error",
            },
          });
          res.writeHead(500, { "content-type": "application/json" });
          res.end(errBody);
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      } finally {
        req.off("aborted", onDisconnect);
        res.off("close", onDisconnect);
      }
    },
  );

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== "number") {
        reject(new Error("Hermetic replay server failed to bind an address."));
        return;
      }
      resolve(addr.port);
    });
  });

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolve) => {
      for (const controller of activeStreams) {
        controller.abort();
      }
      activeStreams.clear();
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      server.close(() => resolve());
    });
    return closePromise;
  };

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    apiKey,
    modelId: HERMETIC_REPLAY_MODEL_ID,
    stats: () => ({
      requests,
      aborted,
      lastDirective,
    }),
    close,
  };
}
