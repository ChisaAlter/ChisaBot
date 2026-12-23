/**
 * Approval levels and how they flow down a delegation.
 *
 * A level is a default trust setting for a Bot, layered under the existing rules: the safety floor
 * is always highest, an explicit rule can override the level, and the level decides what happens
 * when no rule matches. Levels only ever rise when work is delegated (`max(own, inherited)`), and
 * the inherited value is capped by what the target engine can actually enforce.
 */
export const APPROVAL_LEVELS = ["ask", "edits", "auto", "full"] as const;
export type ApprovalLevel = (typeof APPROVAL_LEVELS)[number];
export type ApprovalLevelSource = "own" | "chief" | "engine_cap";

const RANK: Record<ApprovalLevel, number> = {
  ask: 0,
  edits: 1,
  auto: 2,
  full: 3,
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
  return (
    value === "own" || value === "chief" || value === "engine_cap"
  );
}

export function parseApprovalLevel(
  value: unknown,
  fallback: ApprovalLevel = "ask",
): ApprovalLevel {
  return isApprovalLevel(value) ? value : fallback;
}

export function levelRank(level: ApprovalLevel): number {
  return RANK[level];
}

export function maxApprovalLevel(
  left: ApprovalLevel,
  right: ApprovalLevel,
): ApprovalLevel {
  return RANK[left] >= RANK[right] ? left : right;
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
  level: ApprovalLevel,
  engine: string | undefined,
): ApprovalLevel {
  const supported = engine ? ENGINE_APPROVAL_CAPS[engine] : undefined;
  if (!supported || supported.length === 0) return level;
  const allowed = supported.filter((entry) => RANK[entry] <= RANK[level]);
  return allowed.length > 0
    ? allowed.reduce((best, entry) =>
        RANK[entry] > RANK[best] ? entry : best,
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
    inherited && RANK[inherited] > RANK[own] ? "chief" : "own";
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
