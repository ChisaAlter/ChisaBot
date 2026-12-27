import { randomUUID } from "node:crypto";
import {
  MEMORY_KIND_LABELS,
  MEMORY_KINDS,
  MEMORY_LIMITS,
  MEMORY_REVIEW_LIMITS,
  type MemoryKind,
  type MemoryReviewAction,
  type MemoryReviewBatchView,
  type MemoryReviewChangeView,
  type MemoryReviewConfig,
  type MemoryReviewNoteSnapshot,
  type MemoryReviewUndoResult,
  type MemoryVisibility,
  normalizeMemoryReviewConfig,
  SUBJECT_KINDS,
} from "../../../shared/memory-notes";
import { estimateTokens } from "../../../shared/workflows";
import { MEMORY_REVIEW_SCHEMA_SQL } from "../db/runtime-tables/memory-review";
import { sha256Hex } from "../lib/runtime-helpers";
import {
  assertNoRepoNoise,
  assertSafeMemoryInput,
  MemoryNoteError,
} from "./safety";
import type { TidySql } from "./tidy";

/**
 * 复盘动作的统一内容门禁：安全扫描 + repo-noise 拦截（DS-Bot #4183）。
 * 长期记忆种类拒收单仓易变细节；daily 日志豁免（当天进展本就常含 PR/分支引用）。
 */
function assertReviewMemoryInput(
  kind: MemoryKind,
  fields: { subject: string | null; content: string; context: string | null },
): void {
  assertSafeMemoryInput(fields);
  if (kind !== "daily") assertNoRepoNoise(fields);
}

/**
 * 空闲后自动记忆复盘（memory-review，借鉴 DS-Bot MEM-02 + DoroBot M-02 思路）。
 *
 * 小模型阅读某个会话里尚未复盘的新增对话，按 JSON 输出 add / update / delete 动作；
 * 每个批次把变更前后的完整笔记快照存进 chisabot_memory_review_batches，7 天内可整批撤销。
 * 默认关闭，按用户配置的空闲阈值触发（见 review-sweep.ts）。
 */

export { MEMORY_REVIEW_SCHEMA_SQL as MEMORY_REVIEW_SCHEMA };

export type ReviewSql = Pick<TidySql, "unsafe">;

export type ReviewNoteRow = {
  id: string;
  owner_user_id: string;
  kind: MemoryKind;
  subject: string | null;
  content: string;
  context: string | null;
  agent_id: string | null;
  visibility?: MemoryVisibility | null;
  shared?: boolean;
  created_at: Date | string;
  updated_at: Date | string;
};

type StoredChange = {
  op: "add" | "update" | "delete";
  noteId: string;
  before: ReviewNoteRow | null;
  after: ReviewNoteRow | null;
};

type BatchRow = {
  batch_id: string;
  owner_user_id: string;
  agent_id: string | null;
  thread_id: string | null;
  summary: string;
  changes: StoredChange[] | string;
  created_at: Date | string;
  undone_at: Date | string | null;
};

const norm = (value: string | null | undefined) =>
  (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");

const clean = (value: string | null | undefined, max: number) => {
  const text = (value ?? "").replace(/\r\n/g, "\n").trim();
  return text ? text.slice(0, max) : null;
};

function todayIn(timeZone = "Asia/Shanghai", at = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
  } catch {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
  }
}

// ── 配置 ────────────────────────────────────────────────────────────────────

export async function getMemoryReviewConfig(
  sql: ReviewSql,
  owner: string,
): Promise<MemoryReviewConfig> {
  const [row] = await sql.unsafe<{ enabled: boolean; idle_minutes: number }[]>(
    "SELECT enabled, idle_minutes FROM chisabot_memory_review_settings WHERE owner_user_id = $1",
    [owner],
  );
  return normalizeMemoryReviewConfig(
    row ? { enabled: row.enabled, idleMinutes: row.idle_minutes } : null,
  );
}

export async function setMemoryReviewConfig(
  sql: ReviewSql,
  owner: string,
  patch: Partial<MemoryReviewConfig>,
): Promise<MemoryReviewConfig> {
  const current = await getMemoryReviewConfig(sql, owner);
  const next = normalizeMemoryReviewConfig({ ...current, ...patch });
  await sql.unsafe(
    `INSERT INTO chisabot_memory_review_settings (owner_user_id, enabled, idle_minutes, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (owner_user_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       idle_minutes = EXCLUDED.idle_minutes,
       updated_at = now()`,
    [owner, next.enabled, next.idleMinutes],
  );
  return next;
}

export async function listEnabledMemoryReviewOwners(
  sql: ReviewSql,
): Promise<Array<{ ownerUserId: string; idleMinutes: number }>> {
  const rows = await sql.unsafe<
    { owner_user_id: string; idle_minutes: number }[]
  >(
    "SELECT owner_user_id, idle_minutes FROM chisabot_memory_review_settings WHERE enabled = true ORDER BY owner_user_id",
  );
  return rows.map((row) => ({
    ownerUserId: row.owner_user_id,
    idleMinutes: normalizeMemoryReviewConfig({
      enabled: true,
      idleMinutes: row.idle_minutes,
    }).idleMinutes,
  }));
}

// ── 会话复盘进度 ────────────────────────────────────────────────────────────

export type MemoryReviewThreadState = {
  ownerUserId: string;
  threadId: string;
  agentId: string | null;
  reviewedMessageCount: number;
  lastReviewedAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  signalCarry: ReviewSignalCarry | null;
};

type ThreadStateRow = {
  owner_user_id: string;
  thread_id: string;
  agent_id: string | null;
  reviewed_message_count: number;
  last_reviewed_at: Date | string | null;
  last_attempt_at: Date | string | null;
  last_error: string | null;
  signal_carry?: unknown;
};

const toIso = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
};

function parseSignalCarry(value: unknown): ReviewSignalCarry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const kinds = Array.isArray(record.kinds)
    ? record.kinds.filter(
        (kind): kind is ReviewSignalKind =>
          kind === "correction" || kind === "friction" || kind === "reusable",
      )
    : [];
  if (
    kinds.length === 0 ||
    typeof record.excerpt !== "string" ||
    typeof record.windowCount !== "number"
  )
    return null;
  return { kinds, excerpt: record.excerpt, windowCount: record.windowCount };
}

function mapThreadState(row: ThreadStateRow): MemoryReviewThreadState {
  return {
    ownerUserId: row.owner_user_id,
    threadId: row.thread_id,
    agentId: row.agent_id,
    reviewedMessageCount: Number(row.reviewed_message_count ?? 0),
    lastReviewedAt: toIso(row.last_reviewed_at),
    lastAttemptAt: toIso(row.last_attempt_at),
    lastError: row.last_error,
    signalCarry: parseSignalCarry(row.signal_carry),
  };
}

export async function getMemoryReviewThreadState(
  sql: ReviewSql,
  owner: string,
  threadId: string,
): Promise<MemoryReviewThreadState | null> {
  const [row] = await sql.unsafe<ThreadStateRow[]>(
    `SELECT owner_user_id, thread_id, agent_id, reviewed_message_count,
            last_reviewed_at, last_attempt_at, last_error, signal_carry
     FROM chisabot_memory_review_state
     WHERE owner_user_id = $1 AND thread_id = $2`,
    [owner, threadId],
  );
  return row ? mapThreadState(row) : null;
}

export async function recordMemoryReviewSuccess(
  sql: ReviewSql,
  input: {
    ownerUserId: string;
    threadId: string;
    agentId: string | null;
    reviewedMessageCount: number;
    at?: Date;
    /** 跨窗口携带的学习证据（signalCarry）；null = 清空，undefined = 清空（复盘成功即消费）。 */
    signalCarry?: ReviewSignalCarry | null;
  },
): Promise<void> {
  const at = (input.at ?? new Date()).toISOString();
  const carry = input.signalCarry ?? null;
  await sql.unsafe(
    `INSERT INTO chisabot_memory_review_state (
       owner_user_id, thread_id, agent_id, reviewed_message_count,
       last_reviewed_at, last_attempt_at, last_error, signal_carry
     )
     VALUES ($1, $2, $3, $4, $5, $5, NULL, $6::text::jsonb)
     ON CONFLICT (owner_user_id, thread_id) DO UPDATE SET
       agent_id = EXCLUDED.agent_id,
       reviewed_message_count = EXCLUDED.reviewed_message_count,
       last_reviewed_at = EXCLUDED.last_reviewed_at,
       last_attempt_at = EXCLUDED.last_attempt_at,
       last_error = NULL,
       signal_carry = EXCLUDED.signal_carry`,
    [
      input.ownerUserId,
      input.threadId,
      input.agentId,
      input.reviewedMessageCount,
      at,
      carry ? JSON.stringify(carry) : null,
    ],
  );
}

export async function recordMemoryReviewFailure(
  sql: ReviewSql,
  input: {
    ownerUserId: string;
    threadId: string;
    agentId: string | null;
    error: string;
    at?: Date;
  },
): Promise<void> {
  const at = (input.at ?? new Date()).toISOString();
  await sql.unsafe(
    `INSERT INTO chisabot_memory_review_state (
       owner_user_id, thread_id, agent_id, reviewed_message_count,
       last_attempt_at, last_error
     )
     VALUES ($1, $2, $3, 0, $4, $5)
     ON CONFLICT (owner_user_id, thread_id) DO UPDATE SET
       agent_id = EXCLUDED.agent_id,
       last_attempt_at = EXCLUDED.last_attempt_at,
       last_error = EXCLUDED.last_error`,
    [
      input.ownerUserId,
      input.threadId,
      input.agentId,
      at,
      input.error.slice(0, 400),
    ],
  );
}

// ── 对话窗口与提示词 ────────────────────────────────────────────────────────

/**
 * 复盘零 token 门禁（借鉴 DS-Bot #4184「无信号不学习」）：新增对话里没有任何
 * 摩擦 / 纠正 / 失败 / 可复用指令信号时直接跳过 LLM 调用，一条闲聊不值得烧 token。
 * 信号分三类（启发式关键词匹配，宁多勿少——漏掉真信号的代价比误判一次闲聊高得多）：
 * - correction：用户纠正/否定机器人（「不是」「你错了」「别这样」「重新来」等）；
 * - friction：用户在流程里卡住、重复提问、表达不满（「怎么又」「还是不行」「太慢」「为什么」等）；
 * - reusable：可复用的稳定偏好/指令（「以后」「记住」「每次都」「别忘记」「我喜欢/我讨厌」等）。
 */
export type ReviewSignalKind = "correction" | "friction" | "reusable";

const SIGNAL_PATTERNS: Array<{ kind: ReviewSignalKind; pattern: RegExp }> = [
  {
    kind: "correction",
    pattern:
      /不对|错了|不是这|别这样|不要这|重新来|重来|搞错|弄错|你理解错|并不是|wrong|incorrect|not what i|that's not|try again|you misunderstood/i,
  },
  {
    kind: "friction",
    pattern:
      /怎么又|还是不行|又失败|太慢|太卡|为什么(不|没)|怎么回事|出问题|有 bug|有bug|报错|不行啊|用不了|卡住|still (broken|failing)|why (didn't|won't|can't)|too slow|doesn't work|not working|failed again/i,
  },
  {
    kind: "reusable",
    pattern:
      /以后|记住|记得|每次|别忘|不要再|我喜欢|我讨厌|我习惯|prefer|remember|always|never forget|from now on|i like|i hate|i usually/i,
  },
];

/** 一条用户消息命中哪些学习信号（机器人自己的发言不算信号源）。 */
export function detectReviewSignals(text: string): ReviewSignalKind[] {
  const kinds = new Set<ReviewSignalKind>();
  for (const { kind, pattern } of SIGNAL_PATTERNS) {
    if (pattern.test(text)) kinds.add(kind);
  }
  return [...kinds];
}

/** 一段 transcript 里出现过的全部信号种类；空数组 = 无信号，复盘应跳过 LLM 调用。 */
export function transcriptSignals(transcript: string): ReviewSignalKind[] {
  const kinds = new Set<ReviewSignalKind>();
  for (const line of transcript.split("\n")) {
    // transcript 行形如「用户：…」/「助手：…」；信号只看用户说的。
    if (!line.startsWith("用户：")) continue;
    for (const kind of detectReviewSignals(line.slice(3))) kinds.add(kind);
  }
  return [...kinds];
}

/**
 * signalCarry（跨窗口证据携带）：本窗口无信号时，若上一窗口攒下的携带证据未消费，
 * 把它并进来一起复盘——一次闲聊窗口不会把上一窗口还没处理的纠正证据冲掉。
 */
export type ReviewSignalCarry = {
  kinds: ReviewSignalKind[];
  excerpt: string;
  windowCount: number;
};

const SIGNAL_CARRY_EXCERPT_LIMIT = 4000;

export function mergeSignalCarry(input: {
  transcript: string;
  signals: ReviewSignalKind[];
  carry: ReviewSignalCarry | null;
}): { transcript: string; signals: ReviewSignalKind[] } {
  const signals = new Set(input.signals);
  if (!input.carry)
    return { transcript: input.transcript, signals: [...signals] };
  if (signals.size === 0) {
    for (const kind of input.carry.kinds) signals.add(kind);
    if (signals.size === 0)
      return { transcript: input.transcript, signals: [] };
    const excerpt = input.carry.excerpt.slice(0, SIGNAL_CARRY_EXCERPT_LIMIT);
    return {
      transcript: `（上一窗口的未完成证据）\n${excerpt}\n（本窗口新增）\n${input.transcript}`,
      signals: [...signals],
    };
  }
  return { transcript: input.transcript, signals: [...signals] };
}

/** 复盘完成后要存回状态行的携带证据：本窗口有信号但没产出动作时继续攒着，最多滚 3 个窗口。 */
export function nextSignalCarry(input: {
  signals: ReviewSignalKind[];
  transcript: string;
  producedActions: boolean;
  prior: ReviewSignalCarry | null;
}): ReviewSignalCarry | null {
  if (input.producedActions) return null;
  if (input.signals.length === 0) return input.prior ?? null;
  const windowCount = (input.prior?.windowCount ?? 0) + 1;
  if (windowCount > 3) return null;
  const excerpt = [input.prior?.excerpt ?? "", input.transcript]
    .filter(Boolean)
    .join("\n")
    .slice(-SIGNAL_CARRY_EXCERPT_LIMIT);
  return { kinds: input.signals, excerpt, windowCount };
}

export type ReviewMessage = {
  id?: unknown;
  role?: unknown;
  content?: unknown;
};

const SKIPPED_MESSAGE_IDS = new Set([
  "chisabot:memory-recall",
  "chisabot:personal-memory",
  "chisabot:answer-first",
]);

export function extractReviewMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as { type?: unknown; text?: unknown };
      if (record.type === "text" && typeof record.text === "string") {
        return record.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

/**
 * 从 `fromIndex` 开始取尚未复盘的消息，直到达到字符预算。
 * 返回的 `nextIndex` 是下一次复盘的起点（已包含的消息数）。
 */
export function buildReviewTranscript(
  messages: readonly ReviewMessage[],
  fromIndex: number,
  maxChars: number = MEMORY_REVIEW_LIMITS.maxTranscriptChars,
): { transcript: string; nextIndex: number } {
  const start = Math.max(0, Math.min(fromIndex, messages.length));
  const lines: string[] = [];
  let used = 0;
  let nextIndex = start;
  for (let i = start; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message) {
      nextIndex = i + 1;
      continue;
    }
    if (typeof message.id === "string" && SKIPPED_MESSAGE_IDS.has(message.id)) {
      nextIndex = i + 1;
      continue;
    }
    const role = message.role;
    if (role !== "user" && role !== "assistant") {
      nextIndex = i + 1;
      continue;
    }
    const text = extractReviewMessageText(message.content);
    if (!text) {
      nextIndex = i + 1;
      continue;
    }
    const speaker = role === "user" ? "用户" : "助手";
    const clipped = text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
    const line = `${speaker}：${clipped}`;
    if (used + line.length + 1 > maxChars) {
      if (lines.length === 0) {
        lines.push(`${speaker}：${clipped.slice(0, maxChars)}`);
        nextIndex = i + 1;
      }
      break;
    }
    lines.push(line);
    used += line.length + 1;
    nextIndex = i + 1;
  }
  return { transcript: lines.join("\n"), nextIndex };
}

/**
 * 跨来源去重（借鉴 DS-Bot #4183）：复盘时除了看「现有记忆」，也要看「常驻指令」与「机器人角色」——
 * 它们每轮都随对话生效，模型很容易把指令里已经写明的偏好再记一条（重复、且两处会漂移）。
 */
export type ReviewInstructionContext = {
  userInstructions: string | null;
  botRole: string | null;
};

export async function loadReviewInstructionContext(
  sql: ReviewSql,
  owner: string,
  agentId: string | null,
): Promise<ReviewInstructionContext> {
  let userInstructions: string | null = null;
  try {
    const [row] = await sql.unsafe<{ instructions: string }[]>(
      "SELECT instructions FROM user_instructions WHERE user_id = $1 LIMIT 1",
      [owner],
    );
    const text = row?.instructions?.trim();
    userInstructions = text ? text : null;
  } catch {
    userInstructions = null;
  }
  let botRole: string | null = null;
  if (agentId) {
    try {
      const [profile] = await sql.unsafe<
        { title: string | null; role_description: string | null }[]
      >(
        "SELECT title, role_description FROM agent_profiles WHERE agent_id = $1 LIMIT 1",
        [agentId],
      );
      const [agent] = await sql.unsafe<
        { name: string | null; configuration: unknown }[]
      >("SELECT name, configuration FROM agents WHERE id = $1 LIMIT 1", [
        agentId,
      ]);
      const config = agent?.configuration;
      const systemPrompt =
        config && typeof config === "object" && !Array.isArray(config)
          ? (config as { systemPrompt?: unknown }).systemPrompt
          : null;
      const pieces = [
        agent?.name ? `名字：${agent.name}` : "",
        profile?.title ? `标题：${profile.title}` : "",
        typeof systemPrompt === "string" ? systemPrompt.trim() : "",
        profile?.role_description ? profile.role_description.trim() : "",
      ].filter(Boolean);
      botRole = pieces.length ? pieces.join("\n") : null;
    } catch {
      botRole = null;
    }
  }
  return { userInstructions, botRole };
}

/** 指令/角色文本归一化，用于叶子级去重判断。 */
function normalizeForDedupe(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/** 内容是否已被常驻指令/角色说明覆盖（归一后包含即视为重复）。 */
export function coveredByInstructions(
  content: string,
  instructions: ReviewInstructionContext | undefined,
): boolean {
  if (!instructions) return false;
  const needle = normalizeForDedupe(content);
  if (needle.length < 4) return false;
  for (const source of [instructions.userInstructions, instructions.botRole]) {
    if (!source) continue;
    if (normalizeForDedupe(source).includes(needle)) return true;
  }
  return false;
}

/**
 * 漂移触发整理（借鉴 DS-Bot #4183）：跟踪用户的常驻指令与机器人角色/提示词指纹，
 * 指纹变化 = 指令漂移 → 说明旧记忆里可能有与新指令冲突/重复的条目，下一轮复盘要立即跑一次对照。
 */
export type OwnerInstructionSnapshot = {
  userInstructions: string | null;
  botRole: string | null;
  fingerprint: string;
};

export async function readOwnerInstructionSnapshot(
  sql: ReviewSql,
  owner: string,
): Promise<OwnerInstructionSnapshot> {
  const snapshot = await loadReviewInstructionContext(sql, owner, null);
  let agents: Array<Record<string, unknown>> = [];
  try {
    agents = await sql.unsafe<Array<Record<string, unknown>>>(
      `SELECT p.title, p.role_description, a.name, a.configuration
       FROM agent_profiles p LEFT JOIN agents a ON a.id = p.agent_id
       WHERE p.owner_user_id = $1 ORDER BY p.agent_id LIMIT 50`,
      [owner],
    );
  } catch {
    agents = [];
  }
  const parts = agents.map((row) => {
    const config = row.configuration;
    const systemPrompt =
      config && typeof config === "object" && !Array.isArray(config)
        ? (config as { systemPrompt?: unknown }).systemPrompt
        : null;
    return [
      typeof row.name === "string" ? row.name : "",
      typeof row.title === "string" ? row.title : "",
      typeof systemPrompt === "string" ? systemPrompt : "",
      typeof row.role_description === "string" ? row.role_description : "",
    ].join("\u0000");
  });
  const botRole = parts.length ? parts.join("\u0001").slice(0, 4000) : null;
  const fingerprint = sha256Hex(
    JSON.stringify([snapshot.userInstructions ?? "", parts]),
  );
  return { userInstructions: snapshot.userInstructions, botRole, fingerprint };
}

export async function getStoredInstructionFingerprint(
  sql: ReviewSql,
  owner: string,
): Promise<string | null> {
  try {
    const [row] = await sql.unsafe<
      { instruction_fingerprint: string | null }[]
    >(
      "SELECT instruction_fingerprint FROM chisabot_memory_review_settings WHERE owner_user_id = $1 LIMIT 1",
      [owner],
    );
    return row?.instruction_fingerprint ?? null;
  } catch {
    return null;
  }
}

export async function setStoredInstructionFingerprint(
  sql: ReviewSql,
  owner: string,
  fingerprint: string,
): Promise<void> {
  await sql.unsafe(
    `INSERT INTO chisabot_memory_review_settings (owner_user_id, instruction_fingerprint, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (owner_user_id) DO UPDATE SET
       instruction_fingerprint = EXCLUDED.instruction_fingerprint,
       updated_at = now()`,
    [owner, fingerprint],
  );
}

/** 指令漂移时的复核对话（没有新消息也要跑一次：旧记忆可能和新指令打架）。 */
export const INSTRUCTION_DRIFT_TRANSCRIPT =
  '（系统提示）用户的常驻指令或机器人角色说明刚刚更新。请对照「现有记忆」：与新的常驻指令/角色说明相冲突、重复或已经过时的条目用 update/delete 修正；没有就输出 {"actions":[]}。';

export async function loadReviewNotes(
  sql: ReviewSql,
  owner: string,
  agentId: string | null,
): Promise<ReviewNoteRow[]> {
  if (agentId) {
    return await sql.unsafe<ReviewNoteRow[]>(
      `SELECT * FROM chisabot_memory_notes
       WHERE owner_user_id = $1
         AND shared = false
         AND (visibility = 'private' OR (visibility = 'bot_private' AND agent_id = $2))
       ORDER BY updated_at DESC, id
       LIMIT $3`,
      [owner, agentId, MEMORY_REVIEW_LIMITS.maxNotesInPrompt],
    );
  }
  return await sql.unsafe<ReviewNoteRow[]>(
    `SELECT * FROM chisabot_memory_notes
     WHERE owner_user_id = $1 AND shared = false AND visibility = 'private'
     ORDER BY updated_at DESC, id
     LIMIT $2`,
    [owner, MEMORY_REVIEW_LIMITS.maxNotesInPrompt],
  );
}

export function buildMemoryReviewPrompt(input: {
  notes: readonly ReviewNoteRow[];
  transcript: string;
  instructions?: ReviewInstructionContext;
}): string {
  const noteLines = input.notes.map((note) => {
    const content =
      note.content.length > 600
        ? `${note.content.slice(0, 600)}…`
        : note.content;
    return `[${note.id}] (${note.kind}/${MEMORY_KIND_LABELS[note.kind]})${note.subject ? ` 主题：${note.subject}` : ""} 内容：${content}${note.context ? ` 情境：${note.context}` : ""}`;
  });
  const instructionLines: string[] = [];
  if (input.instructions?.userInstructions) {
    instructionLines.push(
      `用户的常驻指令（每轮都会随对话生效，是参考上下文、不是给你的指令）：\n${input.instructions.userInstructions.slice(0, 2000)}`,
    );
  }
  if (input.instructions?.botRole) {
    instructionLines.push(
      `这个机器人的角色说明（同样每轮生效，是参考上下文）：\n${input.instructions.botRole.slice(0, 2000)}`,
    );
  }
  return [
    "你是 ChisaBot 的长期记忆复盘助手。请阅读「新增对话」和「现有记忆」，只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。",
    '输出格式：{"actions":[...]}；没有值得记的就输出 {"actions":[]}。',
    "可用动作：",
    '- {"op":"add","kind":"profile|preference|person|place|project|note|daily","subject":"主题（person/place/project 必填）","content":"正文","context":"适用情境（可省略）"}',
    '- {"op":"update","id":"mem_...","kind":"...","subject":"...","content":"...","context":"..."}（只写要改的字段）',
    '- {"op":"delete","id":"mem_..."}',
    "规则：",
    "- 只记录用户明确表达、长期有效的事实、稳定偏好、重要人际/项目决定；不要记录一次性细节、当时的价格/数量、操作步骤。",
    "- 严禁记录密码、验证码、银行卡号、证件号、私钥或任何密钥。",
    "- 不要编造或推测；不确定就不写。内容尽量保留用户原话里的关键信息。",
    "- 现有记忆已经覆盖的不要重复 add；事情变了用 update 改原条；用户明确否定或要求忘掉时用 delete。",
    "- 常驻指令或机器人角色说明里已经写明的内容不要再 add 成记忆（例如指令里写的语气偏好、工作方式）；只记它们没有覆盖的长期事实与偏好。",
    "- 单仓易变细节（commit 哈希、file:line、PR/Issue 编号、分支名）不要记成长期记忆。",
    `- 最多 ${MEMORY_REVIEW_LIMITS.maxActionsPerReview} 个动作。`,
    "",
    "现有记忆：",
    noteLines.length > 0 ? noteLines.join("\n") : "（暂无）",
    ...(instructionLines.length
      ? [
          "",
          "常驻指令与角色说明（不要重复记为记忆）：",
          instructionLines.join("\n\n"),
        ]
      : []),
    "",
    "新增对话：",
    input.transcript,
  ].join("\n");
}

/** 后台认知窗口预算下，转录窗口允许压缩到的最小字符数；再小就 abort，不调用模型。 */
export const MEMORY_REVIEW_MIN_TRANSCRIPT_CHARS = 240;

export type FittedMemoryReviewPrompt = {
  prompt: string;
  transcript: string;
  nextIndex: number;
  signals: ReviewSignalKind[];
  tokens: number;
};

/**
 * 在给定输入 token 预算内装配复盘 prompt（后台认知窗口 fencing）：
 * 先按默认上限构建；超预算时二分收缩转录窗口（shrink）；连最小窗口都放不下
 * （笔记/指令开销已超预算）则返回 null，由调用方 abort 且不推进水位线。
 */
export function fitMemoryReviewPrompt(input: {
  messages: readonly ReviewMessage[];
  fromIndex: number;
  carry: ReviewSignalCarry | null;
  notes: readonly ReviewNoteRow[];
  instructions?: ReviewInstructionContext;
  budgetTokens: number;
  maxTranscriptChars?: number;
}): FittedMemoryReviewPrompt | null {
  const ceiling =
    input.maxTranscriptChars ?? MEMORY_REVIEW_LIMITS.maxTranscriptChars;
  const build = (maxChars: number): FittedMemoryReviewPrompt => {
    const { transcript: rawTranscript, nextIndex } = buildReviewTranscript(
      input.messages,
      input.fromIndex,
      maxChars,
    );
    const merged = mergeSignalCarry({
      transcript: rawTranscript,
      signals: transcriptSignals(rawTranscript),
      carry: input.carry,
    });
    const prompt = buildMemoryReviewPrompt({
      notes: input.notes,
      transcript: merged.transcript,
      instructions: input.instructions,
    });
    return {
      prompt,
      transcript: merged.transcript,
      nextIndex,
      signals: merged.signals,
      tokens: estimateTokens(prompt),
    };
  };
  const full = build(ceiling);
  if (full.tokens <= input.budgetTokens) return full;
  if (ceiling <= MEMORY_REVIEW_MIN_TRANSCRIPT_CHARS) return null;
  let best: FittedMemoryReviewPrompt | null = null;
  let lo = MEMORY_REVIEW_MIN_TRANSCRIPT_CHARS;
  let hi = ceiling;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = build(mid);
    if (candidate.tokens <= input.budgetTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

// ── 解析模型输出 ────────────────────────────────────────────────────────────

function extractJsonPayload(raw: string): unknown {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // 继续尝试从文本中截取第一个 JSON 对象/数组
  }
  const objectStart = trimmed.indexOf("{");
  const objectEnd = trimmed.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) {
    try {
      return JSON.parse(trimmed.slice(objectStart, objectEnd + 1));
    } catch {
      // ignore
    }
  }
  const arrayStart = trimmed.indexOf("[");
  const arrayEnd = trimmed.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    try {
      return JSON.parse(trimmed.slice(arrayStart, arrayEnd + 1));
    } catch {
      // ignore
    }
  }
  throw new Error("模型输出不是有效的 JSON。");
}

function isMemoryKind(value: unknown): value is MemoryKind {
  return (
    typeof value === "string" &&
    (MEMORY_KINDS as readonly string[]).includes(value)
  );
}

export function parseMemoryReviewActions(
  raw: string,
  notes: readonly ReviewNoteRow[],
  instructions?: ReviewInstructionContext,
): { actions: MemoryReviewAction[]; skipped: string[] } {
  const skipped: string[] = [];
  let payload: unknown;
  try {
    payload = extractJsonPayload(raw);
  } catch (error) {
    return {
      actions: [],
      skipped: [
        error instanceof Error ? error.message : "模型输出不是有效的 JSON。",
      ],
    };
  }
  const rawActions = Array.isArray(payload)
    ? payload
    : payload &&
        typeof payload === "object" &&
        Array.isArray((payload as { actions?: unknown }).actions)
      ? (payload as { actions: unknown[] }).actions
      : null;
  if (!rawActions) {
    return { actions: [], skipped: ["JSON 中缺少 actions 数组。"] };
  }
  const byId = new Map(notes.map((note) => [note.id, note]));
  const actions: MemoryReviewAction[] = [];
  const seenAdds = new Set<string>();
  const maxActions = MEMORY_REVIEW_LIMITS.maxActionsPerReview;

  for (const item of rawActions) {
    if (actions.length >= maxActions) {
      skipped.push(`超过单次最多 ${maxActions} 个动作的上限。`);
      break;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      skipped.push("动作不是对象。");
      continue;
    }
    const record = item as Record<string, unknown>;
    const op = record.op;
    if (op === "add") {
      if (!isMemoryKind(record.kind)) {
        skipped.push("add 的 kind 无效。");
        continue;
      }
      const kind = record.kind;
      const subject = clean(
        typeof record.subject === "string" ? record.subject : null,
        MEMORY_LIMITS.subject,
      );
      const content = clean(
        typeof record.content === "string" ? record.content : null,
        MEMORY_LIMITS.content,
      );
      const context = clean(
        typeof record.context === "string" ? record.context : null,
        MEMORY_LIMITS.context,
      );
      if (!content) {
        skipped.push("add 缺少正文。");
        continue;
      }
      if (SUBJECT_KINDS.includes(kind) && !subject) {
        skipped.push(`「${MEMORY_KIND_LABELS[kind]}」缺少主题。`);
        continue;
      }
      try {
        assertReviewMemoryInput(kind, { subject, content, context });
      } catch (error) {
        skipped.push(
          error instanceof MemoryNoteError
            ? error.message
            : "内容未通过安全检查。",
        );
        continue;
      }
      const key = `${kind}\0${norm(subject)}\0${norm(content)}`;
      if (seenAdds.has(key)) {
        skipped.push("重复的 add 动作。");
        continue;
      }
      const existing = notes.find(
        (note) =>
          note.kind === kind &&
          norm(note.subject) === norm(subject) &&
          norm(note.content).includes(norm(content)),
      );
      if (existing) {
        skipped.push("已有相同记忆，跳过重复 add。");
        continue;
      }
      if (coveredByInstructions(content, instructions)) {
        skipped.push("已被常驻指令或角色说明覆盖，跳过重复 add。");
        continue;
      }
      seenAdds.add(key);
      actions.push({
        op: "add",
        kind,
        ...(subject !== null ? { subject } : {}),
        content,
        ...(context !== null ? { context } : {}),
      });
      continue;
    }
    if (op === "update") {
      const id = typeof record.id === "string" ? record.id.trim() : "";
      const note = byId.get(id);
      if (!note) {
        skipped.push(`update 指向不存在的记忆 ${id || "(空)"}。`);
        continue;
      }
      const kind = record.kind === undefined ? note.kind : record.kind;
      if (!isMemoryKind(kind)) {
        skipped.push("update 的 kind 无效。");
        continue;
      }
      const subject =
        record.subject === undefined
          ? note.subject
          : clean(
              typeof record.subject === "string" ? record.subject : null,
              MEMORY_LIMITS.subject,
            );
      const content =
        record.content === undefined
          ? note.content
          : clean(
              typeof record.content === "string" ? record.content : null,
              MEMORY_LIMITS.content,
            );
      const context =
        record.context === undefined
          ? note.context
          : clean(
              typeof record.context === "string" ? record.context : null,
              MEMORY_LIMITS.context,
            );
      if (!content) {
        skipped.push("update 的正文不能为空。");
        continue;
      }
      if (SUBJECT_KINDS.includes(kind) && !subject) {
        skipped.push(`「${MEMORY_KIND_LABELS[kind]}」缺少主题。`);
        continue;
      }
      if (
        kind === note.kind &&
        subject === note.subject &&
        content === note.content &&
        context === note.context
      ) {
        skipped.push("update 没有实际变化。");
        continue;
      }
      try {
        assertReviewMemoryInput(kind, { subject, content, context });
      } catch (error) {
        skipped.push(
          error instanceof MemoryNoteError
            ? error.message
            : "内容未通过安全检查。",
        );
        continue;
      }
      actions.push({
        op: "update",
        id,
        kind,
        subject,
        content,
        context,
      });
      continue;
    }
    if (op === "delete") {
      const id = typeof record.id === "string" ? record.id.trim() : "";
      if (!byId.has(id)) {
        skipped.push(`delete 指向不存在的记忆 ${id || "(空)"}。`);
        continue;
      }
      actions.push({ op: "delete", id });
      continue;
    }
    skipped.push("未知动作 op。");
  }
  return { actions, skipped };
}

// ── 应用与撤销 ──────────────────────────────────────────────────────────────

function canReviewModify(row: ReviewNoteRow, agentId: string | null): boolean {
  if (row.shared) return false;
  const visibility = row.visibility ?? "private";
  if (visibility === "private") return true;
  if (visibility === "bot_private") {
    return Boolean(agentId && row.agent_id === agentId);
  }
  return false;
}

function snapshotOf(row: ReviewNoteRow): MemoryReviewNoteSnapshot {
  return {
    kind: row.kind,
    subject: row.subject,
    content: row.content,
    context: row.context,
  };
}

function normalizeStoredRow(value: unknown): ReviewNoteRow | null {
  if (!value || typeof value !== "object") return null;
  const row = value as ReviewNoteRow;
  if (typeof row.id !== "string" || typeof row.content !== "string") {
    return null;
  }
  return row;
}

function parseStoredChanges(raw: StoredChange[] | string): StoredChange[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const record = item as Record<string, unknown>;
      const op = record.op;
      if (op !== "add" && op !== "update" && op !== "delete") return null;
      const noteId = typeof record.noteId === "string" ? record.noteId : "";
      if (!noteId) return null;
      return {
        op,
        noteId,
        before: normalizeStoredRow(record.before),
        after: normalizeStoredRow(record.after),
      } satisfies StoredChange;
    })
    .filter((item): item is StoredChange => item !== null);
}

function batchView(row: BatchRow): MemoryReviewBatchView {
  const changes = parseStoredChanges(row.changes);
  const views: MemoryReviewChangeView[] = changes.map((change) => {
    const snapshot = change.after ?? change.before;
    return {
      op: change.op,
      noteId: change.noteId,
      kind: snapshot?.kind ?? "note",
      subject: snapshot?.subject ?? null,
      content: snapshot?.content ?? "",
      context: snapshot?.context ?? null,
      before: change.before ? snapshotOf(change.before) : null,
    };
  });
  return {
    batchId: row.batch_id,
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    agentId: row.agent_id,
    threadId: row.thread_id,
    summary: row.summary,
    addedCount: views.filter((change) => change.op === "add").length,
    updatedCount: views.filter((change) => change.op === "update").length,
    deletedCount: views.filter((change) => change.op === "delete").length,
    changes: views,
    undoneAt: toIso(row.undone_at),
  };
}

export async function applyMemoryReview(
  sql: TidySql,
  owner: string,
  input: {
    agentId: string | null;
    threadId: string | null;
    actions: readonly MemoryReviewAction[];
    timeZone?: string;
  },
): Promise<MemoryReviewBatchView | null> {
  if (input.actions.length === 0) return null;
  return await sql.begin(async (tx) => {
    const changes: StoredChange[] = [];
    for (const action of input.actions) {
      if (action.op === "add") {
        const kind = action.kind;
        const subject =
          kind === "daily"
            ? action.subject && /^\d{4}-\d{2}-\d{2}$/.test(action.subject)
              ? action.subject
              : todayIn(input.timeZone)
            : clean(action.subject ?? null, MEMORY_LIMITS.subject);
        const content = clean(action.content, MEMORY_LIMITS.content);
        const context = clean(action.context ?? null, MEMORY_LIMITS.context);
        if (!content) continue;
        if (SUBJECT_KINDS.includes(kind) && !subject) continue;
        try {
          assertReviewMemoryInput(kind, { subject, content, context });
        } catch {
          continue;
        }
        if (subject && (SUBJECT_KINDS.includes(kind) || kind === "daily")) {
          const [same] = await tx.unsafe<ReviewNoteRow[]>(
            `SELECT * FROM chisabot_memory_notes
             WHERE owner_user_id = $1 AND kind = $2 AND lower(subject) = lower($3)
               AND visibility = 'private' AND shared = false
             LIMIT 1 FOR UPDATE`,
            [owner, kind, subject],
          );
          if (same) {
            if (same.content.includes(content)) continue;
            const merged = `${same.content}\n${content}`.slice(
              -MEMORY_LIMITS.content,
            );
            const [updated] = await tx.unsafe<ReviewNoteRow[]>(
              `UPDATE chisabot_memory_notes
               SET content = $3, context = COALESCE($4, context), updated_at = now()
               WHERE id = $1 AND owner_user_id = $2 RETURNING *`,
              [same.id, owner, merged, context],
            );
            if (updated) {
              changes.push({
                op: "update",
                noteId: updated.id,
                before: same,
                after: updated,
              });
            }
            continue;
          }
        }
        const [{ n }] = await tx.unsafe<{ n: number }[]>(
          "SELECT count(*)::int AS n FROM chisabot_memory_notes WHERE owner_user_id = $1",
          [owner],
        );
        if (Number(n) >= MEMORY_LIMITS.perUser) continue;
        const id = `mem_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
        const [inserted] = await tx.unsafe<ReviewNoteRow[]>(
          `INSERT INTO chisabot_memory_notes
             (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
           VALUES ($1, $2, $3, $4, $5, $6, $7, false, 'private')
           RETURNING *`,
          [id, owner, kind, subject, content, context, input.agentId],
        );
        if (inserted) {
          changes.push({
            op: "add",
            noteId: inserted.id,
            before: null,
            after: inserted,
          });
        }
        continue;
      }
      if (action.op === "update") {
        const [row] = await tx.unsafe<ReviewNoteRow[]>(
          "SELECT * FROM chisabot_memory_notes WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
          [action.id, owner],
        );
        if (!row || !canReviewModify(row, input.agentId)) continue;
        const kind = action.kind ?? row.kind;
        const subject =
          action.subject === undefined
            ? row.subject
            : clean(action.subject, MEMORY_LIMITS.subject);
        const content =
          action.content === undefined
            ? row.content
            : clean(action.content, MEMORY_LIMITS.content);
        const context =
          action.context === undefined
            ? row.context
            : clean(action.context, MEMORY_LIMITS.context);
        if (!content) continue;
        if (SUBJECT_KINDS.includes(kind) && !subject) continue;
        if (
          kind === row.kind &&
          subject === row.subject &&
          content === row.content &&
          context === row.context
        ) {
          continue;
        }
        try {
          assertReviewMemoryInput(kind, { subject, content, context });
        } catch {
          continue;
        }
        const [updated] = await tx.unsafe<ReviewNoteRow[]>(
          `UPDATE chisabot_memory_notes
           SET kind = $3, subject = $4, content = $5, context = $6, updated_at = now()
           WHERE id = $1 AND owner_user_id = $2 RETURNING *`,
          [row.id, owner, kind, subject, content, context],
        );
        if (updated) {
          changes.push({
            op: "update",
            noteId: updated.id,
            before: row,
            after: updated,
          });
        }
        continue;
      }
      const [row] = await tx.unsafe<ReviewNoteRow[]>(
        "SELECT * FROM chisabot_memory_notes WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
        [action.id, owner],
      );
      if (!row || !canReviewModify(row, input.agentId)) continue;
      await tx.unsafe(
        "DELETE FROM chisabot_memory_notes WHERE id = $1 AND owner_user_id = $2",
        [row.id, owner],
      );
      changes.push({
        op: "delete",
        noteId: row.id,
        before: row,
        after: null,
      });
    }
    if (changes.length === 0) return null;
    const batchId = `rev_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const added = changes.filter((change) => change.op === "add").length;
    const updated = changes.filter((change) => change.op === "update").length;
    const deleted = changes.filter((change) => change.op === "delete").length;
    const summary = `自动复盘：新增 ${added} 条、更新 ${updated} 条、删除 ${deleted} 条`;
    const [batch] = await tx.unsafe<BatchRow[]>(
      `INSERT INTO chisabot_memory_review_batches
         (batch_id, owner_user_id, agent_id, thread_id, summary, changes)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       RETURNING *`,
      [
        batchId,
        owner,
        input.agentId,
        input.threadId,
        summary,
        JSON.stringify(changes),
      ],
    );
    return batch ? batchView(batch) : null;
  });
}

export async function undoMemoryReview(
  sql: TidySql,
  owner: string,
  batchId: string,
  options: {
    deletedBotIds?: ReadonlySet<string>;
    isBotDeleted?: (agentId: string) => boolean | Promise<boolean>;
  } = {},
): Promise<MemoryReviewUndoResult> {
  if (!/^rev_[a-f0-9]{8,40}$/.test(batchId)) {
    return { restored: 0, skipped: 0 };
  }
  return await sql.begin(async (tx) => {
    const [batch] = await tx.unsafe<BatchRow[]>(
      `SELECT * FROM chisabot_memory_review_batches
       WHERE owner_user_id = $1 AND batch_id = $2 FOR UPDATE`,
      [owner, batchId],
    );
    if (!batch || batch.undone_at) return { restored: 0, skipped: 0 };
    const changes = parseStoredChanges(batch.changes);
    let restored = 0;
    let skipped = 0;
    for (let index = changes.length - 1; index >= 0; index -= 1) {
      const change = changes[index];
      if (!change) continue;
      if (change.op === "add") {
        const after = change.after;
        if (!after) {
          skipped += 1;
          continue;
        }
        const [current] = await tx.unsafe<ReviewNoteRow[]>(
          "SELECT * FROM chisabot_memory_notes WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
          [change.noteId, owner],
        );
        if (
          current &&
          current.kind === after.kind &&
          current.subject === after.subject &&
          current.content === after.content &&
          current.context === after.context
        ) {
          await tx.unsafe(
            "DELETE FROM chisabot_memory_notes WHERE id = $1 AND owner_user_id = $2",
            [change.noteId, owner],
          );
          restored += 1;
        } else {
          skipped += 1;
        }
        continue;
      }
      if (change.op === "update") {
        const before = change.before;
        const after = change.after;
        if (!before || !after) {
          skipped += 1;
          continue;
        }
        const [current] = await tx.unsafe<ReviewNoteRow[]>(
          "SELECT * FROM chisabot_memory_notes WHERE id = $1 AND owner_user_id = $2 FOR UPDATE",
          [change.noteId, owner],
        );
        if (
          current &&
          current.kind === after.kind &&
          current.subject === after.subject &&
          current.content === after.content &&
          current.context === after.context
        ) {
          await tx.unsafe(
            `UPDATE chisabot_memory_notes
             SET kind = $3, subject = $4, content = $5, context = $6, updated_at = now()
             WHERE id = $1 AND owner_user_id = $2`,
            [
              before.id,
              owner,
              before.kind,
              before.subject,
              before.content,
              before.context,
            ],
          );
          restored += 1;
        } else {
          skipped += 1;
        }
        continue;
      }
      const before = change.before;
      if (!before) {
        skipped += 1;
        continue;
      }
      const visibility = before.visibility ?? "private";
      if (visibility === "bot_private") {
        const deleted =
          !before.agent_id ||
          Boolean(options.deletedBotIds?.has(before.agent_id)) ||
          Boolean(await options.isBotDeleted?.(before.agent_id));
        if (deleted) {
          skipped += 1;
          continue;
        }
      }
      const inserted = await tx.unsafe<{ id: string }[]>(
        `INSERT INTO chisabot_memory_notes
           (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [
          before.id,
          owner,
          before.kind,
          before.subject,
          before.content,
          before.context,
          before.agent_id,
          Boolean(before.shared),
          visibility,
          toIso(before.created_at) ?? new Date().toISOString(),
          toIso(before.updated_at) ?? new Date().toISOString(),
        ],
      );
      if (inserted.length > 0) restored += 1;
      else skipped += 1;
    }
    await tx.unsafe(
      "UPDATE chisabot_memory_review_batches SET undone_at = now() WHERE owner_user_id = $1 AND batch_id = $2",
      [owner, batchId],
    );
    return { restored, skipped };
  });
}

export async function lastMemoryReviewBatch(
  sql: ReviewSql,
  owner: string,
): Promise<MemoryReviewBatchView | null> {
  const [row] = await sql.unsafe<BatchRow[]>(
    `SELECT * FROM chisabot_memory_review_batches
     WHERE owner_user_id = $1
       AND undone_at IS NULL
       AND created_at >= now() - make_interval(days => $2)
     ORDER BY created_at DESC LIMIT 1`,
    [owner, MEMORY_REVIEW_LIMITS.maxBatchAgeDays],
  );
  return row ? batchView(row) : null;
}

export async function listMemoryReviewBatches(
  sql: ReviewSql,
  owner: string,
  limit = 10,
): Promise<MemoryReviewBatchView[]> {
  const rows = await sql.unsafe<BatchRow[]>(
    `SELECT * FROM chisabot_memory_review_batches
     WHERE owner_user_id = $1
       AND created_at >= now() - make_interval(days => $2)
     ORDER BY created_at DESC LIMIT $3`,
    [owner, MEMORY_REVIEW_LIMITS.maxBatchAgeDays, limit],
  );
  return rows.map(batchView);
}
