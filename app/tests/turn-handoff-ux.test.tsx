import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h, type ReactNode } from "react";
import type {
  MidTurnTriageInfo,
  ParallelTaskSummary,
  TriageCommittedAction,
  TriageOverrideAction,
} from "../../shared/interaction-protocol";

type Modules = {
  ChatTranscript: typeof import("../src/components/channels/chat-transcript").ChatTranscript;
  TurnHandoffChip: typeof import("../src/components/channels/transcript/turn-handoff-chip").TurnHandoffChip;
  UserTriageHint: typeof import("../src/components/channels/transcript/transcript-rows").UserTriageHint;
  StatusCheckOverlayRow: typeof import("../src/components/channels/transcript/transcript-rows").StatusCheckOverlayRow;
  ParallelTaskStrip: typeof import("../src/components/chat/parallel-task-strip").ParallelTaskStrip;
  TooltipProvider: typeof import("../src/components/ui/tooltip").TooltipProvider;
  applyInboxState: typeof import("../src/lib/conversations/thread-inbox").applyInboxState;
  queueMessage: typeof import("../src/lib/conversations/thread-inbox").queueMessage;
  statusOverlaysFor: typeof import("../src/lib/conversations/thread-inbox").statusOverlaysFor;
  turnHandoffsFor: typeof import("../src/lib/conversations/thread-inbox").turnHandoffsFor;
  resetQueuedMessages: typeof import("../src/lib/conversations/thread-inbox").resetQueuedMessages;
  ConversationSession: typeof import("../src/lib/chat/session-client").ConversationSession;
  extractStatusReplySnapshot: typeof import("../src/lib/chat/session-client").extractStatusReplySnapshot;
};

let mod: Modules;
let registeredHere = false;
const activeClients: QueryClient[] = [];
const realFetch = globalThis.fetch;

function createTestClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  activeClients.push(client);
  return client;
}

function Providers({ children }: { children?: ReactNode }) {
  return h(
    QueryClientProvider,
    { client: createTestClient() },
    h(mod.TooltipProvider, null, children),
  );
}

function userMsg(id: string, content: string): Message {
  return { id, role: "user", content } as Message;
}

function assistantMsg(id: string, content: string): Message {
  return { id, role: "assistant", content } as Message;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [transcript, handoffChip, rows, strip, tooltip, inbox, session] =
    await Promise.all([
      import("../src/components/channels/chat-transcript"),
      import("../src/components/channels/transcript/turn-handoff-chip"),
      import("../src/components/channels/transcript/transcript-rows"),
      import("../src/components/chat/parallel-task-strip"),
      import("../src/components/ui/tooltip"),
      import("../src/lib/conversations/thread-inbox"),
      import("../src/lib/chat/session-client"),
    ]);

  mod = {
    ChatTranscript: transcript.ChatTranscript,
    TurnHandoffChip: handoffChip.TurnHandoffChip,
    UserTriageHint: rows.UserTriageHint,
    StatusCheckOverlayRow: rows.StatusCheckOverlayRow,
    ParallelTaskStrip: strip.ParallelTaskStrip,
    TooltipProvider: tooltip.TooltipProvider,
    applyInboxState: inbox.applyInboxState,
    queueMessage: inbox.queueMessage,
    statusOverlaysFor: inbox.statusOverlaysFor,
    turnHandoffsFor: inbox.turnHandoffsFor,
    resetQueuedMessages: inbox.resetQueuedMessages,
    ConversationSession: session.ConversationSession,
    extractStatusReplySnapshot: session.extractStatusReplySnapshot,
  };
});

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  mod.resetQueuedMessages();
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  mod.resetQueuedMessages();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (registeredHere) GlobalRegistrator.unregister();
});

describe("TurnHandoffChip & calm interrupted marker", () => {
  test("renders pending, active, done, and stopped states with stop and inspect actions", async () => {
    const stoppedIds: string[] = [];
    const inspectedIds: string[] = [];

    const pendingView = render(
      h(
        Providers,
        null,
        h(mod.TurnHandoffChip, {
          kind: "demote_pending_safe_boundary",
          workerId: "w-1",
          workerTitle: "整理季度财报",
          onStopWorker: (id) => {
            stoppedIds.push(id);
          },
          onInspectWorker: (id) => {
            inspectedIds.push(id);
          },
        }),
      ),
    );
    expect(
      pendingView.getByTestId("turn-handoff-chip").getAttribute("data-handoff-state"),
    ).toBe("pending");
    expect(pendingView.getByTestId("turn-handoff-chip").textContent).toContain(
      "正在转入后台…",
    );
    fireEvent.click(pendingView.getByTestId("turn-handoff-inspect"));
    fireEvent.click(pendingView.getByTestId("turn-handoff-stop"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(inspectedIds).toEqual(["w-1"]);
    expect(stoppedIds).toEqual(["w-1"]);
    pendingView.unmount();

    const activeView = render(
      h(
        Providers,
        null,
        h(mod.TurnHandoffChip, {
          kind: "demoted_to_background",
          workerId: "w-1",
          workerTitle: "整理季度财报",
          worker: {
            id: "w-1",
            title: "整理季度财报",
            parentThreadId: "t-1",
            agentId: "a-1",
            status: "running",
            step: "正在汇总利润表",
            plan: [],
            summary: null,
            error: null,
            resultMessageId: null,
            createdAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            finishedAt: null,
            originKind: "demoted_turn",
          },
          onStopWorker: () => {},
        }),
      ),
    );
    expect(
      activeView.getByTestId("turn-handoff-chip").getAttribute("data-handoff-state"),
    ).toBe("active");
    expect(activeView.getByTestId("turn-handoff-chip").textContent).toContain(
      "已在后台继续",
    );
    expect(activeView.getByTestId("turn-handoff-chip").textContent).toContain(
      "正在汇总利润表",
    );
    activeView.unmount();

    const openedResults: string[] = [];
    const doneView = render(
      h(
        Providers,
        null,
        h(mod.TurnHandoffChip, {
          kind: "demoted_to_background",
          workerId: "w-1",
          workerTitle: "整理季度财报",
          worker: {
            id: "w-1",
            title: "整理季度财报",
            parentThreadId: "t-1",
            agentId: "a-1",
            status: "done",
            step: null,
            plan: [],
            summary: "已完成",
            error: null,
            resultMessageId: "msg-res-1",
            createdAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
          },
          onOpenResult: (id) => openedResults.push(id),
        }),
      ),
    );
    expect(
      doneView.getByTestId("turn-handoff-chip").getAttribute("data-handoff-state"),
    ).toBe("done");
    expect(doneView.queryByTestId("turn-handoff-stop")).toBeNull();
    fireEvent.click(doneView.getByTestId("turn-handoff-open-result"));
    expect(openedResults).toEqual(["msg-res-1"]);
  });

  test("renders calm interrupted marker with 15s reversible restore pill and zero error card in ChatTranscript", async () => {
    const overrides: Array<[string, TriageOverrideAction]> = [];
    const view = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: false,
          messages: [
            userMsg("u-a", "帮我重构整套构建脚本"),
            assistantMsg("a-a", "好的，我先检查根目录配置…"),
            userMsg("u-b", "先停下，改成 TypeScript"),
            assistantMsg("a-b", "收到，已切换为 TypeScript。"),
          ],
          turnHandoffs: new Map([
            [
              "u-a",
              {
                fromMessageId: "u-a",
                triggerMessageId: "u-b",
                kind: "interrupted" as const,
                canRestoreToBackground: true,
                overrideExpiresAt: Date.now() + 15_000,
                updatedAt: Date.now(),
              },
            ],
          ]),
          onTriageOverride: (messageId, override) => {
            overrides.push([messageId, override]);
          },
        }),
      ),
    );

    expect(view.queryByTestId("transcript-error-bubble")).toBeNull();
    const marker = view.getByTestId("turn-interrupted-marker");
    expect(marker.textContent).toContain("已由下方新消息打断");
    const restorePill = view.getByTestId("turn-restore-bg-pill");
    expect(restorePill.textContent).toContain("改放后台继续");

    fireEvent.click(restorePill);
    await act(async () => {
      await Promise.resolve();
    });
    expect(overrides).toEqual([["u-b", "restore_interrupted_to_background"]]);
  });
});

describe("UserTriageHint debounce & 8 canonical committedAction states", () => {
  test("debounces detecting state by 150ms so 0ms Tier-1 hits never flicker", async () => {
    const view = render(
      h(
        Providers,
        null,
        h(mod.UserTriageHint, {
          detectingDebounceMs: 40,
          triage: {
            messageId: "m-detect",
            status: "detecting",
          },
        }),
      ),
    );
    expect(view.queryByTestId("user-triage-hint")).toBeNull();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 65));
    });
    const hint = view.getByTestId("user-triage-hint");
    expect(hint.textContent).toContain("正在判断打断或转后台");
  });

  test("maps all 8 canonical TriageCommittedAction values and override pills cleanly", () => {
    const expected: Array<[TriageCommittedAction, string]> = [
      ["queued", "已加入待发队列"],
      ["steer_cut", "已打断上一轮"],
      ["safe_boundary_steer", "等待当前操作完成后"],
      ["demoted_current_to_background", "原任务已转后台"],
      ["demote_pending_safe_boundary", "当前步骤完成后原任务转后台"],
      ["delegated_new_to_background", "已派发独立后台任务"],
      ["status_replied", "已返回当前运行状态"],
      ["cancelled", "已停止当前任务"],
    ];

    for (const [committedAction, snippet] of expected) {
      const triage: MidTurnTriageInfo = {
        messageId: `m-${committedAction}`,
        status: "revision",
        committedAction,
        demotedTaskTitle: "查日志",
        canOverride: committedAction === "demoted_current_to_background",
        overrideAction:
          committedAction === "demoted_current_to_background"
            ? "stop_demoted_worker"
            : undefined,
      };
      const view = render(
        h(
          Providers,
          null,
          h(mod.UserTriageHint, {
            triage,
            onOverride: () => {},
          }),
        ),
      );
      const hint = view.getByTestId("user-triage-hint");
      expect(hint.textContent).toContain(snippet);
      if (committedAction === "demoted_current_to_background") {
        expect(view.getByTestId("triage-switch-pill").textContent).toBe(
          "停止后台任务",
        );
      }
      view.unmount();
    }
  });
});

describe("status_check transient overlay, zombie-demote guard, ParallelTaskStrip & pendingHandoffRun", () => {
  test("renders healthy status_check overlay with demote CTA, and hides demote CTA when suspectedStall=true", () => {
    const healthyView = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: true,
          messages: [userMsg("u-1", "分析全库依赖")],
          statusOverlays: [
            {
              id: "st-1",
              text: "你卡住了？",
              canDemote: true,
              createdAt: Date.now(),
              snapshot: {
                phase: "model_streaming",
                activeTools: [],
                elapsedMs: 22_000,
                msSinceLastEvent: 18_000,
                suspectedStall: false,
              },
            },
          ],
          onStopCurrentTurn: () => {},
          onDemoteCurrentTurn: () => {},
        }),
      ),
    );

    expect(healthyView.queryByTestId("transcript-error-bubble")).toBeNull();
    const overlay = healthyView.getByTestId("status-check-overlay");
    expect(overlay.getAttribute("data-suspected-stall")).toBe("false");
    expect(overlay.textContent).toContain("模型深度思考中");
    expect(healthyView.getByTestId("status-overlay-stop")).toBeTruthy();
    expect(healthyView.getByTestId("status-overlay-demote")).toBeTruthy();
    expect(healthyView.queryByTestId("status-overlay-stop-retry")).toBeNull();
    healthyView.unmount();

    const stalledView = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: true,
          messages: [userMsg("u-1", "分析全库依赖")],
          statusOverlays: [
            {
              id: "st-2",
              text: "卡住了吗",
              canDemote: true,
              createdAt: Date.now(),
              snapshot: {
                phase: "model_streaming",
                activeTools: [],
                elapsedMs: 75_000,
                msSinceLastEvent: 68_000,
                suspectedStall: true,
              },
            },
          ],
          onStopCurrentTurn: () => {},
          onDemoteCurrentTurn: () => {},
          onStopAndRetryStalled: () => {},
        }),
      ),
    );

    const stalledOverlay = stalledView.getByTestId("status-check-overlay");
    expect(stalledOverlay.getAttribute("data-suspected-stall")).toBe("true");
    expect(stalledOverlay.textContent).toContain("响应停滞");
    // Zombie-demote guard: NEVER offer demote when suspectedStall is true.
    expect(stalledView.queryByTestId("status-overlay-demote")).toBeNull();
    expect(stalledView.getByTestId("status-overlay-stop-retry")).toBeTruthy();
  });

  test("hydrates non-committed status_check overlay from GET /inbox across refreshes", () => {
    mod.applyInboxState("thread-st", {
      running: true,
      items: [
        {
          id: "st-inbox-1",
          status: "answered",
          kind: "message",
          routeStrategy: "status_check",
          statusSnapshot: {
            phase: "read_tool",
            activeTools: [
              { name: "read_file", effect: "read", status: "running" },
            ],
            elapsedMs: 12_000,
            msSinceLastEvent: 2_000,
            suspectedStall: false,
          },
          message: { content: "进度怎么样了？" },
        },
      ],
    });

    const overlays = mod.statusOverlaysFor("thread-st");
    expect(overlays).toHaveLength(1);
    expect(overlays[0]?.text).toBe("进度怎么样了？");
    expect(overlays[0]?.snapshot.phase).toBe("read_tool");
  });

  test("ParallelTaskStrip shows 主对话转入 badge for demoted_turn and jumps to demotedFromMessageId", () => {
    const jumped: string[] = [];
    const tasks: ParallelTaskSummary[] = [
      {
        id: "w-demoted",
        title: "排查线上日志",
        status: "running",
        step: "正在分析错误栈",
        originKind: "demoted_turn",
        demotedFromRunId: "run-a",
        demotedFromMessageId: "msg-orig-a",
        originMessageExcerpt: "帮我查一下今天的 500 错误",
      },
    ];

    const view = render(
      h(
        Providers,
        null,
        h(mod.ParallelTaskStrip, {
          defaultOpen: true,
          tasks,
          onJumpToMessage: (id) => jumped.push(id),
        }),
      ),
    );

    const badge = view.getByTestId("parallel-task-demoted-badge-w-demoted");
    expect(badge.textContent).toBe("主对话转入");
    fireEvent.click(view.getByTestId("parallel-task-jump-w-demoted"));
    expect(jumped).toEqual(["msg-orig-a"]);
  });

  test("ConversationSession latches and consumes pendingHandoffRun for zero-gap nextRunId reconnect", () => {
    const session = new mod.ConversationSession(
      "agent-1",
      "thread-handoff",
      "agent-1",
    );
    expect(session.peekPendingHandoffRun()).toBeNull();

    session.setPendingHandoffRun("run-next-42", "cmd-next-42");
    expect(session.peekPendingHandoffRun()?.nextRunId).toBe("run-next-42");
    expect(session.peekPendingHandoffRun()?.commandId).toBe("cmd-next-42");

    const consumed = session.consumePendingHandoffRun();
    expect(consumed?.nextRunId).toBe("run-next-42");
    expect(session.peekPendingHandoffRun()).toBeNull();
  });

  test("queueMessage defensively reads demotedWorker.{id,title} and top-level fromMessageId/fromRunId (D2)", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          queued: true,
          status: "delegated",
          committedAction: "demoted_current_to_background",
          fromMessageId: "msg-orig-a",
          fromRunId: "run-orig-a",
          demotedWorker: {
            id: "w-demote-9",
            title: "编译并运行全量测试",
            status: "queued",
            mode: "dsh_fork",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const outcome = await mod.queueMessage("thread-d2", "顺便查一下今天天气", "msg-b-9", {
      mode: "smart",
    });
    expect(outcome).toBe("queued");

    const handoff = mod.turnHandoffsFor("thread-d2").get("msg-orig-a");
    expect(handoff).toBeDefined();
    expect(handoff?.kind).toBe("demoted_to_background");
    expect(handoff?.workerId).toBe("w-demote-9");
    expect(handoff?.workerTitle).toBe("编译并运行全量测试");
    expect(handoff?.fromRunId).toBe("run-orig-a");
  });

  test("extractStatusReplySnapshot parses both nested statusSnapshot and flat status_reply payloads (D1)", () => {
    const flat = mod.extractStatusReplySnapshot({
      messageId: "m-flat",
      phase: "read_tool",
      activeTools: [{ name: "read_file", effect: "read", status: "running" }],
      elapsedMs: 14_000,
      msSinceLastEvent: 1_500,
      suspectedStall: false,
    });
    expect(flat).not.toBeNull();
    expect(flat?.phase).toBe("read_tool");
    expect(flat?.suspectedStall).toBe(false);

    const nested = mod.extractStatusReplySnapshot({
      messageId: "m-nested",
      text: "你卡住了？",
      statusSnapshot: {
        phase: "model_streaming",
        activeTools: [],
        elapsedMs: 65_000,
        msSinceLastEvent: 61_000,
        suspectedStall: true,
      },
    });
    expect(nested).not.toBeNull();
    expect(nested?.phase).toBe("model_streaming");
    expect(nested?.suspectedStall).toBe(true);
  });

  test("hides transient status_check overlay when conversation is idle (busy=false)", () => {
    const view = render(
      h(
        Providers,
        null,
        h(mod.ChatTranscript, {
          busy: false,
          messages: [userMsg("u-1", "分析全库依赖"), assistantMsg("a-1", "已完成。")],
          statusOverlays: [
            {
              id: "st-stale",
              text: "你卡住了？",
              canDemote: true,
              createdAt: Date.now(),
              snapshot: {
                phase: "model_streaming",
                activeTools: [],
                elapsedMs: 2_000,
                msSinceLastEvent: 500,
                suspectedStall: false,
              },
            },
          ],
          onStopCurrentTurn: () => {},
          onDemoteCurrentTurn: () => {},
        }),
      ),
    );
    expect(view.queryByTestId("status-check-overlay")).toBeNull();
  });
});
