import {
  APPROVAL_LEVEL_WORDS,
  type ApprovalLevelWord,
  approvalLevelWord,
  legacyApprovalLevel,
} from "../../../shared/bot-permission";

/**
 * Approval levels and how they flow down a delegation.
 *
 * A level is a default trust setting for a Bot, layered under the existing rules: the safety floor
 * is always highest, an explicit rule can override the level, and the level decides what happens
 * when no rule matches. Levels only ever rise when work is delegated (`max(own, inherited)`), and
 * the inherited value is capped by what the target engine can actually enforce.
 *
 * 权限词汇的唯一来源是 `shared/bot-permission.ts`：这里内部只认规范词 `ApprovalLevelWord`
 * （`level.ask` / `level.edits` / `level.auto` / `level.full`）；`ApprovalLevel` 是存储
 * （`agents.configuration.approvalLevel`）、forwarded props 与旧 API 上的旧词边界写法，已弃用。
 */
/** @deprecated 旧词（存储 / forwarded props / API 边界）；判定用 `ApprovalLevelWord`。 */
export const APPROVAL_LEVELS = ["ask", "edits", "auto", "full"] as const;
export type ApprovalLevel = (typeof APPROVAL_LEVELS)[number];
export type ApprovalLevelSource = "own" | "chief" | "engine_cap";

export type { ApprovalLevelWord };

const RANK: Record<ApprovalLevelWord, number> = {
  "level.ask": 0,
  "level.edits": 1,
  "level.auto": 2,
  "level.full": 3,
};

/** 旧词深度的次序（`ask` 最严，`full` 最宽），与规范词同序。 */
const LEGACY_RANK: Record<ApprovalLevel, number> = {
  ask: RANK["level.ask"],
  edits: RANK["level.edits"],
  auto: RANK["level.auto"],
  full: RANK["level.full"],
};

export function isApprovalLevel(value: unknown): value is ApprovalLevel {
  return (
    typeof value === "string" &&
    (APPROVAL_LEVELS as readonly string[]).includes(value)
  );
}

export function isApprovalLevelSource(
  value: unknown,
): value is ApprovalLevelSource {
  return value === "own" || value === "chief" || value === "engine_cap";
}

export function parseApprovalLevel(
  value: unknown,
  fallback: ApprovalLevel = "ask",
): ApprovalLevel {
  return isApprovalLevel(value) ? value : fallback;
}

/** 规范词（边界解析旧词；`ask` → `level.ask`）。判定只认这个。 */
export function levelWord(value: unknown): ApprovalLevelWord {
  return approvalLevelWord(value) ?? "level.ask";
}

/** 规范词 → 旧词（写存储、写 forwarded props）。 */
export function levelLegacy(word: ApprovalLevelWord): ApprovalLevel {
  return legacyApprovalLevel(word);
}

export function levelRank(level: ApprovalLevelWord | ApprovalLevel): number {
  return RANK[levelWord(level)];
}

export function maxApprovalLevel(
  left: ApprovalLevel | ApprovalLevelWord,
  right: ApprovalLevel | ApprovalLevelWord,
): ApprovalLevel {
  const leftWord = levelWord(left);
  const rightWord = levelWord(right);
  return levelLegacy(RANK[leftWord] >= RANK[rightWord] ? leftWord : rightWord);
}

/**
 * What each engine can enforce. Built-in runs support every level; a remote AG-UI endpoint has no
 * native auto-review or full-access mode, so it is capped at `edits`. Unknown engines keep the full
 * range rather than silently lowering a person's explicit choice.
 */
export const ENGINE_APPROVAL_CAPS: Readonly<
  Record<string, readonly ApprovalLevel[]>
> = {
  native: ["ask", "edits", "auto", "full"],
  dsh: ["ask", "edits", "auto", "full"],
  classic: ["ask", "edits", "auto", "full"],
  "remote-ag-ui": ["ask", "edits"],
};

export function engineCap(
  level: ApprovalLevel | ApprovalLevelWord,
  engine: string | undefined,
): ApprovalLevel {
  const supported = engine ? ENGINE_APPROVAL_CAPS[engine] : undefined;
  if (!supported || supported.length === 0)
    return levelLegacy(levelWord(level));
  const target = RANK[levelWord(level)];
  const allowed = supported.filter((entry) => LEGACY_RANK[entry] <= target);
  return allowed.length > 0
    ? allowed.reduce((best, entry) =>
        LEGACY_RANK[entry] > LEGACY_RANK[best] ? entry : best,
      )
    : "ask";
}

export type AssignmentLevelInput = {
  /** The target Bot's own configured level. */
  own: ApprovalLevel;
  /** The delegating Bot's level, when inheritance is allowed. */
  inherited?: ApprovalLevel;
  /** The target engine, for capability capping. */
  engine?: string;
  /** Whether the work originates from a person or routine (external sources never inherit). */
  eligible?: boolean;
};

export type AssignmentLevel = {
  level: ApprovalLevel;
  source: ApprovalLevelSource;
};

/**
 * Compute the level a delegated run executes at.
 *
 * - Only a person/routine-originated delegation inherits; webhook/API/peer-only sources do not.
 * - Inheritance only raises: `max(own, inherited)`.
 * - The result is capped by the target engine; if the cap lowered it, the source is `engine_cap`.
 */
export function assignmentLevel(input: AssignmentLevelInput): AssignmentLevel {
  const own = input.own;
  const inherited =
    input.eligible !== false && input.inherited ? input.inherited : undefined;
  const raised = inherited ? maxApprovalLevel(own, inherited) : own;
  const source: ApprovalLevelSource =
    inherited && LEGACY_RANK[inherited] > LEGACY_RANK[own] ? "chief" : "own";
  const capped = engineCap(raised, input.engine);
  return {
    level: capped,
    source: capped !== raised ? "engine_cap" : source,
  };
}

/** Read the delegated level from a run's forwarded props, if present. */
export function approvalLevelFromForwardedProps(
  forwarded: unknown,
): ApprovalLevel | undefined {
  if (!forwarded || typeof forwarded !== "object" || Array.isArray(forwarded))
    return undefined;
  const value = (forwarded as Record<string, unknown>).chisabotApprovalLevel;
  return isApprovalLevel(value) ? value : undefined;
}

/** Read where the delegated level came from (own config vs inherited chief vs engine cap). */
export function approvalLevelSourceFromForwardedProps(
  forwarded: unknown,
): ApprovalLevelSource | undefined {
  if (!forwarded || typeof forwarded !== "object" || Array.isArray(forwarded))
    return undefined;
  const value = (forwarded as Record<string, unknown>)
    .chisabotApprovalLevelSource;
  return isApprovalLevelSource(value) ? value : undefined;
}

/** Engine name for a profile: a remote endpoint is capped, a built-in Bot runs natively. */
export function engineForProfile(profile: {
  endpoint?: string | null;
}): string {
  return profile.endpoint ? "remote-ag-ui" : "native";
}

/** 规范词的完整清单（测试与文档用）。 */
export { APPROVAL_LEVEL_WORDS };
