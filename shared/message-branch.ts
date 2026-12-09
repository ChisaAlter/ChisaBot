import { isRecordObject as isPlainRecord } from "./record-guards";

export type MessageBranchInfo = {
  /** 0-based index of this message within its sibling group. */
  branchIndex: number;
  /** Total number of siblings sharing the same parent (>= 1). */
  branchCount: number;
  /** Ordered sibling message IDs sharing the same parent. */
  siblingIds: readonly string[];
  /** Parent message ID, or null for root-level siblings. */
  parentMessageId: string | null;
};

function isValidBranchInfo(value: unknown): value is MessageBranchInfo {
  if (!isPlainRecord(value)) return false;
  const { branchIndex, branchCount, siblingIds, parentMessageId } = value;
  if (
    typeof branchIndex !== "number" ||
    !Number.isInteger(branchIndex) ||
    branchIndex < 0
  ) {
    return false;
  }
  if (
    typeof branchCount !== "number" ||
    !Number.isInteger(branchCount) ||
    branchCount < 1
  ) {
    return false;
  }
  if (branchIndex >= branchCount) return false;
  if (
    !Array.isArray(siblingIds) ||
    siblingIds.length !== branchCount ||
    !siblingIds.every((id) => typeof id === "string" && id.length > 0)
  ) {
    return false;
  }
  if (parentMessageId !== null && typeof parentMessageId !== "string") {
    return false;
  }
  return true;
}

/**
 * 读取消息上的分支元数据（`message.metadata.branch`）。
 * 缺失或结构不合法时返回 `undefined`。
 */
export function readMessageBranch(
  message: unknown,
): MessageBranchInfo | undefined {
  if (!isPlainRecord(message)) return undefined;
  const metadata = message.metadata;
  if (!isPlainRecord(metadata)) return undefined;
  const branch = metadata.branch;
  if (!isValidBranchInfo(branch)) return undefined;
  return {
    branchIndex: branch.branchIndex,
    branchCount: branch.branchCount,
    siblingIds: branch.siblingIds,
    parentMessageId: branch.parentMessageId,
  };
}

/**
 * 比较两份分支元数据是否完全一致（供 React memo 与同步结构对比复用）。
 */
export function sameMessageBranch(
  a: MessageBranchInfo | undefined,
  b: MessageBranchInfo | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.branchIndex !== b.branchIndex ||
    a.branchCount !== b.branchCount ||
    a.parentMessageId !== b.parentMessageId ||
    a.siblingIds.length !== b.siblingIds.length
  ) {
    return false;
  }
  for (let i = 0; i < a.siblingIds.length; i += 1) {
    if (a.siblingIds[i] !== b.siblingIds[i]) return false;
  }
  return true;
}

/**
 * 不可变地向 `message.metadata.branch` 写入分支元数据。
 * 值已一致时原引用返回，避免破坏 React memo 与结构共享。
 */
export function withMessageBranch<T extends object>(
  message: T,
  branch: MessageBranchInfo,
): T {
  if (!isValidBranchInfo(branch)) return message;
  const existing = readMessageBranch(message);
  if (sameMessageBranch(existing, branch)) return message;
  const record = message as Record<string, unknown>;
  const metadata = isPlainRecord(record.metadata) ? record.metadata : undefined;
  return {
    ...message,
    metadata: {
      ...metadata,
      branch: {
        branchIndex: branch.branchIndex,
        branchCount: branch.branchCount,
        siblingIds: [...branch.siblingIds],
        parentMessageId: branch.parentMessageId,
      },
    },
  };
}

/** 不可变地移除 `message.metadata.branch`（无分支时原引用返回）。 */
export function withoutMessageBranch<T extends object>(message: T): T {
  const record = message as Record<string, unknown>;
  const metadata = isPlainRecord(record.metadata) ? record.metadata : undefined;
  if (!metadata || !("branch" in metadata)) return message;
  const { branch: _dropped, ...restMeta } = metadata;
  return {
    ...message,
    metadata: restMeta,
  };
}
