/**
 * Property-based invariant tests for in-thread sibling branch tree operations:
 * - `resolveActiveBranchPath`: root-to-leaf resolution, ancestor link consistency,
 *   cycle protection (upward parent cycles & downward back-edges), and stale
 *   `active_child_id` fallback to `children.at(-1)`.
 * - `buildBranchInfoMap`: sibling grouping, `sibling_order` sorting, and
 *   per-parent metadata consistency.
 * - `pruneWithdrawnBranchSubtree`: transitive descendant deletion, exclusive
 *   `deletedRunIds` filtering, `active_root_id` / `active_child_id` clearing,
 *   contiguous `sibling_order` renumbering, and `hasSurvivingOtherBranches`.
 */
import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/client";
import fc from "fast-check";
import { conversationCommandId } from "../../shared/conversation-command";
import { assertModelHolds } from "../../shared/verification/model-checker";
import {
  type BranchNodeRow,
  buildBranchInfoMap,
  planBranchPrune,
  pruneWithdrawnBranchSubtree,
  resolveActiveBranchPath,
} from "../src/thread-branches";

type SqlExecutor = Parameters<typeof pruneWithdrawnBranchSubtree>[0];

type GeneratedTree = {
  nodes: BranchNodeRow[];
  selectedIndex: number;
};

function makeMessage(id: string, role: "user" | "assistant"): Message {
  return { id, role, content: `msg:${id}` } as Message;
}

/**
 * Generates a valid multi-level forest of `BranchNodeRow` items:
 * - 1..20 nodes with unique IDs (`m0`, `m1`, ...).
 * - Each node either starts a root (`parent_message_id = null`) or attaches to an
 *   earlier node (`index < i`), guaranteeing acyclicity.
 * - Siblings under the same parent receive unique, arbitrarily shuffled `sibling_order`
 *   values (including gaps to exercise sorting and renumbering).
 * - Each parent may have `active_child_id` pointing to one of its children, or `null`.
 * - Each node may have a `run_id` drawn from a small pool so shared and exclusive runs
 *   both occur naturally.
 */
function treeArbitrary(options?: {
  minNodes?: number;
  maxNodes?: number;
  allowStaleActiveChild?: boolean;
}): fc.Arbitrary<GeneratedTree> {
  const minNodes = options?.minNodes ?? 1;
  const maxNodes = options?.maxNodes ?? 18;
  const allowStaleActiveChild = options?.allowStaleActiveChild ?? false;

  return fc
    .integer({ min: minNodes, max: maxNodes })
    .chain((count) =>
      fc.record({
        count: fc.constant(count),
        // For node i, parentChoice = -1 means root, otherwise parentChoice % i.
        parentSeeds: fc.array(fc.integer({ min: -1, max: 100 }), {
          minLength: count,
          maxLength: count,
        }),
        // Order gaps to test non-contiguous sibling_order sorting and renumbering.
        orderGaps: fc.array(fc.integer({ min: 0, max: 5 }), {
          minLength: count,
          maxLength: count,
        }),
        // Controls active_child_id selection per node.
        activeSeeds: fc.array(fc.integer({ min: -2, max: 100 }), {
          minLength: count,
          maxLength: count,
        }),
        // Run IDs drawn from a bounded pool (null or r0..r4) to exercise shared runs.
        runSeeds: fc.array(fc.integer({ min: -1, max: 4 }), {
          minLength: count,
          maxLength: count,
        }),
        shuffleSeed: fc.integer({ min: 0, max: 10_000 }),
        selectedIndex: fc.integer({ min: 0, max: count - 1 }),
      }),
    )
    .map(
      ({
        count,
        parentSeeds,
        orderGaps,
        activeSeeds,
        runSeeds,
        shuffleSeed,
        selectedIndex,
      }) => {
        const ids = Array.from({ length: count }, (_, i) => `m${i}`);
        const parentOf = new Map<string, string | null>();
        const childrenByParent = new Map<string, string[]>();
        const nextOrderByParent = new Map<string, number>();
        const orderOf = new Map<string, number>();

        for (let i = 0; i < count; i += 1) {
          const id = ids[i] as string;
          const seed = parentSeeds[i] ?? -1;
          const parentId =
            i === 0 || seed < 0 ? null : (ids[seed % i] as string);
          parentOf.set(id, parentId);
          const key = parentId ?? "__ROOT__";
          const siblings = childrenByParent.get(key) ?? [];
          siblings.push(id);
          childrenByParent.set(key, siblings);
          const nextOrder =
            (nextOrderByParent.get(key) ?? 0) + (orderGaps[i] ?? 0);
          orderOf.set(id, nextOrder);
          nextOrderByParent.set(key, nextOrder + 1);
        }

        const nodes: BranchNodeRow[] = ids.map((id, i) => {
          const children = childrenByParent.get(id) ?? [];
          const activeSeed = activeSeeds[i] ?? -1;
          let activeChildId: string | null = null;
          if (allowStaleActiveChild && activeSeed === -2) {
            activeChildId = `stale-missing-${i}`;
          } else if (children.length > 0 && activeSeed >= 0) {
            activeChildId = children[activeSeed % children.length] ?? null;
          }
          const runSeed = runSeeds[i] ?? -1;
          const role = i % 2 === 0 ? "user" : "assistant";
          return {
            message_id: id,
            parent_message_id: parentOf.get(id) ?? null,
            sibling_order: orderOf.get(id) ?? 0,
            role,
            message: makeMessage(id, role),
            run_id: runSeed < 0 ? null : `run-${runSeed}`,
            event_seq_start: null,
            event_seq_end: null,
            active_child_id: activeChildId,
          };
        });

        // Deterministically permute array order so tests do not rely on topological input order.
        const permuted = [...nodes];
        let state = shuffleSeed || 1;
        for (let i = permuted.length - 1; i > 0; i -= 1) {
          state = (state * 1664525 + 1013904223) >>> 0;
          const j = state % (i + 1);
          const tmp = permuted[i] as BranchNodeRow;
          permuted[i] = permuted[j] as BranchNodeRow;
          permuted[j] = tmp;
        }

        return { nodes: permuted, selectedIndex };
      },
    );
}

type InMemoryBranchNode = {
  thread_id: string;
  message_id: string;
  parent_message_id: string | null;
  sibling_order: number;
  run_id: string | null;
  active_child_id: string | null;
};

/**
 * Minimal in-memory `SqlExecutor` double faithfully implementing the SQL statements
 * issued by `hasBranchTree` and `pruneWithdrawnBranchSubtree`.
 */
function createInMemoryBranchSql(initial: {
  threadId: string;
  hasState: boolean;
  activeRootId: string | null;
  nodes: readonly BranchNodeRow[];
}): {
  sql: SqlExecutor;
  getState: () => { active_root_id: string | null } | undefined;
  getNodes: () => InMemoryBranchNode[];
} {
  const stateByThread = new Map<string, { active_root_id: string | null }>();
  if (initial.hasState) {
    stateByThread.set(initial.threadId, {
      active_root_id: initial.activeRootId,
    });
  }

  const nodeStore = new Map<string, InMemoryBranchNode>();
  for (const node of initial.nodes) {
    nodeStore.set(`${initial.threadId}:${node.message_id}`, {
      thread_id: initial.threadId,
      message_id: node.message_id,
      parent_message_id: node.parent_message_id,
      sibling_order: Number(node.sibling_order),
      run_id: node.run_id,
      active_child_id: node.active_child_id,
    });
  }

  const sql: SqlExecutor = {
    async unsafe<T = unknown>(
      query: string,
      params: unknown[] = [],
    ): Promise<T> {
      const normalized = query.replace(/\s+/g, " ").trim();

      if (
        normalized.startsWith(
          "SELECT 1 AS present FROM chisabot_thread_branch_state WHERE thread_id = $1",
        )
      ) {
        const threadId = String(params[0]);
        return (stateByThread.has(threadId) ? [{ present: 1 }] : []) as T;
      }

      if (
        normalized.startsWith(
          "SELECT message_id, parent_message_id, sibling_order, run_id FROM chisabot_thread_branch_nodes WHERE thread_id = $1",
        )
      ) {
        const threadId = String(params[0]);
        const rows = [...nodeStore.values()]
          .filter((row) => row.thread_id === threadId)
          .map((row) => ({
            message_id: row.message_id,
            parent_message_id: row.parent_message_id,
            sibling_order: row.sibling_order,
            run_id: row.run_id,
          }));
        return rows as T;
      }

      if (
        normalized.startsWith(
          "DELETE FROM chisabot_thread_branch_nodes WHERE thread_id = $1 AND message_id IN",
        )
      ) {
        const threadId = String(params[0]);
        const ids = JSON.parse(String(params[1])) as string[];
        for (const id of ids) {
          nodeStore.delete(`${threadId}:${id}`);
        }
        return [] as T;
      }

      if (
        normalized.startsWith(
          "UPDATE chisabot_thread_branch_nodes SET active_child_id = NULL",
        )
      ) {
        const threadId = String(params[0]);
        const parentId = String(params[1]);
        const expectedChildId = String(params[2]);
        const parent = nodeStore.get(`${threadId}:${parentId}`);
        if (parent && parent.active_child_id === expectedChildId) {
          parent.active_child_id = null;
        }
        return [] as T;
      }

      if (
        normalized.startsWith(
          "UPDATE chisabot_thread_branch_state SET active_root_id = NULL",
        )
      ) {
        const threadId = String(params[0]);
        const expectedRootId = String(params[1]);
        const state = stateByThread.get(threadId);
        if (state && state.active_root_id === expectedRootId) {
          state.active_root_id = null;
        }
        return [] as T;
      }

      if (
        normalized.startsWith(
          "UPDATE chisabot_thread_branch_nodes SET sibling_order = $3",
        )
      ) {
        const threadId = String(params[0]);
        const messageId = String(params[1]);
        const nextOrder = Number(params[2]);
        const node = nodeStore.get(`${threadId}:${messageId}`);
        if (node) {
          node.sibling_order = nextOrder;
        }
        return [] as T;
      }

      throw new Error(`Unexpected SQL in branch test double: ${normalized}`);
    },
  };

  return {
    sql,
    getState: () => stateByThread.get(initial.threadId),
    getNodes: () =>
      [...nodeStore.values()].filter(
        (row) => row.thread_id === initial.threadId,
      ),
  };
}

describe("formal: thread branch path resolution and metadata invariants", () => {
  test("resolveActiveBranchPath returns null for empty nodes or unknown selectedMessageId", () => {
    expect(resolveActiveBranchPath([], "m0")).toBeNull();

    fc.assert(
      fc.property(treeArbitrary({ minNodes: 1, maxNodes: 12 }), ({ nodes }) => {
        expect(
          resolveActiveBranchPath(nodes, "nonexistent-message-id"),
        ).toBeNull();
      }),
      { numRuns: 100 },
    );
  });

  test("resolveActiveBranchPath always returns a valid root-to-leaf path containing selectedMessageId with matching ancestorLinks", () => {
    fc.assert(
      fc.property(
        treeArbitrary({ minNodes: 1, maxNodes: 20 }),
        ({ nodes, selectedIndex }) => {
          const selectedId = `m${selectedIndex}`;
          const resolved = resolveActiveBranchPath(nodes, selectedId);
          expect(resolved).not.toBeNull();
          if (!resolved) return;

          const byId = new Map(nodes.map((n) => [n.message_id, n]));
          const childrenByParent = new Map<string, BranchNodeRow[]>();
          for (const node of nodes) {
            const key = node.parent_message_id ?? "__ROOT__";
            const list = childrenByParent.get(key) ?? [];
            list.push(node);
            childrenByParent.set(key, list);
          }
          for (const list of childrenByParent.values()) {
            list.sort((a, b) => a.sibling_order - b.sibling_order);
          }

          const pathIds = resolved.messages.map((m) => m.id);
          // No duplicate IDs.
          expect(new Set(pathIds).size).toBe(pathIds.length);
          // Contains selectedMessageId.
          const targetIdx = pathIds.indexOf(selectedId);
          expect(targetIdx).toBeGreaterThanOrEqual(0);
          // Starts at a root node and rootId matches.
          const firstId = pathIds[0] as string;
          expect(resolved.rootId).toBe(firstId);
          expect(byId.get(firstId)?.parent_message_id).toBeNull();
          // Ends at a leaf node (no children).
          const lastId = pathIds.at(-1) as string;
          expect(childrenByParent.get(lastId) ?? []).toHaveLength(0);

          // Every consecutive pair is a valid parent -> child edge.
          for (let i = 1; i < pathIds.length; i += 1) {
            const parentId = pathIds[i - 1] as string;
            const childId = pathIds[i] as string;
            expect(byId.get(childId)?.parent_message_id).toBe(parentId);
          }

          // Downward walk from selectedId follows active_child_id when set, else children.at(-1).
          for (let i = targetIdx; i < pathIds.length - 1; i += 1) {
            const currId = pathIds[i] as string;
            const nextId = pathIds[i + 1] as string;
            const curr = byId.get(currId) as BranchNodeRow;
            const children = childrenByParent.get(currId) ?? [];
            const expectedNext =
              curr.active_child_id ?? children.at(-1)?.message_id;
            expect(nextId).toBe(expectedNext as string);
          }

          // ancestorLinks matches prefix from root through selectedMessageId.
          expect(resolved.ancestorLinks).toHaveLength(targetIdx + 1);
          expect(resolved.ancestorLinks[0]).toEqual({
            parentId: null,
            childId: firstId,
          });
          for (let i = 1; i < resolved.ancestorLinks.length; i += 1) {
            expect(resolved.ancestorLinks[i]).toEqual({
              parentId: pathIds[i - 1] as string,
              childId: pathIds[i] as string,
            });
          }
          expect(resolved.ancestorLinks.at(-1)?.childId).toBe(selectedId);
        },
      ),
      { numRuns: 200 },
    );
  });

  test("resolveActiveBranchPath terminates without duplicates on cyclic graphs and falls back to children.at(-1) on stale active_child_id", () => {
    // 1. Stale active_child_id fallback property on trees with missing active_child_id pointers.
    fc.assert(
      fc.property(
        treeArbitrary({
          minNodes: 2,
          maxNodes: 16,
          allowStaleActiveChild: true,
        }),
        ({ nodes, selectedIndex }) => {
          const selectedId = `m${selectedIndex}`;
          const resolved = resolveActiveBranchPath(nodes, selectedId);
          expect(resolved).not.toBeNull();
          if (!resolved) return;

          const byId = new Map(nodes.map((n) => [n.message_id, n]));
          const childrenByParent = new Map<string, BranchNodeRow[]>();
          for (const node of nodes) {
            const key = node.parent_message_id ?? "__ROOT__";
            const list = childrenByParent.get(key) ?? [];
            list.push(node);
            childrenByParent.set(key, list);
          }
          for (const list of childrenByParent.values()) {
            list.sort((a, b) => a.sibling_order - b.sibling_order);
          }

          const pathIds = resolved.messages.map((m) => m.id);
          expect(new Set(pathIds).size).toBe(pathIds.length);
          const targetIdx = pathIds.indexOf(selectedId);
          expect(targetIdx).toBeGreaterThanOrEqual(0);

          for (let i = targetIdx; i < pathIds.length - 1; i += 1) {
            const currId = pathIds[i] as string;
            const nextId = pathIds[i + 1] as string;
            const curr = byId.get(currId) as BranchNodeRow;
            const children = childrenByParent.get(currId) ?? [];
            const activeExists =
              curr.active_child_id !== null && byId.has(curr.active_child_id);
            const expectedNext = activeExists
              ? (curr.active_child_id as string)
              : (children.at(-1)?.message_id as string);
            expect(nextId).toBe(expectedNext);
          }
        },
      ),
      { numRuns: 200 },
    );

    // 2. Arbitrary directed graphs with upward parent cycles, self-loops, downward back-edges,
    //    and stale active_child_id pointers must always terminate with unique IDs.
    const cyclicGraphArb = fc
      .integer({ min: 2, max: 12 })
      .chain((count) =>
        fc.record({
          count: fc.constant(count),
          // Allow arbitrary parent indices including self and forward edges to create cycles.
          parentIdx: fc.array(fc.integer({ min: -1, max: count - 1 }), {
            minLength: count,
            maxLength: count,
          }),
          // Allow active_child_id to point to any node (including ancestors/self) or a stale ID.
          activeIdx: fc.array(fc.integer({ min: -2, max: count - 1 }), {
            minLength: count,
            maxLength: count,
          }),
          orders: fc.array(fc.integer({ min: 0, max: 20 }), {
            minLength: count,
            maxLength: count,
          }),
          selectedIndex: fc.integer({ min: 0, max: count - 1 }),
        }),
      )
      .map(({ count, parentIdx, activeIdx, orders, selectedIndex }) => {
        const nodes: BranchNodeRow[] = Array.from({ length: count }, (_, i) => {
          const id = `c${i}`;
          const p = parentIdx[i] ?? -1;
          const a = activeIdx[i] ?? -1;
          const role = i % 2 === 0 ? "user" : "assistant";
          return {
            message_id: id,
            parent_message_id: p < 0 ? null : `c${p}`,
            sibling_order: orders[i] ?? i,
            role,
            message: makeMessage(id, role),
            run_id: null,
            event_seq_start: null,
            event_seq_end: null,
            active_child_id: a === -2 ? `stale-${i}` : a < 0 ? null : `c${a}`,
          };
        });
        return { nodes, selectedId: `c${selectedIndex}` };
      });

    fc.assert(
      fc.property(cyclicGraphArb, ({ nodes, selectedId }) => {
        const resolved = resolveActiveBranchPath(nodes, selectedId);
        expect(resolved).not.toBeNull();
        if (!resolved) return;

        const pathIds = resolved.messages.map((m) => m.id);
        expect(pathIds.length).toBeGreaterThanOrEqual(1);
        expect(pathIds.length).toBeLessThanOrEqual(nodes.length);
        expect(new Set(pathIds).size).toBe(pathIds.length);
        expect(pathIds).toContain(selectedId);
        expect(resolved.rootId).toBe(pathIds[0] as string);
        expect(resolved.ancestorLinks.at(-1)?.childId).toBe(selectedId);
        expect(resolved.ancestorLinks[0]?.parentId).toBeNull();
      }),
      { numRuns: 200 },
    );
  });

  test("buildBranchInfoMap produces consistent sibling metadata ordered by sibling_order", () => {
    expect(buildBranchInfoMap([]).size).toBe(0);

    fc.assert(
      fc.property(treeArbitrary({ minNodes: 1, maxNodes: 20 }), ({ nodes }) => {
        const infoMap = buildBranchInfoMap(nodes);
        expect(infoMap.size).toBe(nodes.length);

        const byId = new Map(nodes.map((n) => [n.message_id, n]));
        const groupsByParent = new Map<string, BranchNodeRow[]>();
        for (const node of nodes) {
          const key = node.parent_message_id ?? "__ROOT__";
          const list = groupsByParent.get(key) ?? [];
          list.push(node);
          groupsByParent.set(key, list);
        }

        for (const group of groupsByParent.values()) {
          const expectedOrder = [...group]
            .sort((a, b) => a.sibling_order - b.sibling_order)
            .map((n) => n.message_id);
          const expectedParent = group[0]?.parent_message_id ?? null;
          const seenIndices = new Set<number>();

          for (const node of group) {
            const info = infoMap.get(node.message_id);
            expect(info).toBeDefined();
            if (!info) continue;

            expect(info.branchCount).toBe(group.length);
            expect(info.branchIndex).toBeGreaterThanOrEqual(0);
            expect(info.branchIndex).toBeLessThan(info.branchCount);
            expect(info.siblingIds).toEqual(expectedOrder);
            expect(info.siblingIds[info.branchIndex]).toBe(node.message_id);
            expect(info.parentMessageId).toBe(expectedParent);
            seenIndices.add(info.branchIndex);
          }

          // Siblings form a complete bijection over 0..branchCount-1.
          expect(seenIndices.size).toBe(group.length);

          // sibling_order is non-decreasing along siblingIds.
          for (let i = 1; i < expectedOrder.length; i += 1) {
            const prev = byId.get(expectedOrder[i - 1] as string);
            const curr = byId.get(expectedOrder[i] as string);
            expect(prev?.sibling_order).toBeLessThanOrEqual(
              curr?.sibling_order ?? -1,
            );
          }
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("formal: pruneWithdrawnBranchSubtree invariants", () => {
  test("repeated and delayed regeneration deliveries cannot reuse another revision's receipt", () => {
    const key = (n: number) =>
      conversationCommandId("parent", n ? { chisabotRegenerateRevision: String(n) } : {});
    type State = { revision: number; receipts: string[] };
    const model = assertModelHolds<State>({
      name: "revision-scoped regeneration",
      initial: () => ({ revision: 0, receipts: [key(0)] }),
      canonicalize: (s) => JSON.stringify(s),
      isTerminal: (s) => s.revision === 3 && s.receipts.includes(key(3)),
      transitions: [
        {
          name: "change branch",
          guard: (s) => s.revision < 3,
          apply: (s) => ({ ...s, revision: s.revision + 1 }),
        },
        ...[1, 2, 3].map((revision) => ({
          name: `admit or replay ${revision}`,
          guard: (s: State) => revision <= s.revision,
          apply: (s: State) =>
            revision !== s.revision || s.receipts.includes(key(revision))
              ? s
              : { ...s, receipts: [...s.receipts, key(revision)] },
        })),
      ],
      invariants: [{
        name: "at most one receipt per revision and no future receipt",
        check: (s) => s.receipts.length === new Set(s.receipts).size &&
          s.receipts.every((id) => [0, 1, 2, 3].some((n) => n <= s.revision && key(n) === id)),
      }],
    });
    expect(model.exploredStates).toBe(15);
    fc.assert(fc.property(fc.array(fc.nat()), (versions) => {
      expect(new Set(versions.map(key)).size).toBe(new Set(versions).size);
    }));
  });

  test("BFS over every withdrawal order preserves the remaining sibling runs", () => {
    const ids = ["original", "edit-1", "edit-2"];
    const result = assertModelHolds<{ live: string[]; runs: string[] }>({
      name: "withdraw sibling revisions in any order",
      initial: () => ({ live: ids, runs: ids }),
      canonicalize: (state) => JSON.stringify(state),
      isTerminal: ({ live }) => live.length === 0,
      transitions: ids.map((id) => ({
        name: `withdraw ${id}`,
        guard: ({ live }) => live.includes(id),
        apply: ({ live, runs }) => {
          const plan = planBranchPrune(
            live.map((message_id, sibling_order) => ({
              message_id, sibling_order, parent_message_id: null,
              run_id: message_id === "original" ? null : message_id,
            })),
            id,
            live.map((runId) => ({ runId, ids: [runId] })),
          );
          return {
            live: live.filter((other) => other !== id),
            runs: runs.filter((run) => plan.hasSurvivingOtherBranches
              ? !plan.deletedRunIds.includes(run)
              : ids.indexOf(run) < ids.indexOf(id)),
          };
        },
      })),
      invariants: [{
        name: "only surviving branches have replayable runs",
        check: ({ live, runs }) => live.length === runs.length && live.every((id) => runs.includes(id)),
      }],
    });
    expect(result.exploredStates).toBe(8);
    expect(result.deadTransitions).toEqual([]);
  });

  test("handles missing branch state and unknown withdrawnRootId gracefully", async () => {
    const threadId = "thread-formal-edge";
    const noState = createInMemoryBranchSql({
      threadId,
      hasState: false,
      activeRootId: null,
      nodes: [],
    });
    expect(
      await pruneWithdrawnBranchSubtree(noState.sql, threadId, "m0"),
    ).toEqual({
      deletedMessageIds: [],
      deletedRunIds: [],
      hasSurvivingOtherBranches: false,
    });

    const withNodes = createInMemoryBranchSql({
      threadId,
      hasState: true,
      activeRootId: "m0",
      nodes: [
        {
          message_id: "m0",
          parent_message_id: null,
          sibling_order: 0,
          role: "user",
          message: makeMessage("m0", "user"),
          run_id: "run-0",
          event_seq_start: null,
          event_seq_end: null,
          active_child_id: null,
        },
      ],
    });
    expect(
      await pruneWithdrawnBranchSubtree(withNodes.sql, threadId, "missing-id"),
    ).toEqual({
      deletedMessageIds: [],
      deletedRunIds: [],
      hasSurvivingOtherBranches: true,
    });
    expect(withNodes.getNodes()).toHaveLength(1);
    expect(withNodes.getState()?.active_root_id).toBe("m0");
  });

  test("preserves subtree deletion, exclusive run filtering, pointer cleanup, contiguous renumbering, and surviving branch detection across random trees", async () => {
    const threadId = "thread-formal-prune";

    await fc.assert(
      fc.asyncProperty(
        treeArbitrary({ minNodes: 1, maxNodes: 20 }),
        fc.integer({ min: -1, max: 19 }),
        async ({ nodes, selectedIndex }, activeRootSeed) => {
          const withdrawnRootId = `m${selectedIndex}`;
          const roots = nodes.filter((n) => n.parent_message_id === null);
          const initialActiveRootId =
            activeRootSeed < 0
              ? null
              : (roots[activeRootSeed % roots.length]?.message_id ?? null);

          const harness = createInMemoryBranchSql({
            threadId,
            hasState: true,
            activeRootId: initialActiveRootId,
            nodes,
          });

          const byId = new Map(nodes.map((n) => [n.message_id, n]));
          const targetNode = byId.get(withdrawnRootId) as BranchNodeRow;
          const parentBefore = targetNode.parent_message_id
            ? byId.get(targetNode.parent_message_id)
            : undefined;

          // Independently compute expected transitive closure of descendants.
          const expectedDeleted = new Set<string>();
          const stack = [withdrawnRootId];
          while (stack.length > 0) {
            const curr = stack.pop() as string;
            if (expectedDeleted.has(curr)) continue;
            expectedDeleted.add(curr);
            for (const n of nodes) {
              if (n.parent_message_id === curr) stack.push(n.message_id);
            }
          }

          const result = await pruneWithdrawnBranchSubtree(
            harness.sql,
            threadId,
            withdrawnRootId,
          );

          // 1. Complete descendant deletion (exact match with transitive closure).
          expect(new Set(result.deletedMessageIds)).toEqual(expectedDeleted);
          expect(result.deletedMessageIds.length).toBe(expectedDeleted.size);

          const surviving = harness.getNodes();
          const survivingIds = new Set(surviving.map((n) => n.message_id));
          expect(surviving.length).toBe(nodes.length - expectedDeleted.size);
          for (const deletedId of expectedDeleted) {
            expect(survivingIds.has(deletedId)).toBe(false);
          }

          // 2. Exclusive deletedRunIds filtering (no surviving run_id ever included).
          const survivingRunIds = new Set(
            nodes
              .filter((n) => !expectedDeleted.has(n.message_id) && n.run_id)
              .map((n) => n.run_id as string),
          );
          const expectedExclusiveRuns = new Set(
            nodes
              .filter(
                (n) =>
                  expectedDeleted.has(n.message_id) &&
                  n.run_id &&
                  !survivingRunIds.has(n.run_id),
              )
              .map((n) => n.run_id as string),
          );
          expect(new Set(result.deletedRunIds)).toEqual(expectedExclusiveRuns);
          expect(result.deletedRunIds.length).toBe(expectedExclusiveRuns.size);

          // 3. active_root_id / active_child_id clearing only when pointing to withdrawnRootId.
          if (targetNode.parent_message_id === null) {
            const expectedRoot =
              initialActiveRootId === withdrawnRootId
                ? null
                : initialActiveRootId;
            expect(harness.getState()?.active_root_id).toBe(expectedRoot);
          } else {
            // Non-root withdrawal must not clear active_root_id.
            expect(harness.getState()?.active_root_id).toBe(
              initialActiveRootId,
            );
            const parentAfter = surviving.find(
              (n) => n.message_id === targetNode.parent_message_id,
            );
            expect(parentAfter).toBeDefined();
            if (parentAfter && parentBefore) {
              const expectedActiveChild =
                parentBefore.active_child_id === withdrawnRootId
                  ? null
                  : parentBefore.active_child_id;
              expect(parentAfter.active_child_id).toBe(expectedActiveChild);
            }
          }

          // 4. Contiguous sibling_order renumbering preserving original relative order.
          const expectedSiblingOrder = nodes
            .filter(
              (n) =>
                !expectedDeleted.has(n.message_id) &&
                n.parent_message_id === targetNode.parent_message_id,
            )
            .sort((a, b) => a.sibling_order - b.sibling_order)
            .map((n) => n.message_id);

          const actualSiblings = surviving
            .filter((n) => n.parent_message_id === targetNode.parent_message_id)
            .sort((a, b) => a.sibling_order - b.sibling_order);

          expect(actualSiblings.map((n) => n.message_id)).toEqual(
            expectedSiblingOrder,
          );
          expect(actualSiblings.map((n) => n.sibling_order)).toEqual(
            expectedSiblingOrder.map((_, idx) => idx),
          );

          // 5. Only a prefix containing exactly the ancestors permits a range delete.
          let depth = 0;
          let ancestor = parentBefore;
          while (ancestor) {
            depth += 1;
            ancestor = ancestor.parent_message_id
              ? byId.get(ancestor.parent_message_id)
              : undefined;
          }
          expect(result.hasSurvivingOtherBranches).toBe(surviving.length > depth);
        },
      ),
      { numRuns: 200 },
    );
  });
});
