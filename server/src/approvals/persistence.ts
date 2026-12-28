import type { PolicyStore } from "../computer/policy-store";
import type { Confirmations } from "../confirmations/service";
import type { ApprovalService } from "./service";
import {
  ApprovalNotFoundError,
  type ApprovalStore,
} from "./types";

/**
 * 权限三链路的统一持久层入口（不新增迁移）。
 *
 * 三张表各自保留，因为合并它们需要迁移，而迁移不在这次收敛范围内：
 * - 边界 `action_policy`（`PolicyStore`，`computer/policy-store.ts`）；
 * - 确认 `chisabot_confirm_*`（`Confirmations`，`confirmations/service.ts`）；
 * - 审批 `approval_*`（`ApprovalStore`，`approvals/store.ts`）。
 *
 * 读写入口统一从这里取：调用方不再各自拼三套 store；确认卡片与审批请求的「待处理 / 读取 / 决定」
 * 也走同一个 `requests` 接口，由它按请求种类分派到各自现有的表与状态机。
 */
export type PermissionRequestKind = "confirmation" | "approval";

export type PermissionRequestRef = {
  kind: PermissionRequestKind;
  id: string;
};

export type PermissionRequestSummary = {
  kind: PermissionRequestKind;
  id: string;
  status: string;
  title?: string;
  tool?: string;
  createdAt?: string;
};

export type PermissionRequestStore = {
  listPending(ownerUserId: string): Promise<PermissionRequestSummary[]>;
  get(
    ownerUserId: string,
    ref: PermissionRequestRef,
  ): Promise<PermissionRequestSummary | null>;
  decide(
    ownerUserId: string,
    ref: PermissionRequestRef,
    decision: "approve" | "deny",
  ): Promise<{ kind: PermissionRequestKind; id: string; status: string }>;
};

export type PermissionPersistence = {
  /** `action_policy` 的单一读写入口；调用方没有边界 store 时省略。 */
  boundary?: PolicyStore;
  confirmations: Confirmations;
  approvals: ApprovalStore;
  requests: PermissionRequestStore;
};

export function createPermissionPersistence(input: {
  boundary?: PolicyStore;
  confirmations: Confirmations;
  approvals: ApprovalStore;
  approvalService: Pick<ApprovalService, "decide" | "inbox">;
}): PermissionPersistence {
  const { boundary, confirmations, approvals, approvalService } = input;

  const requests: PermissionRequestStore = {
    async listPending(ownerUserId) {
      const [confirmationsList, approvalsInbox] = await Promise.all([
        confirmations.list(ownerUserId, { limit: 200 }),
        approvalService.inbox(ownerUserId, { view: "pending", limit: 100 }),
      ]);
      const confirmationItems: PermissionRequestSummary[] = confirmationsList
        .filter((request) => request.status === "pending")
        .map((request) => ({
          kind: "confirmation",
          id: request.id,
          status: request.status,
          title: request.title,
          tool: request.tool,
          createdAt: request.createdAt,
        }));
      const approvalItems: PermissionRequestSummary[] =
        approvalsInbox.requests
          .filter((request) => request.status === "pending")
          .map((request) => ({
            kind: "approval",
            id: request.id,
            status: request.status,
            title: request.action.toolRef,
            tool: request.action.toolRef,
            createdAt: request.createdAt.toISOString(),
          }));
      return [...confirmationItems, ...approvalItems].sort((left, right) =>
        (right.createdAt ?? "").localeCompare(left.createdAt ?? ""),
      );
    },

    async get(ownerUserId, ref) {
      if (ref.kind === "confirmation") {
        const request = await confirmations.get(ownerUserId, ref.id);
        if (!request) return null;
        return {
          kind: "confirmation",
          id: request.id,
          status: request.status,
          title: request.title,
          tool: request.tool,
          createdAt: request.createdAt,
        };
      }
      try {
        const request = await approvals.get(ownerUserId, ref.id);
        return {
          kind: "approval",
          id: request.id,
          status: request.status,
          title: request.action.toolRef,
          tool: request.action.toolRef,
          createdAt: request.createdAt.toISOString(),
        };
      } catch (error) {
        if (error instanceof ApprovalNotFoundError) return null;
        throw error;
      }
    },

    async decide(ownerUserId, ref, decision) {
      if (ref.kind === "confirmation") {
        const request = await confirmations.decide(
          ownerUserId,
          ref.id,
          decision,
        );
        return {
          kind: "confirmation",
          id: request.id,
          status: request.status,
        };
      }
      const request = await approvalService.decide(
        ownerUserId,
        ref.id,
        decision === "approve" ? "allow_once" : "deny",
      );
      return { kind: "approval", id: request.id, status: request.status };
    },
  };

  return {
    ...(boundary ? { boundary } : {}),
    confirmations,
    approvals,
    requests,
  };
}
