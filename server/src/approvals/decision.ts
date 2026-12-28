import { isToolConfirmationJudged } from "../confirmations/context";
import type { ConfirmCheck, ConfirmOutcome } from "../confirmations/service";
import { isApprovalExecution } from "./execution-context";
import type { ApprovalCandidate, ApprovalGate, ApprovalPermit } from "./types";
import { ApprovalRefusedError, currentApprovalContext } from "./types";

/**
 * 权限判定的唯一入口（「这个动作能不能做」）。
 *
 * 三条链路，固定顺序，各管一件事——调用方只走这一条路，不再自己拼顺序或自己判断「要不要问」：
 *
 * 1. 边界 `action_policy`（CEL 规则，`computer/policy.ts`，由 `computer/gateway.ts` 与
 *    `plugins/store/policy-store.ts` 先算）：硬性禁止 / 放行。先于一切；拒绝就是拒绝，确认卡与
 *    审批都不能覆盖它。它只回答「规则允不允许」，从不「问人」。
 * 2. 确认 `confirmations`（`confirmations/service.ts` 的 `check()` / `pageAction()` /
 *    `computerAction()`，工具外层是 `confirmations.wrap`）：用户偏好与用户规则，按类别
 *    （对外发消息、删除、付款购买、操作你的电脑、添加连接器）决定要不要出聊天里的「确认卡」。
 *    它不判断安全底线、审批规则与审批级别。
 * 3. 审批 `approvalService.gate`（`approvals/*`）：安全底线、团队 / 个人规则、自动复核、
 *    审批级别、会话授权、用户先前拒绝过的等价动作。放行 / 审批请求（审批卡）/ 交给用户亲自做 / 拒绝。
 *
 * 顺序与优先关系由 `decidePermission()` 这一张表说了算（纯函数，单测直接驱动）：
 * 边界拒绝 → 确认层拒绝 → 确认层出卡 → （确认层直接放行，如付款确认窗口内）→ 审批层 → 默认放行。
 * 运行时的组合入口是 `createPermissionDecision()`；`confirmations/service.ts` 里旧的
 * `createComputerConfirmGate()` 只是它的弃用别名。
 */

/** 做出最终决定的那一层。 */
export type PermissionLayer = "boundary" | "confirmation" | "approval";

/** 边界层（action_policy）的裁决：`forward` 为假即硬性拒绝。 */
export type BoundaryRuling = {
  forward: boolean;
  reason?: string;
  matched?: string | null;
};

/** 确认层（confirmations）对一条候选动作的裁决。 */
export type ConfirmationRuling =
  /** 确认层不问：交给审批层。 */
  | { verdict: "pass" }
  /** 确认层直接放行（例：用户刚在确认卡上确认过付款，同一网站的浏览器动作不再问第二次）。 */
  | { verdict: "allow"; reason?: string }
  /** 确认层出了一张确认卡（等待或已挂起）。 */
  | { verdict: "confirm" }
  /** 确认层拒绝（例：确认卡被点「取消」，或这一轮弹不出卡片）。 */
  | { verdict: "deny"; message: string };

/** 审批层（approvals）的最终裁决。 */
export type ApprovalRuling = "allow" | "approve" | "handoff" | "deny";

export type PermissionDecision =
  | {
      settled: true;
      layer: PermissionLayer;
      outcome: "allow" | "deny" | "confirm" | "approve" | "handoff";
      reason?: string;
    }
  /** 确认层没有拦住也没有直接放行：由审批层决定。 */
  | { settled: false; layer: "approval" };

/**
 * 判定表（纯函数）：给出各层的裁决，回答「哪一层定的事」。
 *
 * 优先级：边界拒绝 > 确认层拒绝 > 确认层出卡 > 审批层的拒绝 / 审批请求 / 交给用户 >
 * 确认层直接放行 > 审批层放行。审批层「放行」不会盖过边界拒绝；确认层的「直接做」偏好
 * 也不会盖过审批层的拒绝与审批请求（确认层 pass 才轮到审批层，后者仍然独立判定）。
 */
export function decidePermission(input: {
  boundary?: BoundaryRuling;
  confirmation?: ConfirmationRuling;
  approval?: ApprovalRuling;
}): PermissionDecision {
  const confirmation = input.confirmation ?? ({ verdict: "pass" } as const);
  if (input.boundary && !input.boundary.forward)
    return {
      settled: true,
      layer: "boundary",
      outcome: "deny",
      reason: input.boundary.reason ?? "The action is refused by policy.",
    };
  if (confirmation.verdict === "deny")
    return {
      settled: true,
      layer: "confirmation",
      outcome: "deny",
      reason: confirmation.message,
    };
  if (confirmation.verdict === "confirm")
    return { settled: true, layer: "confirmation", outcome: "confirm" };
  if (input.approval && input.approval !== "allow")
    return { settled: true, layer: "approval", outcome: input.approval };
  if (confirmation.verdict === "allow")
    return {
      settled: true,
      layer: "confirmation",
      outcome: "allow",
      ...(confirmation.reason ? { reason: confirmation.reason } : {}),
    };
  if (input.approval === "allow")
    return { settled: true, layer: "approval", outcome: "allow" };
  return { settled: false, layer: "approval" };
}

/** 边界层裁决的构造（把 `evaluateActionPolicy` 的结果翻成这张表的输入）。 */
export function boundaryRuling(verdict: {
  forward: boolean;
  reason?: string;
  matched?: string | null;
}): BoundaryRuling {
  return {
    forward: verdict.forward,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    ...(verdict.matched !== undefined ? { matched: verdict.matched } : {}),
  };
}

/** 确认层裁决 `{ ok: true }` 表示放行继续；`{ ok: false }` 表示拦下（消息给模型）。 */
export function confirmationRuling(
  outcome: ConfirmOutcome | null | undefined,
): ConfirmationRuling {
  if (!outcome) return { verdict: "pass" };
  return outcome.ok
    ? { verdict: "pass" }
    : { verdict: "deny", message: outcome.message };
}

/**
 * 工具外层（`confirmations.wrap`）的确认层裁决：把一次 `check()` 的结果交给同一张判定表，
 * 不再由 wrap 自己解释 ok / message。`check()` 自己负责偏好、规则、卡片与等待。
 */
export async function toolConfirmationRuling(
  check: (input: ConfirmCheck) => Promise<ConfirmOutcome>,
  input: ConfirmCheck,
): Promise<ConfirmationRuling> {
  return confirmationRuling(await check(input));
}

/** 判定入口需要的最小候选形状（`ApprovalCandidate` 满足它，网关与协调工具也满足它）。 */
export type PermissionCandidateLike = {
  actorId: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  args: unknown;
  target?: unknown;
  continuation?: {
    threadId?: string | null;
    toolCallId?: string | null;
  } | null;
};

export type ConfirmationLayer = (
  candidate: PermissionCandidateLike,
) => Promise<ConfirmationRuling> | ConfirmationRuling;

export type PermissionDecisionGate<
  TCandidate extends PermissionCandidateLike = ApprovalCandidate,
  TResult = ApprovalPermit | undefined,
> = (
  candidate: TCandidate,
  boundary?: BoundaryRuling,
) => Promise<TResult | undefined>;

export type CreatePermissionDecisionOptions<
  TCandidate extends PermissionCandidateLike = ApprovalCandidate,
  TResult = ApprovalPermit | undefined,
> = {
  /** 第 2 层：确认层。缺省 = 这层不适用（例如交接这类不在确认类别里的动作），直接进审批层。 */
  confirm?:
    | ConfirmationLayer
    | ((
        candidate: TCandidate,
      ) => Promise<ConfirmationRuling> | ConfirmationRuling);
  /** 第 3 层：审批层（`approvalService.gate`）。 */
  approve: (candidate: TCandidate) => Promise<TResult | undefined>;
  /** 边界 / 确认层拒绝时抛出的错误；缺省 `ApprovalRefusedError`。 */
  refuse?: (message: string) => Error;
};

const defaultRefuse = (message: string) => new ApprovalRefusedError(message);

/**
 * 运行时的统一判定入口：按「边界 → 确认 → 审批」走一遍。
 *
 * - 边界拒绝（如果调用方把边界裁决交进来）：抛 `refuse(reason)`；
 * - 确认层拒绝：抛 `refuse(message)`；
 * - 确认层直接放行：返回 `undefined`（不再经过审批层，和确认层原有的放行语义一致）；
 * - 确认层 pass：交给审批层（`approve`），返回值 / 抛出的挂起与拒绝原样透传。
 */
export function createPermissionDecision<
  TCandidate extends PermissionCandidateLike = ApprovalCandidate,
  TResult = ApprovalPermit | undefined,
>(
  options: CreatePermissionDecisionOptions<TCandidate, TResult>,
): PermissionDecisionGate<TCandidate, TResult> {
  const refuse = options.refuse ?? defaultRefuse;
  return async (candidate, boundary) => {
    const confirmation: ConfirmationRuling = options.confirm
      ? await options.confirm(candidate)
      : { verdict: "pass" };
    const decided = decidePermission({
      ...(boundary ? { boundary } : {}),
      confirmation,
    });
    if (decided.settled) {
      if (decided.outcome === "deny")
        throw refuse(decided.reason ?? "The action was refused.");
      if (decided.outcome === "allow") return undefined;
      // "confirm"：确认卡由确认层自己挂起或等待，这里不会出现「出卡了还继续」的分支。
      if (decided.outcome === "confirm")
        throw new ApprovalRefusedError(
          "The confirmation card is waiting for the person.",
        );
    }
    return options.approve(candidate);
  };
}

/** `confirmations` 里候选级确认层需要的三个入口（见 `confirmations/service.ts`）。 */
export type CandidateConfirmationSource = {
  pageAction(input: {
    ownerUserId: string;
    agentId: string;
    threadId?: string | null;
    element?: { role?: string; name?: string } | null;
    pageUrl?: string | null;
  }): Promise<ConfirmOutcome | null>;
  computerAction(input: {
    ownerUserId: string;
    agentId: string;
    threadId?: string | null;
    toolCallId?: string | null;
    toolName: "computer_run_command" | "computer_write_file";
    command?: string;
    filePath?: string;
    contents?: string;
    append?: boolean;
    scope?: string;
  }): Promise<ConfirmOutcome | null>;
  purchaseConfirmed(
    ownerUserId: string,
    threadId: string,
    pageUrl?: string,
  ): Promise<boolean>;
};

/**
 * 第 2 层（确认层）对一条候选动作的裁决：只认 `confirmations` 的三个入口，按工具种类分派——
 * - `computer_click`：网页上点「发送 / 删除」这类按钮（`pageAction`）；
 * - `computer_run_command` / `computer_write_file`：云端工作区跑命令 / 写文件（`computerAction`）；
 * - 其它 `computer_*` 的非只读动作：用户在确认卡上确认过付款后的窗口内直接放行（`purchaseConfirmed`）。
 *
 * 审批重入（`isRecheck`）时跳过这一层：复核只重算审批层，不再问第二次。
 */
export function candidateConfirmationLayer(
  confirmations: CandidateConfirmationSource,
  options: { isRecheck: () => boolean; isTainted: () => boolean },
): ConfirmationLayer {
  return async (candidate) => {
    // 复核只重算审批层；已批准动作的执行不再重判确认层；wrap 已判过的同一调用也不重判。
    if (
      options.isRecheck() ||
      isApprovalExecution() ||
      isToolConfirmationJudged()
    )
      return { verdict: "pass" };
    const continuation = candidate.continuation ?? currentApprovalContext();
    if (candidate.toolRef === "computer_click") {
      const target = (candidate.target ?? {}) as {
        pageUrl?: string;
        element?: { role?: string; name?: string };
      };
      const outcome = await confirmations.pageAction({
        ownerUserId: candidate.actorId,
        agentId: candidate.botId,
        threadId: continuation?.threadId ?? null,
        element: target.element ?? null,
        pageUrl: target.pageUrl ?? null,
      });
      if (outcome && !outcome.ok)
        return { verdict: "deny", message: outcome.message };
    }
    if (
      candidate.toolRef === "computer_run_command" ||
      candidate.toolRef === "computer_write_file"
    ) {
      const target = (candidate.target ?? {}) as {
        filePath?: string;
        internalSync?: boolean;
      };
      if (!target.internalSync) {
        const args = (candidate.args ?? {}) as {
          command?: string;
          path?: string;
          filePath?: string;
          contents?: string;
          append?: boolean;
        };
        const outcome = await confirmations.computerAction({
          ownerUserId: candidate.actorId,
          agentId: candidate.botId,
          threadId: continuation?.threadId ?? null,
          toolCallId: continuation?.toolCallId ?? null,
          ...(candidate.toolRef === "computer_run_command"
            ? { toolName: "computer_run_command" as const }
            : { toolName: "computer_write_file" as const }),
          command: typeof args.command === "string" ? args.command : undefined,
          filePath:
            target.filePath ??
            (typeof args.path === "string" ? args.path : args.filePath),
          contents:
            typeof args.contents === "string" ? args.contents : undefined,
          append: args.append === true ? true : undefined,
          scope: candidate.scope,
        });
        if (outcome && !outcome.ok)
          return { verdict: "deny", message: outcome.message };
      }
    }
    if (
      !options.isTainted() &&
      candidate.toolRef.startsWith("computer_") &&
      candidate.effect !== "read"
    ) {
      const threadId = continuation?.threadId;
      const pageUrl = (candidate.target as { pageUrl?: string } | undefined)
        ?.pageUrl;
      if (
        threadId &&
        (await confirmations
          .purchaseConfirmed(candidate.actorId, threadId, pageUrl)
          .catch(() => false))
      )
        return { verdict: "allow", reason: "purchase-confirmed" };
    }
    return { verdict: "pass" };
  };
}

export type { ApprovalGate };
