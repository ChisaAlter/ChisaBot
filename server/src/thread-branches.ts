import type { Message } from "@ag-ui/client";
import {
  type MessageBranchInfo,
  withMessageBranch,
} from "../../shared/message-branch";
import { syncDirectThreadSearchMessages } from "./channels/search-index";
import type { Database } from "./db/client";
import { ensureThreadBranchesTables } from "./db/ensure-runtime-tables";

type SqlExecutor = {
  unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T>;
};

export type BranchNodeRow = {
  message_id: string;
  parent_message_id: string | null;
  sibling_order: number;
  role: string;
  message: Message;
  run_id: string | null;
  event_seq_start: string | null;
  event_seq_end: string | null;
  active_child_id: string | null;
};

export class BranchError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function ensureBranchTables(database: Database): Promise<void> {
  await ensureThreadBranchesTables(database.$client);
}

/** Fast check: returns true if this thread has ever initialized a branch tree. */
export async function hasBranchTree(
  sql: SqlExecutor,
  threadId: string,
): Promise<boolean> {
  try {
    const rows = await sql.unsafe<{ present: number }[]>(
      "SELECT 1 AS present FROM chisabot_thread_branch_state WHERE thread_id = $1 LIMIT 1",
      [threadId],
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

export type SyncBranchRunMeta = {
  runId?: string | null;
  eventSeqStart?: bigint | number | string | null;
  eventSeqEnd?: bigint | number | string | null;
};

const BRANCH_NODE_UPSERT_CHUNK_SIZE = 50;

type ExistingBranchNodeRow = {
  message_id: string;
  parent_message_id: string | null;
  sibling_order: number;
  active_child_id: string | null;
  run_id: string | null;
  event_seq_start: string | number | bigint | null;
  message: unknown;
};

type ExistingBranchNodeState = {
  parentMessageId: string | null;
  siblingOrder: number;
  activeChildId: string | null;
  runId: string | null;
  eventSeqStart: string | null;
  message: unknown;
};

type PendingBranchNodeRow = {
  messageId: string;
  parentMessageId: string | null;
  siblingOrder: number;
  role: string;
  messageJson: string;
  runId: string | null;
  eventSeqStart: string | null;
  eventSeqEnd: string | null;
  activeChildId: string | null;
};

function parseJsonbValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function isJsonOmittedValue(value: unknown): boolean {
  return (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  );
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) {
    return false;
  }
  if (
    typeof a === "object" &&
    "toJSON" in a &&
    typeof (a as { toJSON?: unknown }).toJSON === "function"
  ) {
    return jsonValuesEqual((a as { toJSON(): unknown }).toJSON(), b);
  }
  if (
    typeof b === "object" &&
    "toJSON" in b &&
    typeof (b as { toJSON?: unknown }).toJSON === "function"
  ) {
    return jsonValuesEqual(a, (b as { toJSON(): unknown }).toJSON());
  }
  if (typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) return false;
  if (aIsArray && bIsArray) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      const av = isJsonOmittedValue(a[i]) ? null : a[i];
      const bv = isJsonOmittedValue(b[i]) ? null : b[i];
      if (!jsonValuesEqual(av, bv)) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj).filter((k) => !isJsonOmittedValue(aObj[k]));
  let bDefinedCount = 0;
  for (const k of Object.keys(bObj)) {
    if (!isJsonOmittedValue(bObj[k])) bDefinedCount += 1;
  }
  if (aKeys.length !== bDefinedCount) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bObj, key) || isJsonOmittedValue(bObj[key])) {
      return false;
    }
    if (!jsonValuesEqual(aObj[key], bObj[key])) {
      return false;
    }
  }
  return true;
}

async function upsertBranchNodesChunked(
  sql: SqlExecutor,
  threadId: string,
  rows: readonly PendingBranchNodeRow[],
): Promise<void> {
  for (
    let start = 0;
    start < rows.length;
    start += BRANCH_NODE_UPSERT_CHUNK_SIZE
  ) {
    const chunk = rows.slice(start, start + BRANCH_NODE_UPSERT_CHUNK_SIZE);
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;
    for (const row of chunk) {
      valuesSql.push(
        `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}::text::jsonb, $${paramIndex + 6}, $${paramIndex + 7}::bigint, $${paramIndex + 8}::bigint, $${paramIndex + 9})`,
      );
      params.push(
        threadId,
        row.messageId,
        row.parentMessageId,
        row.siblingOrder,
        row.role,
        row.messageJson,
        row.runId,
        row.eventSeqStart,
        row.eventSeqEnd,
        row.activeChildId,
      );
      paramIndex += 10;
    }
    await sql.unsafe(
      `INSERT INTO chisabot_thread_branch_nodes (
         thread_id, message_id, parent_message_id, sibling_order,
         role, message, run_id, event_seq_start, event_seq_end, active_child_id
       ) VALUES ${valuesSql.join(", ")}
       ON CONFLICT (thread_id, message_id) DO UPDATE SET
         message = EXCLUDED.message,
         active_child_id = COALESCE(EXCLUDED.active_child_id, chisabot_thread_branch_nodes.active_child_id),
         run_id = COALESCE(chisabot_thread_branch_nodes.run_id, EXCLUDED.run_id),
         event_seq_start = COALESCE(chisabot_thread_branch_nodes.event_seq_start, EXCLUDED.event_seq_start),
         event_seq_end = COALESCE(EXCLUDED.event_seq_end, chisabot_thread_branch_nodes.event_seq_end),
         updated_at = now()`,
      params,
    );
  }
}

/**
 * Idempotently persists a linear path of messages into `chisabot_thread_branch_nodes`
 * and updates active child/root pointers along that path.
 *
 * - Existing nodes have their `message` JSON updated (e.g. timestamps/tool results)
 *   without altering their `parent_message_id` or `sibling_order`.
 * - New nodes are attached under their predecessor in `messages` (or `null` for index 0)
 *   with `sibling_order = max(sibling_order) + 1` among existing siblings under that parent.
 * - Updates `active_child_id` on each parent along the path and `active_root_id` on state.
 */
export async function syncBranchNodesFromMessages(
  sql: SqlExecutor,
  threadId: string,
  messages: readonly Message[],
  runMeta?: SyncBranchRunMeta,
): Promise<void> {
  const existingRows = await sql.unsafe<ExistingBranchNodeRow[]>(
    `SELECT message_id, parent_message_id, sibling_order, active_child_id,
            run_id, event_seq_start::text AS event_seq_start, message
     FROM chisabot_thread_branch_nodes
     WHERE thread_id = $1`,
    [threadId],
  );

  const existingById = new Map<string, ExistingBranchNodeState>();
  const maxOrderByParent = new Map<string, number>();
  const parentKey = (parentId: string | null) =>
    parentId === null ? "__ROOT__" : parentId;

  for (const row of existingRows) {
    existingById.set(row.message_id, {
      parentMessageId: row.parent_message_id,
      siblingOrder: Number(row.sibling_order),
      activeChildId: row.active_child_id ?? null,
      runId: row.run_id ?? null,
      eventSeqStart:
        row.event_seq_start != null ? String(row.event_seq_start) : null,
      message: parseJsonbValue(row.message),
    });
    const key = parentKey(row.parent_message_id);
    const prev = maxOrderByParent.get(key) ?? -1;
    if (Number(row.sibling_order) > prev) {
      maxOrderByParent.set(key, Number(row.sibling_order));
    }
  }

  const runId = runMeta?.runId ?? null;
  const seqStart =
    runMeta?.eventSeqStart != null ? String(runMeta.eventSeqStart) : null;
  const seqEnd =
    runMeta?.eventSeqEnd != null ? String(runMeta.eventSeqEnd) : null;

  // A new turn owns the appended nodes. Earlier messages imported on first
  // edit have no run_id and cannot inherit the new turn just by being replayed.
  const canBackfill = seqStart !== null && !messages.some((m) => !existingById.has(m.id));
  const pendingById = new Map<string, PendingBranchNodeRow>();

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message?.id) continue;
    const prevMessage = i > 0 ? messages[i - 1] : undefined;
    const parentId = prevMessage?.id ?? null;
    const nextMessage = i + 1 < messages.length ? messages[i + 1] : undefined;
    const nextChildId = nextMessage?.id ?? null;
    const existing = existingById.get(message.id);

    if (existing) {
      const messageChanged = !jsonValuesEqual(existing.message, message);
      const activeChildChanged =
        nextChildId !== null && existing.activeChildId !== nextChildId;
      const runIdBackfilled = canBackfill && existing.runId === null && runId !== null;
      const seqStartBackfilled =
        canBackfill && existing.eventSeqStart === null;

      if (
        !messageChanged &&
        !activeChildChanged &&
        !runIdBackfilled &&
        !seqStartBackfilled
      ) {
        continue;
      }

      existing.message = message;
      if (nextChildId !== null) existing.activeChildId = nextChildId;
      if (runIdBackfilled) existing.runId = runId;
      if (seqStartBackfilled) existing.eventSeqStart = seqStart;

      const prevPending = pendingById.get(message.id);
      pendingById.set(message.id, {
        messageId: message.id,
        parentMessageId: existing.parentMessageId,
        siblingOrder: existing.siblingOrder,
        role: String(message.role ?? "user"),
        messageJson: JSON.stringify(message),
        runId: existing.runId,
        eventSeqStart: existing.eventSeqStart,
        eventSeqEnd: existing.runId === null ? null : seqEnd,
        activeChildId: nextChildId ?? prevPending?.activeChildId ?? null,
      });
    } else {
      const key = parentKey(parentId);
      const nextOrder = (maxOrderByParent.get(key) ?? -1) + 1;
      maxOrderByParent.set(key, nextOrder);
      existingById.set(message.id, {
        parentMessageId: parentId,
        siblingOrder: nextOrder,
        activeChildId: nextChildId,
        runId,
        eventSeqStart: seqStart,
        message,
      });

      pendingById.set(message.id, {
        messageId: message.id,
        parentMessageId: parentId,
        siblingOrder: nextOrder,
        role: String(message.role ?? "user"),
        messageJson: JSON.stringify(message),
        runId,
        eventSeqStart: seqStart,
        eventSeqEnd: seqEnd,
        activeChildId: nextChildId,
      });
    }
  }

  if (pendingById.size > 0) {
    await upsertBranchNodesChunked(sql, threadId, [...pendingById.values()]);
  }

  const rootId = messages[0]?.id ?? null;
  await sql.unsafe(
    `INSERT INTO chisabot_thread_branch_state (thread_id, active_root_id, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (thread_id) DO UPDATE SET
       active_root_id = COALESCE($2, chisabot_thread_branch_state.active_root_id),
       updated_at = now()
     WHERE chisabot_thread_branch_state.active_root_id IS DISTINCT FROM COALESCE($2, chisabot_thread_branch_state.active_root_id)`,
    [threadId, rootId],
  );
}

/**
 * Reattach branch nodes that were moved to a different position in the active path (for example a
 * steered user message kept with its turn when the turn is regenerated). Existing nodes keep their
 * parent unless they are listed here; stale active_child_id pointers to moved nodes are cleared
 * first so the old branch ends where the moved message left it.
 */
export async function reattachBranchNodes(
  sql: SqlExecutor,
  threadId: string,
  messages: readonly Message[],
  movedIds: readonly string[],
): Promise<void> {
  if (!movedIds.length) return;
  const moved = new Set(movedIds);
  const rows = await sql.unsafe<
    { message_id: string; parent_message_id: string | null; sibling_order: number }[]
  >(
    `SELECT message_id, parent_message_id, sibling_order
     FROM chisabot_thread_branch_nodes WHERE thread_id = $1`,
    [threadId],
  );
  const maxOrderByParent = new Map<string, number>();
  for (const row of rows) {
    const key = row.parent_message_id ?? "__ROOT__";
    const prev = maxOrderByParent.get(key) ?? -1;
    if (Number(row.sibling_order) > prev)
      maxOrderByParent.set(key, Number(row.sibling_order));
  }
  await sql.unsafe(
    `UPDATE chisabot_thread_branch_nodes SET active_child_id = NULL, updated_at = now()
     WHERE thread_id = $1 AND active_child_id = ANY($2::text[])`,
    [threadId, movedIds],
  );
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message?.id || !moved.has(message.id)) continue;
    const parentId = i > 0 ? (messages[i - 1]?.id ?? null) : null;
    const nextId = i + 1 < messages.length ? (messages[i + 1]?.id ?? null) : null;
    const key = parentId ?? "__ROOT__";
    const order = (maxOrderByParent.get(key) ?? -1) + 1;
    maxOrderByParent.set(key, order);
    await sql.unsafe(
      `UPDATE chisabot_thread_branch_nodes
       SET parent_message_id = $3, sibling_order = $4, active_child_id = $5, updated_at = now()
       WHERE thread_id = $1 AND message_id = $2`,
      [threadId, message.id, parentId, order, nextId],
    );
    if (parentId) {
      await sql.unsafe(
        `UPDATE chisabot_thread_branch_nodes SET active_child_id = $3, updated_at = now()
         WHERE thread_id = $1 AND message_id = $2`,
        [threadId, parentId, message.id],
      );
    }
  }
}

/**
 * Pure tree path reconstruction from a set of branch nodes targeting `selectedMessageId`.
 * Walks ancestors up to the root, then follows `active_child_id` (falling back to the last
 * sibling by `sibling_order`) downward from `selectedMessageId`.
 */
export function resolveActiveBranchPath(
  nodes: readonly BranchNodeRow[],
  selectedMessageId: string,
): {
  messages: Message[];
  ancestorLinks: { parentId: string | null; childId: string }[];
  rootId: string;
} | null {
  const byId = new Map<string, BranchNodeRow>();
  const childrenByParent = new Map<string, BranchNodeRow[]>();
  const keyOf = (parentId: string | null) =>
    parentId === null ? "__ROOT__" : parentId;

  for (const node of nodes) {
    byId.set(node.message_id, node);
    const key = keyOf(node.parent_message_id);
    const list = childrenByParent.get(key) ?? [];
    list.push(node);
    childrenByParent.set(key, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => Number(a.sibling_order) - Number(b.sibling_order));
  }

  const target = byId.get(selectedMessageId);
  if (!target) return null;

  // Walk up from target to root with cycle protection.
  const prefix: BranchNodeRow[] = [];
  const visited = new Set<string>();
  let cursor: BranchNodeRow | undefined = target;
  while (cursor && !visited.has(cursor.message_id)) {
    visited.add(cursor.message_id);
    prefix.push(cursor);
    cursor = cursor.parent_message_id
      ? byId.get(cursor.parent_message_id)
      : undefined;
  }
  prefix.reverse();

  const ancestorLinks: { parentId: string | null; childId: string }[] = [];
  for (let i = 0; i < prefix.length; i += 1) {
    const node = prefix[i];
    if (!node) continue;
    ancestorLinks.push({
      parentId: i > 0 ? (prefix[i - 1]?.message_id ?? null) : null,
      childId: node.message_id,
    });
  }

  // Walk down from target following active_child_id (or most recent child).
  const suffix: BranchNodeRow[] = [];
  let down: BranchNodeRow | undefined = target;
  while (down) {
    const children = childrenByParent.get(keyOf(down.message_id));
    if (!children || children.length === 0) break;
    const nextNode: BranchNodeRow | undefined =
      (down.active_child_id ? byId.get(down.active_child_id) : undefined) ??
      children.at(-1);
    if (!nextNode || visited.has(nextNode.message_id)) break;
    visited.add(nextNode.message_id);
    suffix.push(nextNode);
    down = nextNode;
  }

  const fullPath = [...prefix, ...suffix];
  const rootId = fullPath[0]?.message_id ?? selectedMessageId;
  return {
    messages: fullPath.map((node) => node.message),
    ancestorLinks,
    rootId,
  };
}

/**
 * Pure computation of `MessageBranchInfo` for each message ID given all nodes in a thread.
 */
export function buildBranchInfoMap(
  nodes: readonly (Pick<
    BranchNodeRow,
    "message_id" | "parent_message_id" | "sibling_order"
  > & { role?: string | null })[],
  options?: { groupByRole?: boolean },
): Map<string, MessageBranchInfo> {
  const siblingsByParent = new Map<
    string,
    { messageId: string; order: number; parentId: string | null }[]
  >();
  const keyOf = (parentId: string | null, role?: string | null) => {
    const base = parentId === null ? "__ROOT__" : parentId;
    return options?.groupByRole ? `${base}\0${role ?? ""}` : base;
  };

  for (const node of nodes) {
    const key = keyOf(node.parent_message_id, node.role);
    const list = siblingsByParent.get(key) ?? [];
    list.push({
      messageId: node.message_id,
      order: Number(node.sibling_order),
      parentId: node.parent_message_id,
    });
    siblingsByParent.set(key, list);
  }

  const infoById = new Map<string, MessageBranchInfo>();
  for (const list of siblingsByParent.values()) {
    list.sort((a, b) => a.order - b.order);
    const siblingIds = list.map((item) => item.messageId);
    const branchCount = siblingIds.length;
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!item) continue;
      infoById.set(item.messageId, {
        branchIndex: i,
        branchCount,
        siblingIds,
        parentMessageId: item.parentId,
      });
    }
  }
  return infoById;
}

/**
 * Annotates a list of messages with `metadata.branch` (`branchIndex`, `branchCount`,
 * `siblingIds`, `parentMessageId`) when the thread has branch tree records.
 * Unbranched legacy threads return the input array unchanged.
 */
export async function annotateMessagesWithBranches<T>(
  database: Database,
  threadId: string,
  messages: readonly T[],
): Promise<T[]> {
  if (messages.length === 0) return messages as T[];
  if (!(await hasBranchTree(database.$client, threadId))) {
    return messages as T[];
  }
  const nodes = await database.$client.unsafe<
    {
      message_id: string;
      parent_message_id: string | null;
      sibling_order: number;
      role: string;
    }[]
  >(
    "SELECT message_id, parent_message_id, sibling_order, role FROM chisabot_thread_branch_nodes WHERE thread_id = $1",
    [threadId],
  );
  return applyBranchInfo(
    messages,
    buildBranchInfoMap(nodes, { groupByRole: true }),
  );
}

function applyBranchInfo<T>(
  messages: readonly T[],
  infoMap: ReadonlyMap<string, MessageBranchInfo>,
): T[] {
  if (infoMap.size === 0) return messages as T[];
  let changed = false;
  const annotated = messages.map((message) => {
    if (!message || typeof message !== "object") return message;
    const id = (message as { id?: unknown }).id;
    if (typeof id !== "string" || !id) return message;
    const info = infoMap.get(id);
    if (!info) return message;
    const updated = withMessageBranch(message, info);
    if (updated !== message) changed = true;
    return updated;
  });
  return changed ? annotated : (messages as T[]);
}

type PruneNode = Pick<
  BranchNodeRow,
  "message_id" | "parent_message_id" | "sibling_order" | "run_id"
>;
type BranchRunStart = { runId: string; ids: readonly string[] };

/** Which messages and runs belong exclusively to the withdrawn subtree? */
export function planBranchPrune(
  nodes: readonly PruneNode[],
  withdrawnRootId: string,
  starts: readonly BranchRunStart[],
) {
  const byId = new Map(nodes.map((n) => [n.message_id, n]));
  const root = byId.get(withdrawnRootId);
  if (!root) {
    return {
      deletedMessageIds: [],
      deletedRunIds: [],
      hasSurvivingOtherBranches: nodes.length > 0,
    };
  }

  const childrenMap = new Map<string, string[]>();
  for (const node of nodes) {
    if (!node.parent_message_id) continue;
    const list = childrenMap.get(node.parent_message_id) ?? [];
    list.push(node.message_id);
    childrenMap.set(node.parent_message_id, list);
  }

  const toDelete = new Set<string>();
  toDelete.add(withdrawnRootId);
  for (const current of toDelete) {
    for (const childId of childrenMap.get(current) ?? []) toDelete.add(childId);
  }

  // With two siblings, removing one leaves a linear tree. Any survivor outside
  // the retained prefix still owns its replay, regardless of its sibling count.
  const prefix = new Set<string>();
  let parent = root.parent_message_id;
  while (parent && !prefix.has(parent)) {
    prefix.add(parent);
    parent = byId.get(parent)?.parent_message_id ?? null;
  }
  let hasSurvivingOtherBranches = false;
  // An imported path may lack run metadata. Conversely, older writers stamped
  // a replacement run on the whole prefix. Its RUN_STARTED identifies the
  // actual turn, but a run shared with another surviving branch is protected.
  const startedInSubtree = new Set(
    starts.filter((s) => s.ids.some((id) => toDelete.has(id))).map((s) => s.runId),
  );
  const deletedRunIds = new Set(startedInSubtree);
  const survivingRunIds = new Set<string>();
  for (const node of nodes) {
    if (toDelete.has(node.message_id)) {
      if (node.run_id) deletedRunIds.add(node.run_id);
    } else {
      const inPrefix = prefix.has(node.message_id);
      if (!inPrefix) hasSurvivingOtherBranches = true;
      if (node.run_id && !(inPrefix && startedInSubtree.has(node.run_id))) {
        survivingRunIds.add(node.run_id);
      }
    }
  }

  return {
    deletedMessageIds: [...toDelete],
    deletedRunIds: [...deletedRunIds].filter((id) => !survivingRunIds.has(id)),
    hasSurvivingOtherBranches,
  };
}

/** Remove the subtree and repair active pointers and sibling ordering. */
export async function pruneWithdrawnBranchSubtree(
  sql: SqlExecutor,
  threadId: string,
  withdrawnRootId: string,
  starts: readonly BranchRunStart[] = [],
) {
  if (!(await hasBranchTree(sql, threadId))) {
    return { deletedMessageIds: [], deletedRunIds: [], hasSurvivingOtherBranches: false };
  }
  const nodes = await sql.unsafe<PruneNode[]>(
    "SELECT message_id, parent_message_id, sibling_order, run_id FROM chisabot_thread_branch_nodes WHERE thread_id = $1",
    [threadId],
  );
  const plan = planBranchPrune(nodes, withdrawnRootId, starts);
  const root = nodes.find((node) => node.message_id === withdrawnRootId);
  if (!root) return plan;

  await sql.unsafe(
    `DELETE FROM chisabot_thread_branch_nodes
     WHERE thread_id = $1
       AND message_id IN (SELECT jsonb_array_elements_text($2::text::jsonb))`,
    [threadId, JSON.stringify(plan.deletedMessageIds)],
  );

  // Clear parent's active_child_id if it pointed to the withdrawn root.
  if (root.parent_message_id) {
    await sql.unsafe(
      `UPDATE chisabot_thread_branch_nodes
       SET active_child_id = NULL, updated_at = now()
       WHERE thread_id = $1 AND message_id = $2 AND active_child_id = $3`,
      [threadId, root.parent_message_id, withdrawnRootId],
    );
  } else {
    await sql.unsafe(
      `UPDATE chisabot_thread_branch_state
       SET active_root_id = NULL, updated_at = now()
       WHERE thread_id = $1 AND active_root_id = $2`,
      [threadId, withdrawnRootId],
    );
  }

  // Re-number surviving siblings under the same parent to keep sibling_order contiguous.
  const survivingSiblings = nodes
    .filter(
      (n) =>
        n.message_id !== withdrawnRootId &&
        n.parent_message_id === root.parent_message_id,
    )
    .sort((a, b) => Number(a.sibling_order) - Number(b.sibling_order));
  for (let i = 0; i < survivingSiblings.length; i += 1) {
    const sibling = survivingSiblings[i];
    if (!sibling || Number(sibling.sibling_order) === i) continue;
    await sql.unsafe(
      `UPDATE chisabot_thread_branch_nodes
       SET sibling_order = $3, updated_at = now()
       WHERE thread_id = $1 AND message_id = $2`,
      [threadId, sibling.message_id, i],
    );
  }

  return plan;
}

type ThreadLockRow = {
  owner_user_id: string;
  messages: Message[];
  run_id: string | null;
  lock_expires_at: Date | string | null;
};

/**
 * Switches the active branch of a thread to the branch containing `messageId`,
 * updates `chisabot_local_threads.messages`, bumps `revision` via `chisabot_thread_truncations`,
 * and revokes any active DSH bindings / pending interactions on the previous branch.
 */
export async function selectThreadBranch(
  database: Database,
  input: {
    threadId: string;
    ownerUserId: string;
    messageId: string;
  },
  revokeDsh: (
    tx: SqlExecutor,
    threadId: string,
    ownerUserId: string,
    removedToolCalls: readonly string[],
  ) => Promise<void>,
): Promise<{
  revision: string;
  messages: Message[];
  inactiveMessageIds: string[];
  removedToolCalls: string[];
}> {
  return await database.$client.begin(async (transaction) => {
    await transaction.unsafe(
      "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
      [input.threadId],
    );
    const rows = await transaction.unsafe<ThreadLockRow[]>(
      "SELECT owner_user_id, messages, run_id, lock_expires_at FROM chisabot_local_threads WHERE id = $1 FOR UPDATE",
      [input.threadId],
    );
    const row = rows[0];
    if (!row || row.owner_user_id !== input.ownerUserId) {
      throw new BranchError("Thread not found", 404);
    }
    if (
      row.run_id &&
      row.lock_expires_at &&
      new Date(row.lock_expires_at).getTime() > Date.now()
    ) {
      throw new BranchError("机器人正在回答，等它说完（或先停止）再切换分支", 409);
    }

    // Ensure current linear messages are persisted in the branch tree before switching away.
    await syncBranchNodesFromMessages(transaction, input.threadId, row.messages);

    const nodes = await transaction.unsafe<BranchNodeRow[]>(
      `SELECT message_id, parent_message_id, sibling_order, role, message,
              run_id, event_seq_start::text AS event_seq_start,
              event_seq_end::text AS event_seq_end, active_child_id
       FROM chisabot_thread_branch_nodes
       WHERE thread_id = $1`,
      [input.threadId],
    );

    const resolved = resolveActiveBranchPath(nodes, input.messageId);
    if (!resolved) {
      throw new BranchError("目标分支消息不存在（可能已被撤回）", 404);
    }

    for (const link of resolved.ancestorLinks) {
      if (link.parentId !== null) {
        await transaction.unsafe(
          `UPDATE chisabot_thread_branch_nodes
           SET active_child_id = $3, updated_at = now()
           WHERE thread_id = $1 AND message_id = $2`,
          [input.threadId, link.parentId, link.childId],
        );
      }
    }
    await transaction.unsafe(
      `INSERT INTO chisabot_thread_branch_state (thread_id, active_root_id, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (thread_id) DO UPDATE SET
         active_root_id = EXCLUDED.active_root_id,
         updated_at = now()`,
      [input.threadId, resolved.rootId],
    );

    const nextIds = new Set(resolved.messages.map((m) => m.id));
    const inactiveMessages = row.messages.filter((m) => !nextIds.has(m.id));
    const inactiveMessageIds = inactiveMessages.map((m) => m.id);
    const removedToolCalls = inactiveMessages.flatMap((message) =>
      message.role === "assistant"
        ? ((message as { toolCalls?: { id?: unknown }[] }).toolCalls ?? [])
            .map((call) => String(call.id ?? ""))
            .filter(Boolean)
        : [],
    );

    await transaction.unsafe(
      `UPDATE chisabot_local_threads
       SET messages = $2::text::jsonb,
           snapshot_sequence = (SELECT coalesce(max(sequence), 0) FROM chisabot_local_events WHERE thread_id = $1),
           updated_at = now()
       WHERE id = $1`,
      [input.threadId, JSON.stringify(resolved.messages)],
    );
    await syncDirectThreadSearchMessages(transaction, {
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      messages: resolved.messages,
      cacheKey: database.$client,
    });

    // Bump revision without tombstoning any messages (removed = '[]') so all branches remain selectable.
    await transaction.unsafe(
      `INSERT INTO chisabot_thread_truncations (thread_id, owner_user_id, from_message_id, mode, removed, previous_messages)
       VALUES ($1, $2, $3, 'branch_select', '[]'::jsonb, $4::text::jsonb)`,
      [
        input.threadId,
        input.ownerUserId,
        input.messageId,
        JSON.stringify(row.messages),
      ],
    );

    await revokeDsh(transaction, input.threadId, input.ownerUserId, removedToolCalls);

    const revisionRows = await transaction.unsafe<{ n: string }[]>(
      "SELECT count(*)::text AS n FROM chisabot_thread_truncations WHERE thread_id = $1",
      [input.threadId],
    );

    return {
      revision: revisionRows[0]?.n ?? "1",
      // Use the tree from this revision, without a second post-commit read.
      messages: applyBranchInfo(
        resolved.messages,
        buildBranchInfoMap(nodes, { groupByRole: true }),
      ),
      inactiveMessageIds,
      removedToolCalls,
    };
  });
}
