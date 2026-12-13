import { AsyncLocalStorage } from "node:async_hooks";
import { type BaseEvent, EventType } from "@ag-ui/client";

/*
 * 一次执行一条记录。恢复执行沿用 runId，订阅者重连不另计。
 * 只记运行标识、结果、耗时与计数，排除消息内容、工具参数和用户身份。
 */

type RequestTiming = { at: number; marks: Map<string, number> };
const requests = new AsyncLocalStorage<RequestTiming>();
const runs = new AsyncLocalStorage<RunTimer>();
const clock = () => performance.now();

/** `/api/conversations/*` 进门时调用：这次请求之后发生的一切（包括 agent.run）都能读到进门时刻。 */
export function withRequestTiming<T>(run: () => T, at: number = clock()): T {
  return requests.run({ at, marks: new Map() }, run);
}

/** 在请求里打一个点（如个人记忆读完）；不在请求里时什么也不做。 */
export function markRequest(name: string, at: number = clock()): void {
  requests.getStore()?.marks.set(name, at);
}

export function markRunStage(stage: "assembled" | "sent"): void {
  runs.getStore()?.mark(stage);
}

export type RunTiming = {
  type: "run-timing";
  runId: string;
  outcome: "finished" | "error" | "cancelled" | "closed";
  /** 请求到达至执行器接手。后台回合可能没有请求。 */
  queueMs: number | null;
  /** 其中个人记忆 / 技能目录 / 预置技能这段读了多久。 */
  memoryMs: number | null;
  /** 执行器接手至工具组装完成，包含历史准备与核心路由。 */
  assembleMs: number | null;
  /** 工具组装好 → 提示词和消息拼好、交给远端。 */
  prepareMs: number | null;
  /** 交给执行内核至该内核发出 RUN_STARTED，不计客户端的提前受理回执。 */
  remoteStartMs: number | null;
  /** 交给远端 → 模型第一个字（TEXT_MESSAGE_CONTENT）。 */
  firstTokenMs: number | null;
  /** 交给远端 → 第一次工具调用开始。 */
  firstToolMs: number | null;
  /** 请求到达至首个文本事件。没有请求时从执行器接手算起。 */
  firstTextMs: number | null;
  /** 与 firstTextMs 使用同一起点，直到执行结束。 */
  totalMs: number;
  toolCalls: number;
};

/** 一轮的计时器：`mark` 打阶段点，`observe` 看流出去的事件，`finish` 出一行记录（只出一次）。 */
export class RunTimer {
  private readonly started: number;
  private readonly request: RequestTiming | undefined;
  private assembled?: number;
  private sent?: number;
  private remoteStarted?: number;
  private firstText?: number;
  private firstTool?: number;
  private toolCalls = 0;
  private done = false;

  constructor(
    private readonly runId: string,
    private readonly now: () => number = clock,
    request: RequestTiming | undefined = requests.getStore(),
  ) {
    this.request = request;
    this.started = now();
  }

  run<T>(execute: () => T): T {
    return runs.run(this, execute);
  }

  mark(stage: "assembled" | "sent"): void {
    if (stage === "assembled") this.assembled ??= this.now();
    else this.sent ??= this.now();
  }

  observe(event: BaseEvent): void {
    switch (event.type) {
      case EventType.RUN_STARTED:
        this.remoteStarted ??= this.now();
        break;
      case EventType.TEXT_MESSAGE_CONTENT:
      case EventType.TEXT_MESSAGE_CHUNK:
        this.firstText ??= this.now();
        break;
      case EventType.TOOL_CALL_START:
        this.firstTool ??= this.now();
        this.toolCalls += 1;
        break;
    }
  }

  finish(outcome: RunTiming["outcome"]): RunTiming | undefined {
    if (this.done) return undefined;
    this.done = true;
    const span = (from?: number, to?: number) =>
      from === undefined || to === undefined
        ? null
        : Math.max(0, Math.round(to - from));
    const memoryStart = this.request?.marks.get("memory-start");
    const memoryEnd = this.request?.marks.get("memory-end");
    const origin = this.request?.at ?? this.started;
    return {
      type: "run-timing",
      runId: this.runId,
      outcome,
      queueMs: span(this.request?.at, this.started),
      memoryMs: span(memoryStart, memoryEnd),
      assembleMs: span(this.started, this.assembled),
      prepareMs: span(this.assembled, this.sent),
      remoteStartMs: span(this.sent, this.remoteStarted),
      firstTokenMs: span(this.sent, this.firstText),
      firstToolMs: span(this.sent, this.firstTool),
      firstTextMs: span(origin, this.firstText),
      totalMs: span(origin, this.now()) ?? 0,
      toolCalls: this.toolCalls,
    };
  }
}
