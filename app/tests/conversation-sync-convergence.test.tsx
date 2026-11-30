import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { Observable } from "rxjs";
import {
  applyIdleInboxTick,
  decideQuietRunProbeAction,
  type IdleInboxEpochState,
} from "@/components/channels/channel-chat";
import { useMotionRest } from "@/hooks/use-motion-rest";
import {
  ConversationSession,
  setLiveMessageText,
  stopLiveStreamActivity,
  useConversationSession,
  useLiveStreamActivity,
} from "@/lib/chat/session-client";
import type { ThreadActivity } from "@/lib/conversations/bot-thread";
import { isConnectionDrop } from "@/lib/conversations/connection-drop";
import {
  beginFrontendTool,
  resetFrontendToolActivity,
} from "@/lib/conversations/frontend-tool-activity";
import { sendLiveSteer } from "@/lib/conversations/side-threads";
import { queuedFor } from "@/lib/conversations/thread-inbox";
import {
  liveTailOf,
  STALE_STREAM_QUIET_MS,
  shouldForceDetachStaleStream,
  tailReplayPatch,
  useConversationSync,
} from "@/lib/conversations/use-conversation-sync";
import { settleReactWork } from "./settle-react-work";

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "http://localhost:3000/" });
  }
});

const originalFetch = globalThis.fetch;

afterEach(async () => {
  cleanup();
  globalThis.fetch = originalFetch;
  resetFrontendToolActivity();
  delete document.documentElement.dataset.motionRest;
  delete document.documentElement.dataset.pageHidden;
  await settleReactWork();
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) {
    await GlobalRegistrator.unregister();
  }
});

describe("useLiveStreamActivity contract", () => {
  test("updates streaming & lastActivityAt on delta/heartbeat and clears on stop/detach", async () => {
    const hook = renderHook(() => useLiveStreamActivity("t-activity"));
    expect(hook.result.current).toEqual({
      streaming: false,
      lastActivityAt: 0,
    });

    await act(async () => {
      setLiveMessageText("t-activity", "m-1", "你好");
      await settleReactWork();
    });
    expect(hook.result.current.streaming).toBe(true);
    const firstAt = hook.result.current.lastActivityAt;
    expect(firstAt).toBeGreaterThan(0);

    await act(async () => {
      stopLiveStreamActivity("t-activity");
      await settleReactWork();
    });
    expect(hook.result.current.streaming).toBe(false);
    expect(hook.result.current.lastActivityAt).toBe(firstAt);
  });
});

describe("useMotionRest pageHidden visibility contract", () => {
  test("sets data-page-hidden='1' only while document.visibilityState === 'hidden' and cleans up on visible/unmount", async () => {
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });

    function Probe() {
      useMotionRest(25);
      return null;
    }

    const view = render(<Probe />);
    expect(document.documentElement.dataset.pageHidden).toBeUndefined();

    // 前台静止超时后只打 motionRest，绝不打 pageHidden
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(document.documentElement.dataset.motionRest).toBe("1");
    expect(document.documentElement.dataset.pageHidden).toBeUndefined();

    // 标签页切到后台 -> 打上 data-page-hidden="1"
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(document.documentElement.dataset.pageHidden).toBe("1");

    // 切回前台 -> 立即清除 data-page-hidden
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(document.documentElement.dataset.pageHidden).toBeUndefined();

    // 隐藏态卸载也会清理 dataset
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(document.documentElement.dataset.pageHidden).toBe("1");
    view.unmount();
    expect(document.documentElement.dataset.pageHidden).toBeUndefined();
  });
});

describe("ConversationSession state machine hardening", () => {
  test("isLiveTurnRunning distinguishes real runs from synthetic connect replays", async () => {
    const session = new ConversationSession("bot-1", "t-live", "channel:live");
    let send!: (event: BaseEvent) => void;
    let complete!: () => void;
    let onSubscribed!: () => void;
    const subscribed = new Promise<void>((resolve) => {
      onSubscribed = resolve;
    });
    const proto = ConversationSession.prototype as unknown as {
      connect: (input: RunAgentInput) => Observable<BaseEvent>;
    };
    const connectSpy = spyOn(proto, "connect").mockImplementation(
      () =>
        new Observable<BaseEvent>((observer) => {
          send = (event) => observer.next(event);
          complete = () => observer.complete();
          onSubscribed();
        }),
    );
    try {
      const connecting = session.connectAgent();
      await subscribed;
      expect(session.isRunning).toBe(true);
      // 纯回放 connect 尚未见到真实业务 run，不算 live turn
      expect(session.isLiveTurnRunning).toBe(false);

      await act(async () => {
        send({
          type: "RUN_STARTED",
          threadId: "t-live",
          runId: "connect:t-live:1",
        } as BaseEvent);
      });
      expect(session.isLiveTurnRunning).toBe(false);

      // 切换到服务端真实活跃回合后变为 true
      await act(async () => {
        send({
          type: "CUSTOM",
          name: "chisabot.execution",
          value: { runId: "run-real-1" },
        } as BaseEvent);
      });
      expect(session.isLiveTurnRunning).toBe(true);

      await act(async () => {
        send({
          type: "RUN_FINISHED",
          threadId: "t-live",
          runId: "run-real-1",
        } as BaseEvent);
        complete();
        await connecting;
      });
      expect(session.isLiveTurnRunning).toBe(false);
    } finally {
      connectSpy.mockRestore();
    }
  });

  test("useConversationSession re-renders consumers when isLiveTurnRunning flips on chisabot.execution and terminal events", async () => {
    let send!: (event: BaseEvent) => void;
    let complete!: () => void;
    let onSubscribed!: () => void;
    const subscribed = new Promise<void>((resolve) => {
      onSubscribed = resolve;
    });
    const proto = ConversationSession.prototype as unknown as {
      connect: (input: RunAgentInput) => Observable<BaseEvent>;
    };
    const connectSpy = spyOn(proto, "connect").mockImplementation(
      () =>
        new Observable<BaseEvent>((observer) => {
          send = (event) => observer.next(event);
          complete = () => observer.complete();
          onSubscribed();
        }),
    );

    let capturedAgent: ConversationSession | null = null;
    function LiveProbe() {
      const { agent } = useConversationSession({
        agentId: "channel:live-rerender",
        runtimeAgentId: "bot-1",
        threadId: "t-live-rerender",
      });
      capturedAgent = agent;
      return (
        <span data-testid="live-turn">
          {agent.isLiveTurnRunning ? "live" : "idle"}
        </span>
      );
    }

    try {
      const view = render(<LiveProbe />);
      await settleReactWork();
      expect(view.getByTestId("live-turn").textContent).toBe("idle");
      expect(capturedAgent).not.toBeNull();

      let connecting!: Promise<unknown>;
      await act(async () => {
        connecting = (capturedAgent as ConversationSession).connectAgent();
        await subscribed;
      });
      expect(view.getByTestId("live-turn").textContent).toBe("idle");

      await act(async () => {
        send({
          type: "RUN_STARTED",
          threadId: "t-live-rerender",
          runId: "connect:t-live-rerender:1",
        } as BaseEvent);
      });
      expect(view.getByTestId("live-turn").textContent).toBe("idle");

      // chisabot.execution 翻转 isLiveTurnRunning -> true 时必须立即触发 React 重渲
      await act(async () => {
        send({
          type: "CUSTOM",
          name: "chisabot.execution",
          value: { runId: "run-real-2" },
        } as BaseEvent);
      });
      expect(view.getByTestId("live-turn").textContent).toBe("live");

      // RUN_FINISHED 翻转 isLiveTurnRunning -> false 时立即重渲回 idle
      await act(async () => {
        send({
          type: "RUN_FINISHED",
          threadId: "t-live-rerender",
          runId: "run-real-2",
        } as BaseEvent);
      });
      expect(view.getByTestId("live-turn").textContent).toBe("idle");

      await act(async () => {
        complete();
        await connecting;
      });
    } finally {
      connectSpy.mockRestore();
    }
  });

  test("admitted SSE premature EOF without RUN_FINISHED emits connection-drop error", async () => {
    const session = new ConversationSession("bot-1", "t-eof", "channel:eof");
    const encoder = new TextEncoder();
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "RUN_STARTED",
                threadId: "t-eof",
                runId: "run-eof-1",
              })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "TEXT_MESSAGE_START",
                messageId: "a-eof",
                role: "assistant",
              })}\n\n`,
            ),
          );
          // 模拟代理提前断流，无 RUN_FINISHED / RUN_ERROR
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-chisabot-command-id": "u-eof",
          "x-chisabot-run-id": "run-eof-1",
        },
      });
    }) as unknown as typeof fetch;

    let observedError: unknown = null;
    await new Promise<void>((resolve) => {
      session
        .run({
          threadId: "t-eof",
          runId: "r-1",
          messages: [{ id: "u-eof", role: "user", content: "hi" }],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        } as RunAgentInput)
        .subscribe({
          error: (err) => {
            observedError = err;
            resolve();
          },
          complete: () => resolve(),
        });
    });

    expect(observedError).toBeInstanceOf(Error);
    expect(isConnectionDrop(observedError)).toBe(true);
  });

  test("stop() detaches active run synchronously after confirmation", async () => {
    const session = new ConversationSession("bot-1", "t-stop", "channel:stop");
    const detachSpy = spyOn(session, "detachActiveRun").mockResolvedValue(
      undefined,
    );
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ stopped: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    try {
      const result = await session.stop();
      expect(result).toEqual({ stopped: true });
      expect(detachSpy).toHaveBeenCalledTimes(1);
    } finally {
      detachSpy.mockRestore();
    }
  });
});

describe("tailReplayPatch & SSE + /sync stale convergence", () => {
  test("tailReplayPatch preserves existing text on TEXT_MESSAGE_START and appends only beyond prefix", () => {
    const existing = [
      { id: "u1", role: "user", content: "hi" },
      { id: "a1", role: "assistant", content: "已经输出的文字" },
    ];
    const tail = liveTailOf(existing);

    // START 不清空现有 content
    const onStart = tailReplayPatch(
      { type: "TEXT_MESSAGE_START", messageId: "a1" },
      existing,
      tail,
    );
    expect(onStart?.messages).toBeUndefined();
    expect(onStart?.stopPropagation).toBe(true);

    // 重放前缀仍在已有内容内：不改动 messages
    const onPrefix = tailReplayPatch(
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: "已经输出" },
      existing,
      tail,
    );
    expect(onPrefix?.messages).toBeUndefined();
    expect(onPrefix?.stopPropagation).toBe(true);

    // 超过已有前缀后无缝续写，绝不双拼
    const onBeyond = tailReplayPatch(
      {
        type: "TEXT_MESSAGE_CONTENT",
        messageId: "a1",
        delta: "的文字，继续补全",
      },
      existing,
      tail,
    );
    expect(onBeyond?.messages?.find((m) => m.id === "a1")?.content).toBe(
      "已经输出的文字，继续补全",
    );
  });

  test("shouldForceDetachStaleStream requires >10s silence, 2 idle strikes, and no active frontend tools", () => {
    expect(
      shouldForceDetachStaleStream({
        agentRunning: true,
        connecting: false,
        activityRunning: false,
        silentMs: STALE_STREAM_QUIET_MS - 1,
        consecutiveIdleTicks: 1,
        frontendToolsActive: false,
      }),
    ).toEqual({ detach: false, nextIdleTicks: 0 });

    expect(
      shouldForceDetachStaleStream({
        agentRunning: true,
        connecting: false,
        activityRunning: false,
        silentMs: STALE_STREAM_QUIET_MS + 1000,
        consecutiveIdleTicks: 0,
        frontendToolsActive: false,
      }),
    ).toEqual({ detach: false, nextIdleTicks: 1 });

    expect(
      shouldForceDetachStaleStream({
        agentRunning: true,
        connecting: false,
        activityRunning: false,
        silentMs: STALE_STREAM_QUIET_MS + 1000,
        consecutiveIdleTicks: 1,
        frontendToolsActive: false,
      }),
    ).toEqual({ detach: true, nextIdleTicks: 2 });

    // 本地前端工具运行中绝不误杀
    expect(
      shouldForceDetachStaleStream({
        agentRunning: true,
        connecting: false,
        activityRunning: false,
        silentMs: STALE_STREAM_QUIET_MS + 50_000,
        consecutiveIdleTicks: 5,
        frontendToolsActive: true,
      }),
    ).toEqual({ detach: false, nextIdleTicks: 0 });
  });

  test("useConversationSync triggers detachActiveRun and onStaleDetach after 2 idle /sync ticks when silent >10s", async () => {
    let listener: ((activity: ThreadActivity) => void) | null = null;
    let detached = 0;
    let staleDetached = 0;
    const oldTs = Date.now() - STALE_STREAM_QUIET_MS - 2_000;
    const agent = {
      isRunning: true,
      messages: [],
      lastActivityTimestamp: () => oldTs,
      subscribe() {
        return { unsubscribe() {} };
      },
      detachActiveRun: async () => {
        detached += 1;
        agent.isRunning = false;
      },
    };
    const originalNow = Date.now;
    let fakeNow = oldTs;
    Date.now = () => fakeNow;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ running: false, items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    try {
      renderHook(
        () =>
          useConversationSync(
            "t-stale",
            agent as never,
            async () => {},
            (cb) => {
              listener = cb;
              return () => {
                listener = null;
              };
            },
            {
              onStaleDetach: () => {
                staleDetached += 1;
              },
            },
          ),
        { wrapper },
      );

      // 推进时间超过 10s
      fakeNow = oldTs + STALE_STREAM_QUIET_MS + 500;
      const idleActivity: ThreadActivity = {
        threadId: "t-stale",
        seq: "1",
        running: false,
        workers: "0",
        inbox: "0",
      };

      // 前端工具在跑时不触发
      const endTool = beginFrontendTool(fakeNow);
      await act(async () => {
        listener?.(idleActivity);
        listener?.(idleActivity);
      });
      expect(detached).toBe(0);
      endTool(fakeNow);

      // 无前端工具时：第 1 次计数为 1，第 2 次触发 detach + onStaleDetach
      await act(async () => {
        listener?.(idleActivity);
      });
      expect(detached).toBe(0);
      await act(async () => {
        listener?.(idleActivity);
        await settleReactWork();
      });
      expect(detached).toBe(1);
      expect(staleDetached).toBe(1);
    } finally {
      Date.now = originalNow;
    }
  });
});

describe("threadLive epoch convergence, quiet-run probe, and side-drawer queue sync", () => {
  test("applyIdleInboxTick converges threadLive to false in steady idle and drops stale out-of-order responses", () => {
    let live = false;
    const pendingFetches: {
      epoch: number;
      resolve: (running: boolean) => void;
    }[] = [];
    let state: IdleInboxEpochState = { wasRunning: undefined, epoch: 0 };

    // 1. 收到 running: true
    state = applyIdleInboxTick(
      state,
      true,
      (v) => {
        live = v;
      },
      () => {},
    );
    expect(live).toBe(true);

    // 2. 边沿 running: false -> 发起 inboxState(epoch=2)
    state = applyIdleInboxTick(
      state,
      false,
      (v) => {
        live = v;
      },
      (epoch) => {
        pendingFetches.push({
          epoch,
          resolve: (running) => {
            if (epoch === state.epoch) live = running;
          },
        });
      },
    );
    expect(pendingFetches).toHaveLength(1);

    // 3. 稳态 running: false -> 递增 epoch=3 并直接将 live 收敛为 false
    state = applyIdleInboxTick(
      state,
      false,
      (v) => {
        live = v;
      },
      () => {},
    );
    expect(live).toBe(false);

    // 4. 乱序迟到的旧响应 running: true 被 epoch 丢弃，绝不锁死 live
    pendingFetches[0]?.resolve(true);
    expect(live).toBe(false);
  });

  test("decideQuietRunProbeAction handles continue, finished, retry, and 3-strike unreachable", () => {
    expect(decideQuietRunProbeAction(true, 2)).toEqual({
      kind: "continue",
      nextUnanswered: 0,
    });
    expect(decideQuietRunProbeAction(false, 1)).toEqual({
      kind: "finished",
      nextUnanswered: 0,
    });
    expect(decideQuietRunProbeAction(null, 0)).toEqual({
      kind: "retry",
      nextUnanswered: 1,
    });
    expect(decideQuietRunProbeAction(null, 1)).toEqual({
      kind: "retry",
      nextUnanswered: 2,
    });
    expect(decideQuietRunProbeAction(null, 2)).toEqual({
      kind: "unreachable",
      nextUnanswered: 3,
    });
  });

  test("sendLiveSteer syncs main thread inbox queue immediately", async () => {
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        return new Response(
          JSON.stringify({
            queued: true,
            status: "queued",
            steerAction: "next-step",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          running: true,
          items: [
            {
              id: "side-steer-1",
              status: "queued",
              kind: "message",
              deliveryMode: "steer",
              message: { content: "从旁白来的插话" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const result = await sendLiveSteer(
      "t-side-sync",
      "从旁白来的插话",
      "side-steer-1",
    );
    expect(result.kind).toBe("queued");
    await settleReactWork();
    expect(queuedFor("t-side-sync").map((item) => item.id)).toEqual([
      "side-steer-1",
    ]);
  });
});
