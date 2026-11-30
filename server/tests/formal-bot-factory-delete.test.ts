import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  exploreModel,
  type StateModel,
} from "../../shared/verification/model-checker";

/**
 * Bot-initiated deletion is a permission + one-shot approval lifecycle, so it gets the same
 * deterministic BFS/property treatment as the other high-risk gates. The state is deliberately
 * small and exact: ownership may change while a card is pending; execution re-checks ownership;
 * an approved request is consumed; purge may finish only after deletion.
 */
type Owner = "creator" | "other";
type Approval = "none" | "pending" | "consumed";
type Purge = "none" | "running" | "done" | "failed";

type DeleteState = {
  owner: Owner;
  approval: Approval;
  deleted: boolean;
  purge: Purge;
  purgeCalls: 0 | 1 | 2;
  outsiderRefused: boolean;
  deletedWhileOther: boolean;
};

type Mutants = {
  ignoreOwnershipOnApprove?: boolean;
  replayConsumedApproval?: boolean;
};

const initial = (): DeleteState => ({
  owner: "creator",
  approval: "none",
  deleted: false,
  purge: "none",
  purgeCalls: 0,
  outsiderRefused: false,
  deletedWhileOther: false,
});

function createDeleteModel(
  mutants: Mutants = {},
  name = "bot-factory-delete-permission",
): StateModel<DeleteState> {
  return {
    name,
    initial,
    canonicalize: (s) =>
      [
        s.owner,
        s.approval,
        s.deleted,
        s.purge,
        s.purgeCalls,
        s.outsiderRefused,
      ].join("|"),
    transitions: [
      {
        name: "requestDelete(creator)",
        guard: (s) => s.approval === "none" && !s.deleted,
        apply: (s) => ({ ...s, approval: "pending" }),
      },
      {
        name: "requestDelete(outsider)",
        guard: (s) => !s.outsiderRefused,
        apply: (s) => ({ ...s, outsiderRefused: true }),
      },
      {
        name: "ownershipPassesToOther",
        guard: (s) => s.owner === "creator" && !s.deleted,
        apply: (s) => ({ ...s, owner: "other" }),
      },
      {
        name: "ownershipReturnsToCreator",
        guard: (s) => s.owner === "other" && !s.deleted,
        apply: (s) => ({ ...s, owner: "creator" }),
      },
      {
        name: "approveAndExecute",
        guard: (s) => s.approval === "pending",
        apply: (s) => {
          const mayDelete =
            s.owner === "creator" || mutants.ignoreOwnershipOnApprove === true;
          return mayDelete
            ? {
                ...s,
                approval: "consumed",
                deleted: true,
                purge: "running",
                purgeCalls: 1,
                deletedWhileOther: s.owner === "other",
              }
            : { ...s, approval: "consumed" };
        },
      },
      {
        name: "deny",
        guard: (s) => s.approval === "pending",
        apply: (s) => ({ ...s, approval: "none" }),
      },
      {
        name: "finishPurge",
        guard: (s) => s.purge === "running",
        apply: (s) => ({ ...s, purge: "done" }),
      },
      {
        name: "failPurge",
        guard: (s) => s.purge === "running",
        apply: (s) => ({ ...s, purge: "failed" }),
      },
      {
        name: "retryPurge",
        guard: (s) => s.purge === "failed",
        apply: (s) => ({ ...s, purge: "running" }),
      },
      {
        name: "replayConsumedApproval",
        guard: (s) =>
          mutants.replayConsumedApproval === true &&
          s.approval === "consumed" &&
          s.purgeCalls === 1,
        apply: (s) => ({ ...s, purgeCalls: 2 }),
      },
    ],
    isTerminal: (s) => s.deleted && s.purge === "done",
    invariants: [
      {
        name: "deletionRequiresConsumedApproval",
        check: (s) =>
          !s.deleted || s.approval === "consumed"
            ? true
            : "机器人被删除但审批请求未被消费",
      },
      {
        name: "ownershipRecheckedAtExecution",
        check: (s) =>
          !s.deletedWhileOther ? true : "审批挂起期间所有权变化后仍执行了删除",
      },
      {
        name: "approvalIsOneShot",
        check: (s) =>
          s.purgeCalls <= 1 ? true : "同一个已消费审批执行了多次删除/清理",
      },
      {
        name: "purgeOnlyAfterDelete",
        check: (s) =>
          s.purge === "none" || s.deleted ? true : "尚未删除就进入数据清理阶段",
      },
    ],
  };
}

describe("Bot 工厂删除权限与一次性审批形式化验证", () => {
  test("BFS 穷举所有权变化、审批消费和清理阶段组合，证明无越权/重放/先清后删", () => {
    const result = assertModelHolds(createDeleteModel());
    expect(result.exploredStates).toBeGreaterThan(10);
    expect(result.exploredTransitions).toBeGreaterThan(30);
  });

  test("fast-check 随机长操作流（含所有权来回变更、拒绝、外部尝试）守恒同一组不变式", () => {
    const model = createDeleteModel();
    const traceArb = fc.array(
      fc.integer({ min: 0, max: model.transitions.length - 1 }),
      { minLength: 1, maxLength: 100 },
    );

    fc.assert(
      fc.property(traceArb, (indices) => {
        let state = model.initial();
        for (const rawIndex of indices) {
          const transition =
            model.transitions[rawIndex % model.transitions.length];
          if (!transition?.guard(state)) continue;
          state = transition.apply(state);
          for (const inv of model.invariants) {
            expect(inv.check(state)).toBe(true);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  test("变异体 1 捕杀：审批执行时不重新检查所有权会给出最短越权反例", () => {
    const result = exploreModel(
      createDeleteModel(
        { ignoreOwnershipOnApprove: true },
        "变异体-审批执行不复查所有权",
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.failedInvariant).toBe(
      "ownershipRecheckedAtExecution",
    );
    expect(result.counterexample?.actions).toEqual([
      "requestDelete(creator)",
      "ownershipPassesToOther",
      "approveAndExecute",
    ]);
  });

  test("变异体 2 捕杀：已消费审批可重放时被精确捕获", () => {
    const result = exploreModel(
      createDeleteModel(
        { replayConsumedApproval: true },
        "变异体-已消费审批可重放",
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.counterexample?.failedInvariant).toBe("approvalIsOneShot");
    expect(result.counterexample?.actions).toContain("replayConsumedApproval");
  });
});
