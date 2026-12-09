import { SCHEDULE_SILENT_MARKER } from "./schedules";
import type { TurnContext } from "./turn-context";

export type SilentControlKind =
  | "chisabot_silent"
  | "heartbeat_ok"
  | "no_reply"
  | "group_pass"
  | "zh_silent";

export type SilentReason = "schedule_silent" | "wakeup_silent" | "group_pass";

export type ReplyGateDecision =
  | { kind: "publish"; text: string }
  | { kind: "silent"; reason: SilentReason }
  | { kind: "retry_once"; nudgeMessage: string; claimToken: string }
  | { kind: "failed"; reason: string };

export interface TurnRetryClaimPort {
  hasClaimed(turnId: string): boolean;
  tryClaim(turnId: string): string | null;
}

export interface ReplyGateInput {
  turnId: string;
  context: TurnContext;
  candidateText: string;
  userText: string;
  executedToolCount: number;
  hasToolsAvailable: boolean;
  waitingForApproval?: boolean;
  aborted?: boolean;
  hasToolErrors?: boolean;
  failureReason?: string | null;
  manual?: boolean;
}

export const SILENT_CONTROL_TOKENS = [
  SCHEDULE_SILENT_MARKER,
  "HEARTBEAT_OK",
  "NO_REPLY",
  "[PASS]",
] as const;

const ZH_SILENT_RE = /^(?:无事不打扰|无需打扰|暂无异常无需打扰)[。.！!]?$/;

const ZH_SILENT_PREFIX_CANDIDATES = [
  "无事不打扰",
  "无需打扰",
  "暂无异常无需打扰",
] as const;

export const PROMISED_WORK_RETRY_NUDGE =
  "你刚才只回复了即将去处理的承诺，尚未实际调用工具或给出结果。请立刻调用合适工具完成核实/操作后再回复真实结果；如确因缺少权限或信息无法继续，请直接说明具体阻塞原因。";

const EXECUTION_REQUEST_RE =
  /(?:查(?:一下|下|看|询|找)?|搜(?:一下|索)?|找(?:一下|出)?|看(?:一下|看)|检查|核实|核对|运行|执行|修改|改(?:一下|掉|成)?|写(?:一个|份|段)?|创建|新建|生成|打开|访问|连接|接入|发送|删除|安装|部署|修复|修(?:一下)?|分析|统计|整理|汇总|读取|列出|配置|设置|计算|对比|翻译|下载|上传|\b(?:check|search|find|look\s+up|run|execute|fix|edit|write|create|build|open|fetch|install|deploy|list|read|analyze|inspect|send|delete|update|configure|set\s+up|verify|test|compare|summarize)\b)/i;

const PROMISE_OPENERS = [
  "好的",
  "好，",
  "好,",
  "收到",
  "没问题",
  "明白",
  "我这就",
  "我去",
  "我先",
  "我来",
  "我马上去",
  "这就去",
  "先去",
  "正在",
  "马上",
  "稍等",
  "请稍",
  "让我",
  "帮您",
  "帮你",
  "i'll",
  "i will",
  "i'm going",
  "let me",
  "sure",
  "working on",
] as const;

const EMPTY_PROMISE_RE =
  /(?:^|[，,。；;！!\s])(?:(?:好的[，,\s]*|收到[，,\s]*|没问题[，,\s]*|明白[，,\s]*)?(?:我(?:这就|马上去?|立刻|先去?|去|来|会去|准备去?|正在|帮(?:[你您]|大家)|为(?:[你您]|大家))|这就去|马上去|立刻去|先去|正在(?:[为帮](?:[你您]|大家))?|请?稍等.{0,12}(?:正在|这就|我去|马上)))(?:去)?(?:(?:帮|为|给)(?:[你您]|大家|[他她它]))?(?:查(?:一下|下|询|看)?|搜(?:一下|索)?|找(?:一下)?|看(?:一下|看)?|核实|确认|处理|办|做|跑|运行|执行|检查|修|改|写|建|生成|整理|分析|读取|拉取|获取|联系|安排)|\b(?:i(?:'ll| will|'m going to)|let me|going to|working on)\s+(?:check|look|search|find|run|execute|fix|edit|write|create|fetch|open|inspect|verify|handle)\b/i;

const NON_PROMISE_BLOCKERS_RE =
  /(?:没有权限|无权限|无法(?:访问|执行|操作|连接|打开)|做不到|不支持|未连接|已取消|已停止|需要.{0,8}(?:批准|确认|授权|登录)|请先.{0,8}(?:登录|连接|授权|配置)|(?:已(?:经)?|刚才|刚刚).{0,6}(?:查|搜|看|改|写|运行|完成)|(?:查到|找到|看到|结果显示))/;

const CONCRETE_DELIVERABLE_RE =
  /(?:https?:\/\/|```|\n\s*[-*]\s+|\n\s*\d+\.\s+|\|[^|\n]+\|)/;

/**
 * 严格解析静默控制值（仅匹配整段完整控制值，正文引用或代码块内一律返回 `null`）。
 */
export function parseSilentControlToken(
  text: string,
): { kind: SilentControlKind; token: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed === SCHEDULE_SILENT_MARKER) {
    return { kind: "chisabot_silent", token: SCHEDULE_SILENT_MARKER };
  }
  if (/^HEARTBEAT_OK$/i.test(trimmed)) {
    return { kind: "heartbeat_ok", token: "HEARTBEAT_OK" };
  }
  if (/^NO_REPLY$/i.test(trimmed)) {
    return { kind: "no_reply", token: "NO_REPLY" };
  }
  if (/^\[PASS\]$/i.test(trimmed)) {
    return { kind: "group_pass", token: "[PASS]" };
  }
  if (ZH_SILENT_RE.test(trimmed)) {
    return { kind: "zh_silent", token: trimmed };
  }
  return null;
}

export function contextSupportsSilent(ctx: TurnContext): boolean {
  return (
    ctx.kind === "conversation" &&
    (ctx.trigger === "schedule" ||
      ctx.trigger === "wake_up" ||
      ctx.audience === "group")
  );
}

function couldBeSilentPrefix(trimmedStart: string): boolean {
  if (parseSilentControlToken(trimmedStart) !== null) return true;
  const upper = trimmedStart.toUpperCase();
  for (const token of SILENT_CONTROL_TOKENS) {
    if (token.toUpperCase().startsWith(upper)) return true;
  }
  for (const zh of ZH_SILENT_PREFIX_CANDIDATES) {
    if (zh.startsWith(trimmedStart)) return true;
  }
  return false;
}

/** 识别用户文本是否包含明确的执行 / 查询 / 修改诉求。 */
export function userRequestsExecution(userText: string): boolean {
  const trimmed = userText.trim();
  if (!trimmed) return false;
  return EXECUTION_REQUEST_RE.test(trimmed);
}

/** 判断候选回复是否为无工具回执支撑的空头承诺（`PROMISED_WORK`）。 */
export function isEmptyPromiseReply(candidateText: string): boolean {
  const trimmed = candidateText.trim();
  if (!trimmed || trimmed.length > 220) return false;
  if (/[?？]$/.test(trimmed)) return false;
  if (CONCRETE_DELIVERABLE_RE.test(trimmed)) return false;
  if (NON_PROMISE_BLOCKERS_RE.test(trimmed)) return false;
  return EMPTY_PROMISE_RE.test(trimmed);
}

function couldBeEmptyPromisePrefix(trimmedStart: string): boolean {
  if (trimmedStart.length > 160) return false;
  if (CONCRETE_DELIVERABLE_RE.test(trimmedStart)) return false;
  if (NON_PROMISE_BLOCKERS_RE.test(trimmedStart)) return false;
  if (EMPTY_PROMISE_RE.test(trimmedStart)) return true;

  const lower = trimmedStart.toLowerCase();
  for (const opener of PROMISE_OPENERS) {
    if (opener.startsWith(lower)) return true;
    if (lower.startsWith(opener)) return true;
  }
  return false;
}

/**
 * 判断流式前缀是否已经可以安全刷出到前端或 IM：
 * - 在可能静默的回合（`schedule` / `wake_up` / `group`），若当前前缀仍是任一静默控制值的前缀或完整匹配，必须继续暂存（零闪烁）；
 * - 在持有工具的回合，若当前前缀可能构成空承诺（`PROMISED_WORK`），先暂存至确认非空承诺或回合结束裁决。
 */
export function canFlushStreamingPrefix(
  prefix: string,
  ctx: TurnContext,
  hasTools: boolean,
): boolean {
  const trimmedStart = prefix.trimStart();
  if (!trimmedStart) return false;

  if (contextSupportsSilent(ctx) && couldBeSilentPrefix(trimmedStart)) {
    return false;
  }

  if (hasTools && couldBeEmptyPromisePrefix(trimmedStart)) {
    return false;
  }

  return true;
}

/**
 * 统一回合发布裁决纯函数（`publish | silent | retry_once | failed`）。
 * 重试名额通过 `ledger.tryClaim(turnId)` 原子 CAS 认领，每逻辑 `turnId` 严格至多重试 1 次。
 */
export function evaluateReplyGate(
  input: ReplyGateInput,
  ledger: TurnRetryClaimPort,
): ReplyGateDecision {
  if (input.aborted) {
    return {
      kind: "failed",
      reason: input.failureReason?.trim() || "用户已停止这一轮。",
    };
  }

  const silentToken = parseSilentControlToken(input.candidateText);
  if (silentToken) {
    if (input.hasToolErrors) {
      return {
        kind: "failed",
        reason:
          input.failureReason?.trim() ||
          "巡检未完成：本次有工具执行失败，无法静默跳过。",
      };
    }
    if (input.context.kind === "conversation") {
      if (input.context.trigger === "schedule" && !input.manual) {
        return { kind: "silent", reason: "schedule_silent" };
      }
      if (input.context.trigger === "wake_up") {
        return { kind: "silent", reason: "wakeup_silent" };
      }
      if (input.context.audience === "group") {
        return { kind: "silent", reason: "group_pass" };
      }
    }
  }

  if (input.failureReason?.trim() && !input.candidateText.trim()) {
    return { kind: "failed", reason: input.failureReason.trim() };
  }

  if (
    input.hasToolsAvailable &&
    input.executedToolCount === 0 &&
    !input.waitingForApproval &&
    !input.hasToolErrors &&
    userRequestsExecution(input.userText) &&
    isEmptyPromiseReply(input.candidateText)
  ) {
    const claimToken = ledger.tryClaim(input.turnId);
    if (claimToken !== null) {
      return {
        kind: "retry_once",
        nudgeMessage: PROMISED_WORK_RETRY_NUDGE,
        claimToken,
      };
    }
  }

  return { kind: "publish", text: input.candidateText };
}
