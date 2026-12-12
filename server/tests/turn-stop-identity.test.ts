import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createPgliteDatabase, type PgliteDatabaseHandle } from "../src/db/pglite-client";
import { createLocalConversations, type LocalConversationBackend } from "../src/local-conversations";

describe("Stop owns one lease, not the thread", () => {
  let handle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;
  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    backend = await createLocalConversations(handle.db);
  });
  afterAll(async () => { await handle?.close(); });

  async function start(thread: string, run: string) {
    const sql = handle.db.$client;
    await sql.unsafe(
      "INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id,run_id,lock_expires_at) VALUES ($1,'owner','bot',$2,now()+interval '120 seconds')",
      [thread, run],
    );
    await sql.unsafe(
      "INSERT INTO chisabot_local_runs(thread_id,run_id,status) VALUES ($1,$2,'running')",
      [thread, run],
    );
  }

  function stop(thread: string, body?: string) {
    return backend.handle(new Request(`http://localhost/api/conversations/threads/${thread}/unlock`,
      { method: "POST", body }), "owner");
  }

  test("interleaving recovery with a fresh claimant leaves one terminal for A and B running", async () => {
    await start("race", "A");
    const sql = handle.db.$client;
    await sql.unsafe(
      "INSERT INTO chisabot_local_events(thread_id,run_id,event) VALUES('race','A',$1::text::jsonb)",
      [JSON.stringify({ type: "RUN_STARTED", runId: "A", threadId: "race" })],
    );
    const claim = () => sql.unsafe(
      `WITH claimed AS (UPDATE chisabot_local_threads SET run_id='B',
         lock_expires_at=now()+interval '120 seconds' WHERE id='race' AND run_id IS NULL RETURNING id)
       INSERT INTO chisabot_local_runs(thread_id,run_id,status) SELECT id,'B','running' FROM claimed RETURNING run_id`,
    );
    const [released, claimed] = await Promise.all([backend.client.releaseOrphanedLock("race", "A"), claim()]);
    expect(released).toBe(true);
    if (!claimed.length) expect(await claim()).toHaveLength(1);
    expect(await backend.client.releaseOrphanedLock("race", "A")).toBe(false);
    const late = await stop("race", JSON.stringify({ runId: "A" }));
    expect(await late?.json()).toMatchObject({ stopped: false, released: false });
    expect(await sql.unsafe(
      "SELECT r.run_id,r.status,t.run_id AS owner FROM chisabot_local_runs r JOIN chisabot_local_threads t ON t.id=r.thread_id WHERE t.id='race' ORDER BY r.run_id",
    )).toEqual([
      { run_id: "A", status: "interrupted", owner: "B" },
      { run_id: "B", status: "running", owner: "B" },
    ]);
    expect(await sql.unsafe(
      "SELECT run_id FROM chisabot_local_events WHERE thread_id='race' AND event->>'type' IN ('RUN_ERROR','RUN_FINISHED')",
    )).toEqual([{ run_id: "A" }]);
    expect(await backend.inbox.isPaused("race")).toBe(false);
  });

  test("only a verified admission can resolve a command stop, including a joined command", async () => {
    await start("joined", "leader");
    for (const body of ['{"runId":null}', '{"runId":""}', '{"commandId":" "}', '{', '{"other":true}']) {
      expect((await stop("joined", body))?.status).toBe(400);
    }
    const body = JSON.stringify({ commandId: "message" });
    expect((await stop("joined", body))?.status).toBe(409);
    await handle.db.$client.unsafe(
      `INSERT INTO chisabot_conversation_commands(thread_id,command_id,run_id,execution_run_id,owner_user_id,bot_id,payload,input)
       VALUES('joined','message','follower','leader','owner','bot','{}','{}')`,
    );
    expect(await (await stop("joined", body))?.json()).toMatchObject({ stopped: true });
    expect(await (await stop("joined", body))?.json()).toMatchObject({ stopped: false });
    await start("legacy", "old-client");
    expect(await (await stop("legacy"))?.json()).toMatchObject({ stopped: true });
  });
});
