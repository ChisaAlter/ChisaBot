import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { type BaseEvent, EventType } from "@ag-ui/client";
import type { DshEvent } from "../../runtime/dsh/src/client.mjs";
import {
  aggregateSessionSpend,
  readingFromRunFinished,
} from "../src/context-usage";
import {
  COMPACTION_EVENT_NAME,
  DshEventProjection,
} from "../src/conversations/dsh-events";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { createPgWorkerRepository } from "../src/workers/repository";
import { toWorkerView, type WorkerRow } from "../src/workers/types";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

describe("compaction projection, session spend aggregation, and worker usage", () => {
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  test("DshEventProjection emits CUSTOM + ACTIVITY_SNAPSHOT for compaction surfaceOp and deduplicates across baseline", () => {
    const emitted: BaseEvent[] = [];
    const projection = new DshEventProjection("sess-1", (ev) =>
      emitted.push(ev),
    );
    projection.baseline([], 0);

    const compactionEvent = {
      seq: 1,
      type: "compaction/applied",
      surfaceOp: { op: "replace", beforeTokens: 48_000, afterTokens: 12_000 },
      data: {
        removedMessages: 14,
        at: "2026-12-13T10:00:00.000Z",
      },
    } as unknown as DshEvent;

    projection.durable(compactionEvent);

    const custom = emitted.find(
      (e) =>
        e.type === EventType.CUSTOM &&
        (e as BaseEvent & { name?: string }).name === COMPACTION_EVENT_NAME,
    ) as (BaseEvent & { value?: Record<string, unknown> }) | undefined;
    expect(custom).toBeDefined();
    expect(custom?.value?.id).toBe("sess-1:compaction:1");
    expect(custom?.value?.beforeTokens).toBe(48_000);
    expect(custom?.value?.afterTokens).toBe(12_000);
    expect(custom?.value?.savedTokens).toBe(36_000);
    expect(custom?.value?.removedMessages).toBe(14);
    expect(custom?.value?.at).toBe("2026-12-13T10:00:00.000Z");

    const activity = emitted.find(
      (e) => e.type === EventType.ACTIVITY_SNAPSHOT,
    ) as
      | (BaseEvent & {
          messageId?: string;
          activityType?: string;
          content?: Record<string, unknown>;
        })
      | undefined;
    expect(activity).toBeDefined();
    expect(activity?.messageId).toBe("sess-1:compaction:1");
    expect(activity?.activityType).toBe(COMPACTION_EVENT_NAME);
    expect(activity?.content?.savedTokens).toBe(36_000);

    // Reconnecting with baseline records preserves the compaction activity in messages without duplicating
    const reconnectedEmitted: BaseEvent[] = [];
    const reconnected = new DshEventProjection("sess-1", (ev) =>
      reconnectedEmitted.push(ev),
    );
    reconnected.baseline([{ event: compactionEvent }], 1);
    expect(reconnectedEmitted).toHaveLength(0);
    // Feeding seq 1 again is ignored by seq guard
    reconnected.durable(compactionEvent);
    expect(reconnectedEmitted).toHaveLength(0);
  });

  test("aggregateSessionSpend sums cumulative tokens, priced USD cost, unpriced fallback, and recent 5 turns", () => {
    const rows = [
      {
        created_at: new Date("2026-12-13T10:06:00.000Z"),
        event: {
          type: "RUN_FINISHED",
          usage: [
            {
              model: "openai/gpt-4o",
              inputTokens: 1_000_000,
              outputTokens: 100_000,
            },
          ],
          metadata: {
            contextUsage: {
              model: "openai/gpt-4o",
              inputTokens: 12_000,
              outputTokens: 500,
            },
          },
        },
      },
      {
        created_at: new Date("2026-12-13T10:05:00.000Z"),
        event: {
          type: "RUN_FINISHED",
          usage: [
            {
              model: "custom/unpriced-model-v9",
              inputTokens: 5_000,
              outputTokens: 1_000,
            },
          ],
        },
      },
      ...Array.from({ length: 5 }, (_, idx) => ({
        created_at: new Date(`2026-12-13T10:0${4 - idx}:00.000Z`),
        event: {
          type: "RUN_FINISHED",
          metadata: {
            contextUsage: {
              model: "gpt-4o-mini",
              inputTokens: 100_000,
              outputTokens: 20_000,
            },
          },
        },
      })),
    ];

    const firstRow = rows[0];
    const secondRow = rows[1];
    if (!firstRow || !secondRow) throw new Error("expected fixture rows");
    const latest = readingFromRunFinished(firstRow);
    expect(latest?.tokens).toBe(12_500);
    expect(latest?.source).toBe("measured");

    const spend = aggregateSessionSpend(rows);
    expect(spend).toBeDefined();
    expect(spend?.turns).toBe(7);
    expect(spend?.inputTokens).toBe(1_505_000);
    expect(spend?.outputTokens).toBe(201_000);
    expect(spend?.totalTokens).toBe(1_706_000);
    expect(spend?.hasUnpricedTurns).toBe(true);
    // gpt-4o: 2.5 + 1.0 = 3.5; 5x gpt-4o-mini: 5 * (0.015 + 0.012) = 0.135 => 3.635
    expect(spend?.costUsd).toBeCloseTo(3.635, 6);
    expect(spend?.recentTurns).toHaveLength(5);
    expect(spend?.recentTurns[0]?.costUsd).toBeCloseTo(3.5, 6);
    expect(spend?.recentTurns[1]?.costUsd).toBeNull();

    // All unpriced returns costUsd: null
    const unpricedOnly = aggregateSessionSpend([secondRow]);
    expect(unpricedOnly?.costUsd).toBeNull();
    expect(unpricedOnly?.hasUnpricedTurns).toBe(true);
    expect(unpricedOnly?.totalTokens).toBe(6_000);
  });

  test("worker repository aggregates per-thread RUN_FINISHED usage and attaches it to WorkerView", async () => {
    if (!handle) throw new Error("expected PGlite handle");
    const db = handle.db;
    const repo = createPgWorkerRepository(db);
    await repo.ensureTables();

    await db.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id) VALUES
       ('worker-thread-priced', 'u-1', 'a-1'),
       ('worker-thread-unpriced', 'u-1', 'a-1')`,
    );

    await db.$client.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event) VALUES
       ($1, 'run-1', 1, $2::jsonb),
       ($1, 'run-2', 2, $3::jsonb),
       ($4, 'run-3', 3, $5::jsonb)`,
      [
        "worker-thread-priced",
        JSON.stringify({
          type: "RUN_FINISHED",
          usage: [
            { model: "gpt-4o-mini", inputTokens: 200_000, outputTokens: 50_000 },
          ],
        }),
        JSON.stringify({
          type: "RUN_FINISHED",
          usage: [
            { model: "gpt-4o-mini", inputTokens: 100_000, outputTokens: 50_000 },
          ],
        }),
        "worker-thread-unpriced",
        JSON.stringify({
          type: "RUN_FINISHED",
          usage: [
            {
              model: "unknown/local-llm",
              inputTokens: 10_000,
              outputTokens: 2_000,
            },
          ],
        }),
      ],
    );

    if (!repo.readUsageByThreadIds) {
      throw new Error("expected readUsageByThreadIds");
    }
    const origUnsafe = db.$client.unsafe.bind(db.$client);
    const seenParams: unknown[][] = [];
    db.$client.unsafe = ((sqlText: string, params?: unknown[]) => {
      if (params) {
        // Bun SQL driver rejects raw JS arrays for ANY($1::text[]); must pass PG array literal string.
        expect(params.some(Array.isArray)).toBe(false);
        seenParams.push(params);
      }
      return origUnsafe(sqlText, params);
    }) as typeof db.$client.unsafe;

    const usageMap = await repo.readUsageByThreadIds([
      "worker-thread-priced",
      "worker-thread-unpriced",
      "worker-thread-empty",
    ]);
    db.$client.unsafe = origUnsafe;
    expect(seenParams.length).toBe(1);
    expect(typeof seenParams[0]?.[0]).toBe("string");
    expect(String(seenParams[0]?.[0])).toStartWith("{");
    expect(String(seenParams[0]?.[0])).toEndWith("}");
    const priced = usageMap.get("worker-thread-priced");
    expect(priced?.inputTokens).toBe(300_000);
    expect(priced?.outputTokens).toBe(100_000);
    expect(priced?.totalTokens).toBe(400_000);
    // gpt-4o-mini: 0.3 * 0.15 + 0.1 * 0.6 = 0.045 + 0.06 = 0.105
    expect(priced?.costUsd).toBeCloseTo(0.105, 6);

    const unpriced = usageMap.get("worker-thread-unpriced");
    expect(unpriced?.totalTokens).toBe(12_000);
    expect(unpriced?.costUsd).toBeNull();
    expect(unpriced?.hasUnpricedTurns).toBe(true);
    expect(usageMap.has("worker-thread-empty")).toBe(false);

    const row: WorkerRow = {
      id: "w-1",
      owner_user_id: "u-1",
      parent_thread_id: "t-parent",
      agent_id: "a-1",
      thread_id: "worker-thread-priced",
      title: "索引构建",
      task: "任务说明",
      status: "done",
      plan: [],
      step: null,
      result: "已完成",
      error: null,
      result_message_id: null,
      created_at: new Date("2026-12-13T10:00:00.000Z"),
      started_at: new Date("2026-12-13T10:00:01.000Z"),
      finished_at: new Date("2026-12-13T10:00:10.000Z"),
    };
    const view = toWorkerView(row, undefined, undefined, priced);
    expect(view.usage?.totalTokens).toBe(400_000);
    expect(view.usage?.costUsd).toBeCloseTo(0.105, 6);
  });
});
