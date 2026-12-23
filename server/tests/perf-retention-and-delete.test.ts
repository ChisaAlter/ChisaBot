import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPgliteDatabase, type PgliteDatabaseHandle } from "../src/db/pglite-client";
import { sweepCoreRetention } from "../src/db/retention";
import { createLocalConversations, type LocalConversationBackend } from "../src/local-conversations";
import { pruneDshSessions } from "../src/runtime/dsh-session-retention";

describe("PERF-03 retention and thread delete cascade", () => {
  let handle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    backend = await createLocalConversations(handle.db);
    const sql = handle.db.$client;
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_tool_operations (
      id text PRIMARY KEY, owner_user_id text NOT NULL, binding_id text NOT NULL,
      session_id text NOT NULL, run_id text NOT NULL, call_id text NOT NULL,
      turn_number integer NOT NULL, step_number integer NOT NULL, tool_name text NOT NULL,
      args jsonb NOT NULL, status text NOT NULL, result jsonb, confirmation_id text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_usage_events (
      id text PRIMARY KEY, owner_user_id text NOT NULL, kind text NOT NULL DEFAULT 'chat',
      model_id text NOT NULL, effort text NOT NULL DEFAULT 'default',
      input_tokens bigint NOT NULL DEFAULT 0, output_tokens bigint NOT NULL DEFAULT 0,
      reasoning_tokens bigint NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_chat_files (
      id text PRIMARY KEY, owner_user_id text NOT NULL, agent_id text NOT NULL,
      kind text NOT NULL, name text NOT NULL, mime_type text NOT NULL,
      size_bytes integer NOT NULL, bytes bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS chisabot_chat_file_chunks (
      file_id text NOT NULL, owner_user_id text NOT NULL, chunk_index integer NOT NULL,
      content text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await sql.unsafe(
      "INSERT INTO users(id,email,name) VALUES ('owner','owner@example.com','Owner') ON CONFLICT DO NOTHING",
    );
    await sql.unsafe(
      "INSERT INTO channels(id,name,description) VALUES ('ch','Channel','desc') ON CONFLICT DO NOTHING",
    );
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS attachments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), channel_id text NOT NULL,
      uploaded_by text NOT NULL, name text NOT NULL, mime_type text NOT NULL,
      size_bytes integer NOT NULL, bytes bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), attached_at timestamptz,
      upload_group text
    )`);
  });

  afterAll(async () => {
    await handle?.close();
  });

  test("deleting a thread removes commands, dsh_runs, tool_operations, interactions and truncations", async () => {
    const sql = handle.db.$client;
    await sql.unsafe(
      "INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id) VALUES ('del-thread','owner','bot')",
    );
    await sql.unsafe(
      `INSERT INTO chisabot_conversation_commands(thread_id,command_id,run_id,owner_user_id,bot_id,payload,input)
       VALUES ('del-thread','cmd-1','run-1','owner','bot','{}'::jsonb,'{}'::jsonb)`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_dsh_runs(thread_id,run_id,owner_user_id,bot_id,session_id,binding_revision,generation,baseline,input,status)
       VALUES ('del-thread','run-1','owner','bot','sess-1',1,'gen-1',0,'{}'::jsonb,'settled')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_tool_operations(id,owner_user_id,binding_id,session_id,run_id,call_id,turn_number,step_number,tool_name,args,status)
       VALUES ('op-1','owner','bind-1','sess-1','run-1','call-1',1,1,'web_search','{}'::jsonb,'settled')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_conversation_interactions(call_id,owner_user_id,thread_id,run_id,tool_name,args,continuation,status)
       VALUES ('call-1','owner','del-thread','run-1','ask_user','{}'::jsonb,'{}'::jsonb,'answered')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_thread_truncations(thread_id,owner_user_id,from_message_id,mode,removed,previous_messages)
       VALUES ('del-thread','owner','m-1','regenerate','[]'::jsonb,'[]'::jsonb)`,
    );

    const response = await backend.handle(
      new Request("http://localhost/api/conversations/threads/del-thread", {
        method: "DELETE",
      }),
      "owner",
    );
    expect(response?.status).toBe(204);

    const count = async (table: string, column = "thread_id") => {
      const rows = await sql.unsafe<{ n: string }[]>(
        `SELECT count(*)::text AS n FROM ${table} WHERE ${column} = 'del-thread'`,
      );
      return Number(rows[0]?.n ?? 0);
    };
    expect(await count("chisabot_conversation_commands")).toBe(0);
    expect(await count("chisabot_dsh_runs")).toBe(0);
    expect(await count("chisabot_tool_operations", "run_id")).toBe(0);
    expect(await count("chisabot_conversation_interactions")).toBe(0);
    expect(await count("chisabot_thread_truncations")).toBe(0);
  });

  test("sweepCoreRetention removes expired rows and keeps active ones", async () => {
    const sql = handle.db.$client;
    await sql.unsafe(
      `INSERT INTO chisabot_usage_events(id,owner_user_id,model_id,created_at)
       VALUES ('old-usage','owner','m', now() - interval '100 days'),
              ('new-usage','owner','m', now() - interval '1 day')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_conversation_commands(thread_id,command_id,run_id,owner_user_id,bot_id,payload,input,status,updated_at)
       VALUES ('ret-thread','old-cmd','old-run','owner','bot','{}'::jsonb,'{}'::jsonb,'settled', now() - interval '40 days'),
              ('ret-thread','active-cmd','active-run','owner','bot','{}'::jsonb,'{}'::jsonb,'accepted', now() - interval '40 days')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_dsh_runs(thread_id,run_id,owner_user_id,bot_id,session_id,binding_revision,generation,baseline,input,status,updated_at)
       VALUES ('ret-thread','old-dsh','owner','bot','s1',1,'g',0,'{}'::jsonb,'settled', now() - interval '40 days'),
              ('ret-thread','active-dsh','owner','bot','s2',1,'g',0,'{}'::jsonb,'observing', now() - interval '40 days')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_tool_operations(id,owner_user_id,binding_id,session_id,run_id,call_id,turn_number,step_number,tool_name,args,status,updated_at)
       VALUES ('old-op','owner','b','s','r','c',1,1,'t','{}'::jsonb,'settled', now() - interval '40 days'),
              ('active-op','owner','b','s','r','c2',1,1,'t','{}'::jsonb,'dispatching', now() - interval '40 days')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_conversation_interactions(call_id,owner_user_id,thread_id,run_id,tool_name,args,continuation,status,created_at)
       VALUES ('old-int','owner','ret-thread','r','t','{}'::jsonb,'{}'::jsonb,'answered', now() - interval '40 days'),
              ('pending-int','owner','ret-thread','r','t','{}'::jsonb,'{}'::jsonb,'pending', now() - interval '40 days')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_chat_files(id,owner_user_id,agent_id,kind,name,mime_type,size_bytes,bytes,created_at)
       VALUES ('old-file','owner','bot','upload','a.txt','text/plain',1,'x'::bytea, now() - interval '100 days'),
              ('new-file','owner','bot','upload','b.txt','text/plain',1,'x'::bytea, now() - interval '1 day')`,
    );
    await sql.unsafe(
      `INSERT INTO chisabot_chat_file_chunks(file_id,owner_user_id,chunk_index,content)
       VALUES ('old-file','owner',0,'old')`,
    );
    await sql.unsafe(
      `INSERT INTO attachments(channel_id,uploaded_by,name,mime_type,size_bytes,bytes,attached_at)
       VALUES ('ch','owner','old.png','image/png',1,'x'::bytea, now() - interval '100 days'),
              ('ch','owner','new.png','image/png',1,'x'::bytea, now() - interval '1 day')`,
    );

    const result = await sweepCoreRetention(handle.db, {
      usageEventRetentionDays: 90,
      conversationArtifactRetentionDays: 30,
      chatFileRetentionDays: 90,
    });
    expect(result.usageEvents).toBe(1);
    expect(result.commands).toBe(1);
    expect(result.dshRuns).toBe(1);
    expect(result.toolOperations).toBe(1);
    expect(result.interactions).toBe(1);
    expect(result.chatFiles).toBe(1);
    expect(result.attachments).toBe(1);

    const exists = async (table: string, id: string, column = "id") => {
      const rows = await sql.unsafe<{ n: string }[]>(
        `SELECT count(*)::text AS n FROM ${table} WHERE ${column} = $1`,
        [id],
      );
      return Number(rows[0]?.n ?? 0);
    };
    expect(await exists("chisabot_usage_events", "old-usage")).toBe(0);
    expect(await exists("chisabot_usage_events", "new-usage")).toBe(1);
    expect(await exists("chisabot_conversation_commands", "old-cmd", "command_id")).toBe(0);
    expect(await exists("chisabot_conversation_commands", "active-cmd", "command_id")).toBe(1);
    expect(await exists("chisabot_dsh_runs", "old-dsh", "run_id")).toBe(0);
    expect(await exists("chisabot_dsh_runs", "active-dsh", "run_id")).toBe(1);
    expect(await exists("chisabot_tool_operations", "old-op")).toBe(0);
    expect(await exists("chisabot_tool_operations", "active-op")).toBe(1);
    expect(await exists("chisabot_conversation_interactions", "old-int", "call_id")).toBe(0);
    expect(await exists("chisabot_conversation_interactions", "pending-int", "call_id")).toBe(1);
    expect(await exists("chisabot_chat_files", "old-file")).toBe(0);
    expect(await exists("chisabot_chat_files", "new-file")).toBe(1);
    expect(await exists("chisabot_chat_file_chunks", "old-file", "file_id")).toBe(0);
  });

  test("pruneDshSessions removes only old session directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "chisabot-dsh-retention-"));
    try {
      const oldDir = join(root, "owner1", "sessions", "old-session");
      const newDir = join(root, "owner1", "sessions", "new-session");
      await mkdir(oldDir, { recursive: true });
      await mkdir(newDir, { recursive: true });
      await writeFile(join(oldDir, "events.jsonl"), "{}");
      await writeFile(join(newDir, "events.jsonl"), "{}");
      const oldTime = new Date(Date.now() - 40 * 86_400_000);
      await utimes(oldDir, oldTime, oldTime);
      const result = await pruneDshSessions(root, 30);
      expect(result.removed).toBe(1);
      await expect(stat(oldDir)).rejects.toThrow();
      expect((await stat(newDir)).isDirectory()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
