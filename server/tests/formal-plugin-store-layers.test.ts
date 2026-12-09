/**
 * 形式化状态机证明：Plugin Store 三层判定隔离（grant / policy / audit）
 * 与一次性 CAS 审批状态机（`server/src/plugins/store.ts` & `server/src/approvals/store.ts`）。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type StateModel,
} from "../../shared/verification/model-checker";

type GrantMode = "none" | "explicit" | "auto_grant";
type PolicyVerdict = "allow" | "deny_enforce" | "deny_dry_run";
type LayerPhase = "idle" | "l1_passed" | "l2_passed" | "executed" | "refused";

type PluginLayerState = {
  grantMode: GrantMode;
  toolDisabled: boolean;
  policyVerdict: PolicyVerdict;
  contentSafe: boolean;
  privateShareAllowed: boolean;
  phase: LayerPhase;
  l2Evaluated: boolean;
  vendorExecutions: number;
  auditRejections: number;
  auditExecutions: number;
};

const initialPluginLayerState = (): PluginLayerState => ({
  grantMode: "none",
  toolDisabled: false,
  policyVerdict: "allow",
  contentSafe: true,
  privateShareAllowed: true,
  phase: "idle",
  l2Evaluated: false,
  vendorExecutions: 0,
  auditRejections: 0,
  auditExecutions: 0,
});

const pluginLayerModel: StateModel<PluginLayerState> = {
  name: "plugin-store-three-layer-isolation",
  initial: initialPluginLayerState,
  canonicalize: (s) =>
    [
      s.grantMode,
      s.toolDisabled ? 1 : 0,
      s.policyVerdict,
      s.contentSafe ? 1 : 0,
      s.privateShareAllowed ? 1 : 0,
      s.phase,
      s.l2Evaluated ? 1 : 0,
      s.vendorExecutions,
      s.auditRejections,
      s.auditExecutions,
    ].join("|"),
  isTerminal: (s) => s.phase === "executed" || s.phase === "refused",
  transitions: [
    {
      name: "cfg_grant_explicit",
      guard: (s) => s.phase === "idle" && s.grantMode === "none",
      apply: (s) => ({ ...s, grantMode: "explicit" }),
    },
    {
      name: "cfg_grant_auto",
      guard: (s) => s.phase === "idle" && s.grantMode === "none",
      apply: (s) => ({ ...s, grantMode: "auto_grant" }),
    },
    {
      name: "cfg_disable_tool",
      guard: (s) => s.phase === "idle" && !s.toolDisabled,
      apply: (s) => ({ ...s, toolDisabled: true }),
    },
    {
      name: "cfg_policy_deny_enforce",
      guard: (s) => s.phase === "idle" && s.policyVerdict === "allow",
      apply: (s) => ({ ...s, policyVerdict: "deny_enforce" }),
    },
    {
      name: "cfg_policy_deny_dry_run",
      guard: (s) => s.phase === "idle" && s.policyVerdict === "allow",
      apply: (s) => ({ ...s, policyVerdict: "deny_dry_run" }),
    },
    {
      name: "cfg_content_unsafe",
      guard: (s) => s.phase === "idle" && s.contentSafe,
      apply: (s) => ({ ...s, contentSafe: false }),
    },
    {
      name: "cfg_private_share_deny",
      guard: (s) => s.phase === "idle" && s.privateShareAllowed,
      apply: (s) => ({ ...s, privateShareAllowed: false }),
    },
    {
      name: "l1_grant_check",
      guard: (s) => s.phase === "idle",
      apply: (s) =>
        s.grantMode === "none" || s.toolDisabled
          ? { ...s, phase: "refused", auditRejections: s.auditRejections + 1 }
          : { ...s, phase: "l1_passed" },
    },
    {
      name: "l2_policy_evaluate",
      guard: (s) => s.phase === "l1_passed",
      apply: (s) => {
        const auditRej =
          s.auditRejections + (s.policyVerdict !== "allow" ? 1 : 0);
        if (s.policyVerdict === "deny_enforce") {
          return {
            ...s,
            l2Evaluated: true,
            phase: "refused",
            auditRejections: auditRej,
          };
        }
        if (!s.contentSafe || !s.privateShareAllowed) {
          return {
            ...s,
            l2Evaluated: true,
            phase: "refused",
            auditRejections: auditRej + 1,
          };
        }
        return {
          ...s,
          l2Evaluated: true,
          phase: "l2_passed",
          auditRejections: auditRej,
        };
      },
    },
    {
      name: "l3_execute_and_audit",
      guard: (s) => s.phase === "l2_passed",
      apply: (s) => ({
        ...s,
        phase: "executed",
        vendorExecutions: s.vendorExecutions + 1,
        auditExecutions: s.auditExecutions + 1,
      }),
    },
  ],
  invariants: [
    {
      name: "l1_blocks_never_reach_l2_or_vendor",
      check: (s) =>
        (s.grantMode !== "none" && !s.toolDisabled) ||
        (!s.l2Evaluated && s.vendorExecutions === 0) ||
        "未授权或已停用工具越层进入 Policy/Vendor",
    },
    {
      name: "l2_blocks_never_execute_vendor",
      check: (s) =>
        (s.policyVerdict !== "deny_enforce" &&
          s.contentSafe &&
          s.privateShareAllowed) ||
        s.vendorExecutions === 0 ||
        "L2 策略/内容治理/共享门禁拦截失效",
    },
    {
      name: "dry_run_denial_still_audited",
      check: (s) =>
        s.phase !== "executed" ||
        s.policyVerdict !== "deny_dry_run" ||
        (s.auditRejections >= 1 && s.auditExecutions === 1) ||
        "dry-run 拒绝未落审计",
    },
    {
      name: "every_terminal_outcome_is_audited",
      check: (s) =>
        s.phase === "refused"
          ? s.auditRejections >= 1
          : s.phase === "executed"
            ? s.auditExecutions === 1 && s.vendorExecutions === 1
            : true,
    },
  ],
};

type ApprovalStatus =
  | "none"
  | "pending"
  | "approved"
  | "denied"
  | "consumed"
  | "completed";
type ApprovalDecision = null | "allow_once" | "allow_always" | "deny";

type ApprovalCasState = {
  status: ApprovalStatus;
  decision: ApprovalDecision;
  ruleActive: boolean;
  digestMutated: boolean;
  consumeCount: number;
  resultSavedCount: number;
  auditDecisionCount: number;
};

const initialApprovalState = (): ApprovalCasState => ({
  status: "none",
  decision: null,
  ruleActive: false,
  digestMutated: false,
  consumeCount: 0,
  resultSavedCount: 0,
  auditDecisionCount: 0,
});

function applyConsumeCas(s: Readonly<ApprovalCasState>): ApprovalCasState {
  if (s.digestMutated || s.status !== "approved") return { ...s };
  if (s.decision === "allow_always" && !s.ruleActive) return { ...s };
  return { ...s, status: "consumed", consumeCount: s.consumeCount + 1 };
}

const approvalCasModel: StateModel<ApprovalCasState> = {
  name: "approval-one-shot-cas",
  initial: initialApprovalState,
  canonicalize: (s) =>
    [
      s.status,
      s.decision ?? "_",
      s.ruleActive ? 1 : 0,
      s.digestMutated ? 1 : 0,
      s.consumeCount,
      s.resultSavedCount,
      s.auditDecisionCount,
    ].join("|"),
  isTerminal: (s) =>
    s.status === "denied" ||
    s.status === "completed" ||
    (s.status === "approved" &&
      (s.digestMutated || (s.decision === "allow_always" && !s.ruleActive))),
  transitions: [
    {
      name: "open_pending",
      guard: (s) => s.status === "none",
      apply: (s) => ({ ...s, status: "pending" }),
    },
    {
      name: "open_auto_approved_by_rule",
      guard: (s) => s.status === "none",
      apply: (s) => ({
        ...s,
        status: "approved",
        decision: "allow_always",
        ruleActive: true,
      }),
    },
    {
      name: "decide_allow_once",
      guard: (s) => s.status === "pending",
      apply: (s) => ({
        ...s,
        status: "approved",
        decision: "allow_once",
        auditDecisionCount: s.auditDecisionCount + 1,
      }),
    },
    {
      name: "decide_allow_always",
      guard: (s) => s.status === "pending",
      apply: (s) => ({
        ...s,
        status: "approved",
        decision: "allow_always",
        ruleActive: true,
        auditDecisionCount: s.auditDecisionCount + 1,
      }),
    },
    {
      name: "decide_deny",
      guard: (s) => s.status === "pending",
      apply: (s) => ({
        ...s,
        status: "denied",
        decision: "deny",
        auditDecisionCount: s.auditDecisionCount + 1,
      }),
    },
    {
      name: "duplicate_decide_rejected",
      guard: (s) => s.status !== "none" && s.status !== "pending",
      apply: (s) => ({ ...s }),
    },
    {
      name: "mutate_action_digest",
      guard: (s) =>
        (s.status === "pending" || s.status === "approved") && !s.digestMutated,
      apply: (s) => ({ ...s, digestMutated: true }),
    },
    {
      name: "revoke_allow_always_rule",
      guard: (s) => s.ruleActive && s.status === "approved",
      apply: (s) => ({ ...s, ruleActive: false }),
    },
    {
      name: "consume_cas",
      guard: (s) =>
        s.status === "approved" ||
        s.status === "consumed" ||
        s.status === "denied",
      apply: (s) => applyConsumeCas(s),
    },
    {
      name: "save_result_once",
      guard: (s) => s.status === "consumed",
      apply: (s) =>
        s.resultSavedCount === 0 ? { ...s, resultSavedCount: 1 } : { ...s },
    },
    {
      name: "finish_consumed",
      guard: (s) => s.status === "consumed" && s.resultSavedCount === 1,
      apply: (s) => ({ ...s, status: "completed" }),
    },
  ],
  invariants: [
    {
      name: "one_shot_consume_cas",
      check: (s) => s.consumeCount <= 1 || `审批被消费 ${s.consumeCount} 次`,
    },
    {
      name: "denied_never_consumed",
      check: (s) => s.status !== "denied" || s.consumeCount === 0,
    },
    {
      name: "digest_mutation_blocks_consumption",
      check: (s) => !s.digestMutated || s.consumeCount === 0,
    },
    {
      name: "revoked_rule_blocks_consumption",
      check: (s) =>
        s.decision !== "allow_always" || s.ruleActive || s.consumeCount === 0,
    },
    {
      name: "decision_and_result_immutable",
      check: (s) => s.auditDecisionCount <= 1 && s.resultSavedCount <= 1,
    },
  ],
};

describe("formal: plugin store 3-layer isolation & one-shot approval CAS", () => {
  test("BFS exhaustive verification proves grant/policy/audit 3-layer isolation", () => {
    const res = assertModelHolds(pluginLayerModel, { maxStates: 10_000 });
    expect(res.ok).toBe(true);
    expect(res.exploredStates).toBeGreaterThanOrEqual(50);
    expect(res.deadTransitions).toEqual([]);
  });

  test("BFS exhaustive verification proves one-shot approval CAS & revocation safety", () => {
    const res = assertModelHolds(approvalCasModel, { maxStates: 10_000 });
    expect(res.ok).toBe(true);
    expect(res.exploredStates).toBeGreaterThanOrEqual(20);
    expect(res.deadTransitions).toEqual([]);
  });

  test("fast-check randomized 3-layer policy & approval CAS sequences satisfy all invariants", () => {
    const ops = approvalCasModel.transitions;
    fc.assert(
      fc.property(
        fc.constantFrom<GrantMode>("none", "explicit", "auto_grant"),
        fc.boolean(),
        fc.constantFrom<PolicyVerdict>("allow", "deny_enforce", "deny_dry_run"),
        fc.boolean(),
        fc.boolean(),
        fc.array(fc.integer({ min: 0, max: ops.length - 1 }), {
          minLength: 4,
          maxLength: 30,
        }),
        (
          grantMode,
          toolDisabled,
          policyVerdict,
          contentSafe,
          privateShareAllowed,
          seq,
        ) => {
          let layer: PluginLayerState = {
            ...initialPluginLayerState(),
            grantMode,
            toolDisabled,
            policyVerdict,
            contentSafe,
            privateShareAllowed,
          };
          for (const name of [
            "l1_grant_check",
            "l2_policy_evaluate",
            "l3_execute_and_audit",
          ]) {
            const tr = pluginLayerModel.transitions.find(
              (t) => t.name === name,
            );
            if (tr?.guard(layer)) layer = tr.apply(layer);
            for (const inv of pluginLayerModel.invariants)
              expect(inv.check(layer)).toBe(true);
          }
          let cas = initialApprovalState();
          for (const idx of seq) {
            const tr = ops[idx];
            if (tr?.guard(cas)) cas = tr.apply(cas);
            for (const inv of approvalCasModel.invariants)
              expect(inv.check(cas)).toBe(true);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
