import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The approved action currently being carried out by `approvalService.resume`.
 *
 * Kept in its own module so the confirmation layer (`approvals/decision.ts`) can recognise an
 * approved execution without importing the approval service (which imports the decision layer).
 * An approved action has already passed the confirmation layer when the person was asked; judging
 * it again while it runs would open a second card for the same call.
 */
export type ApprovalExecution = {
  approvalId: string;
  digest: string;
  owner: string;
};

const executionAuthority = new AsyncLocalStorage<ApprovalExecution>();

export function withApprovalExecution<T>(
  execution: ApprovalExecution,
  run: () => T,
): T {
  return executionAuthority.run(execution, run);
}

export function currentApprovalExecution(): ApprovalExecution | undefined {
  return executionAuthority.getStore();
}

export function isApprovalExecution(): boolean {
  return executionAuthority.getStore() !== undefined;
}
