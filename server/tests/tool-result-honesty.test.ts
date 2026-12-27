import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  droppedToolArgumentFields,
  withDroppedArgumentNote,
  withHonestArguments,
} from "../src/plugins/tool-result-normalize";
import { REFUSAL_MARKER } from "../src/plugins/tools";
import { responsibilityTools } from "../src/responsibilities/tools";
import {
  callTriggerTool,
  useTriggerTools,
} from "../src/responsibilities/trigger-tools";
import { webTools } from "../src/web/tools";
import {
  createDelegationTools,
  createWorkerTools,
} from "../src/workers/tools";
import type { WorkerPlanStep, WorkerView } from "../src/workers/types";

describe("silent no-op: unknown tool arguments are named, never silently dropped", () => {
  test("non-strict zod objects report the fields they would strip; strict schemas already refuse", () => {
    const loose = z.object({ query: z.string() });
    const strict = z.strictObject({ query: z.string() });
    expect(
      droppedToolArgumentFields(loose, { query: "x", endsAt: "2026-01-01" }),
    ).toEqual(["endsAt"]);
    expect(droppedToolArgumentFields(loose, { query: "x" })).toEqual([]);
    expect(
      droppedToolArgumentFields(strict, { query: "x", endsAt: "2026-01-01" }),
    ).toEqual([]);
    expect(droppedToolArgumentFields(loose, null)).toEqual([]);
    expect(droppedToolArgumentFields(loose, ["x"])).toEqual([]);
  });

  test("the note is attached to plain text, JSON objects, and structured results", () => {
    expect(withDroppedArgumentNote("已保存。", ["endsAt"])).toContain(
      "endsAt",
    );
    const merged = JSON.parse(
      withDroppedArgumentNote('{"ok":true,"id":"a"}', ["paused"]),
    ) as Record<string, unknown>;
    expect(merged.ok).toBe(true);
    expect(merged.ignoredArguments).toEqual(["paused"]);
    expect(String(merged.ignoredArgumentsNote)).toContain("paused");
    expect(
      withDroppedArgumentNote({ ok: true }, ["a"]) as Record<string, unknown>,
    ).toMatchObject({ ok: true, ignoredArguments: ["a"] });
    expect(withDroppedArgumentNote("已保存。", [])).toBe("已保存。");
  });

  test("withHonestArguments wraps a tool and reports extra fields the schema stripped", async () => {
    const tool = withHonestArguments({
      parameters: z.object({ query: z.string() }),
      execute: async (_args: unknown) => "没有找到相关笔记。",
    });
    const result = await tool.execute({ query: "x", limit: 5 });
    expect(result).toContain("没有找到相关笔记。");
    expect(result).toContain("limit");
  });

  test("web_search names an unsupported field instead of pretending it applied it", async () => {
    const tool = webTools({
      fetch: async () => {
        throw new Error("unused");
      },
      search: async () => [],
      outcome: async () => ({ hits: [], sourceDown: false }),
    }).find((candidate) => candidate.name === "web_search");
    const result = String(
      await tool?.execute({ query: "天气", count: 3, since: "2026-01-01" }),
    );
    expect(result).toContain("since");
    expect(result).toContain("没有搜到相关结果");
  });
});

function workerView(status: WorkerView["status"], step: string | null = null) {
  return {
    id: "w1",
    title: "调研",
    parentThreadId: "t1",
    agentId: "b1",
    status,
    step,
    plan: [],
    summary: null,
    error: null,
    resultMessageId: null,
    originKind: "delegated",
    demotedFromRunId: null,
    demotedFromMessageId: null,
    originMessageId: null,
    originMessageExcerpt: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
  } as unknown as WorkerView;
}

describe("worker tools report real outcomes and real waiting reasons", () => {
  const makeTools = (overrides: {
    startStatus?: WorkerView["status"];
    cancelOutcome?: {
      cancelled: boolean;
      status: WorkerView["status"];
      irreversible: boolean;
    };
    workers?: WorkerView[];
    steer?: () => Promise<void>;
  }) => {
    const steerCalls: unknown[] = [];
    const tools = createDelegationTools(
      {
        start: async () => workerView(overrides.startStatus ?? "running"),
        steer: async (...args: unknown[]) => {
          steerCalls.push(args);
          await overrides.steer?.();
        },
        cancel: async () =>
          overrides.cancelOutcome ?? {
            cancelled: true,
            status: "cancelled" as const,
            irreversible: false,
          },
        list: async () => overrides.workers ?? [],
      } as never,
      { ownerUserId: "u1", agentId: "b1", threadId: "t1" },
    );
    return { tools, steerCalls };
  };

  test("delegate_task reveals why a queued worker is waiting", async () => {
    const { tools } = makeTools({ startStatus: "queued" });
    const result = JSON.parse(
      String(
        await tools
          .find((tool) => tool.name === "delegate_task")
          ?.execute({ title: "调研", task: "做点事" }),
      ),
    ) as Record<string, unknown>;
    expect(result.status).toBe("queued");
    expect(String(result.waitReason)).toContain("排队");
    expect(String(result.note)).toContain("排队");
  });

  test("worker_cancel never claims '已停止' when nothing was cancelled", async () => {
    const { tools } = makeTools({
      cancelOutcome: { cancelled: false, status: "done", irreversible: true },
    });
    const result = String(
      await tools
        .find((tool) => tool.name === "worker_cancel")
        ?.execute({ workerId: "w1" }),
    );
    expect(result).not.toContain("已停止");
    const parsed = JSON.parse(result) as Record<string, unknown>;
    expect(parsed.cancelled).toBe(false);
    expect(parsed.status).toBe("done");
  });

  test("worker_status states the waiting reason for queued and waiting workers", async () => {
    const { tools } = makeTools({
      workers: [
        workerView("queued"),
        workerView("waiting", "操作结果尚待核对"),
        workerView("running", "调用工具"),
      ],
    });
    const rows = JSON.parse(
      String(
        await tools
          .find((tool) => tool.name === "worker_status")
          ?.execute({}),
      ),
    ) as Array<Record<string, unknown>>;
    expect(String(rows[0]?.waitReason)).toContain("排队");
    expect(rows[1]?.waitReason).toBe("操作结果尚待核对");
    expect(rows[2]?.waitReason).toBeUndefined();
  });

  test("worker_message names a field it dropped", async () => {
    const { tools, steerCalls } = makeTools({});
    const result = String(
      await tools
        .find((tool) => tool.name === "worker_message")
        ?.execute({ workerId: "w1", text: "改成中文", priority: "high" }),
    );
    expect(steerCalls.length).toBe(1);
    expect(result).toContain("priority");
  });

  test("worker_plan refuses an invalid step instead of coercing it to pending", async () => {
    const updates: WorkerPlanStep[][] = [];
    const [plan] = createWorkerTools(
      {
        updatePlan: async (_id, steps) => {
          updates.push(steps);
        },
      },
      "w1",
    );
    const context = { toolCallId: "c1", signal: new AbortController().signal };
    const bad = await plan?.execute(
      {
        steps: [{ text: "第一步", status: "in_progress" }],
      },
      context,
    );
    expect(String(bad).startsWith(REFUSAL_MARKER)).toBe(true);
    expect(updates.length).toBe(0);

    const ok = await plan?.execute(
      {
        steps: [{ text: "第一步", status: "current" }],
      },
      context,
    );
    expect(String(ok)).toContain("1 步");
    expect(updates.length).toBe(1);
  });
});

describe("responsibility tools refuse unknown fields loudly", () => {
  test("create_responsibility with an unknown field returns a refusal", async () => {
    const [create] = responsibilityTools({
      store: {} as never,
      engine: {} as never,
      ownerUserId: "u1",
      agentId: "b1",
      channelId: "c1",
    });
    const result = String(
      await create?.execute({
        title: "周报",
        instruction: "写周报",
        successCriteria: "ok",
        unknownField: true,
      }),
    );
    expect(result.startsWith("Refused.")).toBe(true);
  });
});

describe("trigger tools report ignored arguments and invalid kinds", () => {
  test("create_trigger names arguments that do not apply to its kind", async () => {
    const created: unknown[] = [];
    useTriggerTools({
      triggers: {
        create: async (
          _owner: string,
          responsibilityId: string,
          input: unknown,
        ) => {
          created.push({ responsibilityId, input });
          return { trigger: { id: "tr-1", kind: "github" } } as never;
        },
        listForAgent: async () => [],
        setEnabled: async () => {},
        remove: async () => {},
      } as never,
      responsibilities: {
        get: async () => ({ id: "r1", agentId: "b1", title: "盯仓库" }),
      } as never,
      publicUrl: "https://example.test",
    });
    const text = await callTriggerTool("u1", "b1", "create_trigger", {
      responsibilityId: "r1",
      kind: "github",
      repository: "a/b",
      phrases: ["deploy"],
    });
    expect(created.length).toBe(1);
    expect(text).toContain("phrases");
    expect(text.toLowerCase()).toContain("ignored");
  });

  test("create_trigger refuses an unknown kind", async () => {
    await expect(
      callTriggerTool("u1", "b1", "create_trigger", {
        responsibilityId: "r1",
        kind: "telegram",
      }),
    ).rejects.toThrow(/kind must be one of/);
  });
});
