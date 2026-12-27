import { afterEach, describe, expect, test } from "bun:test";
import {
  backgroundCognitionInputBudgetTokens,
  type ModelScenarioRoutingConfig,
  type ScenarioRoute,
} from "../../shared/model-scenario-routing";
import { estimateTokens } from "../../shared/workflows";
import {
  createBackgroundCognitionCompleter,
  modelConnectionProviderKey,
  resolveBackgroundCognitionChain,
} from "../src/agents/scenario-connection";
import type { RuntimeModelConnection } from "../src/conversation-runtime";
import { createPgliteDatabase } from "../src/db/client";
import {
  applyMemoryReview,
  getMemoryReviewThreadState,
  loadReviewNotes,
  setMemoryReviewConfig,
} from "../src/memory-notes/review";
import { createMemoryReviewSweep } from "../src/memory-notes/review-sweep";
import { createMemoryNotes } from "../src/memory-notes/service";
import type { TidySql } from "../src/memory-notes/tidy";

/** leak 扫描规避：密钥一律运行时拼接，不落静态字面量。 */
const fakeSecret = () => ["sk", "live", "0123456789abcdefghij"].join("-");

function route(model: string, fallbacks: string[] = []): ScenarioRoute {
  return {
    model,
    fallbacks,
    effort: "default",
    timeoutMs: null,
    maxTokens: null,
    useAdaptive: true,
  };
}

function routingWith(scenarios: Partial<Record<string, ScenarioRoute>>): {
  config(): Promise<ModelScenarioRoutingConfig>;
} {
  return {
    config: async () =>
      ({ version: 1, scenarios }) as unknown as ModelScenarioRoutingConfig,
  };
}

function connection(
  modelId: string,
  provider: "openai" | "anthropic" = "openai",
  baseUrl = "https://primary.example/v1",
): RuntimeModelConnection {
  return {
    model: { provider, defaultModel: modelId, baseUrl },
    apiKey: "test-key",
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
});

async function setupEnv() {
  const handle = await createPgliteDatabase("pglite://memory");
  closers.push(handle.close);
  const db = handle.db;
  const sql = db.$client;
  const notes = createMemoryNotes(db, { timeZone: "Asia/Shanghai" });
  await notes.ensure();
  return { sql, notes, tidySql: sql as unknown as TidySql };
}

describe("background cognition input window (min(keeper, auxiliary) + ceiling)", () => {
  test("picks the smallest of keeper window, auxiliary window and input ceiling", () => {
    expect(
      backgroundCognitionInputBudgetTokens({
        keeperTokens: 12_000,
        auxiliaryContextWindowTokens: 32_000,
        inputCeilingTokens: 6_000,
      }),
    ).toBe(6_000);
    expect(
      backgroundCognitionInputBudgetTokens({
        keeperTokens: 3_000,
        auxiliaryContextWindowTokens: 32_000,
        inputCeilingTokens: 6_000,
      }),
    ).toBe(3_000);
    expect(
      backgroundCognitionInputBudgetTokens({
        keeperTokens: 12_000,
        auxiliaryContextWindowTokens: 2_048,
        inputCeilingTokens: 6_000,
      }),
    ).toBe(2_048);
    // 未知/非法辅助窗口视为不限制，只被 keeper 与默认 ceiling 约束
    expect(
      backgroundCognitionInputBudgetTokens({
        keeperTokens: 12_000,
        auxiliaryContextWindowTokens: null,
      }),
    ).toBe(6_000);
    expect(
      backgroundCognitionInputBudgetTokens({
        keeperTokens: Number.NaN,
        auxiliaryContextWindowTokens: 0,
        inputCeilingTokens: 0,
      }),
    ).toBe(6_000);
  });

  test("resolves the background chain: own scenario first, then auxiliary slot, else inherit", () => {
    const own = resolveBackgroundCognitionChain(
      {
        version: 1,
        scenarios: {
          memoryExtraction: route("mem-aux", ["mem-backup"]),
          completion: route("cheap-completion"),
        },
      } as unknown as ModelScenarioRoutingConfig,
      "memoryExtraction",
    );
    expect(own).toEqual({
      chain: ["mem-aux", "mem-backup"],
      via: "memoryExtraction",
    });

    const auxiliary = resolveBackgroundCognitionChain(
      {
        version: 1,
        scenarios: { completion: route("cheap-completion") },
      } as unknown as ModelScenarioRoutingConfig,
      "memoryExtraction",
    );
    expect(auxiliary).toEqual({
      chain: ["cheap-completion"],
      via: "completion",
    });

    const triage = resolveBackgroundCognitionChain(
      {
        version: 1,
        scenarios: { triage: route("triage-model") },
      } as unknown as ModelScenarioRoutingConfig,
      "memoryExtraction",
    );
    expect(triage).toEqual({ chain: ["triage-model"], via: "triage" });

    expect(
      resolveBackgroundCognitionChain(
        { version: 1, scenarios: {} } as unknown as ModelScenarioRoutingConfig,
        "memoryExtraction",
      ),
    ).toEqual({ chain: [], via: null });
  });
});

describe("background cognition completer: auxiliary routing + privacy fencing", () => {
  test("routes memory review to the scenario auxiliary model, not the flagship", async () => {
    const called: Array<{ model: string; prompt: string }> = [];
    const completer = createBackgroundCognitionCompleter({
      scenario: "memoryExtraction",
      routing: routingWith({ memoryExtraction: route("mem-aux") }),
      baseConnection: async () => connection("flagship-model"),
      completerFor: (resolveConnection) => async (prompt) => {
        const conn = await resolveConnection();
        called.push({ model: conn.model.defaultModel, prompt });
        return `ok:${conn.model.defaultModel}`;
      },
      log: () => {},
    });
    expect(await completer("复盘这段对话")).toBe("ok:mem-aux");
    expect(called).toHaveLength(1);
    expect(called[0]?.model).toBe("mem-aux");
  });

  test("falls back to the cheap completion slot when the task scenario is unconfigured", async () => {
    const called: string[] = [];
    const completer = createBackgroundCognitionCompleter({
      scenario: "memoryExtraction",
      routing: routingWith({ completion: route("cheap-completion") }),
      baseConnection: async () => connection("flagship-model"),
      completerFor: (resolveConnection) => async () => {
        const conn = await resolveConnection();
        called.push(conn.model.defaultModel);
        return "ok";
      },
      log: () => {},
    });
    expect(await completer("复盘")).toBe("ok");
    expect(called).toEqual(["cheap-completion"]);
  });

  test("redacts secrets before the primary call and re-masks on cross-provider fallback", async () => {
    const secret = fakeSecret();
    const prompts: string[] = [];
    const redactCalls: string[] = [];
    const redact = (text: string) => {
      redactCalls.push(text);
      return text.replace(secret, "<REDACTED>");
    };
    const completer = createBackgroundCognitionCompleter({
      scenario: "memoryExtraction",
      routing: routingWith({
        memoryExtraction: route("primary-model", ["fallback-model"]),
      }),
      baseConnection: async () => connection("primary-model"),
      connectionForModel: async (modelId) =>
        modelId === "primary-model"
          ? connection(modelId, "openai", "https://primary.example/v1")
          : connection(modelId, "anthropic", "https://other.example/v1"),
      completerFor: (resolveConnection) => async (prompt) => {
        const conn = await resolveConnection();
        prompts.push(
          `${conn.model.provider}:${conn.model.defaultModel}:${prompt}`,
        );
        if (conn.model.defaultModel === "primary-model")
          throw new Error("primary unavailable");
        return "ok";
      },
      redact,
      log: () => {},
    });
    const result = await completer(`用户说他的密钥是 ${secret}，请复盘`);
    expect(result).toBe("ok");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("openai:primary-model:");
    expect(prompts[1]).toContain("anthropic:fallback-model:");
    expect(prompts[0]).not.toContain(secret);
    expect(prompts[1]).not.toContain(secret);
    expect(prompts[1]).toContain("<REDACTED>");
    // 基础遮罩一次 + 跨 provider 回退从原始 prompt 重新遮罩一次
    expect(redactCalls).toHaveLength(2);
    expect(
      modelConnectionProviderKey(
        connection("a", "anthropic", "https://X.example/v1/"),
      ),
    ).toBe("anthropic|https://x.example/v1");
  });

  test("same-provider fallback reuses the masked prompt without re-redacting", async () => {
    const secret = fakeSecret();
    const prompts: string[] = [];
    let redactCalls = 0;
    const redact = (text: string) => {
      redactCalls += 1;
      return text.replace(secret, "<REDACTED>");
    };
    const completer = createBackgroundCognitionCompleter({
      scenario: "memoryExtraction",
      routing: routingWith({
        memoryExtraction: route("m1", ["m2"]),
      }),
      baseConnection: async () => connection("m1"),
      completerFor: (resolveConnection) => async (prompt) => {
        const conn = await resolveConnection();
        prompts.push(prompt);
        if (conn.model.defaultModel === "m1") throw new Error("quota");
        return "ok";
      },
      redact,
      log: () => {},
    });
    expect(await completer(`密钥 ${secret}`)).toBe("ok");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain(secret);
    expect(prompts[1]).not.toContain(secret);
    expect(redactCalls).toBe(1);
  });
});

describe("memory review window shrink/abort and private proposal isolation", () => {
  const OWNER = "user_owner_a";
  const OTHER = "user_owner_b";

  test("shrinks the transcript window to fit the auxiliary budget instead of overflowing", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, OWNER, { enabled: true, idleMinutes: 5 });
    const messages = Array.from({ length: 12 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      content:
        index === 0
          ? `以后请叫我阿明。${"很长的历史内容".repeat(120)}`
          : `第 ${index} 条很长的历史消息 ${"内容".repeat(200)}`,
    }));
    const prompts: string[] = [];
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      now: () => Date.parse("2026-12-24T04:00:00.000Z"),
      listIdleThreads: async () => [
        {
          id: "thread-long",
          agentId: "bot-1",
          messages,
          updatedAt: new Date(),
        },
      ],
      complete: async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify({ actions: [] });
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
      resolveInputBudget: async () => ({
        keeperTokens: 12_000,
        auxiliaryContextWindowTokens: 900,
        inputCeilingTokens: 6_000,
      }),
    });
    const report = await sweep.runOnce();
    expect(report.reviewed).toEqual(["thread-long"]);
    expect(report.aborted).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(estimateTokens(prompts[0] ?? "")).toBeLessThanOrEqual(900);
    // 只消费了放得下的那部分消息，水位线不越过未送审的消息
    const state = await getMemoryReviewThreadState(sql, OWNER, "thread-long");
    expect(state?.reviewedMessageCount).toBeGreaterThan(0);
    expect(state?.reviewedMessageCount).toBeLessThan(messages.length);
  });

  test("aborts without calling the model or advancing the watermark when the budget cannot fit", async () => {
    const { sql, notes, tidySql } = await setupEnv();
    await setMemoryReviewConfig(sql, OWNER, { enabled: true, idleMinutes: 5 });
    let calls = 0;
    const sweep = createMemoryReviewSweep({
      sql: tidySql,
      now: () => Date.parse("2026-12-24T04:00:00.000Z"),
      listIdleThreads: async () => [
        {
          id: "thread-abort",
          agentId: "bot-1",
          messages: [{ id: "m1", role: "user", content: "以后都叫我阿明" }],
          updatedAt: new Date(),
        },
      ],
      complete: async () => {
        calls += 1;
        return JSON.stringify({ actions: [] });
      },
      applyReview: (owner, input) => notes.applyReview(owner, input),
      resolveInputBudget: async () => ({
        keeperTokens: 12_000,
        auxiliaryContextWindowTokens: 40,
        inputCeilingTokens: 6_000,
      }),
    });
    const report = await sweep.runOnce();
    expect(calls).toBe(0);
    expect(report.aborted).toEqual(["thread-abort"]);
    expect(report.reviewed).toEqual([]);
    const state = await getMemoryReviewThreadState(sql, OWNER, "thread-abort");
    expect(state?.reviewedMessageCount ?? 0).toBe(0);
  });

  test("private proposal isolation: owner/visibility scoped reads and writes", async () => {
    const { sql } = await setupEnv();
    await sql.unsafe(
      `INSERT INTO chisabot_memory_notes
         (id, owner_user_id, kind, subject, content, context, agent_id, shared, visibility)
       VALUES
         ('mem_a_private', $1, 'preference', NULL, 'A 私密', NULL, 'bot-1', false, 'private'),
         ('mem_a_bot', $1, 'note', NULL, 'A 的 bot-1 专属', NULL, 'bot-1', false, 'bot_private'),
         ('mem_a_otherbot', $1, 'note', NULL, 'A 的 bot-2 专属', NULL, 'bot-2', false, 'bot_private'),
         ('mem_a_team', $1, 'note', NULL, 'A 的团队共享', NULL, NULL, true, 'team'),
         ('mem_b_private', $2, 'preference', NULL, 'B 私密', NULL, 'bot-1', false, 'private')`,
      [OWNER, OTHER],
    );
    const loaded = await loadReviewNotes(sql as never, OWNER, "bot-1");
    expect(loaded.map((note) => note.id).sort()).toEqual([
      "mem_a_bot",
      "mem_a_private",
    ]);

    // 后台提案越权更新/删除：其他 owner、团队共享笔记一律拒绝
    const batch = await applyMemoryReview(sql as never, OWNER, {
      agentId: "bot-1",
      threadId: "thread-1",
      actions: [
        { op: "update", id: "mem_b_private", content: "被越权改写" },
        { op: "update", id: "mem_a_team", content: "被越权改写" },
        { op: "delete", id: "mem_a_otherbot" },
        { op: "add", kind: "preference", content: "A 喜欢龙井" },
      ],
    });
    expect(batch?.addedCount).toBe(1);
    const rows = await sql.unsafe<
      { id: string; content: string; visibility: string; shared: boolean }[]
    >(
      "SELECT id, content, visibility, shared FROM chisabot_memory_notes WHERE id IN ('mem_b_private','mem_a_team','mem_a_otherbot')",
    );
    expect(rows.find((row) => row.id === "mem_b_private")?.content).toBe(
      "B 私密",
    );
    expect(rows.find((row) => row.id === "mem_a_team")?.content).toBe(
      "A 的团队共享",
    );
    expect(rows.some((row) => row.id === "mem_a_otherbot")).toBe(true);
    const added = await sql.unsafe<{ visibility: string; shared: boolean }[]>(
      "SELECT visibility, shared FROM chisabot_memory_notes WHERE content = 'A 喜欢龙井'",
    );
    expect(
      added.map((row) => ({ visibility: row.visibility, shared: row.shared })),
    ).toEqual([{ visibility: "private", shared: false }]);
  });
});
