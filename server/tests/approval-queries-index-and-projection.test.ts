import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createApprovalStore } from "../src/approvals/store";
import type { ApprovalAction } from "../src/approvals/types";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema/core";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const OWNER_ID = "user-approval-idx";
const BOT_ID = "bot-approval-idx";

function makeLargeAction(index: number, threadId: string): ApprovalAction {
  const bigTranscript = "T".repeat(20_000);
  return {
    actorId: OWNER_ID,
    botId: BOT_ID,
    toolRef: "mcp/gmail/send",
    effect: "send",
    scope: `alice-${index}@example.com`,
    args: { to: `alice-${index}@example.com`, subject: `Note #${index}` },
    runId: `run-${index}`,
    threadId,
    toolCallId: `tc-${index}`,
    actionDigest: `digest-${index}`,
    equivalence: `equiv-${index % 20}`,
    userTurns: index + 1,
    continuation: {
      runId: `run-${index}`,
      threadId,
      toolCallId: `tc-${index}`,
      toolName: "mcp__gmail__send",
      args: { to: `alice-${index}@example.com`, body: bigTranscript },
      messages: [
        { id: `u-${index}`, role: "user", content: bigTranscript },
      ],
      state: { scratch: bigTranscript },
      context: [{ description: "ctx", value: bigTranscript }],
      forwardedProps: {
        originKind: "worker",
        originId: `worker-${index}`,
      },
    },
  };
}

describe("approval_requests indexes and SQL JSONB projections (PGlite)", () => {
  let handle: PgliteDatabaseHandle;
  let store: ReturnType<typeof createApprovalStore>;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.insert(users).values({
      id: OWNER_ID,
      email: "approval-idx@example.com",
      name: "Approval Index Tester",
    });
    store = createApprovalStore(handle.db);

    // Seed 250 approval_requests rows with large continuation & result payloads
    const bigResult = JSON.stringify({
      content: "R".repeat(10_000),
      error: "minor-warning",
    });
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    for (let i = 0; i < 250; i += 1) {
      const threadId = `thread-${i % 10}`;
      const action = makeLargeAction(i, threadId);
      const status = i < 5 ? "pending" : "completed";
      const decision = i < 5 ? null : i === 249 ? "deny" : "allow_once";
      const createdAt = new Date(baseMs + i * 1000);
      await handle.db.$client.unsafe(
        `INSERT INTO approval_requests (
           id, owner_user_id, run_id, tool_call_id, action_digest, action, status, decision, result, created_at, decided_at
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10, $11)`,
        [
          `ap-${i}`,
          OWNER_ID,
          action.runId,
          action.toolCallId,
          action.actionDigest,
          JSON.stringify(action),
          status,
          decision,
          i === 0 ? null : bigResult,
          createdAt,
          decision ? createdAt : null,
        ],
      );
    }
    await handle.db.$client.unsafe("ANALYZE approval_requests");
  }, 30_000);

  afterAll(async () => {
    if (handle) await handle.close();
  });

  test("migration 0078 creates both composite and expression indexes and EXPLAIN uses approval_requests_equiv_idx", async () => {
    const idxRows = await handle.db.$client.unsafe<{ indexname: string }[]>(
      `SELECT indexname FROM pg_indexes
       WHERE tablename = 'approval_requests'
         AND indexname IN ('approval_requests_owner_created_idx', 'approval_requests_equiv_idx')
       ORDER BY indexname`,
    );
    expect(Array.from(idxRows).map((r) => r.indexname)).toEqual([
      "approval_requests_equiv_idx",
      "approval_requests_owner_created_idx",
    ]);

    const explainRows = await handle.db.$client.unsafe<
      { "QUERY PLAN": string }[]
    >(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT id, status, decision, action->'userTurns'
       FROM approval_requests
       WHERE owner_user_id = $1
         AND (action->>'threadId') = $2
         AND (action->>'equivalence') = $3
         AND tool_call_id <> $4
       ORDER BY created_at DESC
       LIMIT 1`,
      [OWNER_ID, "thread-9", "equiv-9", "tc-other"],
    );
    const planText = Array.from(explainRows)
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    expect(planText).toContain("approval_requests_equiv_idx");
  });

  test("store.list and store.listPage strip continuation transcripts and result.content while preserving forwardedProps, digests, and get()", async () => {
    const listed = await store.list(OWNER_ID);
    // 5 pending + 100 newest non-pending
    expect(listed).toHaveLength(105);

    const payloadBytes = Buffer.byteLength(JSON.stringify(listed), "utf8");
    // Unprojected 105 rows * ~90KB would be ~9.4 MB; projected rows stay compact (< 100 KB)
    expect(payloadBytes).toBeLessThan(100_000);

    const latest = listed.find((r) => r.id === "ap-249");
    expect(latest).toBeDefined();
    expect(latest?.action.actionDigest).toBe("digest-249");
    expect(latest?.action.threadId).toBe("thread-9");
    expect(latest?.decision).toBe("deny");
    expect(latest?.decidedAt).toBeInstanceOf(Date);
    expect(latest?.action.continuation?.forwardedProps).toEqual({
      originKind: "worker",
      originId: "worker-249",
    });
    expect(
      (latest?.action.continuation as Record<string, unknown> | undefined)
        ?.messages,
    ).toBeUndefined();
    expect(latest?.result).toEqual({ content: "", error: "minor-warning" });

    // Null result stays null
    const pendingZero = listed.find((r) => r.id === "ap-0");
    expect(pendingZero?.result).toBeNull();

    // listPage uses the same slim SQL projection
    const page = await store.listPage(OWNER_ID, { view: "history", limit: 20 });
    expect(page.requests).toHaveLength(20);
    expect(
      (page.requests[0]?.action.continuation as Record<string, unknown> | undefined)
        ?.messages,
    ).toBeUndefined();
    expect(page.requests[0]?.action.continuation?.forwardedProps).toBeDefined();

    // store.get() remains unprojected for resume()
    const full = await store.get(OWNER_ID, "ap-249");
    expect(full.action.continuation?.messages).toHaveLength(1);
    expect(full.result?.content.length).toBe(10_000);
  });

  test("policy.findEquivalent projects only id, status, decision, and userTurns via the expression index", async () => {
    const prior = await store.policy?.findEquivalent({
      ownerUserId: OWNER_ID,
      threadId: "thread-9",
      equivalence: "equiv-9",
      excludeToolCallId: "tc-new",
    });
    expect(prior).toEqual({
      id: "ap-249",
      status: "completed",
      decision: "deny",
      action: { userTurns: 250 },
    });
    expect(
      (prior?.action as Record<string, unknown> | undefined)?.continuation,
    ).toBeUndefined();

    const miss = await store.policy?.findEquivalent({
      ownerUserId: OWNER_ID,
      threadId: "thread-9",
      equivalence: "equiv-nonexistent",
      excludeToolCallId: "tc-new",
    });
    expect(miss).toBeUndefined();
  });
});
