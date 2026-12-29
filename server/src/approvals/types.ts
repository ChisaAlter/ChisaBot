import { AsyncLocalStorage } from "node:async_hooks";
import type { Message, RunAgentInput } from "@ag-ui/client";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import {
  type ProvenanceAuthority,
  parseProvenanceAuthority,
} from "../../../shared/provenance";
import type { AuditInitiator } from "../audit";
import { sha256Hex } from "../lib/runtime-helpers";
import {
  type ApprovalLevel,
  type ApprovalLevelSource,
  isApprovalLevel,
  isApprovalLevelSource,
} from "./level";

/** `handled` answers a hand-off: the person did it themselves, so it is never executed for them. */
export type ApprovalDecision =
  | "allow_once"
  | "allow_session"
  | "allow_always"
  | "deny"
  | "handled";
/**
 * What a matching custom rule does, in Dot's four behaviours: take action without asking; take
 * action only when the person explicitly asked for that exact action in this run's request; ask
 * before taking action; hand it off to the person.
 */
export type RuleBehaviour = "allow" | "pre_approved" | "ask" | "hand_off";
export const RULE_BEHAVIOURS = [
  "allow",
  "pre_approved",
  "ask",
  "hand_off",
] as const satisfies readonly RuleBehaviour[];
/** Commands on the person's own computer. */
export type HostCommandPolicy = "ask" | "allow" | "never";
/** Why the gate settled an action the way it did; stored on the request and in the audit row. */
export type ApprovalPolicyOutcome = {
  behaviour: "allow" | "ask" | "hand_off" | "deny";
  /** Which layer decided: a built-in safety requirement, a rule, auto-review, a session grant, or the default. */
  source:
    | "safety"
    | "team_rule"
    | "personal_rule"
    | "auto_review"
    | "session_grant"
    | "default"
    /** The person already declined this action, or an equivalent, earlier in this conversation. */
    | "person_declined";
  reason: string;
  ruleId?: string;
  review?: {
    verdict: "proceed" | "needs_approval" | "hand_off";
    preApproved: boolean;
    reason: string;
    /** The reviewer's safety classification; any value but `none` hands the action off. */
    safety?: "none" | "credentials" | "security_settings" | "payments";
    failedClosed?: boolean;
  };
};
export type ApprovalContinuation = {
  runId: string;
  threadId: string;
  toolCallId: string;
  toolName: string;
  args: unknown;
  messages: Message[];
  state: unknown;
  context: RunAgentInput["context"];
  forwardedProps: unknown;
  initiator?: AuditInitiator;
  /** Effective approval level for this run, when a delegation set one. */
  approvalLevel?: ApprovalLevel;
  /** Where that level came from: the target's own config, an inherited chief, or an engine cap. */
  approvalLevelSource?: ApprovalLevelSource;
  /** Provenance authority of the content that led to this action. */
  authority?: ProvenanceAuthority;
};
const actionContext = new AsyncLocalStorage<ApprovalContinuation>();
export const withApprovalContext = <T>(
  context: ApprovalContinuation,
  run: () => Promise<T>,
): Promise<T> => actionContext.run(context, run);
export const currentApprovalContext = () => actionContext.getStore();

export type ApprovalCandidate = {
  actorId: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  args: unknown;
  target?: unknown;
  continuation?: ApprovalContinuation;
  /**
   * 外部 MCP / 连接器工具（`plugins/store.ts` 的 `callTool` 置 true）：其 ref 是 `<serverId>/<toolName>`，可能与内置工具同名，
   * 所以不享受按 ref 的内置豁免（安全底线、自动复核、`level.edits` 的文件写放行）。
   */
  externalMcp?: boolean;
};
export type ApprovalAction = ApprovalCandidate & {
  runId: string;
  threadId: string;
  toolCallId: string;
  actionDigest: string;
  /** Set by the gate. Absent on a request opened by older code, which may still auto-approve. */
  policy?: ApprovalPolicyOutcome;
  /**
   * The same action with its volatile parts removed (snapshot ids, element refs), so a retry of a
   * declined or still-pending action is recognised as the same thing.
   */
  equivalence?: string;
  /** How many times the person had spoken in the conversation when this was asked. */
  userTurns?: number;
};
export type ApprovalRecord = {
  id: string;
  ownerUserId: string;
  action: ApprovalAction;
  status: "pending" | "approved" | "denied" | "consumed" | "completed";
  decision: ApprovalDecision | null;
  result: { content: string; error?: string } | null;
  createdAt: Date;
  decidedAt: Date | null;
  consumedAt: Date | null;
  completedAt: Date | null;
};
/**
 * An action class and what happens to it. `botId`, `toolRef`, `effect` and `scope` (the target) are
 * exact values or globs where `*` matches anything, so `mcp/gmail/*` names every Gmail tool.
 */
export type ApprovalRule = {
  id: string;
  ownerUserId: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  behaviour: RuleBehaviour;
  revokedAt: Date | null;
  createdAt: Date;
};
export type ApprovalTeamRule = Omit<ApprovalRule, "ownerUserId"> & {
  createdBy: string | null;
};
export type ApprovalSessionGrant = {
  id: string;
  ownerUserId: string;
  threadId: string;
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
};
export type BulkApprovalDecisionItem = {
  id: string;
  ok: boolean;
  status?: ApprovalRecord["status"];
  error?: string;
};
export type BulkApprovalDecisionResult = {
  results: BulkApprovalDecisionItem[];
  succeeded: number;
  failed: number;
};
export type ApprovalRuleInput = {
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  behaviour: RuleBehaviour;
};
export type ApprovalPreferences = {
  enabled: boolean;
  autoReview: boolean;
  hostCommands: HostCommandPolicy;
};
export type ApprovalTeamSettings = {
  enforceAutoReview: boolean;
  customRulesEnabled: boolean;
  hostCommandsCap: HostCommandPolicy;
};
export type ApprovalEquivalentMatch = Pick<
  ApprovalRecord,
  "id" | "status" | "decision"
> & {
  action: Pick<ApprovalAction, "userTurns">;
};
/** The newest request in this conversation for an equivalent action, other than this call. */
export type ApprovalPolicyStore = {
  preferences(ownerUserId: string): Promise<ApprovalPreferences>;
  setPreferences(
    ownerUserId: string,
    input: Partial<ApprovalPreferences>,
  ): Promise<ApprovalPreferences>;
  teamSettings(): Promise<ApprovalTeamSettings>;
  setTeamSettings(
    by: string,
    input: Partial<ApprovalTeamSettings>,
  ): Promise<ApprovalTeamSettings>;
  teamRules(): Promise<ApprovalTeamRule[]>;
  createRule(
    ownerUserId: string,
    input: ApprovalRuleInput,
  ): Promise<ApprovalRule>;
  createTeamRule(
    by: string,
    input: ApprovalRuleInput,
  ): Promise<ApprovalTeamRule>;
  /** Owner-scoped: another person's rule id is not found. */
  updateRule(
    ownerUserId: string,
    id: string,
    input: Partial<ApprovalRuleInput>,
  ): Promise<ApprovalRule>;
  updateTeamRule(
    by: string,
    id: string,
    input: Partial<ApprovalRuleInput>,
  ): Promise<ApprovalTeamRule>;
  revokeTeamRule(by: string, id: string): Promise<void>;
  /** The newest request in this conversation for an equivalent action, other than this call. */
  findEquivalent(input: {
    ownerUserId: string;
    threadId: string;
    equivalence: string;
    excludeToolCallId: string;
  }): Promise<ApprovalEquivalentMatch | undefined>;
  /**
   * Close this person's pending requests that `match` selects without executing them: the waiting
   * conversation is resumed with `reason` as the result, and each is audited.
   */
  withdrawPending(
    ownerUserId: string,
    reason: string,
    match: (action: ApprovalAction) => boolean,
  ): Promise<string[]>;
  /** Active, unexpired thread-scoped session grants for this owner and thread. */
  sessionGrants?(
    ownerUserId: string,
    threadId: string,
  ): Promise<ApprovalSessionGrant[]>;
  /** One audit row per settled action, so every verdict can be read back. */
  recordDecision(input: {
    ownerUserId: string;
    botId: string;
    toolRef: string;
    effect: string;
    scope: string;
    outcome: ApprovalPolicyOutcome;
    initiator?: AuditInitiator;
  }): Promise<void>;
};
export type ApprovalPermit = {
  replay?: unknown;
  complete(result: unknown): Promise<void>;
};
export type ApprovalGate = (
  candidate: ApprovalCandidate,
) => Promise<ApprovalPermit | undefined>;

let defaultApprovalGate: ApprovalGate | undefined;

/** The deployment's approval gate, for headless tools that have no service handle of their own. */
export function setDefaultApprovalGate(gate: ApprovalGate | undefined): void {
  defaultApprovalGate = gate;
}

export function currentApprovalGate(): ApprovalGate | undefined {
  return defaultApprovalGate;
}
export type ApprovalPage = {
  view: "pending" | "history";
  limit: number;
  cursor?: string;
};

export type ApprovalStore = {
  enabled(ownerUserId: string): Promise<boolean>;
  setEnabled(ownerUserId: string, enabled: boolean): Promise<void>;
  open(action: ApprovalAction): Promise<ApprovalRecord>;
  get(ownerUserId: string, id: string): Promise<ApprovalRecord>;
  list(ownerUserId: string): Promise<ApprovalRecord[]>;
  listPage(ownerUserId: string, page: ApprovalPage): Promise<{
    requests: ApprovalRecord[];
    total: number;
    nextCursor: string | null;
  }>;
  decide(
    ownerUserId: string,
    id: string,
    decision: ApprovalDecision,
  ): Promise<ApprovalRecord>;
  consume(ownerUserId: string, id: string, digest: string): Promise<boolean>;
  saveResult(
    ownerUserId: string,
    id: string,
    result: { content: string; error?: string },
  ): Promise<boolean>;
  finish(ownerUserId: string, id: string): Promise<void>;
  rules(ownerUserId: string): Promise<ApprovalRule[]>;
  revoke(ownerUserId: string, id: string): Promise<void>;
  policy?: ApprovalPolicyStore;
};
export class ApprovalRefusedError extends Error {
  /** Machine-readable refusal reason for callers that must branch on it (e.g. duplicate answers). */
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "ApprovalRefusedError";
    this.code = code;
  }
}
export class ApprovalNotFoundError extends Error {
  constructor() {
    super("This approval could not be found.");
    this.name = "ApprovalNotFoundError";
  }
}
export function parseApprovalResult(value: unknown): {
  content: string;
  error?: string;
} {
  if (typeof value === "string") return { content: value };
  if (
    value &&
    typeof value === "object" &&
    "content" in value &&
    typeof value.content === "string"
  ) {
    if (
      "error" in value &&
      value.error !== undefined &&
      typeof value.error !== "string"
    )
      throw new ApprovalRefusedError("The saved tool error is invalid.");
    return {
      content: value.content,
      ...("error" in value && typeof value.error === "string"
        ? { error: value.error }
        : {}),
    };
  }
  throw new ApprovalRefusedError("The saved tool result is invalid.");
}
export function parseApprovalContinuation(
  value: unknown,
): ApprovalContinuation {
  if (!value || typeof value !== "object")
    throw new ApprovalRefusedError(
      "The interrupted conversation is unavailable.",
    );
  const input = value as Partial<ApprovalContinuation>;
  if (
    typeof input.toolCallId !== "string" ||
    !input.toolCallId ||
    typeof input.toolName !== "string" ||
    !input.toolName
  )
    throw new ApprovalRefusedError(
      "The interrupted tool identity is unavailable.",
    );
  const parsed = RunAgentInputSchema.safeParse({ ...input, tools: [] });
  if (!parsed.success)
    throw new ApprovalRefusedError("The interrupted conversation is invalid.");
  if (
    input.approvalLevel !== undefined &&
    !isApprovalLevel(input.approvalLevel)
  )
    throw new ApprovalRefusedError(
      "The interrupted conversation has an invalid approval level.",
    );
  if (
    input.approvalLevelSource !== undefined &&
    !isApprovalLevelSource(input.approvalLevelSource)
  )
    throw new ApprovalRefusedError(
      "The interrupted conversation has an invalid approval level source.",
    );
  const authority =
    input.authority === undefined
      ? undefined
      : parseProvenanceAuthority(input.authority);
  if (input.authority !== undefined && !authority)
    throw new ApprovalRefusedError(
      "The interrupted conversation has an invalid authority.",
    );
  return {
    runId: parsed.data.runId,
    threadId: parsed.data.threadId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    args: input.args,
    messages: parsed.data.messages,
    state: parsed.data.state,
    context: parsed.data.context,
    forwardedProps: parsed.data.forwardedProps,
    ...(input.initiator ? { initiator: input.initiator } : {}),
    ...(input.approvalLevel ? { approvalLevel: input.approvalLevel } : {}),
    ...(input.approvalLevelSource
      ? { approvalLevelSource: input.approvalLevelSource }
      : {}),
    ...(authority ? { authority } : {}),
  };
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
    .join(",")}}`;
}
export function approvalAction(candidate: ApprovalCandidate): ApprovalAction {
  const continuation = candidate.continuation ?? currentApprovalContext();
  if (
    !continuation?.runId ||
    !continuation.threadId ||
    !continuation.toolCallId
  )
    throw new ApprovalRefusedError(
      "This action needs your approval, but it was not started from a conversation that can ask you. Nothing was done. Ask for it in a chat with this Bot, or change your rules in Approvals.",
    );
  if (
    ![
      candidate.actorId,
      candidate.botId,
      candidate.toolRef,
      candidate.effect,
      candidate.scope,
    ].every((value) => typeof value === "string" && value.trim())
  )
    throw new ApprovalRefusedError("The action identity is incomplete.");
  const actionDigest = sha256Hex(canonical({
        actorId: candidate.actorId,
        botId: candidate.botId,
        toolRef: candidate.toolRef,
        effect: candidate.effect,
        scope: candidate.scope,
        args: candidate.args,
        target: candidate.target,
      }));
  return {
    ...candidate,
    continuation,
    runId: continuation.runId,
    threadId: continuation.threadId,
    toolCallId: continuation.toolCallId,
    actionDigest,
  };
}

/**
 * The sibling key an approval's `args`/`target` uses to declare fields the card must show exactly
 * as stored: an approved prompt is the very text that runs, so masking it would ask the person to
 * allow one thing and do another. Naming a key here is a deliberate act by the code building the
 * preview — nothing reaches it by accident — and the key itself is dropped from the preview.
 */
export const PREVIEW_VERBATIM = "previewVerbatim";

export function approvalPreview(args: unknown, depth = 0): unknown {
  if (depth > 4) return "…";
  if (Array.isArray(args))
    return args.slice(0, 20).map((value) => approvalPreview(value, depth + 1));
  if (args && typeof args === "object") {
    const declared = (args as Record<string, unknown>)[PREVIEW_VERBATIM];
    const verbatim = new Set(
      Array.isArray(declared)
        ? declared.filter((key): key is string => typeof key === "string")
        : [],
    );
    return Object.fromEntries(
      Object.entries(args)
        .filter(([key]) => key !== PREVIEW_VERBATIM)
        .slice(0, 20)
        .map(([key, value]) => [
          key,
          // Secrets by name. Not `text` or `content`: what is typed, written or sent is exactly
          // what the person is approving, and hiding it let a Bot get "Allow once" on a payload
          // nobody could see. Secret-looking values inside it are still masked below — unless the
          // caller named the key in `previewVerbatim`, where hiding it would falsify the approval.
          verbatim.has(key)
            ? value
            : /pass|secret|token|authorization|cookie|credential/i.test(key)
              ? "[private value]"
              : approvalPreview(value, depth + 1),
        ]),
    );
  }
  if (typeof args === "string")
    return (args.length > 2000 ? `${args.slice(0, 1999)}…` : args)
      .replace(
        /((?:password|token|secret|api[_-]?key)\s*[=:]\s*)[^\s;]+/gi,
        "$1[private value]",
      )
      .replace(/Bearer\s+\S+/gi, "Bearer [private value]");
  return args;
}
