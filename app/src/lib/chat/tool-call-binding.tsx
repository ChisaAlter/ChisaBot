import { createContext, type ReactNode, useContext } from "react";

/**
 * 工具调用与「等用户输入」卡片（审批 / 确认 / 登录 / handoff）的绑定。
 *
 * 模型生成的 `toolCall.id` 不保证唯一：有些模型每次调用都发同一个 `call_0`（DS-Bot #4787/#4806
 * 同族）。投影层（`chat-messages.ts`）已把重复 id 的行键唯一化为 `call_0`、`call_0#2`……
 * 这里继续把「第几次出现」的身份传下去：卡片请求（approval/confirmation/sign-in）仍由服务端按
 * 原始 `toolCall.id` 关联，但前端必须把请求配对到**具体的某一行调用**，按工具名、参数与出现
 * 次序消歧，绝不按纯 id 合并两张表或让后一个调用覆盖前一个。
 */

export type ToolCallCandidate = {
  /** 本次渲染中这一行工具调用的稳定唯一身份（`call_0` / `call_0#2` / …）。 */
  key: string;
  /** 模型生成的原始 call id（可能与别的行相同）。 */
  callId: string;
  toolName: string;
  argsText?: string;
  hasResult: boolean;
  /** 在同一 `callId` 中按文档顺序从 0 开始的序号。 */
  ordinal: number;
};

export type ToolCallBindingRequest = {
  id: string;
  toolCallId: string;
  /** 请求指向的工具名或 ref（approval 的 `action.toolRef`、confirm 的 `tool`）。 */
  toolName?: string | null;
  /** 调用参数（approval 的 `action.args`），用于同名工具重复调用时消歧。 */
  args?: unknown;
  status?: string | null;
  createdAt?: string | null;
};

export type ToolCallBindings = {
  all: readonly ToolCallCandidate[];
  byKey: ReadonlyMap<string, ToolCallCandidate>;
  byCallId: ReadonlyMap<string, readonly ToolCallCandidate[]>;
};

export type ToolCallAssignments<T extends ToolCallBindingRequest> = {
  byCallKey: ReadonlyMap<string, readonly T[]>;
  byRequestId: ReadonlyMap<string, string>;
};

export type ToolCallBindingItem = {
  id?: unknown;
  kind?: unknown;
  toolCall?: {
    id?: unknown;
    function?: { name?: unknown; arguments?: unknown };
  } | null;
  result?: unknown;
  steps?: readonly ToolCallBindingItem[];
};

/** 从行键还原模型生成的原始 call id（唯一 id 原样返回）。 */
export function rawCallIdFromKey(callKey: string): string {
  const match = /^(.*)#(\d+)$/.exec(callKey);
  if (match?.[1] && Number(match[2]) >= 2) return match[1];
  return callKey;
}

/** 从 `call_0#2` 这样的行键还原本 id 的第几次出现（从 0 起）。 */
export function occurrenceFromCallKey(callId: string, callKey: string): number {
  if (callKey === callId) return 0;
  const prefix = `${callId}#`;
  if (callKey.startsWith(prefix)) {
    const suffix = callKey.slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      const n = Number(suffix);
      if (n >= 2) return n - 1;
    }
  }
  return 0;
}

function toolCallName(item: ToolCallBindingItem): string {
  const name = item.toolCall?.function?.name;
  return typeof name === "string" ? name : "";
}

function toolCallArgs(item: ToolCallBindingItem): string | undefined {
  const args = item.toolCall?.function?.arguments;
  return typeof args === "string" ? args : undefined;
}

/**
 * 按文档顺序扫描 transcript items（含 browser 分组里的 steps），给每一行工具调用分配唯一的
 * `key` 与同一 call id 内的出现序号。id 唯一的正常情况：key 就是 call id，ordinal 为 0。
 */
export function buildToolCallBindings(
  items: readonly ToolCallBindingItem[],
): ToolCallBindings {
  const counts = new Map<string, number>();
  const usedKeys = new Set<string>();
  const all: ToolCallCandidate[] = [];
  const byKey = new Map<string, ToolCallCandidate>();
  const byCallId = new Map<string, ToolCallCandidate[]>();

  const collect = (item: ToolCallBindingItem | null | undefined) => {
    if (!item || typeof item !== "object") return;
    if (item.kind === "browser" && Array.isArray(item.steps)) {
      for (const step of item.steps) collect(step);
      return;
    }
    const callId = item.toolCall?.id;
    if (typeof callId !== "string" || !callId) return;
    const ordinal = counts.get(callId) ?? 0;
    counts.set(callId, ordinal + 1);
    let key =
      typeof item.id === "string" && item.id
        ? item.id
        : ordinal === 0
          ? callId
          : `${callId}#${ordinal + 1}`;
    if (usedKeys.has(key)) key = `${key}@${all.length + 1}`;
    usedKeys.add(key);
    const candidate: ToolCallCandidate = {
      key,
      callId,
      toolName: toolCallName(item),
      ...(toolCallArgs(item) !== undefined
        ? { argsText: toolCallArgs(item) }
        : {}),
      hasResult: item.result !== undefined,
      ordinal,
    };
    all.push(candidate);
    byKey.set(key, candidate);
    const group = byCallId.get(callId);
    if (group) group.push(candidate);
    else byCallId.set(callId, [candidate]);
  };

  for (const item of items) collect(item);
  return { all, byKey, byCallId };
}

function fallbackToolCallCandidate(input: {
  callKey?: string;
  callId: string;
  toolName?: string;
  argsText?: string;
  hasResult?: boolean;
}): ToolCallCandidate {
  const key = input.callKey ?? input.callId;
  return {
    key,
    callId: input.callId,
    toolName: input.toolName ?? "",
    ...(input.argsText !== undefined ? { argsText: input.argsText } : {}),
    hasResult: input.hasResult ?? false,
    ordinal: occurrenceFromCallKey(input.callId, key),
  };
}

const ToolCallBindingsContext = createContext<ToolCallBindings | null>(null);

export function ToolCallBindingsProvider({
  value,
  children,
}: {
  value: ToolCallBindings;
  children: ReactNode;
}) {
  return (
    <ToolCallBindingsContext value={value}>{children}</ToolCallBindingsContext>
  );
}

export function useToolCallBindings(): ToolCallBindings | null {
  return useContext(ToolCallBindingsContext);
}

/**
 * 某个工具调用行的身份与同一 call id 下的全部兄弟行（用于按序号/工具名配对请求）。
 * 没有 Provider（组件单测、独立挂载）时退化为单行身份，唯一 id 行为不变。
 */
export function resolveToolCallBinding(
  store: ToolCallBindings | null,
  input: {
    callKey?: string;
    callId?: string;
    toolName?: string;
    argsText?: string;
    hasResult?: boolean;
  },
): {
  binding: ToolCallCandidate | null;
  candidates: readonly ToolCallCandidate[];
} {
  const callId = input.callId ?? store?.byKey.get(input.callKey ?? "")?.callId;
  if (!callId) return { binding: null, candidates: [] };
  const fallback = fallbackToolCallCandidate({
    ...(input.callKey !== undefined ? { callKey: input.callKey } : {}),
    callId,
    ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
    ...(input.argsText !== undefined ? { argsText: input.argsText } : {}),
    ...(input.hasResult !== undefined ? { hasResult: input.hasResult } : {}),
  });
  if (!store) return { binding: fallback, candidates: [fallback] };
  const known = store.byKey.get(fallback.key);
  if (known) {
    return {
      binding: known,
      candidates: store.byCallId.get(callId) ?? [known],
    };
  }
  const siblings = store.byCallId.get(callId);
  if (siblings && siblings.length > 0) {
    return { binding: fallback, candidates: [...siblings, fallback] };
  }
  return { binding: fallback, candidates: [fallback] };
}

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase();
}

function toolRefToCallName(name: string): string {
  const trimmed = normalizeToolName(name);
  if (!trimmed.startsWith("mcp__")) return trimmed;
  // `mcp__server__tool` is how an external MCP ref `server/tool` is offered to the model.
  return trimmed.slice(5).replaceAll("__", "/");
}

function lastPathSegment(name: string): string {
  const ref = toolRefToCallName(name);
  const parts = ref.split("/");
  return parts[parts.length - 1] ?? ref;
}

/**
 * 请求上的工具名 / ref 与调用函数名匹配度：4 相同，3 MCP 规范形相同，2 末段同名，0 不匹配。
 */
export function toolNameMatchScore(
  requested: string,
  candidate: string,
): number {
  const a = normalizeToolName(requested);
  const b = normalizeToolName(candidate);
  if (!a || !b) return 0;
  if (a === b) return 4;
  const aRef = toolRefToCallName(a);
  const bRef = toolRefToCallName(b);
  if (
    aRef === bRef ||
    `mcp__${aRef.replaceAll("/", "__")}` === b ||
    a === `mcp__${bRef.replaceAll("/", "__")}`
  ) {
    return 3;
  }
  if (lastPathSegment(a) === lastPathSegment(b)) return 2;
  return 0;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((value, index) => sameJsonValue(value, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter(
    (key) => right[key] !== undefined,
  );
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]),
  );
}

function candidateArgsMatch(
  candidate: ToolCallCandidate,
  args: unknown,
): boolean {
  if (candidate.argsText === undefined) return false;
  try {
    return sameJsonValue(JSON.parse(candidate.argsText), args);
  } catch {
    return false;
  }
}

function requestOrder<T extends ToolCallBindingRequest>(
  requests: readonly T[],
): T[] {
  return requests
    .map((request, index) => ({ request, index }))
    .sort((a, b) => {
      const left = a.request.createdAt ?? "";
      const right = b.request.createdAt ?? "";
      if (left && right && left !== right) return left.localeCompare(right);
      return a.index - b.index;
    })
    .map(({ request }) => request);
}

/**
 * 把服务端卡片请求配对到具体的工具调用行。
 *
 * - 先按 `toolCallId` 分组；同 id 的多行/多请求按 `createdAt` 升序对位。
 * - 工具名能匹配时只考虑匹配度最高的调用（同 id 不同工具绝不串台）。
 * - 请求带参数且与某行参数一致时优先该行（同工具同 id 的多次调用也各归各）。
 * - 等待中的请求优先挂在还没有结果的行上，已决定的优先挂在已有结果的行上。
 * - 只有找不到任何可配对信息的旧服务端记录才退回纯出现次序，保证卡片不会凭空消失。
 */
export function assignToolCallRequests<T extends ToolCallBindingRequest>(
  candidates: readonly ToolCallCandidate[],
  requests: readonly T[],
): ToolCallAssignments<T> {
  const byCallKey = new Map<string, T[]>();
  const byRequestId = new Map<string, string>();
  if (candidates.length === 0 || requests.length === 0) {
    return { byCallKey, byRequestId };
  }

  const callGroups = new Map<string, ToolCallCandidate[]>();
  for (const candidate of candidates) {
    const group = callGroups.get(candidate.callId);
    if (group) group.push(candidate);
    else callGroups.set(candidate.callId, [candidate]);
  }
  for (const group of callGroups.values()) {
    group.sort((a, b) => a.ordinal - b.ordinal);
  }

  const requestGroups = new Map<string, T[]>();
  for (const request of requests) {
    const group = requestGroups.get(request.toolCallId);
    if (group) group.push(request);
    else requestGroups.set(request.toolCallId, [request]);
  }

  for (const [callId, groupRequests] of requestGroups) {
    const groupCalls = callGroups.get(callId);
    if (!groupCalls || groupCalls.length === 0) continue;
    const claimed = new Set<string>();
    for (const request of requestOrder(groupRequests)) {
      let pool = groupCalls.filter((candidate) => !claimed.has(candidate.key));
      if (pool.length === 0) pool = [...groupCalls];
      let scored = pool.map((candidate) => ({
        candidate,
        toolScore: request.toolName
          ? toolNameMatchScore(request.toolName, candidate.toolName)
          : 0,
      }));
      if (request.toolName) {
        const bestToolScore = Math.max(
          ...scored.map((entry) => entry.toolScore),
        );
        if (bestToolScore > 0) {
          scored = scored.filter((entry) => entry.toolScore === bestToolScore);
        } else {
          const claimedMatches = groupCalls.filter(
            (candidate) =>
              toolNameMatchScore(request.toolName ?? "", candidate.toolName) >
              0,
          );
          if (claimedMatches.length > 0) {
            scored = claimedMatches.map((candidate) => ({
              candidate,
              toolScore: 1,
            }));
          }
        }
      }
      if (request.args !== undefined) {
        const argsMatched = scored.filter((entry) =>
          candidateArgsMatch(entry.candidate, request.args),
        );
        if (argsMatched.length > 0) scored = argsMatched;
      }
      if (typeof request.status === "string" && request.status) {
        const wantSettled = request.status !== "pending";
        const statusMatched = scored.filter(
          (entry) => entry.candidate.hasResult === wantSettled,
        );
        if (statusMatched.length > 0) scored = statusMatched;
      }
      scored.sort(
        (a, b) =>
          a.candidate.ordinal - b.candidate.ordinal ||
          Number(claimed.has(a.candidate.key)) -
            Number(claimed.has(b.candidate.key)),
      );
      const chosen = scored[0]?.candidate;
      if (!chosen) continue;
      claimed.add(chosen.key);
      const assigned = byCallKey.get(chosen.key);
      if (assigned) assigned.push(request);
      else byCallKey.set(chosen.key, [request]);
      byRequestId.set(request.id, chosen.key);
    }
  }
  return { byCallKey, byRequestId };
}
