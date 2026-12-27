import type { Message } from "@ag-ui/core";
import { useSyncExternalStore } from "react";
import { friendlyError } from "@/lib/chat/friendly-error";
import {
  isWorkCall,
  summarizeDoneWork,
  type WorkCall,
  workCallFailed,
  workCallInterrupted,
} from "@/lib/chat/work-steps";
import { formatTurnPrompt } from "../../../../shared/computer-activity-labels";

/**
 * 机器人此刻在做什么，给头像的变形用（DESIGN.md §81）。打开着的对话页最清楚：
 * - `working`：有工具调用发出去了还没有结果（工具在跑）。
 * - `thinking`：这一轮在跑，但没有在跑的工具（在想 / 在写回答）。
 * 对话页发布，左栏那一行、资料页读；没有打开对话的机器人由左栏按服务器的 busy 当作 working。
 */
/** `interrupted`：这一轮刚被停止或出错结束（头像不跳「做完了」，直接静止）。 */
export type BotActivity = "thinking" | "working" | "interrupted";

export type BotLivePhase = "thinking" | "working" | "streaming";

export type BotToolCategory =
  | "search"
  | "files"
  | "computer"
  | "memory"
  | "multi"
  | "general";

export type BotInterruptedKind = "stopped" | "error";

export type BotLiveTelemetry = {
  phase: BotLivePhase;
  toolCategory: BotToolCategory | null;
  startedAt: number | null;
  recentSteps: readonly string[];
  turnPromptExcerpt: string | null;
  hadTools: boolean;
  doneLabel: string | null;
  interruptedKind: BotInterruptedKind | null;
  needsModelSetup?: boolean;
  errorTitle: string | null;
  errorHint: string | null;
  retryable: boolean;
};

export type DeriveBotLiveTelemetryInput = {
  messages: readonly Message[];
  busy: boolean;
  stopping?: boolean;
  runError?: string | null;
  startedAt?: number | null;
  interrupted?: boolean;
};

export type IslandSummaryKind =
  | "idle"
  | "thinking"
  | "streaming"
  | "working"
  | "parallel"
  | "attention"
  | "done"
  | "interrupted"
  | "error";

export type IslandAttentionSummary = {
  kind: "request" | "confirm" | "question";
  handOff?: boolean;
  categoryLabel?: string | null;
  originTaskTitle?: string | null;
  question?: string | null;
  target?: string | null;
};

export type IslandSummaryInput = {
  kind: IslandSummaryKind;
  telemetry?: BotLiveTelemetry | null;
  workerTitle?: string | null;
  activeWorkerCount?: number;
  extraBusyCrewCount?: number;
  topAttention?: IslandAttentionSummary | null;
  pendingCount?: number;
  topicTitle?: string | null;
};

export type IslandSummaryResult = {
  /** 紧缩态第二行「一句正在干的事情」（6–10 汉字高一维阶段词为主）。 */
  compactLine: string;
  /** 展开态第一层完整高一维意图说明。 */
  expandedLine: string;
};

const PREP_TOOLS = new Set(["skill_list", "skill_load"]);
const FILE_TOOLS = new Set([
  "computer_read_file",
  "computer_write_file",
  "computer_list_files",
  "github_read_file",
  "chat_files_recent",
  "list_recent_files",
  "device_list_files",
  "device_read_file",
  "device_search",
]);
const SEARCH_TOOLS = new Set(["web_search", "web_fetch"]);
const COMPUTER_TOOLS = new Set([
  "computer_navigate",
  "computer_snapshot",
  "computer_read",
  "computer_screenshot",
  "computer_tabs",
  "computer_bookmarks",
  "computer_click",
  "computer_type",
  "computer_key",
  "computer_scroll",
  "computer_run_command",
  "computer_request_help",
  "computer_handoff",
  "page_list",
  "page_get",
]);

const current = new Map<string, BotActivity>();
const telemetryMap = new Map<string, BotLiveTelemetry>();
const lastCompletedTelemetryMap = new Map<string, BotLiveTelemetry>();
const stopHandlers = new Map<string, () => void>();
const retryHandlers = new Map<string, () => void>();
const clearErrorHandlers = new Map<string, () => void>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;
let cachedWorkingIds: readonly string[] = [];

function notifyListeners() {
  snapshotVersion += 1;
  const next: string[] = [];
  for (const [id, status] of current.entries()) {
    if (status === "working" || status === "thinking") {
      next.push(id);
    }
  }
  if (
    next.length !== cachedWorkingIds.length ||
    next.some((id, idx) => cachedWorkingIds[idx] !== id)
  ) {
    cachedWorkingIds = next;
  }
  for (const listener of listeners) listener();
}

function sameTelemetry(
  a: BotLiveTelemetry | null | undefined,
  b: BotLiveTelemetry | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.phase !== b.phase ||
    a.toolCategory !== b.toolCategory ||
    a.startedAt !== b.startedAt ||
    a.turnPromptExcerpt !== b.turnPromptExcerpt ||
    a.hadTools !== b.hadTools ||
    a.doneLabel !== b.doneLabel ||
    a.interruptedKind !== b.interruptedKind ||
    a.needsModelSetup !== b.needsModelSetup ||
    a.errorTitle !== b.errorTitle ||
    a.errorHint !== b.errorHint ||
    a.retryable !== b.retryable
  ) {
    return false;
  }
  if (a.recentSteps.length !== b.recentSteps.length) return false;
  for (let i = 0; i < a.recentSteps.length; i += 1) {
    if (a.recentSteps[i] !== b.recentSteps[i]) return false;
  }
  return true;
}

function clipText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const chars = Array.from(clean);
  return chars.length > maxChars
    ? `${chars.slice(0, maxChars).join("").trimEnd()}…`
    : clean;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text"
    ) {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) parts.push(text);
    }
  }
  return parts.join("\n");
}

function classifyToolCategory(name: string): BotToolCategory {
  if (SEARCH_TOOLS.has(name)) return "search";
  if (FILE_TOOLS.has(name)) return "files";
  if (name.startsWith("memory")) return "memory";
  if (
    COMPUTER_TOOLS.has(name) ||
    name.startsWith("computer_") ||
    name.startsWith("host_") ||
    name.startsWith("device_")
  ) {
    return "computer";
  }
  return "general";
}

function highLevelStepLabel(name: string): string {
  if (PREP_TOOLS.has(name)) return "加载工作能力";
  if (name === "web_search") return "搜索外部资料";
  if (name === "web_fetch") return "查阅网页内容";
  if (name.startsWith("memory")) return "检索与更新记忆";
  if (FILE_TOOLS.has(name)) return "读写并核查文件";
  if (name === "computer_run_command") return "执行命令检查";
  if (name === "computer_request_help" || name === "computer_handoff") {
    return "请求你协助接管";
  }
  if (COMPUTER_TOOLS.has(name)) return "操作与浏览页面";
  if (name.startsWith("device_")) return "检查设备文件与状态";
  if (name.startsWith("host_") || name.startsWith("computer_")) {
    return "操作远程计算机";
  }
  if (
    name === "delegate_task" ||
    name === "subagent_run" ||
    name === "worker_status"
  ) {
    return "调度后台并行任务";
  }
  if (name.startsWith("calendar_")) return "查看或安排日程";
  if (name.startsWith("email_")) return "查看或处理邮件";
  if (name.startsWith("github_")) return "查看代码仓库进展";
  if (name.startsWith("schedule_")) return "处理定时任务";
  if (name.startsWith("panel_")) return "更新工作台面板";
  if (name === "render_ui") return "整理展示界面卡片";
  if (name === "ask_person") return "向联系人确认";
  if (name === "note") return "记录便签要点";
  if (name === "bot_factory") return "配置智能体";
  return "调用协同工具推进";
}

function resolveCategoryFromNames(
  names: readonly string[],
): BotToolCategory | null {
  const realNames = names.filter((name) => !PREP_TOOLS.has(name));
  if (realNames.length === 0) return null;
  const categories = new Set(realNames.map(classifyToolCategory));
  if (categories.size >= 2) return "multi";
  return categories.values().next().value ?? null;
}

export function publishBotActivity(
  agentId: string,
  activity: BotActivity | null,
): () => void {
  const before = current.get(agentId) ?? null;
  if (before !== activity) {
    if (activity) current.set(agentId, activity);
    else current.delete(agentId);
    notifyListeners();
  }
  return () => {
    if (current.get(agentId) === activity && activity !== null) {
      current.delete(agentId);
      notifyListeners();
    }
  };
}

/** 登记当前活动机器人的真实停止回调，供顶部灵动岛一键中止回合。 */
export function registerBotStopHandler(
  agentId: string,
  stop: () => void,
): () => void {
  stopHandlers.set(agentId, stop);
  notifyListeners();
  return () => {
    if (stopHandlers.get(agentId) === stop) {
      stopHandlers.delete(agentId);
      notifyListeners();
    }
  };
}

/** 触发指定机器人的停止回调；若当前标签页已挂载其对话则返回 true。 */
export function stopBotActivity(agentId: string): boolean {
  const stop = stopHandlers.get(agentId);
  if (!stop) return false;
  stop();
  return true;
}

export function useCanStopBot(agentId: string | undefined): boolean {
  void snapshotVersion;
  return useSyncExternalStore(
    subscribe,
    () => (agentId ? stopHandlers.has(agentId) : false),
    () => false,
  );
}

/**
 * 登记当前对话页的重试与清除异常回调，供顶部灵动岛在中断/出错态直接触发重试。
 */
export function registerBotRetryHandler(
  agentId: string,
  retry: () => void,
  clearError?: () => void,
): () => void {
  retryHandlers.set(agentId, retry);
  if (clearError) clearErrorHandlers.set(agentId, clearError);
  notifyListeners();
  return () => {
    if (retryHandlers.get(agentId) === retry) {
      retryHandlers.delete(agentId);
      if (clearError && clearErrorHandlers.get(agentId) === clearError) {
        clearErrorHandlers.delete(agentId);
      }
      notifyListeners();
    }
  };
}

/** 触发指定机器人的重试动作；若当前标签页已挂载对应对话则返回 true。 */
export function retryBotActivity(agentId: string): boolean {
  const retry = retryHandlers.get(agentId);
  if (!retry) return false;
  retry();
  return true;
}

/** 清除指定机器人的本地错误遥测（并通知宿主清除错误 banner）。 */
export function clearBotError(agentId: string): void {
  const clearHostError = clearErrorHandlers.get(agentId);
  if (clearHostError) clearHostError();
  const existing = telemetryMap.get(agentId);
  if (existing?.interruptedKind === "error") {
    telemetryMap.delete(agentId);
    notifyListeners();
  }
}

export function useCanRetryBot(agentId: string | undefined): boolean {
  void snapshotVersion;
  return useSyncExternalStore(
    subscribe,
    () => (agentId ? retryHandlers.has(agentId) : false),
    () => false,
  );
}

/**
 * 发布机器人实时高维遥测；按语义浅比较去重，避免流式输出每个 token 都重渲顶栏。
 */
export function publishBotTelemetry(
  agentId: string,
  telemetry: BotLiveTelemetry | null,
): () => void {
  if (!agentId) return () => {};
  const prev = telemetryMap.get(agentId) ?? null;
  if (telemetry === null) {
    if (prev !== null) {
      if (!prev.interruptedKind) {
        lastCompletedTelemetryMap.set(agentId, prev);
      }
      telemetryMap.delete(agentId);
      notifyListeners();
    }
    return () => {};
  }

  const stabilizedStartedAt =
    telemetry.startedAt ??
    (!telemetry.interruptedKind
      ? prev && !prev.interruptedKind && prev.startedAt !== null
        ? prev.startedAt
        : Date.now()
      : (prev?.startedAt ?? null));

  const next: BotLiveTelemetry =
    stabilizedStartedAt === telemetry.startedAt
      ? telemetry
      : { ...telemetry, startedAt: stabilizedStartedAt };

  if (sameTelemetry(prev, next)) {
    return () => {
      if (telemetryMap.get(agentId) === next) {
        telemetryMap.delete(agentId);
        notifyListeners();
      }
    };
  }

  telemetryMap.set(agentId, next);
  if (!next.interruptedKind) {
    lastCompletedTelemetryMap.set(agentId, next);
  }
  notifyListeners();

  return () => {
    if (telemetryMap.get(agentId) === next) {
      telemetryMap.delete(agentId);
      notifyListeners();
    }
  };
}

/** 记录回合正常结束时的最终遥测快照，供灵动岛进入 done 态展示高维完成文案。 */
export function recordCompletedBotTelemetry(
  agentId: string,
  telemetry: BotLiveTelemetry | null,
): void {
  if (!agentId) return;
  if (telemetry) {
    lastCompletedTelemetryMap.set(agentId, telemetry);
  } else {
    lastCompletedTelemetryMap.delete(agentId);
  }
}

export function useBotTelemetry(
  agentId: string | undefined,
): BotLiveTelemetry | null {
  return useSyncExternalStore(
    subscribe,
    () => (agentId ? (telemetryMap.get(agentId) ?? null) : null),
    () => null,
  );
}

export function useLastBotTelemetry(
  agentId: string | undefined,
): BotLiveTelemetry | null {
  return useSyncExternalStore(
    subscribe,
    () => (agentId ? (lastCompletedTelemetryMap.get(agentId) ?? null) : null),
    () => null,
  );
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBotActivity(
  agentId: string | undefined,
): BotActivity | null {
  return useSyncExternalStore(
    subscribe,
    () => (agentId ? (current.get(agentId) ?? null) : null),
    () => null,
  );
}

const EMPTY_IDS: readonly string[] = [];

/** 订阅当前所有正在思考或执行工具的 Bot ID 列表（供顶栏 WorkingCrewStrip 使用）。 */
export function useActiveBotIds(): readonly string[] {
  void snapshotVersion;
  return useSyncExternalStore(
    subscribe,
    () => cachedWorkingIds,
    () => EMPTY_IDS,
  );
}

/** 这一轮在跑时：最后一条用户消息之后，有没有发出去还没回结果的工具调用。 */
export function activityOf(
  messages: readonly Message[],
  busy: boolean,
  /** 这一轮是被停止（停止中）或出错（runError）结束的。 */
  interrupted = false,
): BotActivity | null {
  if (!busy) return interrupted ? "interrupted" : null;
  let turnStart = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      turnStart = i;
      break;
    }
  }
  const resultCounts = new Map<string, number>();
  for (let i = turnStart + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === "tool") {
      resultCounts.set(
        message.toolCallId,
        (resultCounts.get(message.toolCallId) ?? 0) + 1,
      );
    }
  }
  const callCounts = new Map<string, number>();
  for (let i = turnStart + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role !== "assistant" || !Array.isArray(message.toolCalls))
      continue;
    for (const call of message.toolCalls) {
      const index = callCounts.get(call.id) ?? 0;
      callCounts.set(call.id, index + 1);
      if ((resultCounts.get(call.id) ?? 0) <= index) return "working";
    }
  }
  return "thinking";
}

/**
 * 纯函数：从当前对话消息流与运行态推导高一维的 Bot 实时遥测（屏蔽裸路径、URL 与命令行参数）。
 */
export function deriveBotLiveTelemetry({
  messages,
  busy,
  stopping = false,
  runError = null,
  startedAt = null,
  interrupted = false,
}: DeriveBotLiveTelemetryInput): BotLiveTelemetry {
  let turnStartIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      turnStartIndex = i;
      break;
    }
  }

  let turnPromptExcerpt: string | null = null;
  if (turnStartIndex >= 0) {
    const userText = extractMessageText(messages[turnStartIndex]?.content);
    const cleaned = formatTurnPrompt(userText);
    if (cleaned?.title) {
      const clipped = clipText(cleaned.title, 18);
      if (clipped) turnPromptExcerpt = clipped;
    }
  }

  const toolResultQueues = new Map<string, string[]>();
  const callOccurrences = new Map<string, number>();
  const pendingToolNames: string[] = [];
  const allToolNames: string[] = [];
  const workCalls: WorkCall[] = [];
  const stepSequence: string[] = [];
  let hasAssistantText = false;

  const isTurnStopped = stopping || (interrupted && !runError);

  for (let i = turnStartIndex + 1; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "tool") {
      const rawContent =
        typeof message.content === "string"
          ? message.content
          : extractMessageText(message.content);
      const queue = toolResultQueues.get(message.toolCallId);
      if (queue) queue.push(rawContent);
      else toolResultQueues.set(message.toolCallId, [rawContent]);
    }
  }

  for (let i = turnStartIndex + 1; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role !== "assistant") continue;

    if (extractMessageText(message.content).trim().length > 0) {
      hasAssistantText = true;
    }

    if (!Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      const fn = (call as { function?: { name?: string; arguments?: string } })
        .function;
      const name = typeof fn?.name === "string" ? fn.name : "";
      if (!name) continue;
      const rawArgs = typeof fn?.arguments === "string" ? fn.arguments : "{}";
      const ordinal = callOccurrences.get(call.id) ?? 0;
      callOccurrences.set(call.id, ordinal + 1);
      const result = toolResultQueues.get(call.id)?.[ordinal];
      const hasResult = result !== undefined;
      const stoppedCall = isTurnStopped && workCallInterrupted(result);

      allToolNames.push(name);
      if (!hasResult) {
        pendingToolNames.push(name);
      }

      if (!PREP_TOOLS.has(name)) {
        const label = highLevelStepLabel(name);
        if (stepSequence.at(-1) !== label) {
          stepSequence.push(label);
        }
      }

      workCalls.push({
        name,
        arguments: rawArgs,
        done: hasResult && !stoppedCall,
        id: call.id,
        failed: !stoppedCall && hasResult && workCallFailed(result),
        ...(stoppedCall ? { stopped: true } : {}),
      });
    }
  }

  const nonPrepToolNames = allToolNames.filter((name) => !PREP_TOOLS.has(name));
  const hadTools = nonPrepToolNames.length > 0;
  const hasPendingWork = pendingToolNames.length > 0;
  const phase: BotLivePhase = hasPendingWork
    ? "working"
    : hasAssistantText
      ? "streaming"
      : "thinking";

  const toolCategory =
    phase === "working"
      ? resolveCategoryFromNames(pendingToolNames)
      : hadTools
        ? resolveCategoryFromNames(nonPrepToolNames)
        : null;

  const actualWorkCalls = workCalls.filter((call) => isWorkCall(call.name));
  const doneLabel =
    actualWorkCalls.length > 0
      ? (summarizeDoneWork(actualWorkCalls)?.label ?? null)
      : null;

  const trimmedError = typeof runError === "string" ? runError.trim() : "";
  if (trimmedError) {
    const friendly = friendlyError(trimmedError);
    return {
      phase,
      toolCategory,
      startedAt,
      recentSteps: stepSequence.slice(-3),
      turnPromptExcerpt,
      hadTools,
      doneLabel,
      interruptedKind: "error",
      needsModelSetup: friendly.needsModelSetup,
      errorTitle: friendly.title,
      errorHint: friendly.hint ?? null,
      retryable: friendly.retryable,
    };
  }

  if (stopping || (!busy && interrupted)) {
    return {
      phase,
      toolCategory,
      startedAt,
      recentSteps: stepSequence.slice(-3),
      turnPromptExcerpt,
      hadTools,
      doneLabel,
      interruptedKind: "stopped",
      errorTitle: null,
      errorHint: null,
      retryable: true,
    };
  }

  return {
    phase,
    toolCategory,
    startedAt,
    recentSteps: stepSequence.slice(-3),
    turnPromptExcerpt,
    hadTools,
    doneLabel,
    interruptedKind: null,
    errorTitle: null,
    errorHint: null,
    retryable: false,
  };
}

function compactWorkingLine(
  telemetry: BotLiveTelemetry | null | undefined,
): string {
  switch (telemetry?.toolCategory) {
    case "search":
      return "正在查阅外部资料";
    case "files":
      return "正在操作电脑文件";
    case "computer":
      return "正在操作远程电脑";
    case "memory":
      return "正在检索记忆信息";
    case "multi":
      return "多步核查推进中";
    case "general": {
      const latest = telemetry.recentSteps.at(-1);
      if (latest && Array.from(latest).length <= 10) {
        return latest.startsWith("正在") ? latest : `正在${latest}`;
      }
      return "多步协同推进中";
    }
    default:
      return "正在准备处理思路";
  }
}

/**
 * 纯函数：生成灵动岛紧缩态第二行「高一维一句话」（6–10 汉字核心词）及展开态第一层完整描述。
 */
export function resolveIslandSummary(
  input: IslandSummaryInput,
): IslandSummaryResult {
  const {
    kind,
    telemetry,
    workerTitle,
    activeWorkerCount = 0,
    extraBusyCrewCount = 0,
    topAttention,
    pendingCount = 0,
    topicTitle,
  } = input;
  const topicSuffix = topicTitle?.trim()
    ? `当前话题：${clipText(topicTitle.trim(), 24)}`
    : null;
  const promptContext = telemetry?.turnPromptExcerpt
    ? `围绕「${telemetry.turnPromptExcerpt}」`
    : null;
  const attentionSuffix =
    pendingCount > 0 ? ` · 另有 ${pendingCount} 项待确认` : "";

  switch (kind) {
    case "idle":
      return {
        compactLine: "",
        expandedLine: topicSuffix
          ? `${topicSuffix} · 在线待命`
          : "在线待命 · 随时开始对话",
      };

    case "thinking":
      return {
        compactLine: "正在梳理思路作答",
        expandedLine: promptContext
          ? `正在${promptContext}梳理思路并准备回答${attentionSuffix}`
          : `正在梳理上下文并准备本轮回答${attentionSuffix}`,
      };

    case "streaming": {
      const compactLine = telemetry?.hadTools
        ? "汇总结果撰写回复"
        : "正在整理回复内容";
      const expandedLine = telemetry?.hadTools
        ? `${promptContext ? `已完成前期核查，正${promptContext}` : "已完成核查，正在"}汇总结果撰写回复${attentionSuffix}`
        : `${promptContext ? `正${promptContext}` : "正在"}组织并输出本轮回复${attentionSuffix}`;
      return { compactLine, expandedLine };
    }

    case "working": {
      const compactLine = compactWorkingLine(telemetry);
      const expandedLine = `${compactLine}${promptContext ? `（${promptContext}）` : ""}${attentionSuffix}`;
      return { compactLine, expandedLine };
    }

    case "parallel": {
      const cleanTitle = workerTitle?.trim() ?? "";
      if (activeWorkerCount >= 2) {
        const compactLine = `${activeWorkerCount} 个并行任务运行中`;
        return {
          compactLine,
          expandedLine: `${compactLine}${extraBusyCrewCount > 0 ? ` · 共 ${extraBusyCrewCount + 1} 位伙伴协同中` : ""}${attentionSuffix}`,
        };
      }
      if (activeWorkerCount === 1 && cleanTitle) {
        const compactLine = `正在推进「${clipText(cleanTitle, 8)}」`;
        return {
          compactLine,
          expandedLine: `正在推进后台任务「${cleanTitle}」${extraBusyCrewCount > 0 ? ` · 另有 ${extraBusyCrewCount} 位伙伴运行中` : ""}${attentionSuffix}`,
        };
      }
      if (extraBusyCrewCount > 0 && telemetry) {
        const base =
          telemetry.phase === "working"
            ? compactWorkingLine(telemetry)
            : telemetry.phase === "streaming"
              ? telemetry.hadTools
                ? "汇总结果撰写回复"
                : "正在整理回复内容"
              : "正在梳理思路作答";
        return {
          compactLine: base,
          expandedLine: `${base} · 共 ${extraBusyCrewCount + 1} 位伙伴并行运行中${attentionSuffix}`,
        };
      }
      return {
        compactLine: "多伙伴协同处理中",
        expandedLine: `共 ${extraBusyCrewCount + 1} 位伙伴正在并行处理任务${attentionSuffix}`,
      };
    }

    case "attention": {
      if (topAttention?.kind === "confirm") {
        const cat = topAttention.categoryLabel?.trim();
        const compactLine = cat ? `等你确认：${cat}` : "等你确认敏感操作";
        const detail = topAttention.target?.trim();
        return {
          compactLine,
          expandedLine: detail
            ? `${compactLine}（${clipText(detail, 28)}）`
            : `${pendingCount > 1 ? `${pendingCount} 项操作等待你的确认` : "等待你确认后继续执行"}`,
        };
      }
      if (topAttention?.kind === "question") {
        const origin = topAttention.originTaskTitle?.trim();
        const compactLine = origin
          ? `等你回答「${clipText(origin, 7)}」`
          : "等你回答一个问题";
        const q = topAttention.question?.trim();
        return {
          compactLine,
          expandedLine: q
            ? `提问：${clipText(q, 32)}`
            : "伙伴向你提出了一个待回答问题",
        };
      }
      if (topAttention?.kind === "request") {
        const origin = topAttention.originTaskTitle?.trim();
        const detail = topAttention.target?.trim();
        if (topAttention.handOff) {
          return {
            compactLine: origin
              ? `请亲自完成「${clipText(origin, 7)}」`
              : "需要你亲自完成",
            expandedLine: detail
              ? `请亲自完成：${clipText(detail, 28)}`
              : "完成后请标记，也可以拒绝这项操作。",
          };
        }
        const compactLine = origin
          ? `等你审批「${clipText(origin, 7)}」`
          : "等你审批关键操作";
        return {
          compactLine,
          expandedLine: detail
            ? `${compactLine}：${clipText(detail, 28)}`
            : `${pendingCount > 1 ? `${pendingCount} 项工具调用等待你的批准` : "需要你的批准以继续执行"}`,
        };
      }
      return {
        compactLine: "需要你的确认以继续",
        expandedLine: `${pendingCount > 0 ? `${pendingCount} 项操作等待你的确认` : "等待你的确认以继续执行"}`,
      };
    }

    case "done": {
      const cleanTitle = workerTitle?.trim() ?? "";
      if (cleanTitle) {
        return {
          compactLine: `已完成「${clipText(cleanTitle, 8)}」`,
          expandedLine: `后台任务「${cleanTitle}」已完成${telemetry?.doneLabel ? `（${telemetry.doneLabel}）` : ""}`,
        };
      }
      const hadTools = Boolean(
        telemetry?.hadTools || telemetry?.toolCategory !== null,
      );
      const compactLine = hadTools ? "已核查并完成答复" : "已回复本轮消息";
      return {
        compactLine,
        expandedLine: telemetry?.doneLabel
          ? `本轮已完成（${telemetry.doneLabel}）`
          : hadTools
            ? "已完成前期核查并给出本轮答复"
            : "本轮消息回复已完成",
      };
    }

    case "interrupted": {
      const cleanTitle = workerTitle?.trim() ?? "";
      const compactLine = cleanTitle
        ? `已停止「${clipText(cleanTitle, 8)}」`
        : "已停止本轮回答";
      return {
        compactLine,
        expandedLine: cleanTitle
          ? `后台任务「${cleanTitle}」已停止`
          : "本轮生成已由你主动中止，可点击重试或回到对话",
      };
    }

    case "error": {
      const title = telemetry?.errorTitle?.trim() ?? "";
      const compactLine = title
        ? `中断：${clipText(title, 10)}`
        : "中断：本轮未能完成";
      return {
        compactLine,
        expandedLine:
          telemetry?.errorHint?.trim() ||
          title ||
          "本轮执行遇到异常，请检查后点击重试",
      };
    }
  }
}
