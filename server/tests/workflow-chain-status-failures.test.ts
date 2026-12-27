import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  WORKFLOW_FORMAT,
  type WorkflowDefinition,
} from "../../shared/workflows";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import { createWorkflowEngine } from "../src/workflows/engine";
import { createWorkflowStore } from "../src/workflows/store";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

async function waitForStatus(
  store: ReturnType<typeof createWorkflowStore>,
  runId: string,
  predicate: (status: string) => boolean,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await store.getRun(runId);
    if (run && predicate(run.status)) return run;
    await new Promise((r) => setTimeout(r, 15));
  }
  return store.getRun(runId);
}

describe("workflow chain status never fakes completion for skipped or silent steps", () => {
  let handle: PgliteDatabaseHandle | null = null;
  let store!: ReturnType<typeof createWorkflowStore>;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.insert(users).values([
      { id: "u-wf-chain", email: "wf-chain@example.com", name: "Chain" },
    ]);
    store = createWorkflowStore(handle.db);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  test("a step that ends without a report fails the run and leaves later steps visible as skipped", async () => {
    const executed: string[] = [];
    const engine = createWorkflowEngine({
      store,
      heartbeatMs: 5_000,
      runLeaseMs: 15_000,
      botInfo: async (_u, id) => ({ id, name: `Bot ${id}` }),
      librarySkills: async () => [],
      createConversation: async () => ({
        channelId: "ch-chain",
        threadId: `th-${crypto.randomUUID()}`,
      }),
      deleteConversation: async () => {},
      runTurn: async ({ instruction }) => {
        executed.push(instruction);
        return { replyText: "   " };
      },
    });
    const def: WorkflowDefinition = {
      format: WORKFLOW_FORMAT,
      slug: "empty-report-chain",
      name: "空报告链路",
      description: "第一步无报告",
      icon: "⚙️",
      bots: [{ key: "worker", name: "执行者", botId: "bot-1" }],
      inputs: [],
      steps: [
        { id: "first", name: "第一步", bot: "worker", prompt: "做第一步但不要报告" },
        { id: "second", name: "第二步", bot: "worker", prompt: "最终动作" },
        { id: "third", name: "第三步", bot: "worker", prompt: "收尾发布" },
      ],
      constraints: { maxTokens: 20_000, output: { format: "markdown" } },
    };
    const wf = await store.create("u-wf-chain", def, "editor");
    const run = await engine.start({
      ownerUserId: "u-wf-chain",
      workflowId: wf.id,
      definition: def,
      inputs: {},
      bindings: { worker: "bot-1" },
      source: "routine",
    });
    const finished = await waitForStatus(
      store,
      run.id,
      (s) => s === "succeeded" || s === "failed" || s === "cancelled",
    );
    expect(finished?.status).toBe("failed");
    expect(executed).toHaveLength(1);
    expect(finished?.state.steps.map((s) => s.id)).toEqual(["first", "second", "third"]);
    expect(finished?.state.steps[0]?.status).toBe("failed");
    expect(finished?.state.steps[1]?.status).toBe("skipped");
    expect(finished?.state.steps[2]?.status).toBe("skipped");
  });
});
