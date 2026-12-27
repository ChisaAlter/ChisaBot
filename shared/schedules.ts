/**
 * 定时任务 / 提醒（DESIGN.md §55）：服务器和网页共用的类型与中文描述。
 */
export const SCHEDULE_MARKER = "⟦chisabot:schedule:";
export const SCHEDULE_SILENT_MARKER = "⟦chisabot:silent⟧";
export const SCHEDULE_DEFAULT_TZ = "Asia/Shanghai";

/**
 * 主动巡检 / 盯盘类定时任务：当机器人检查后发现「暂无新动态 / 无需打扰用户」时，
 * 仅回复完整控制值 ⟦chisabot:silent⟧、HEARTBEAT_OK、NO_REPLY 或 [PASS]，
 * 系统将静默记录运行完成并从对话历史中收起该次空巡检，做到「无事不打扰，有事主动开口」。
 *
 * 与 shared/reply-gate.ts 的 `extractSilentControlToken` 同一宽容度（定时任务收尾是终局语义裁决，
 * 不是流式暂存）：小模型把控制值写进整段 code fence / 假工具调用 / JSON 也按静默识别——否则这种
 * 文本会原样推给 IM 或留在对话里，把「无事不打扰」变成最吵的一种打扰。判定纪律同样是「整段」：
 * 控制值之外还写着别的话不算静默。两个函数是同一份逻辑的两份实现（reply-gate 依赖本文件的
 * SCHEDULE_SILENT_MARKER，反向 import 会成环），判据变化必须两边同步——
 * server/tests/routine-silent-wrapped-text.test.ts 锁住两边行为一致。
 */
export function isSilentScheduleReply(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (
    t === SCHEDULE_SILENT_MARKER ||
    /^(?:HEARTBEAT_OK|NO_REPLY|\[PASS\])$/i.test(t) ||
    /^(?:无事不打扰|无需打扰|暂无异常无需打扰)[。.！!]?$/.test(t)
  ) {
    return true;
  }
  // 整段包装形态（小模型把工具调用写成文本）：code fence / execute({code}) / JSON。
  if (t.length > 2000) return false;
  const fence = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?\s*```$/.exec(t);
  if (fence && isStrictlySilentInner(fence[1] ?? "")) return true;
  const execute =
    /^execute\(\s*\{?\s*["']?code["']?\s*:\s*["'`]([\s\S]*?)["'`]\s*\}?\s*\)\s*;?$/i.exec(
      t,
    );
  if (execute && isStrictlySilentInner(execute[1] ?? "")) return true;
  if (t.startsWith("{") && t.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(t);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        const record = parsed as Record<string, unknown>;
        // 只认单键对象——多出来的键就是「还有别的话」，与整段判定纪律一致。
        if (Object.keys(record).length === 1) {
          for (const key of ["action", "status", "result", "reply"]) {
            const value = record[key];
            if (typeof value !== "string") continue;
            if (isStrictlySilentInner(value)) return true;
            if (
              /^(?:silent|no_update|nothing_new|no-update)$/i.test(value.trim())
            ) {
              return true;
            }
          }
        }
      }
    } catch {
      /* ignore: 不是合法 JSON 则不是包装形态 */
    }
  }
  return false;
}

/** 严格整段控制值判定（isSilentScheduleReply 的内层复核，与 parseSilentControlToken 同判据）。 */
function isStrictlySilentInner(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return (
    t === SCHEDULE_SILENT_MARKER ||
    /^(?:HEARTBEAT_OK|NO_REPLY|\[PASS\])$/i.test(t) ||
    /^(?:无事不打扰|无需打扰|暂无异常无需打扰)[。.！!]?$/.test(t)
  );
}

export type ScheduleKind = "once" | "cron";
export type ScheduleStatus = "active" | "paused" | "done" | "cancelled";
export type SchedulePreview = {
  summary: string;
  timezone: string;
  kind: ScheduleKind;
  cron: string | null;
  nextRuns: string[];
};
export type ScheduleRunStatus =
  | "running"
  | "ok"
  | "failed"
  | "interrupted"
  | "waiting"
  | "skipped"
  | "queued";

export type ConditionMode = "becomes_met" | "each_time_met";

export type ScheduleConditionSkipReason =
  | "not_met"
  | "already_met"
  | "cooldown";

export type ScheduleConditionState = {
  conditionPrompt: string | null;
  conditionMode: ConditionMode;
  cooldownMs: number;
  baselineValue: string | null;
  lastMet: boolean | null;
  lastFiredAt: number | null;
  lastSkipReason: ScheduleConditionSkipReason | null;
};

export type ConditionProbeResult = {
  met: boolean;
  value: string | null;
  evidence: string | null;
};

export type ConditionEvaluationOutcome = {
  shouldFire: boolean;
  skipReason: ScheduleConditionSkipReason | null;
  nextState: ScheduleConditionState;
  observedValue: string | null;
  evidence: string | null;
};

export const SCHEDULE_BASELINE_MAX_LEN = 120;
const CONDITION_EVIDENCE_MAX_LEN = 500;

export function normalizeConditionMode(
  mode: string | null | undefined,
): ConditionMode {
  return mode === "each_time_met" ? "each_time_met" : "becomes_met";
}

export function normalizeCooldownMs(
  cooldownMs: number | null | undefined,
): number {
  if (
    typeof cooldownMs !== "number" ||
    !Number.isFinite(cooldownMs) ||
    cooldownMs <= 0
  ) {
    return 0;
  }
  return Math.floor(cooldownMs);
}

/** 将观测值规整并截断到 ≤120 字；空白/null 退化为 null（纯布尔边沿）。 */
export function normalizeConditionBaseline(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length <= SCHEDULE_BASELINE_MAX_LEN) return trimmed;
  return `${trimmed.slice(0, SCHEDULE_BASELINE_MAX_LEN - 1)}…`;
}

function normalizeConditionEvidence(
  evidence: string | null | undefined,
): string | null {
  if (typeof evidence !== "string") return null;
  const trimmed = evidence.trim();
  if (!trimmed) return null;
  if (trimmed.length <= CONDITION_EVIDENCE_MAX_LEN) return trimmed;
  return `${trimmed.slice(0, CONDITION_EVIDENCE_MAX_LEN - 1)}…`;
}

/**
 * 纯状态机：根据本次只读条件探测结果与当前时刻，判定是否应当触发主动作并给出下一状态。
 * - becomes_met：仅在非 true → true 边沿触发（持续为 true 返回 skipReason: "already_met"）；
 * - each_time_met：每次 met=true 均尝试触发；
 * - cooldownMs：距上次成功触发未满冷却时长时阻断并记 skipReason: "cooldown"，不推进基线与 lastMet。
 */
export function evaluateConditionOutcome(
  state: Readonly<ScheduleConditionState>,
  probe: { met: boolean; value: string | null; evidence?: string | null },
  nowMs: number,
): ConditionEvaluationOutcome {
  const mode = normalizeConditionMode(state.conditionMode);
  const cooldownMs = normalizeCooldownMs(state.cooldownMs);
  const currentBaseline = normalizeConditionBaseline(state.baselineValue);
  const observedValue = normalizeConditionBaseline(probe.value);
  const evidence = normalizeConditionEvidence(probe.evidence);
  const nextBaseline = observedValue ?? currentBaseline;

  if (!probe.met) {
    return {
      shouldFire: false,
      skipReason: "not_met",
      observedValue,
      evidence,
      nextState: {
        ...state,
        conditionMode: mode,
        cooldownMs,
        baselineValue: nextBaseline,
        lastMet: false,
        lastSkipReason: "not_met",
      },
    };
  }

  if (mode === "becomes_met" && state.lastMet === true) {
    return {
      shouldFire: false,
      skipReason: "already_met",
      observedValue,
      evidence,
      nextState: {
        ...state,
        conditionMode: mode,
        cooldownMs,
        baselineValue: nextBaseline,
        lastMet: true,
        lastSkipReason: "already_met",
      },
    };
  }

  if (
    cooldownMs > 0 &&
    state.lastFiredAt !== null &&
    nowMs - state.lastFiredAt < cooldownMs
  ) {
    return {
      shouldFire: false,
      skipReason: "cooldown",
      observedValue,
      evidence,
      nextState: {
        ...state,
        conditionMode: mode,
        cooldownMs,
        baselineValue: currentBaseline,
        lastSkipReason: "cooldown",
      },
    };
  }

  return {
    shouldFire: true,
    skipReason: null,
    observedValue,
    evidence,
    nextState: {
      ...state,
      conditionMode: mode,
      cooldownMs,
      baselineValue: nextBaseline,
      lastMet: true,
      lastFiredAt: nowMs,
      lastSkipReason: null,
    },
  };
}

/** 主动作派发失败时回滚基线、lastFiredAt、lastMet 与 lastSkipReason，保留触发机会。 */
export function revertConditionFire(
  prevState: Readonly<ScheduleConditionState>,
  failedState: Readonly<ScheduleConditionState>,
): ScheduleConditionState {
  return {
    ...failedState,
    baselineValue: prevState.baselineValue,
    lastMet: prevState.lastMet,
    lastFiredAt: prevState.lastFiredAt,
    lastSkipReason: prevState.lastSkipReason,
  };
}

/** 编辑条件规则时清空旧基线与边沿/冷却历史，避免新规则沿用旧基线。 */
export function resetConditionState(
  state: Readonly<ScheduleConditionState>,
  patch?: Partial<
    Pick<
      ScheduleConditionState,
      "conditionPrompt" | "conditionMode" | "cooldownMs"
    >
  >,
): ScheduleConditionState {
  return {
    conditionPrompt:
      patch?.conditionPrompt !== undefined
        ? patch.conditionPrompt
        : state.conditionPrompt,
    conditionMode:
      patch?.conditionMode !== undefined
        ? normalizeConditionMode(patch.conditionMode)
        : normalizeConditionMode(state.conditionMode),
    cooldownMs:
      patch?.cooldownMs !== undefined
        ? normalizeCooldownMs(patch.cooldownMs)
        : normalizeCooldownMs(state.cooldownMs),
    baselineValue: null,
    lastMet: null,
    lastFiredAt: null,
    lastSkipReason: null,
  };
}

function toProbeResult(raw: unknown): ConditionProbeResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.met !== "boolean") return null;
  let value: string | null = null;
  if (typeof obj.value === "string") {
    value = normalizeConditionBaseline(obj.value);
  } else if (typeof obj.value === "number" || typeof obj.value === "boolean") {
    value = normalizeConditionBaseline(String(obj.value));
  }
  const evidence =
    typeof obj.evidence === "string"
      ? normalizeConditionEvidence(obj.evidence)
      : null;
  return { met: obj.met, value, evidence };
}

function tryParseProbeCandidate(
  candidate: string,
): ConditionProbeResult | null {
  try {
    return toProbeResult(JSON.parse(candidate));
  } catch {
    return null;
  }
}

function extractBalancedJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(start, i + 1));
          start = i;
          break;
        }
      }
    }
  }
  return candidates;
}

/** 容错提取只读条件探测结果 `{"met": boolean, "value"?: string, "evidence"?: string}`。 */
export function parseConditionProbe(text: string): ConditionProbeResult | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    return toProbeResult(JSON.parse(trimmed));
  } catch {
    // 非整段纯 JSON，继续从代码块或正文中提取嵌入式 JSON 对象。
  }

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fenceRe)) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    const parsed = tryParseProbeCandidate(inner);
    if (parsed) return parsed;
    for (const candidate of extractBalancedJsonCandidates(inner)) {
      const nested = tryParseProbeCandidate(candidate);
      if (nested) return nested;
    }
  }

  for (const candidate of extractBalancedJsonCandidates(trimmed)) {
    const parsed = tryParseProbeCandidate(candidate);
    if (parsed) return parsed;
  }

  return null;
}

const CONDITION_SKIP_REASON_ZH: Record<ScheduleConditionSkipReason, string> = {
  not_met: "条件未满足",
  already_met: "条件持续满足（仅在首次满足时触发）",
  cooldown: "处于冷却期内",
};

export function formatConditionSkipResult(
  outcome: Pick<
    ConditionEvaluationOutcome,
    "skipReason" | "observedValue" | "evidence"
  >,
): string {
  const reason = outcome.skipReason
    ? CONDITION_SKIP_REASON_ZH[outcome.skipReason]
    : "未满足触发条件";
  const observed = outcome.observedValue ?? "无";
  const evidence = outcome.evidence ? ` · 依据：${outcome.evidence}` : "";
  return `已跳过（${reason}）· 观测值：${observed}${evidence}`;
}

export type ScheduleRunView = {
  id: string;
  scheduleId: string;
  scheduledFor: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: ScheduleRunStatus;
  result: string | null;
  manual: boolean;
  skipReason?: string | null;
  observedValue?: string | null;
};

export type ScheduleView = {
  id: string;
  agentId: string;
  /** 可选：到期直接派发给指定的智能体提供方实例执行（null/省略则由 agentId 机器人执行）。 */
  agentInstanceId?: string | null;
  threadId: string;
  source: "web" | "im";
  title: string;
  instruction: string;
  kind: ScheduleKind;
  cron: string | null;
  runAt: string | null;
  timezone: string;
  status: ScheduleStatus;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: ScheduleRunStatus | null;
  lastResult: string | null;
  runCount: number;
  createdAt: string;
  /** 「每天 09:00」「10月15日 周四 09:00（一次）」 */
  schedule: string;
  running: boolean;
  /** 模块 13 M2：网页例程的原对话已删除（任务已自动取消，不会发到别的对话）。 */
  threadDeleted?: boolean;
  conditionPrompt?: string | null;
  conditionMode?: ConditionMode;
  cooldownMs?: number;
  baselineValue?: string | null;
  lastMet?: boolean | null;
  lastFiredAt?: string | null;
  lastSkipReason?: ScheduleConditionSkipReason | null;
  recentRuns?: ScheduleRunView[];
};

export type ScheduleEvent = {
  runId: string;
  scheduleId: string;
  title: string;
  agentId: string;
  threadId: string;
  status: ScheduleRunStatus;
  result: string | null;
  manual: boolean;
  finishedAt: string;
  autoPaused?: boolean;
};

/**
 * 根据定时任务回合的回复文字，判断这次运行该记成什么状态（FIX-01）。
 *
 * 以前只要回合没抛错就标「已完成」，但回复里可能是「弹不出确认卡片 / 已放确认卡等你确认 /
 * ERR_TUNNEL」——列表上一片绿，详情才看出没做成。这里按正文归类；拿不准仍算 ok。
 */
/** 最近若干次是否全是 failed（Track B：连续失败自动暂停）。 */
export function failStreakShouldPause(
  recentStatuses: readonly ScheduleRunStatus[],
  streak = 3,
): boolean {
  if (recentStatuses.length < streak) return false;
  return recentStatuses.slice(0, streak).every((s) => s === "failed");
}

/**
 * 设置页分区（Track B + v0.1.34 复验）：需要关注 / 进行中 / 暂停 / 结束 / 孤儿。
 * 纯函数，便于单测；UI 与策略文档共用同一规则。
 * - needsAttention：active 且上次 failed / waiting / running
 * - orphans：agentId 不在现有机器人集合（含 active/paused/ended）
 * 电车等噪音任务：策略上保持 paused，本函数从不把 paused 自动挪回 active。
 */
export function partitionScheduleList(
  items: readonly ScheduleView[],
  knownAgentIds: ReadonlySet<string> | readonly string[],
): {
  needsAttention: ScheduleView[];
  activeRest: ScheduleView[];
  paused: ScheduleView[];
  ended: ScheduleView[];
  orphanLive: ScheduleView[];
  orphanEnded: ScheduleView[];
  orphanAll: ScheduleView[];
} {
  const bots =
    knownAgentIds instanceof Set ? knownAgentIds : new Set(knownAgentIds);
  const active = items.filter((s) => s.status === "active");
  const paused = items.filter((s) => s.status === "paused");
  const ended = items.filter(
    (s) => s.status === "done" || s.status === "cancelled",
  );
  const needsAttention = active.filter(
    (s) =>
      s.lastStatus === "failed" ||
      s.lastStatus === "interrupted" ||
      s.lastStatus === "waiting" ||
      (s.running && s.lastStatus === "running"),
  );
  const activeRest = active.filter((s) => !needsAttention.includes(s));
  const orphanEnded = ended.filter((s) => !bots.has(s.agentId));
  const orphanLive = items.filter(
    (s) =>
      (s.status === "active" || s.status === "paused") && !bots.has(s.agentId),
  );
  return {
    needsAttention,
    activeRest,
    paused,
    ended,
    orphanLive,
    orphanEnded,
    orphanAll: [...orphanLive, ...orphanEnded],
  };
}

/**
 * 运行器 / 工具自己写的固定开头（不是模型的话）。只认开头，正文里出现这些字不算。
 * - 「运行失败：」：fire() 捕获运行器异常时写的结果。
 * - 「没有执行：」：工具拒绝（计算机被接管、定时任务里需要人在场）原样回给模型的开头。
 */
export const SCHEDULE_RUNNER_FAILURE_PREFIXES = [
  "运行失败：",
  "运行失败:",
  "没有执行：",
  "没有执行:",
] as const;

/** 运行器给的硬信号（M1）：工具报错 / 运行器异常。不看模型正文。 */
export type ScheduleRunSignals = {
  /** 这一轮里失败的工具结果（如 ERR_TUNNEL_CONNECTION_FAILED）。 */
  toolErrors?: readonly string[];
  /** 运行器自身出错（推送失败、回合异常等）。 */
  runnerError?: string | null;
};

/**
 * 模块 13 M1：失败只按运行器 / 工具的硬信号判，或者结果以运行器固定前缀开头；
 * 不再用正则扫模型正文（「没能完成的周报」「海底隧道」「浏览器打开失败的话」「ERR_NAME_NOT_RESOLVED 的意思」都是正常回复）。
 */
export function classifyScheduleReply(
  text: string,
  signals: ScheduleRunSignals = {},
): Exclude<ScheduleRunStatus, "running" | "queued"> {
  if (signals.runnerError?.trim()) return "failed";
  if (signals.toolErrors?.some((e) => e.trim())) return "failed";
  const t = text.trim();
  if (!t) return "ok";
  // 真的弹不出卡（无对话 / 非网页）：跳过这一次。
  if (/弹不出确认卡片/.test(t) && !/放了一张确认卡片/.test(t)) return "skipped";
  // 已放确认卡、在等用户：等你确认（非绿）。
  if (
    /放了一张确认卡片|在等他确认|需要你在网页上确认|做到一步需要你在网页上确认|等你确认/.test(
      t,
    )
  )
    return "waiting";
  if (SCHEDULE_RUNNER_FAILURE_PREFIXES.some((p) => t.startsWith(p)))
    return "failed";
  return "ok";
}

/**
 * 设置页「上次…」一行（狗粮 0.1.40）。
 * paused + waiting：暂停前留下的确认态，不当成「还在等你点」的可操作挂起；从不暗示会自动恢复。
 */
export function scheduleLastLineZh(
  s: Pick<ScheduleView, "status" | "lastStatus" | "running">,
  ago: string | null,
): string {
  if (s.running || s.lastStatus === "running") return "正在运行…";
  const agoPart = ago ? ` · ${ago}` : "";
  if (s.status === "paused" && s.lastStatus === "waiting") {
    return `暂停前在等确认${agoPart} · 已暂停，不会自动继续`;
  }
  if (s.lastStatus === "waiting") {
    return `在等你确认${agoPart} · 打开对话处理`;
  }
  if (s.lastStatus === "failed") {
    return `上次失败${agoPart}`;
  }
  if (s.lastStatus) {
    return `上次${RUN_STATUS_ZH[s.lastStatus]}${agoPart}`;
  }
  return "还没运行过";
}

/** paused 上的陈旧 waiting 用 muted，不标成「在等」行动态。 */
export function scheduleLastTone(
  s: Pick<ScheduleView, "status" | "lastStatus" | "running">,
): ScheduleRunStatus | null {
  if (s.running || s.lastStatus === "running") return "running";
  if (s.status === "paused" && s.lastStatus === "waiting") return null;
  return s.lastStatus;
}

export const RUN_STATUS_ZH: Record<ScheduleRunStatus, string> = {
  running: "运行中",
  ok: "已完成",
  failed: "失败",
  interrupted: "已中断",
  waiting: "等你确认",
  skipped: "已跳过",
  queued: "已插入对话",
};

const WEEK_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad = (n: number) => String(n).padStart(2, "0");

/** 某个时刻在某个时区里的年月日时分和星期。 */
export function partsIn(at: Date, timeZone: string) {
  let tz = timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    tz = SCHEDULE_DEFAULT_TZ;
  }
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
    hourCycle: "h23",
  });
  const get = (type: string) =>
    f.formatToParts(at).find((p) => p.type === type)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
    get("weekday"),
  );
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    weekday,
  };
}

/** 「今天 21:30」「明天 09:00」「10月17日 周六 09:00」「2027年1月2日 周六 09:00」——按那个时区。 */
export function formatWhen(
  at: Date | string,
  timeZone: string,
  now: Date = new Date(),
): string {
  const date = typeof at === "string" ? new Date(at) : at;
  const p = partsIn(date, timeZone);
  const n = partsIn(now, timeZone);
  const time = `${pad(p.hour)}:${pad(p.minute)}`;
  const dayNumber = (x: { year: number; month: number; day: number }) =>
    Date.UTC(x.year, x.month - 1, x.day) / 86_400_000;
  const diff = dayNumber(p) - dayNumber(n);
  if (diff === 0) return `今天 ${time}`;
  if (diff === 1) return `明天 ${time}`;
  if (diff === 2) return `后天 ${time}`;
  if (diff === -1) return `昨天 ${time}`;
  const year = p.year !== n.year ? `${p.year}年` : "";
  return `${year}${p.month}月${p.day}日 ${WEEK_ZH[p.weekday] ?? ""} ${time}`;
}

/** FIX-09：写进聊天记录的时间用绝对日，避免第二天仍显示「今天」。 */
export function formatWhenAbsolute(
  at: Date | string,
  timeZone: string,
  now: Date = new Date(),
): string {
  const date = typeof at === "string" ? new Date(at) : at;
  const p = partsIn(date, timeZone);
  const n = partsIn(now, timeZone);
  const time = `${pad(p.hour)}:${pad(p.minute)}`;
  const year = p.year !== n.year ? `${p.year}年` : "";
  return `${year}${p.month}月${p.day}日 ${WEEK_ZH[p.weekday] ?? ""} ${time}`
    .replace(/ {2,}/g, " ")
    .trim();
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz?.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const TZ_ZH: Record<string, string> = {
  "Asia/Shanghai": "北京时间",
  "Asia/Hong_Kong": "香港时间",
  "Asia/Taipei": "台北时间",
  "Asia/Tokyo": "东京时间",
  "Asia/Singapore": "新加坡时间",
  "Europe/London": "伦敦时间",
  "Europe/Berlin": "柏林时间",
  "America/New_York": "纽约时间",
  "America/Los_Angeles": "洛杉矶时间",
  UTC: "UTC",
};
export const tzLabel = (tz: string) => TZ_ZH[tz] ?? tz;

/** 五段 cron 的中文说法；认不出就原样给出。 */
export function describeCronZh(cron: string): string {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return `cron「${cron}」`;
  const [min, hour, dom, mon, dow] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const plain = (s: string, lo: number, hi: number) =>
    /^\d{1,2}$/.test(s) && Number(s) >= lo && Number(s) <= hi
      ? Number(s)
      : null;
  const m = plain(min, 0, 59);
  const h = plain(hour, 0, 23);
  const step = /^\*\/(\d{1,3})$/.exec(min);
  if (step && hour === "*" && dom === "*" && mon === "*" && dow === "*")
    return `每 ${step[1]} 分钟`;
  const hstep = /^\*\/(\d{1,2})$/.exec(hour);
  if (m !== null && hstep && dom === "*" && mon === "*" && dow === "*")
    return `每 ${hstep[1]} 小时（第 ${m} 分）`;
  if (m !== null && hour === "*" && dom === "*" && mon === "*" && dow === "*")
    return m === 0 ? "每小时整点" : `每小时第 ${m} 分`;
  if (m === null || h === null) return `cron「${cron}」`;
  const time = `${pad(h)}:${pad(m)}`;
  if (dom === "*" && mon === "*") {
    if (dow === "*") return `每天 ${time}`;
    if (dow === "1-5") return `工作日 ${time}`;
    if (dow === "0,6" || dow === "6,0" || dow === "6,7") return `周末 ${time}`;
    if (/^[0-7](,[0-7])*$/.test(dow)) {
      const days = [...new Set(dow.split(",").map((d) => Number(d) % 7))].sort(
        (a, b) => ((a + 6) % 7) - ((b + 6) % 7),
      );
      return `每${days.map((d) => WEEK_ZH[d]).join("、")} ${time}`;
    }
  }
  if (mon === "*" && dow === "*") {
    const d = plain(dom, 1, 31);
    if (d !== null) return `每月 ${d} 日 ${time}`;
  }
  return `cron「${cron}」`;
}

export function describeSchedule(
  s: {
    kind: ScheduleKind;
    cron: string | null;
    runAt: string | Date | null;
    timezone: string;
  },
  now?: Date,
): string {
  const zone =
    s.timezone === SCHEDULE_DEFAULT_TZ ? "" : `（${tzLabel(s.timezone)}）`;
  if (s.kind === "once")
    return s.runAt
      ? `${formatWhen(s.runAt, s.timezone, now)}（一次）${zone}`
      : "一次";
  return `${describeCronZh(s.cron ?? "")}${zone}`;
}

/** 「⟦chisabot:schedule:<id>:<runId>⟧\n定时任务「标题」到点了（…）。\n…\n说明：…」拆开。 */
export function parseScheduleMessage(text: string): {
  scheduleId: string;
  runId: string;
  headline: string;
  instruction: string;
} | null {
  if (!text.startsWith(SCHEDULE_MARKER)) return null;
  const end = text.indexOf("⟧");
  if (end < 0) return null;
  const [scheduleId = "", runId = ""] = text
    .slice(SCHEDULE_MARKER.length, end)
    .split(":");
  const rest = text.slice(end + 1).replace(/^\n/, "");
  const [headline = "", ...lines] = rest.split("\n");
  const body = lines.join("\n");
  const at = body.indexOf("说明：");
  return {
    scheduleId,
    runId,
    headline: headline.trim(),
    instruction: (at >= 0 ? body.slice(at + 3) : body).trim(),
  };
}
