import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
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
  selectThreadBranch,
  syncBranchNodesFromMessages,
} from "../src/thread-branches";
import { revokeDshExecutionState } from "../src/thread-truncate";

const OWNER_ID = "user-regenerate-steered";
const AGENT_ID = "bot-regenerate-steered";

function userMsg(id: string, content: string): Message {
  return { id, role: "user", content } as Message;
}
function assistantMsg(id: string, content: string): Message {
  return { id, role: "assistant", content } as Message;
}

describe("regenerate keeps steered messages with the retried turn", () => {
  let handle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    await ensureAllRuntimeTables(handle.db.$client);
    backend = await createLocalConversations(handle.db);
  });

  afterAll(async () => {
    await handle?.close();
  });

  async function postTruncate(threadId: string, body: unknown) {
    const res = await backend.handle(
      new Request(
        `http://localhost/api/conversations/threads/${threadId}/truncate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      ),
      OWNER_ID,
    );
    if (!res) throw new Error("Expected truncate response");
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  test("regenerate from an earlier assistant reply preserves steered messages and resets them for the retry", async () => {
    const threadId = "thread-regenerate-steered";
    const messages = [
      userMsg("u1", "第一问"),
      assistantMsg("a1", "第一答"),
      userMsg("u2", "插话一"),
      assistantMsg("a2", "第二答"),
      userMsg("u3", "插话二"),
      assistantMsg("a3", "第三答"),
      userMsg("u4", "下一轮问题"),
      assistantMsg("a4", "下一轮回答"),
      userMsg("u5", "下一轮插话"),
    ];
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ($1, $2, $3, $4::text::jsonb)`,
      [threadId, OWNER_ID, AGENT_ID, JSON.stringify(messages)],
    );
    await syncBranchNodesFromMessages(handle.db.$client, threadId, messages, {
      runId: "run-1",
    });
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_thread_inbox
        (thread_id, owner_user_id, id, kind, delivery_mode, message, status, hold_reason, run_id, read_at)
       VALUES
        ($1, $2, 'u2', 'message', 'steer', $3::text::jsonb, 'paused', 'user_stop', 'run-2', now()),
        ($1, $2, 'u3', 'message', 'steer', $4::text::jsonb, 'answered', NULL, 'run-3', now()),
        ($1, $2, 'u5', 'message', 'steer', $5::text::jsonb, 'paused', 'user_stop', 'run-5', NULL)`,
      [
        threadId,
        OWNER_ID,
        JSON.stringify(messages[2]),
        JSON.stringify(messages[4]),
        JSON.stringify(messages[8]),
      ],
    );

    const res = await postTruncate(threadId, {
      fromMessageId: "a1",
      mode: "regenerate",
    });
    expect(res.status).toBe(200);
    expect(res.body.preserved).toEqual(["u2", "u3"]);
    expect(res.body.removed).toEqual(["a1", "a2", "a3", "u4", "a4", "u5"]);

    const [thread] = await handle.db.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id=$1",
      [threadId],
    );
    expect(thread?.messages.map((message) => message.id)).toEqual([
      "u1",
      "u2",
      "u3",
    ]);

    const inbox = await handle.db.$client.unsafe<
      {
        id: string;
        status: string;
        delivery_mode: string;
        hold_reason: string | null;
        run_id: string | null;
        read_at: Date | string | null;
      }[]
    >(
      `SELECT id, status, delivery_mode, hold_reason, run_id, read_at
       FROM chisabot_thread_inbox WHERE thread_id=$1 ORDER BY id`,
      [threadId],
    );
    expect(
      inbox.map((row) => ({
        id: row.id,
        status: row.status,
        mode: row.delivery_mode,
        hold: row.hold_reason,
        run: row.run_id,
        read: row.read_at,
      })),
    ).toEqual([
      {
        id: "u2",
        status: "queued",
        mode: "steer",
        hold: null,
        run: null,
        read: null,
      },
      {
        id: "u3",
        status: "queued",
        mode: "steer",
        hold: null,
        run: null,
        read: null,
      },
      {
        id: "u5",
        status: "withdrawn",
        mode: "steer",
        hold: "user_stop",
        run: "run-5",
        read: null,
      },
    ]);

    const nodes = await handle.db.$client.unsafe<
      {
        message_id: string;
        parent_message_id: string | null;
        active_child_id: string | null;
      }[]
    >(
      `SELECT message_id, parent_message_id, active_child_id
       FROM chisabot_thread_branch_nodes WHERE thread_id=$1`,
      [threadId],
    );
    const byId = new Map(nodes.map((node) => [node.message_id, node]));
    expect(byId.get("u2")?.parent_message_id).toBe("u1");
    expect(byId.get("u3")?.parent_message_id).toBe("u2");
    expect(byId.get("u1")?.active_child_id).toBe("u2");
    expect(byId.get("u2")?.active_child_id).toBe("u3");
    expect(byId.get("a1")?.active_child_id).toBeNull();
    expect(byId.get("a2")?.active_child_id).toBeNull();

    // The retried turn's new reply attaches under the last preserved steered message.
    const retried = [...messages.slice(0, 1), messages[2], messages[4], assistantMsg("a1_new", "重答")];
    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages=$2::text::jsonb WHERE id=$1",
      [threadId, JSON.stringify(retried)],
    );
    await syncBranchNodesFromMessages(handle.db.$client, threadId, retried, {
      runId: "run-new",
    });
    const [afterRetry] = await handle.db.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id=$1",
      [threadId],
    );
    expect(afterRetry?.messages.map((message) => message.id)).toEqual([
      "u1",
      "u2",
      "u3",
      "a1_new",
    ]);
    const annotated = await annotateMessagesWithBranches(
      handle.db,
      threadId,
      retried,
    );
    // The preserved user message is not shown as a sibling branch of the old assistant reply.
    expect(readMessageBranch(annotated[1])).toEqual({
      branchIndex: 0,
      branchCount: 1,
      siblingIds: ["u2"],
      parentMessageId: "u1",
    });
    expect(readMessageBranch(annotated[3])).toEqual({
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["a3", "a1_new"],
      parentMessageId: "u3",
    });

    // The old branch is still reachable and ends at the replaced reply.
    const switched = await selectThreadBranch(
      handle.db,
      { threadId, ownerUserId: OWNER_ID, messageId: "a1" },
      revokeDshExecutionState,
    );
    expect(switched.messages.map((message) => message.id)).toEqual(["u1", "a1"]);
  });
});
