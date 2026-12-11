import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Message } from "@ag-ui/client";
import { readMessageBranch } from "../../shared/message-branch";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import {
  annotateMessagesWithBranches,
  BranchError,
  selectThreadBranch,
  syncBranchNodesFromMessages,
} from "../src/thread-branches";
import {
  revokeDshExecutionState,
  TruncateError,
  tombstones,
  truncateThread,
} from "../src/thread-truncate";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const OWNER_ID = "user-branch-test";
const AGENT_ID = "bot-branch-test";

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

function userMsg(id: string, content: string): Message {
  return { id, role: "user", content } as Message;
}

function assistantMsg(id: string, content: string): Message {
  return { id, role: "assistant", content } as Message;
}

describe("In-thread sibling branch tree", () => {
  let tempDir: string;
  let handle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "chisabot-branch-test-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempDir, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    backend = await createLocalConversations(handle.db);
    await ensureAllRuntimeTables(handle.db.$client);
  });

  afterAll(async () => {
    await handle?.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  async function seedThread(
    threadId: string,
    messages: Message[],
    runs: { runId: string; inputIds: string[] }[] = [],
  ) {
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ($1, $2, $3, $4::text::jsonb)`,
      [threadId, OWNER_ID, AGENT_ID, JSON.stringify(messages)],
    );
    for (const run of runs) {
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_runs (thread_id, run_id, status)
         VALUES ($1, $2, 'finished')`,
        [threadId, run.runId],
      );
      await handle.db.$client.unsafe(
        `INSERT INTO chisabot_local_events (thread_id, run_id, event)
         VALUES ($1, $2, $3::text::jsonb)`,
        [
          threadId,
          run.runId,
          JSON.stringify({
            type: "RUN_STARTED",
            threadId,
            runId: run.runId,
            input: {
              messages: run.inputIds.map((id) => ({ id, role: "user" })),
            },
          }),
        ],
      );
    }
  }

  async function persistNextTurn(
    threadId: string,
    nextMessages: Message[],
    runId: string,
  ) {
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status)
       VALUES ($1, $2, 'finished')`,
      [threadId, runId],
    );
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, event)
       VALUES ($1, $2, $3::text::jsonb)`,
      [
        threadId,
        runId,
        JSON.stringify({
          type: "RUN_STARTED",
          threadId,
          runId,
          input: {
            messages: nextMessages.map((m) => ({ id: m.id, role: m.role })),
          },
        }),
      ],
    );
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads SET messages = $2::text::jsonb, updated_at = now() WHERE id = $1`,
      [threadId, JSON.stringify(nextMessages)],
    );
    await syncBranchNodesFromMessages(
      handle.db.$client,
      threadId,
      nextMessages,
      { runId },
    );
  }

  async function mustHandle(request: Request): Promise<Response> {
    const response = await backend.handle(request, OWNER_ID);
    if (!response) {
      throw new Error(`Expected response for ${request.method} ${request.url}`);
    }
    return response;
  }

  test("legacy unbranched thread reads cleanly as single-branch linear thread", async () => {
    const threadId = "thread-legacy-linear";
    const msgs = [userMsg("u1", "你好"), assistantMsg("a1", "你好呀")];
    await seedThread(threadId, msgs);

    const response = await mustHandle(
      new Request(`http://localhost/api/conversations/threads/${threadId}/messages`),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { messages: Message[] };
    expect(body.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect(readMessageBranch(body.messages[0])).toBeUndefined();
    expect(readMessageBranch(body.messages[1])).toBeUndefined();
  });

  test("editing a mid-thread user message creates a sibling branch without deleting events/runs or tombstoning prior turns", async () => {
    const threadId = "thread-edit-branch";
    const u1 = userMsg("u1", "第一问");
    const a1 = assistantMsg("a1", "第一答");
    const u2 = userMsg("u2", "第二问原文");
    const a2 = assistantMsg("a2", "第二答原文");
    await seedThread(
      threadId,
      [u1, a1, u2, a2],
      [
        { runId: "run-1", inputIds: ["u1"] },
        { runId: "run-2", inputIds: ["u1", "a1", "u2"] },
      ],
    );

    const editCut = await truncateThread(handle.db, {
      threadId,
      ownerUserId: OWNER_ID,
      fromMessageId: "u2",
      mode: "edit",
    });
    expect(editCut.kept).toBe(2);
    expect(editCut.revision).toBe("1");

    // Events and runs for run-2 must be preserved (non-destructive).
    const runs = await handle.db.$client.unsafe<{ run_id: string }[]>(
      "SELECT run_id FROM chisabot_local_runs WHERE thread_id = $1 ORDER BY run_id",
      [threadId],
    );
    expect(runs.map((r) => r.run_id)).toEqual(["run-1", "run-2"]);
    const events = await handle.db.$client.unsafe<{ run_id: string }[]>(
      "SELECT run_id FROM chisabot_local_events WHERE thread_id = $1",
      [threadId],
    );
    expect(events.length).toBe(2);

    // Preserved branch messages must NOT be tombstoned.
    const dead = await tombstones(handle.db, threadId);
    expect(dead.size).toBe(0);

    // Simulate sending the edited prompt u2_v2 and receiving a2_v2.
    const u2v2 = userMsg("u2_v2", "第二问修改版");
    const a2v2 = assistantMsg("a2_v2", "第二答修改版");
    await persistNextTurn(threadId, [u1, a1, u2v2, a2v2], "run-3");

    // Read messages via HTTP GET /messages and verify branch metadata.
    const getRes = await mustHandle(
      new Request(`http://localhost/api/conversations/threads/${threadId}/messages`),
    );
    expect(getRes.status).toBe(200);
    const getData = (await getRes.json()) as { messages: Message[] };
    expect(getData.messages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2_v2",
      "a2_v2",
    ]);
    const u2v2Branch = readMessageBranch(getData.messages[2]);
    expect(u2v2Branch).toEqual({
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["u2", "u2_v2"],
      parentMessageId: "a1",
    });

    // Switch back to branch 1 (u2) via POST /branches/select.
    const selectRes = await mustHandle(
      new Request(
        `http://localhost/api/conversations/threads/${threadId}/branches/select`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messageId: "u2" }),
        },
      ),
    );
    expect(selectRes.status).toBe(200);
    const selectData = (await selectRes.json()) as {
      ok: boolean;
      revision: string;
      messages: Message[];
    };
    expect(selectData.ok).toBe(true);
    expect(selectData.revision).toBe("2");
    expect(selectData.messages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
    ]);
    expect(readMessageBranch(selectData.messages[2])).toEqual({
      branchIndex: 0,
      branchCount: 2,
      siblingIds: ["u2", "u2_v2"],
      parentMessageId: "a1",
    });
  });

  test("regenerating an earlier assistant reply creates a sibling assistant branch and preserves downstream turns", async () => {
    const threadId = "thread-regen-earlier";
    const u1 = userMsg("u1", "整理 Q3 上线清单");
    const a1 = assistantMsg("a1", "版本一清单");
    const u2 = userMsg("u2", "再精简一下");
    const a2 = assistantMsg("a2", "精简版清单");
    await seedThread(
      threadId,
      [u1, a1, u2, a2],
      [
        { runId: "run-1", inputIds: ["u1"] },
        { runId: "run-2", inputIds: ["u1", "a1", "u2"] },
      ],
    );

    // Regenerate the EARLIER assistant reply a1 (not the final reply a2!).
    const regenCut = await truncateThread(handle.db, {
      threadId,
      ownerUserId: OWNER_ID,
      fromMessageId: "a1",
      mode: "regenerate",
    });
    // u1 is kept in the active path so the new reply a1_v2 becomes a sibling of a1 under u1.
    expect(regenCut.kept).toBe(1);

    const a1v2 = assistantMsg("a1_v2", "版本二清单");
    await persistNextTurn(threadId, [u1, a1v2], "run-3");

    const annotatedV2 = await annotateMessagesWithBranches(
      handle.db,
      threadId,
      [u1, a1v2],
    );
    expect(readMessageBranch(annotatedV2[0])?.branchCount).toBe(1);
    expect(readMessageBranch(annotatedV2[1])).toEqual({
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["a1", "a1_v2"],
      parentMessageId: "u1",
    });

    // Clicking `<` selects a1 and restores a1 + its downstream turns [u2, a2]!
    const switched = await selectThreadBranch(
      handle.db,
      { threadId, ownerUserId: OWNER_ID, messageId: "a1" },
      revokeDshExecutionState,
    );
    expect(switched.messages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
    ]);
  });

  test("branch creation and branch selection return HTTP 409 while a run lock is active", async () => {
    const threadId = "thread-active-409";
    const u1 = userMsg("u1", "问一个问题");
    const a1 = assistantMsg("a1", "回答一");
    await seedThread(threadId, [u1, a1]);
    await syncBranchNodesFromMessages(handle.db.$client, threadId, [u1, a1]);

    // Lock the thread to simulate an active streaming run.
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads
       SET run_id = 'run-streaming', lock_expires_at = now() + interval '5 minutes'
       WHERE id = $1`,
      [threadId],
    );

    let editError: unknown;
    try {
      await truncateThread(handle.db, {
        threadId,
        ownerUserId: OWNER_ID,
        fromMessageId: "u1",
        mode: "edit",
      });
    } catch (error) {
      editError = error;
    }
    expect(editError).toBeInstanceOf(TruncateError);
    expect((editError as TruncateError).status).toBe(409);

    let selectError: unknown;
    try {
      await selectThreadBranch(
        handle.db,
        { threadId, ownerUserId: OWNER_ID, messageId: "a1" },
        revokeDshExecutionState,
      );
    } catch (error) {
      selectError = error;
    }
    expect(selectError).toBeInstanceOf(BranchError);
    expect((selectError as BranchError).status).toBe(409);
  });

  test("withdraw remains destructive without breaking branch metadata on surviving ancestors", async () => {
    const threadId = "thread-withdraw-preserves-ancestors";
    const u1 = userMsg("u1", "第一问");
    const a1 = assistantMsg("a1", "第一答 v1");
    const a1v2 = assistantMsg("a1_v2", "第一答 v2");
    const u2 = userMsg("u2", "第二问（将被撤回）");
    const a2 = assistantMsg("a2", "第二答（将被撤回）");

    await seedThread(
      threadId,
      [u1, a1],
      [{ runId: "run-1", inputIds: ["u1"] }],
    );
    await truncateThread(handle.db, {
      threadId,
      ownerUserId: OWNER_ID,
      fromMessageId: "a1",
      mode: "regenerate",
    });
    await persistNextTurn(threadId, [u1, a1v2], "run-2");
    await persistNextTurn(threadId, [u1, a1v2, u2, a2], "run-3");

    // Withdraw u2 (destructive).
    const withdrawn = await truncateThread(handle.db, {
      threadId,
      ownerUserId: OWNER_ID,
      fromMessageId: "u2",
      mode: "withdraw",
    });
    expect(withdrawn.removed).toEqual(["u2", "a2"]);

    // u2 and a2 are tombstoned, while a1 / a1_v2 remain intact.
    const dead = await tombstones(handle.db, threadId);
    expect(dead.has("u2")).toBe(true);
    expect(dead.has("a2")).toBe(true);
    expect(dead.has("a1")).toBe(false);
    expect(dead.has("a1_v2")).toBe(false);

    // Surviving ancestor a1_v2 still has branch metadata (< 2 / 2 >) pointing to [a1, a1_v2].
    const getRes = await mustHandle(
      new Request(`http://localhost/api/conversations/threads/${threadId}/messages`),
    );
    expect(getRes.status).toBe(200);
    const data = (await getRes.json()) as { messages: Message[] };
    expect(data.messages.map((m) => m.id)).toEqual(["u1", "a1_v2"]);
    expect(readMessageBranch(data.messages[1])).toEqual({
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["a1", "a1_v2"],
      parentMessageId: "u1",
    });
  });

  test("branch-preserving truncate and selectThreadBranch keep channel_search_messages and read cache synced", async () => {
    const threadId = "thread-branch-search-cache-sync";
    const u1 = userMsg("u1", "第一问关键词");
    const a1 = assistantMsg("a1", "第一版独有搜索词 ALPHA_BRANCH_ONLY");
    const a1v2 = assistantMsg("a1_v2", "第二版独有搜索词 BETA_BRANCH_ONLY");

    await handle.db.$client.unsafe(
      "INSERT INTO users (id, email, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
      [OWNER_ID, `${OWNER_ID}@test.local`, OWNER_ID],
    );
    await handle.db.$client.unsafe(
      "INSERT INTO channels (id, name, description) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
      ["ch-branch-sync-1", "分支测试频道", "direct chat"],
    );
    await handle.db.$client.unsafe(
      "INSERT INTO chisabot_channel_mappings (user_id, channel_id, thread_id) VALUES ($1, $2, $3)",
      [OWNER_ID, "ch-branch-sync-1", threadId],
    );
    await seedThread(
      threadId,
      [u1, a1],
      [{ runId: "run-1", inputIds: ["u1"] }],
    );

    // Non-destructive regenerate truncates active messages back to u1 and syncs search index
    await truncateThread(handle.db, {
      threadId,
      ownerUserId: OWNER_ID,
      fromMessageId: "a1",
      mode: "regenerate",
    });
    const afterTruncRows = await handle.db.$client.unsafe<
      { message_id: string }[]
    >(
      "SELECT message_id FROM channel_search_messages WHERE source_kind = 'direct' AND thread_id = $1 ORDER BY message_ord ASC",
      [threadId],
    );
    expect(afterTruncRows.map((r) => r.message_id)).toEqual(["u1"]);

    // Persist branch v2
    await persistNextTurn(threadId, [u1, a1v2], "run-2");
    const v2Get = await mustHandle(
      new Request(
        `http://localhost/api/conversations/threads/${threadId}/messages`,
      ),
    );
    const v2Body = (await v2Get.json()) as { messages: Message[] };
    expect(readMessageBranch(v2Body.messages[1])?.branchIndex).toBe(1);
    expect(readMessageBranch(v2Body.messages[1])?.branchCount).toBe(2);

    // Switch back to branch v1 via HTTP endpoint and verify search index + cached GET reflect v1
    const switchRes = await mustHandle(
      new Request(
        `http://localhost/api/conversations/threads/${threadId}/branches/select`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messageId: "a1" }),
        },
      ),
    );
    expect(switchRes.status).toBe(200);
    const afterSwitchRows = await handle.db.$client.unsafe<
      { message_id: string }[]
    >(
      "SELECT message_id FROM channel_search_messages WHERE source_kind = 'direct' AND thread_id = $1 ORDER BY message_ord ASC",
      [threadId],
    );
    expect(afterSwitchRows.map((r) => r.message_id)).toEqual(["u1", "a1"]);

    const v1Get = await mustHandle(
      new Request(
        `http://localhost/api/conversations/threads/${threadId}/messages`,
      ),
    );
    const v1Body = (await v1Get.json()) as { messages: Message[] };
    expect(v1Body.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
    expect(readMessageBranch(v1Body.messages[1])?.branchIndex).toBe(0);
    expect(readMessageBranch(v1Body.messages[1])?.branchCount).toBe(2);
  });

  test("syncBranchNodesFromMessages batches new rows and executes at most 1 node write for a single streaming update on a 200-message thread", async () => {
    const threadId = "thread-diff-batch-200";
    const messages: Message[] = [];
    for (let i = 0; i < 200; i += 1) {
      messages.push(
        i % 2 === 0
          ? userMsg(`m-${i}`, `User turn ${i}`)
          : assistantMsg(`m-${i}`, `Assistant turn ${i}`),
      );
    }
    await seedThread(threadId, messages);

    const origUnsafe = handle.db.$client.unsafe.bind(handle.db.$client);
    let nodeWriteQueries = 0;
    const countedSql = {
      async unsafe<T = unknown>(query: string, params?: unknown[]): Promise<T> {
        if (
          /^\s*(INSERT|UPDATE)\b/i.test(query) &&
          query.includes("chisabot_thread_branch_nodes")
        ) {
          nodeWriteQueries += 1;
        }
        return origUnsafe<T>(query, params);
      },
    };

    // Initial seed of 200 new messages should batch into 4 chunks of 50.
    await syncBranchNodesFromMessages(countedSql, threadId, messages, {
      runId: "run-init",
      eventSeqStart: 1,
      eventSeqEnd: 200,
    });
    expect(nodeWriteQueries).toBe(4);

    // Syncing a single streaming assistant update at the tail should execute at most 1 node write.
    nodeWriteQueries = 0;
    const updatedMessages = messages.slice();
    updatedMessages[199] = assistantMsg(
      "m-199",
      "Assistant turn 199 (streaming delta 1)",
    );
    await syncBranchNodesFromMessages(countedSql, threadId, updatedMessages, {
      runId: "run-stream",
      eventSeqStart: 201,
      eventSeqEnd: 205,
    });
    expect(nodeWriteQueries).toBe(1);

    // Verify historical rows kept their original run_id/event_seq_end while m-199 updated.
    const checkRows = await origUnsafe<
      {
        message_id: string;
        run_id: string | null;
        event_seq_end: string | null;
        message: Message;
      }[]
    >(
      `SELECT message_id, run_id, event_seq_end::text AS event_seq_end, message
       FROM chisabot_thread_branch_nodes
       WHERE thread_id = $1 AND message_id IN ('m-0', 'm-198', 'm-199')
       ORDER BY message_id`,
      [threadId],
    );
    const byId = new Map(checkRows.map((r) => [r.message_id, r]));
    expect(byId.get("m-0")?.event_seq_end).toBe("200");
    expect(byId.get("m-198")?.event_seq_end).toBe("200");
    expect(byId.get("m-199")?.event_seq_end).toBe("205");
    expect(byId.get("m-199")?.message.content).toBe(
      "Assistant turn 199 (streaming delta 1)",
    );

    // Re-syncing identical messages with different object key order and advancing eventSeqEnd executes 0 node writes.
    nodeWriteQueries = 0;
    const reorderedMessages = updatedMessages.map(
      (m) =>
        ({
          content: m.content,
          role: m.role,
          id: m.id,
        }) as Message,
    );
    await syncBranchNodesFromMessages(countedSql, threadId, reorderedMessages, {
      runId: "run-stream-2",
      eventSeqStart: 206,
      eventSeqEnd: 210,
    });
    expect(nodeWriteQueries).toBe(0);
  });

  test("syncBranchNodesFromMessages handles duplicate IDs, preserves active_child_id on truncated prefix, and backfills null run metadata", async () => {
    const threadId = "thread-diff-edge-cases";
    const u1 = userMsg("u1", "hello");
    const a1 = assistantMsg("a1", "world");
    const u2 = userMsg("u2", "follow-up");
    await seedThread(threadId, [u1, a1, u2]);

    // Sync with duplicate message ID in one array (last occurrence should win without ON CONFLICT error).
    await syncBranchNodesFromMessages(handle.db.$client, threadId, [
      u1,
      a1,
      { id: "u2", role: "user", content: "follow-up v1" } as Message,
      { id: "u2", role: "user", content: "follow-up v2" } as Message,
    ]);

    const afterDup = await handle.db.$client.unsafe<
      {
        message_id: string;
        active_child_id: string | null;
        run_id: string | null;
        event_seq_start: string | null;
        message: Message;
      }[]
    >(
      `SELECT message_id, active_child_id, run_id,
              event_seq_start::text AS event_seq_start, message
       FROM chisabot_thread_branch_nodes
       WHERE thread_id = $1`,
      [threadId],
    );
    const dupMap = new Map(afterDup.map((r) => [r.message_id, r]));
    expect(dupMap.get("u2")?.message.content).toBe("follow-up v2");
    expect(dupMap.get("a1")?.active_child_id).toBe("u2");
    expect(dupMap.get("u1")?.run_id).toBeNull();
    expect(dupMap.get("u1")?.event_seq_start).toBeNull();

    // Sync truncated prefix [u1, a1] with runMeta: a1 is now last (nextChildId = null),
    // so its active_child_id ("u2") must remain intact while null run_id/event_seq_start backfill.
    await syncBranchNodesFromMessages(handle.db.$client, threadId, [u1, a1], {
      runId: "run-backfill",
      eventSeqStart: 42,
      eventSeqEnd: 50,
    });

    const afterBackfill = await handle.db.$client.unsafe<
      {
        message_id: string;
        active_child_id: string | null;
        run_id: string | null;
        event_seq_start: string | null;
      }[]
    >(
      `SELECT message_id, active_child_id, run_id,
              event_seq_start::text AS event_seq_start
       FROM chisabot_thread_branch_nodes
       WHERE thread_id = $1`,
      [threadId],
    );
    const backfillMap = new Map(afterBackfill.map((r) => [r.message_id, r]));
    expect(backfillMap.get("a1")?.active_child_id).toBe("u2");
    expect(backfillMap.get("u1")?.run_id).toBe("run-backfill");
    expect(backfillMap.get("u1")?.event_seq_start).toBe("42");
    expect(backfillMap.get("a1")?.run_id).toBe("run-backfill");
    expect(backfillMap.get("a1")?.event_seq_start).toBe("42");
  });
});
