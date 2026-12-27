/**
 * 这一轮的流在浏览器这头断了，而不是模型出错（DESIGN.md §89，2026-10-16「模型老断」）。
 *
 * 线上实测（FRA 网关日志 + 执行账本）：两次「暂时连不上模型服务」里没有一次是模型的错——
 * 一次是部署重启了服务（nginx「upstream prematurely closed」），一次是用户电脑到 Cloudflare 的连接整条断了
 * （同一秒 /run 流和频道 WebSocket 一起断，2 秒后换了个边缘节点重连），服务器那一轮照常跑完。浏览器拿到的是
 * `TypeError: network error`，旧代码按关键词「network」翻成「暂时连不上模型服务」，还把发出去的话放回输入框。
 *
 * 现在：浏览器这头的连接断了，先问服务器这一轮还在不在跑——
 *   - 还在跑：什么都不报，接入同步（useConversationSync，§64）会自己接上、接着往下写；
 *   - 已经答完：把存下的回答读回来，也不报错；
 *   - 都不是（服务器重启了 / 一直连不上）：报「和 ChisaBot 的连接断了」，不再冤枉模型。
 *
 * DOG-01（2026-10-18 狗粮）：隧道 / 代理整段挂掉时，`/run`、sync、WebSocket 一起失败。旧逻辑按「服务重启」
 * 最多干等 75 秒——期间气泡在、无「停止」、无错误；一刷新气泡没了（根本没落到服务器）。所以：
 * 一旦连变化戳都问不到，用更短的「完全连不上」时限尽快报错并把字放回输入框；只有至少成功问到过一次
 * 服务器之后，才继续用长时限等重启。
 *
 * DOG-01 实机 FAIL（v0.1.18）：sync 仍 200，上面的 unreachable 路径根本进不去；乐观气泡 ~40s 无停止 /
 * 无错误，刷新消失。根因是 `/run` 被同线程的超大 connect 回放拖住（或 run 本身挂起）而不是「断网」。
 * 所以另加 SEND_WATCHDOG_MS：发消息后若 run 既未落库也未结束，超时后可见失败并恢复草稿。
 */

/** Submission may have reached durable admission, but its receipt could not be read. */
export class SendDeliveryUnknownError extends Error {
  constructor(
    message = "消息是否送达尚未确认，恢复连接后会继续核对。",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SendDeliveryUnknownError";
  }
}

/**
 * The server answered the admission POST with a refusal it decided itself — a structured JSON
 * error body. Unlike a connection drop this means the command was NOT accepted: there is no
 * receipt to look up, so polling GET /commands/<id> would 404 and misreport the outcome as
 * "delivery unknown". The message is the server's own sentence, prefixed so the person knows
 * this message was not received.
 *
 * `retryable` carries when the server said so (503 maintenance/quiesce, 429 concurrency);
 * the draft returns to the composer so the person can send it again when the service is back.
 */
export class SendRejectedError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly serverCode?: string;
  constructor(
    message: string,
    options: {
      status: number;
      retryable?: boolean;
      serverCode?: string;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "SendRejectedError";
    this.status = options.status;
    this.retryable = options.retryable === true;
    if (options.serverCode !== undefined) this.serverCode = options.serverCode;
  }
}

/**
 * Read a refused admission response into a `SendRejectedError`, or return null when the body
 * is not the server's structured JSON answer (an edge-served error page, a truncated body) —
 * in that case delivery is genuinely unknown and the receipt lookup must still run.
 */
export async function readSendRejection(response: Response): Promise<SendRejectedError | null> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return null;
  const body: unknown = await response.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    typeof (body as { error?: unknown }).error !== "string" ||
    !(body as { error: string }).error.trim()
  ) {
    return null;
  }
  const record = body as { error: string; code?: unknown };
  return new SendRejectedError(`消息没有被接收：${record.error}`, {
    status: response.status,
    retryable: response.status === 503 || response.status === 429,
    ...(typeof record.code === "string" && record.code
      ? { serverCode: record.code }
      : {}),
  });
}

/** 浏览器发起的请求 / 读流时连接断了（不是服务器发来的 RUN_ERROR，也不是用户按停止）。 */
export function isConnectionDrop(error: unknown): boolean {
  if (!error) return false;
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError") return false;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (/^HTTP (502|503|504|520|521|522|523|524|525|530)\b/.test(message))
    return true;
  if (/^HTTP \d{3}/.test(message)) return false;
  return /network ?error|failed to fetch|load failed|networkerror|network connection was lost|internet connection appears to be offline|err_([a-z]+_)*(network|connection|http2|quic|internet|tunnel|proxy|ssl|cert|timed_out|name_not_resolved)|tunnel_connection|bodystreambuffer|terminated|connection (reset|closed|lost)|socket hang up|econnreset|premature close|incomplete chunked/i.test(
    message,
  );
}

/** 断线后服务器那一轮也没了（多半是服务重启）时显示的话。 */
export const CONNECTION_LOST_REASON =
  "和 ChisaBot 服务器的连接断了，这一轮没做完（服务器可能刚重启）。再发一次，机器人会接着做。";

/**
 * 变化戳一路问不到（隧道 / 断网）：这句很可能根本没到服务器。比 CONNECTION_LOST_REASON 更直白，
 * 好让人重发而不是干等。
 */
export const SEND_UNREACHABLE_REASON =
  "连不上 ChisaBot 服务器，这句可能没发出去。请检查网络后重新发送。";

/**
 * 发出去之后既没有 `/run` 落库、promise 也一直不结束（主线程被大 connect 拖住、请求排队、
 * 或 runAgent 在 detach/ensure 里挂起）。比「断网」更贴切：网络可能是通的，但这句就是没发出去。
 */
export const SEND_HANG_REASON =
  "这句迟迟没发出去。请再发一次；若反复如此，试试刷新页面。";

/**
 * 消息已落库，但这一轮的回答一直不结束（模型挂起 / 流卡住）。
 * CR-P1-03：若第二次等待也不封顶，composer 会永远 busy。
 */
export const SEND_REPLY_HANG_REASON =
  "这句已经发出去了，但回答迟迟没回来。可以点停止，或刷新后再看。";

/** 发消息后等多久还没结束 / 没落库就改报错。略长于常见模型首字，远短于 40s 假成功。 */
export const SEND_WATCHDOG_MS = 12_000;

/** 已落库后继续等回答的上限。比 SEND_WATCHDOG_MS 长（模型可能慢），但仍封顶以免永久卡住。 */
export const SEND_REPLY_WATCHDOG_MS = 180_000;

/** 有 `lastProgressAt` 时重新看一次的粒度：一秒一次，够准，也不吵。 */
export const SEND_WATCHDOG_POLL_MS = 1_000;

/**
 * 和 `run` 赛跑：超时返回 `"timeout"`，run 先结束返回 `"done"`。
 * 不取消 run——调用方决定要不要 stop / 查落库；测的是「有没有在时限内给出结果」。
 *
 * `lastProgressAt`（2026-10-20，「运行命令」被 12 秒看门狗打断）：给了它，时限算的是**静默**而不是
 * 总时长。一轮里用浏览器做事是好几段 run 接力，中间那一段由浏览器里的工具执行（`computer_run_command`
 * 最长 600 秒），聊天这头一个字节都没有——按总时长算就会在工具干到一半时 `stopAgent()`，工具拿到
 * `signal is aborted without reason`，这一轮以「运行命令 这一步出错」收尾。按静默算：工具在跑、
 * 模型在写、工具结果在回来，都算有进展；真的什么都没动满 `timeoutMs` 才报挂起。
 *
 * 不给它时行为与以前完全一样（固定时限），既有调用方和测试不受影响。
 */
export function raceSendWatchdog<T>(
  run: Promise<T>,
  deps: {
    afterMs: (ms: number) => Promise<void>;
    timeoutMs?: number;
    /** 最近一次有进展的时刻（毫秒时间戳）。 */
    lastProgressAt?: () => number;
  },
): Promise<"done" | "timeout"> {
  const timeoutMs = deps.timeoutMs ?? SEND_WATCHDOG_MS;
  const progress = deps.lastProgressAt;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: "done" | "timeout") => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    void run.then(
      () => finish("done"),
      () => finish("done"),
    );
    if (!progress) {
      void deps.afterMs(timeoutMs).then(() => finish("timeout"));
      return;
    }
    const watch = async () => {
      while (!settled) {
        const silentFor = Date.now() - progress();
        const left = timeoutMs - silentFor;
        if (left <= 0) return finish("timeout");
        await deps.afterMs(Math.min(SEND_WATCHDOG_POLL_MS, left));
      }
    };
    void watch();
  });
}

/**
 * Pure decision for the send watchdog (DOG-01 / CR-P1-03 honesty).
 *
 * Guarantees the UI never treats a timed-out / unpersisted send as success:
 * - first race done → proceed (run settled; error path owns failures)
 * - first timeout + not persisted → hang (message likely never left; restore draft)
 * - first timeout + persisted + reply timeout → reply_hang (sent, but answer stuck)
 * - first timeout + persisted + reply done → proceed
 *
 * Automated tests assert these branches; browser E2E is optional.
 */
export type SendWatchdogDecision =
  | { kind: "proceed" }
  | {
      kind: "hang";
      reason: typeof SEND_HANG_REASON;
      budget: "SEND_HANG";
    }
  | {
      kind: "unverified";
      reason: typeof SEND_UNREACHABLE_REASON;
      budget: "SEND_UNREACHABLE";
    }
  | {
      kind: "reply_hang";
      reason: typeof SEND_REPLY_HANG_REASON;
      budget: "SEND_REPLY_HANG";
    };

/**
 * 「这句到没到服务器」的多证人合并（发送看门狗落库检查用）。
 * 证人一：messages 表里读到这条消息 id（普通回合落库）。
 * 证人二：服务端收件箱里躺着这条消息 id——正在回答时发来的消息走 join/排队路径，
 * 只进 chisabot_thread_inbox、不进 messages，光看证人一会把「已排队」误判成「没到」。
 * 任一证人确认在 → true；两边都读到、都没有 → false（真的没到）；
 * 有证人缺席（读失败）且没人确认 → null（不知道，按没确认处理）。
 */
export function sendReachedServer(witnesses: {
  /** messages 表读到了吗：true 有 / false 读到但没有 / null 没读到。 */
  stored: boolean | null;
  /** 收件箱里读到了吗：true 有 / false 读到但没有 / null 没读到。 */
  queued: boolean | null;
}): boolean | null {
  if (witnesses.stored === true || witnesses.queued === true) return true;
  if (witnesses.stored === false && witnesses.queued === false) return false;
  return null;
}

export function decideSendWatchdogAction(input: {
  firstRace: "done" | "timeout";
  /** Whether the optimistic user message id is in the server thread. null = check failed. */
  persisted: boolean | null;
  replyRace?: "done" | "timeout";
}): SendWatchdogDecision {
  if (input.firstRace === "done") return { kind: "proceed" };
  /*
   * 「没到」只在两个证人都读到、都确凿没有（false）时才敢断言。证人缺席（null）是「核实不了」，
   * 不是「没到」——请求可能只是还在路上（订阅前静默：上传 / 排队 / 服务端受理前处理 / 重启窗口），
   * 落地后服务端照常开跑，回答经同步落回屏幕时「没发出去」就是一句挂着不撤的谎话。
   * 这种情况如实说「可能没发出去」，由调用方的迟到对账在答案真的出现时撤卡。
   */
  if (input.persisted === false) {
    return {
      kind: "hang",
      reason: SEND_HANG_REASON,
      budget: "SEND_HANG",
    };
  }
  if (input.persisted === null) {
    return {
      kind: "unverified",
      reason: SEND_UNREACHABLE_REASON,
      budget: "SEND_UNREACHABLE",
    };
  }
  if (input.replyRace === "timeout") {
    return {
      kind: "reply_hang",
      reason: SEND_REPLY_HANG_REASON,
      budget: "SEND_REPLY_HANG",
    };
  }
  return { kind: "proceed" };
}

/** Reasons that must never be shown as a successful send (regression guard). */
export function isHonestSendFailureReason(reason: string): boolean {
  const hang =
    reason === SEND_HANG_REASON ||
    reason === SEND_REPLY_HANG_REASON ||
    reason === SEND_UNREACHABLE_REASON ||
    reason === CONNECTION_LOST_REASON;
  if (!hang) return false;
  // None of these may claim the turn succeeded.
  return !/已发送|发送成功|成功发出|sent successfully/i.test(reason);
}

export type DropOutcome = "continuing" | "finished" | "lost" | "unreachable";

export type SettleDeps = {
  /** 服务器说这条对话现在是否还在回答；连不上返回 null，不支持返回 "unsupported"。 */
  running: () => Promise<boolean | null | "unsupported">;
  /** 存下的对话里这一轮是不是已经有了完整回答；读不到返回 null。 */
  answered: () => Promise<boolean | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 最多等多久（服务重启要 30–60 秒才回来）。已成功问到过服务器之后才用这个。 */
  deadlineMs?: number;
  intervalMs?: number;
  /**
   * 变化戳一路问不到时最多等多久。比 deadline 短：隧道挂掉时不该按重启干等 75 秒。
   * 默认 10 秒（约 5 次探测）；已经成功问到过服务器后不再受这个限制。
   */
  unreachableMs?: number;
};

/** 断线之后，这一轮到底怎么样了。只读，不重发任何东西（设备命令绝不会因此再跑一遍）。 */
export async function settleDroppedTurn(
  deps: SettleDeps,
): Promise<DropOutcome> {
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const start = now();
  const deadline = start + (deps.deadlineMs ?? 75_000);
  const unreachableDeadline = start + (deps.unreachableMs ?? 10_000);
  const interval = deps.intervalMs ?? 2_000;
  /** 至少成功问到过一次变化戳（true/false）之后，才按重启长等。 */
  let sawServer = false;
  for (;;) {
    const running = await deps.running().catch(() => null);
    if (running === "unsupported") return "lost";
    if (running === true) {
      sawServer = true;
      return "continuing";
    }
    if (running === false) {
      sawServer = true;
      const answered = await deps.answered().catch(() => null);
      if (answered === true) return "finished";
      if (answered === false) return "lost";
      // answered === null：历史也读不到，当作短暂连不上，继续等。
    }
    const limit = sawServer
      ? deadline
      : Math.min(deadline, unreachableDeadline);
    if (now() + interval > limit) return sawServer ? "lost" : "unreachable";
    await sleep(interval);
  }
}

type StoredMessage = {
  id: string;
  role: string;
  content?: unknown;
  toolCalls?: unknown[];
};
const hasText = (content: unknown) =>
  typeof content === "string"
    ? content.trim().length > 0
    : Array.isArray(content) &&
      content.some(
        (part) =>
          typeof (part as { text?: unknown })?.text === "string" &&
          (part as { text: string }).text.trim(),
      );

/** 存下的对话里，`userMessageId` 之后最后一条是一段没有工具调用的回答 = 这一轮答完了。 */
export function storedTurnAnswered(
  messages: readonly StoredMessage[],
  userMessageId: string,
): boolean {
  const at = messages.findIndex((message) => message.id === userMessageId);
  if (at < 0) return false;
  const last = messages
    .slice(at + 1)
    .filter((message) => message.role !== "system")
    .at(-1);
  return (
    !!last &&
    last.role === "assistant" &&
    hasText(last.content) &&
    !(last.toolCalls?.length ?? 0)
  );
}

/**
 * Fire-and-forget budget beacon (PRD-P1-02). Server whitelists SEND_UNREACHABLE /
 * STREAM_DISCONNECT. Failures are ignored — we may already be offline.
 */
export function reportBudgetEvent(
  code:
    | "SEND_UNREACHABLE"
    | "STREAM_DISCONNECT"
    | "SEND_HANG"
    | "SEND_REPLY_HANG",
  fetchImpl: typeof fetch = fetch,
): void {
  try {
    void fetchImpl("/api/ops/budget", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      credentials: "include",
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}
