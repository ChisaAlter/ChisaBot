/**
 * 凭据请求 CAS / 一次性终态状态机形式化证明（BFS 穷举 + fast-check 属性测试）。
 * 对应生产唯一入口 resolveRequest / cancelForRun / ensure() 的 SQL 守卫语义：
 * - 只有 status='pending' 才能发生写密钥、取消、超时或停止迁移；
 * - cancelled / expired / filled 一旦进入，绝不可逆改回 filled，也绝不二次写密钥或二次入队 work_items；
 * - 相同 submissionId 重放幂等无副作用，不同 submissionId 一律 409；
 * - 全局 Stop 与启动遗留作废绝不写 work_items 唤醒模型。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type StateModel,
} from "../../shared/verification/model-checker";
import { parseFieldsMeta, requestViewV2 } from "../src/vault/presets";

type VaultStatus = "pending" | "filled" | "cancelled" | "expired";
type VaultOutcome =
  | null
  | "filled"
  | "user_cancelled"
  | "stopped"
  | "expired"
  | "invalidated";

type CasModelState = {
  status: VaultStatus;
  outcome: VaultOutcome;
  winningSubmissionId: string | null;
  submissionIntent: "save" | "cancel" | null;
  secretBatchesWritten: number;
  workItemsQueued: number;
  settledSnapshot: { secretBatches: number; workItems: number } | null;
  legacyCallKeyNull: boolean;
};

const initialState = (): CasModelState => ({
  status: "pending",
  outcome: null,
  winningSubmissionId: null,
  submissionIntent: null,
  secretBatchesWritten: 0,
  workItemsQueued: 0,
  settledSnapshot: null,
  legacyCallKeyNull: true,
});

function enterTerminal(
  s: Readonly<CasModelState>,
  next: VaultStatus,
  outcome: VaultOutcome,
  extra: Partial<CasModelState>,
): CasModelState {
  return {
    ...s,
    status: next,
    outcome,
    secretBatchesWritten: extra.secretBatchesWritten ?? s.secretBatchesWritten,
    workItemsQueued: extra.workItemsQueued ?? s.workItemsQueued,
    winningSubmissionId:
      extra.winningSubmissionId !== undefined
        ? extra.winningSubmissionId
        : s.winningSubmissionId,
    submissionIntent:
      extra.submissionIntent !== undefined
        ? extra.submissionIntent
        : s.submissionIntent,
    settledSnapshot: {
      secretBatches: extra.secretBatchesWritten ?? s.secretBatchesWritten,
      workItems: extra.workItemsQueued ?? s.workItemsQueued,
    },
    legacyCallKeyNull: false,
  };
}

const casModel: StateModel<CasModelState> = {
  name: "vault-request-single-table-cas",
  initial: initialState,
  canonicalize: (s) =>
    JSON.stringify([
      s.status,
      s.outcome,
      s.winningSubmissionId,
      s.submissionIntent,
      s.secretBatchesWritten,
      s.workItemsQueued,
      s.legacyCallKeyNull,
    ]),
  isTerminal: (s) => s.status !== "pending" && !s.legacyCallKeyNull,
  allowStutterWhenNoEnabledTransition: true,
  transitions: [
    {
      name: "fill_save_subA",
      guard: (s) => s.status === "pending" && s.submissionIntent !== "cancel",
      apply: (s) =>
        enterTerminal(s, "filled", "filled", {
          secretBatchesWritten: s.secretBatchesWritten + 1,
          workItemsQueued: s.workItemsQueued + 1,
          winningSubmissionId: "subA",
          submissionIntent: "save",
        }),
    },
    {
      name: "fill_save_subB_race",
      guard: (s) => s.status === "pending",
      apply: (s) =>
        enterTerminal(s, "filled", "filled", {
          secretBatchesWritten: s.secretBatchesWritten + 1,
          workItemsQueued: s.workItemsQueued + 1,
          winningSubmissionId: "subB",
          submissionIntent: "save",
        }),
    },
    {
      name: "fill_cancel_view",
      guard: (s) => s.status === "pending",
      apply: (s) =>
        enterTerminal(s, "cancelled", "user_cancelled", {
          workItemsQueued: s.workItemsQueued + 1,
          winningSubmissionId: "subCancel",
          submissionIntent: "cancel",
        }),
    },
    {
      name: "global_stop_cancelForRun",
      guard: (s) => s.status === "pending",
      apply: (s) =>
        enterTerminal(s, "cancelled", "stopped", {
          winningSubmissionId: null,
          submissionIntent: null,
        }),
    },
    {
      name: "lazy_expire_or_late_fill_backdated_11min",
      guard: (s) => s.status === "pending",
      apply: (s) =>
        enterTerminal(s, "expired", "expired", {
          workItemsQueued: s.workItemsQueued + 1,
          winningSubmissionId: null,
          submissionIntent: null,
        }),
    },
    {
      name: "ensure_migrate_legacy_pending_invalidate",
      guard: (s) => s.status === "pending" && s.legacyCallKeyNull,
      apply: (s) =>
        enterTerminal(s, "cancelled", "invalidated", {
          winningSubmissionId: null,
          submissionIntent: null,
        }),
    },
    {
      name: "ensure_rerun_after_migration_noop",
      guard: (s) => !s.legacyCallKeyNull,
      apply: (s) => ({ ...s }),
    },
    {
      name: "retry_same_submission_idempotent_200",
      guard: (s) => s.winningSubmissionId !== null,
      apply: (s) => ({ ...s }),
    },
    {
      name: "late_or_competing_submission_rejected_409",
      guard: (s) => s.status !== "pending",
      apply: (s) => ({ ...s }),
    },
  ],
  invariants: [
    {
      name: "terminal_state_and_counts_never_change_after_leaving_pending",
      check: (s) =>
        s.status === "pending"
          ? true
          : (s.settledSnapshot !== null &&
              s.secretBatchesWritten === s.settledSnapshot.secretBatches &&
              s.workItemsQueued === s.settledSnapshot.workItems) ||
            `终态后计数发生变化: ${JSON.stringify(s)}`,
    },
    {
      name: "at_most_one_secret_batch_and_one_work_item",
      check: (s) => s.secretBatchesWritten <= 1 && s.workItemsQueued <= 1,
    },
    {
      name: "cancelled_or_expired_never_holds_saved_secret_batch",
      check: (s) =>
        s.status === "cancelled" || s.status === "expired"
          ? s.secretBatchesWritten === 0
          : true,
    },
    {
      name: "stopped_and_invalidated_never_queue_work_item",
      check: (s) =>
        s.outcome === "stopped" || s.outcome === "invalidated"
          ? s.workItemsQueued === 0
          : true,
    },
    {
      name: "non_pending_outcome_matches_status",
      check: (s) => {
        if (s.status === "pending") return s.outcome === null;
        if (s.status === "filled") return s.outcome === "filled";
        if (s.status === "expired") return s.outcome === "expired";
        return (
          s.outcome === "user_cancelled" ||
          s.outcome === "stopped" ||
          s.outcome === "invalidated"
        );
      },
    },
  ],
};

describe("formal: vault_request CAS 状态机 BFS 证明", () => {
  test("全部可达状态满足无回退、至多一次写密钥、至多一条 work_items、Stop 不唤醒不变式", () => {
    const result = assertModelHolds(casModel, { maxStates: 10_000 });
    expect(result.ok).toBe(true);
    expect(result.deadTransitions).toEqual([]);
    expect(result.exploredStates).toBeGreaterThanOrEqual(6);
    expect(result.exploredTransitions).toBeGreaterThan(20);
  });

  test("fast-check：随机并发事件序列后终态永不回退且计数上界不变", () => {
    const actionArb = fc.constantFrom(
      "saveA",
      "saveB",
      "cancel",
      "stop",
      "expire",
      "lateSave",
      "replaySubA",
    );
    fc.assert(
      fc.property(
        fc.array(actionArb, { minLength: 1, maxLength: 60 }),
        (events) => {
          let s = initialState();
          const markTr = casModel.transitions.find((t) =>
            t.name.startsWith("ensure_rerun"),
          );
          if (markTr) s = markTr.apply(s);
          for (const ev of events) {
            const tr = casModel.transitions.find(
              (t) => t.name.startsWith(mapEvent(ev)) && t.guard(s),
            );
            if (tr) s = tr.apply(s);
          }
          for (const inv of casModel.invariants) {
            const check = inv.check(s);
            if (check !== true)
              throw new Error(`${inv.name}: ${String(check)}`);
          }
        },
      ),
    );
  });
});

function mapEvent(ev: string): string {
  switch (ev) {
    case "saveA":
      return "fill_save_subA";
    case "saveB":
      return "fill_save_subB";
    case "cancel":
      return "fill_cancel";
    case "stop":
      return "global_stop";
    case "expire":
      return "lazy_expire";
    case "lateSave":
      return "late_or_competing";
    default:
      return "retry_same";
  }
}

describe("formal: VaultRequestViewV2 与 fields 元数据脱敏属性", () => {
  test("任意 fields/receipt 载荷下视图绝不输出 value、toolText 或密文字段", () => {
    fc.assert(
      fc.property(
        fc
          .uint8Array({ minLength: 16, maxLength: 32 })
          .map((b) => `canary_${Buffer.from(b).toString("hex")}`),
        fc
          .uint8Array({ minLength: 8, maxLength: 20 })
          .map((b) => `sub_${Buffer.from(b).toString("hex")}`),
        fc.boolean(),
        (canary, submissionId, includeValueInFields) => {
          const rawFields = [
            includeValueInFields
              ? { name: "ima_client_id", label: "ima Client ID", value: canary }
              : { name: "ima_client_id", label: "ima Client ID" },
            { name: "ima_api_key", label: "ima API Key" },
          ];
          const view = requestViewV2({
            id: "vr_testprop",
            name: "ima",
            label: "配置 ima 知识库访问",
            purpose: "测试",
            domains: ["ima.qq.com"],
            status: "filled",
            agentId: "bot1",
            createdAt: new Date().toISOString(),
            service: "ima",
            fields: rawFields,
            receipt: {
              submissionId,
              outcome: "filled",
              summary: "已加密保存",
              toolText: `内部提示词含机密测试串 ${canary}`,
              ciphertext: canary,
            },
          });
          const serialized = JSON.stringify(view);
          expect(serialized).not.toContain(canary);
          expect(serialized).not.toContain("toolText");
          expect(serialized).not.toContain(submissionId);
          const fieldsMeta = parseFieldsMeta(rawFields, {
            name: "x",
            label: "y",
          });
          expect(JSON.stringify(fieldsMeta)).not.toContain(canary);
          expect(view.outcome).toBe("filled");
        },
      ),
    );
  });
});
