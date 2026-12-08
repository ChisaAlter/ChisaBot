import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import {
  extractHermeticReplayDirective,
  HERMETIC_REPLAY_MODEL_ID,
  HermeticReplayGateError,
  type HermeticReplayGateInput,
  startHermeticReplayModelServer,
  validateHermeticReplayGate,
} from "../src/testing/hermetic-replay-model";

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 0x42).toString("base64");
const TEST_DESKTOP_TOKEN = "a".repeat(64);

function buildValidHermeticEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    NODE_ENV: "test",
    CHISABOT_HERMETIC_REPLAY: "1",
    CHISABOT_DESKTOP_LOCAL: "true",
    CHISABOT_DESKTOP_LOCAL_TOKEN: TEST_DESKTOP_TOKEN,
    CHISABOT_SINGLE_USER: "true",
    CHISABOT_BIND_HOST: "127.0.0.1",
    DATABASE_URL: "pglite://memory",
    KEY_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    ...overrides,
  };
}

function buildValidGateInput(
  overrides: Partial<HermeticReplayGateInput> = {},
): HermeticReplayGateInput {
  return {
    environment: {
      NODE_ENV: "test",
      CHISABOT_HERMETIC_REPLAY: "1",
    },
    bindHost: "127.0.0.1",
    databaseUrl: "pglite://memory",
    singleUser: true,
    hasAuth: false,
    ...overrides,
  };
}

function withSafeFetchTimeout(timeoutMs = 5_000): {
  controller: AbortController;
  dispose: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Test fetch timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    controller,
    dispose: () => clearTimeout(timer),
  };
}

type ParsedSseChunk = {
  choices?: Array<{
    index: number;
    delta?: {
      role?: string;
      content?: string;
      reasoning_content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
};

async function collectSseStream(response: Response): Promise<{
  reasoning: string;
  content: string;
  reasoningFrameCount: number;
  contentFrameCount: number;
  finishReason: string | null;
  sawDone: boolean;
  sawUsage: boolean;
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
}> {
  const raw = await response.text();
  let reasoning = "";
  let content = "";
  let reasoningFrameCount = 0;
  let contentFrameCount = 0;
  let finishReason: string | null = null;
  let sawDone = false;
  let sawUsage = false;
  const callsByIndex = new Map<
    number,
    { id: string; name: string; rawArgs: string }
  >();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (data === "[DONE]") {
      sawDone = true;
      continue;
    }
    const parsed = JSON.parse(data) as ParsedSseChunk;
    if (parsed.usage) {
      sawUsage = true;
    }
    for (const choice of parsed.choices ?? []) {
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      const delta = choice.delta;
      if (!delta) continue;
      if (typeof delta.reasoning_content === "string") {
        reasoning += delta.reasoning_content;
        reasoningFrameCount += 1;
      }
      if (typeof delta.content === "string") {
        content += delta.content;
        contentFrameCount += 1;
      }
      for (const tc of delta.tool_calls ?? []) {
        const current = callsByIndex.get(tc.index) ?? {
          id: "",
          name: "",
          rawArgs: "",
        };
        if (tc.id) current.id = tc.id;
        if (tc.function?.name) current.name = tc.function.name;
        if (typeof tc.function?.arguments === "string") {
          current.rawArgs += tc.function.arguments;
        }
        callsByIndex.set(tc.index, current);
      }
    }
  }

  const toolCalls = [...callsByIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, entry]) => ({
      id: entry.id,
      name: entry.name,
      args: JSON.parse(entry.rawArgs) as Record<string, unknown>,
    }));

  return {
    reasoning,
    content,
    reasoningFrameCount,
    contentFrameCount,
    finishReason,
    sawDone,
    sawUsage,
    toolCalls,
  };
}

describe("Hermetic replay 5-lock fail-closed gate", () => {
  test("admits valid local loopback PGlite single-user test configuration and leaves unset env disabled", () => {
    const disabled = loadConfig(
      buildValidHermeticEnv({ CHISABOT_HERMETIC_REPLAY: undefined }),
    );
    expect(disabled.hermeticReplay).toBeUndefined();

    const enabled = loadConfig(buildValidHermeticEnv());
    expect(enabled.hermeticReplay).toEqual({ enabled: true });

    const ipv6Enabled = loadConfig(
      buildValidHermeticEnv({ CHISABOT_BIND_HOST: "::1" }),
    );
    expect(ipv6Enabled.hermeticReplay).toEqual({ enabled: true });
  });

  test('Lock 1: refuses when CHISABOT_HERMETIC_REPLAY is missing or not exact "1"', () => {
    expect(() =>
      validateHermeticReplayGate(
        buildValidGateInput({
          environment: { NODE_ENV: "test" },
        }),
      ),
    ).toThrow(HermeticReplayGateError);

    for (const invalidValue of ["0", "true", "TRUE", "yes", "2"]) {
      expect(() =>
        validateHermeticReplayGate(
          buildValidGateInput({
            environment: {
              NODE_ENV: "test",
              CHISABOT_HERMETIC_REPLAY: invalidValue,
            },
          }),
        ),
      ).toThrow(HermeticReplayGateError);

      expect(() =>
        loadConfig(
          buildValidHermeticEnv({ CHISABOT_HERMETIC_REPLAY: invalidValue }),
        ),
      ).toThrow(HermeticReplayGateError);
    }
  });

  test("Lock 2: refuses when NODE_ENV is production", () => {
    for (const prodValue of ["production", "PRODUCTION"]) {
      expect(() =>
        validateHermeticReplayGate(
          buildValidGateInput({
            environment: {
              NODE_ENV: prodValue,
              CHISABOT_HERMETIC_REPLAY: "1",
            },
          }),
        ),
      ).toThrow(HermeticReplayGateError);

      expect(() =>
        loadConfig(buildValidHermeticEnv({ NODE_ENV: prodValue })),
      ).toThrow(HermeticReplayGateError);
    }
  });

  test("Lock 3: refuses non-loopback bindHost values", () => {
    for (const nonLoopbackHost of ["0.0.0.0", "192.168.1.50", "localhost"]) {
      expect(() =>
        validateHermeticReplayGate(
          buildValidGateInput({ bindHost: nonLoopbackHost }),
        ),
      ).toThrow(HermeticReplayGateError);

      expect(() =>
        loadConfig(
          buildValidHermeticEnv({ CHISABOT_BIND_HOST: nonLoopbackHost }),
        ),
      ).toThrow(HermeticReplayGateError);
    }
  });

  test("Lock 4: refuses non-PGlite external PostgreSQL DATABASE_URL", () => {
    const pgUrl = "postgres://postgres:postgres@127.0.0.1:5432/chisabot";
    expect(() =>
      validateHermeticReplayGate(buildValidGateInput({ databaseUrl: pgUrl })),
    ).toThrow(HermeticReplayGateError);

    expect(() =>
      loadConfig(buildValidHermeticEnv({ DATABASE_URL: pgUrl })),
    ).toThrow(HermeticReplayGateError);
  });

  test("Lock 5: refuses multi-user or OAuth-enabled deployments", async () => {
    expect(() =>
      validateHermeticReplayGate(buildValidGateInput({ singleUser: false })),
    ).toThrow(HermeticReplayGateError);

    expect(() =>
      validateHermeticReplayGate(buildValidGateInput({ hasAuth: true })),
    ).toThrow(HermeticReplayGateError);

    expect(() =>
      loadConfig(
        buildValidHermeticEnv({
          CHISABOT_DESKTOP_LOCAL: undefined,
          CHISABOT_DESKTOP_LOCAL_TOKEN: undefined,
          CHISABOT_SINGLE_USER: undefined,
          GOOGLE_OAUTH_CLIENT_ID: "google-client-id",
          GOOGLE_OAUTH_CLIENT_SECRET: "google-client-secret",
          BETTER_AUTH_SECRET: "s".repeat(40),
          BETTER_AUTH_URL: "http://127.0.0.1:3001",
          INITIAL_ADMIN_EMAILS: "admin@example.com",
        }),
      ),
    ).toThrow(HermeticReplayGateError);

    await expect(
      startHermeticReplayModelServer({
        gate: buildValidGateInput({ hasAuth: true }),
      }),
    ).rejects.toBeInstanceOf(HermeticReplayGateError);
  });
});

describe("Hermetic loopback OpenAI-SSE replay server", () => {
  test("parses scripted directives case-insensitively and enforces Bearer/x-api-key auth", async () => {
    expect(
      extractHermeticReplayDirective("请执行 [replay:stream_think] 测试"),
    ).toBe("STREAM_THINK");
    expect(extractHermeticReplayDirective("普通消息")).toBeNull();

    const replay = await startHermeticReplayModelServer({
      gate: buildValidGateInput(),
      streamStepMs: 5,
      slowTickMs: 20,
      holdTicks: 2,
    });
    const guard = withSafeFetchTimeout();
    try {
      const healthRes = await fetch(`http://127.0.0.1:${replay.port}/healthz`, {
        signal: guard.controller.signal,
      });
      expect(healthRes.status).toBe(200);

      const unauthRes = await fetch(`${replay.baseUrl}/models`, {
        signal: guard.controller.signal,
      });
      expect(unauthRes.status).toBe(401);

      const modelsRes = await fetch(`${replay.baseUrl}/models`, {
        headers: { authorization: `Bearer ${replay.apiKey}` },
        signal: guard.controller.signal,
      });
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as {
        data: Array<{ id: string }>;
      };
      expect(modelsJson.data[0]?.id).toBe(HERMETIC_REPLAY_MODEL_ID);
    } finally {
      guard.dispose();
      await replay.close();
    }
  });

  test("streams multi-frame STREAM_THINK, SLOW_HOLD, FAST_OK, and non-streaming JSON completions", async () => {
    const replay = await startHermeticReplayModelServer({
      streamStepMs: 4,
      slowTickMs: 10,
      holdTicks: 3,
    });
    const guard = withSafeFetchTimeout();
    try {
      const thinkRes = await fetch(`${replay.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${replay.apiKey}`,
        },
        body: JSON.stringify({
          model: replay.modelId,
          stream: true,
          messages: [{ role: "user", content: "[REPLAY:STREAM_THINK]" }],
        }),
        signal: guard.controller.signal,
      });
      expect(thinkRes.status).toBe(200);
      const thinkParsed = await collectSseStream(thinkRes);
      expect(thinkParsed.reasoningFrameCount).toBeGreaterThanOrEqual(4);
      expect(thinkParsed.contentFrameCount).toBeGreaterThanOrEqual(6);
      expect(thinkParsed.reasoning).toContain("思维链");
      expect(thinkParsed.content).toContain("灵动岛 live 态波形");
      expect(thinkParsed.finishReason).toBe("stop");
      expect(thinkParsed.sawUsage).toBe(true);
      expect(thinkParsed.sawDone).toBe(true);

      const holdRes = await fetch(`${replay.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": replay.apiKey,
        },
        body: JSON.stringify({
          model: replay.modelId,
          stream: true,
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "[REPLAY:SLOW_HOLD]" }],
            },
          ],
        }),
        signal: guard.controller.signal,
      });
      const holdParsed = await collectSseStream(holdRes);
      expect(holdParsed.content).toContain("后台回放子任务运行中");
      expect(holdParsed.finishReason).toBe("stop");
      expect(holdParsed.sawDone).toBe(true);

      const reviewRes = await fetch(`${replay.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${replay.apiKey}`,
        },
        body: JSON.stringify({
          model: replay.modelId,
          stream: false,
          messages: [
            {
              role: "user",
              content:
                'Answer JSON: {"verdict": "proceed" | "needs_approval", "preApproved": boolean}',
            },
          ],
        }),
        signal: guard.controller.signal,
      });
      expect(reviewRes.status).toBe(200);
      const reviewBody = (await reviewRes.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      const verdict = JSON.parse(
        reviewBody.choices[0]?.message.content ?? "{}",
      ) as { verdict?: string };
      expect(verdict.verdict).toBe("needs_approval");
    } finally {
      guard.dispose();
      await replay.close();
    }
  });

  test("emits PARALLEL_2, APPROVAL_BOT, CONFIRM_PURCHASE tool calls and converges on post-tool / post-approval resume", async () => {
    const replay = await startHermeticReplayModelServer({ streamStepMs: 3 });
    const guard = withSafeFetchTimeout();
    try {
      const post = (messages: unknown[]) =>
        fetch(`${replay.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${replay.apiKey}`,
          },
          body: JSON.stringify({
            model: replay.modelId,
            stream: true,
            messages,
          }),
          signal: guard.controller.signal,
        });

      const parallelParsed = await collectSseStream(
        await post([{ role: "user", content: "[REPLAY:PARALLEL_2]" }]),
      );
      expect(parallelParsed.finishReason).toBe("tool_calls");
      expect(parallelParsed.toolCalls).toHaveLength(2);
      expect(parallelParsed.toolCalls[0]?.name).toBe("delegate_task");
      expect(parallelParsed.toolCalls[1]?.name).toBe("delegate_task");
      expect(String(parallelParsed.toolCalls[0]?.args.task)).toContain(
        "[REPLAY:SLOW_HOLD]",
      );

      const approvalParsed = await collectSseStream(
        await post([{ role: "user", content: "[REPLAY:APPROVAL_BOT]" }]),
      );
      expect(approvalParsed.finishReason).toBe("tool_calls");
      expect(approvalParsed.toolCalls).toHaveLength(1);
      expect(approvalParsed.toolCalls[0]?.name).toBe("create_bot");

      const resumedApproved = await collectSseStream(
        await post([
          { role: "user", content: "[REPLAY:APPROVAL_BOT]" },
          {
            role: "user",
            content:
              'ChisaBot 已恢复并完成以下获授权操作。请根据这些真实回执继续，勿重复执行：\n[{"toolCallId":"call_1","result":{"content":"Created Bot"}}]',
          },
        ]),
      );
      expect(resumedApproved.finishReason).toBe("stop");
      expect(resumedApproved.toolCalls).toHaveLength(0);
      expect(resumedApproved.content).toContain("获授权操作已恢复");

      const purchaseParsed = await collectSseStream(
        await post([{ role: "user", content: "[REPLAY:CONFIRM_PURCHASE]" }]),
      );
      expect(purchaseParsed.finishReason).toBe("tool_calls");
      expect(purchaseParsed.toolCalls[0]?.name).toBe("confirm_action");
      expect(purchaseParsed.toolCalls[0]?.args.category).toBe("purchase");

      const postToolCancelled = await collectSseStream(
        await post([
          { role: "user", content: "[REPLAY:CONFIRM_PURCHASE]" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_confirm_1",
                type: "function",
                function: { name: "confirm_action", arguments: "{}" },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_confirm_1",
            content: "用户在确认卡片上点了「取消」，这一步没有执行。",
          },
        ]),
      );
      expect(postToolCancelled.finishReason).toBe("stop");
      expect(postToolCancelled.toolCalls).toHaveLength(0);
      expect(postToolCancelled.content).toContain("取消");
    } finally {
      guard.dispose();
      await replay.close();
    }
  });

  test("handles SLOW_STOP mid-stream client abort cleanly without leaking timers or locking subsequent FAST_OK turns", async () => {
    const replay = await startHermeticReplayModelServer({
      streamStepMs: 2,
      slowTickMs: 40,
      slowMaxTicks: 100,
    });
    const abortTurn = new AbortController();
    const safetyTimer = setTimeout(() => {
      abortTurn.abort(new Error("Safety timeout"));
    }, 5_000);
    try {
      const slowRes = await fetch(`${replay.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${replay.apiKey}`,
        },
        body: JSON.stringify({
          model: replay.modelId,
          stream: true,
          messages: [{ role: "user", content: "[REPLAY:SLOW_STOP]" }],
        }),
        signal: abortTurn.signal,
      });
      expect(slowRes.status).toBe(200);
      const reader = slowRes.body?.getReader();
      expect(reader).toBeDefined();

      const decoder = new TextDecoder();
      let received = "";
      while (reader) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
        if (received.includes("【慢速流式回放已启动】")) {
          abortTurn.abort();
          await reader.cancel().catch(() => {});
          break;
        }
      }
      expect(received).toContain("【慢速流式回放已启动】");

      for (let attempt = 0; attempt < 25; attempt += 1) {
        if (replay.stats().aborted >= 1) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(replay.stats().aborted).toBe(1);
      expect(replay.stats().lastDirective).toBe("SLOW_STOP");

      const guard = withSafeFetchTimeout();
      try {
        const fastRes = await fetch(`${replay.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${replay.apiKey}`,
          },
          body: JSON.stringify({
            model: replay.modelId,
            stream: true,
            messages: [{ role: "user", content: "[REPLAY:FAST_OK]" }],
          }),
          signal: guard.controller.signal,
        });
        expect(fastRes.status).toBe(200);
        const fastParsed = await collectSseStream(fastRes);
        expect(fastParsed.finishReason).toBe("stop");
        expect(fastParsed.content).toContain("快速回放成功");
        expect(replay.stats().lastDirective).toBe("FAST_OK");
      } finally {
        guard.dispose();
      }
    } finally {
      clearTimeout(safetyTimer);
      await replay.close();
    }
  });

  test("resolves directives and approval resume across trailing DSH reminder user messages without leaking prior turns", async () => {
    const replay = await startHermeticReplayModelServer({
      streamStepMs: 3,
      slowTickMs: 10,
      holdTicks: 2,
    });
    const guard = withSafeFetchTimeout();
    try {
      const post = (messages: unknown[]) =>
        fetch(`${replay.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${replay.apiKey}`,
          },
          body: JSON.stringify({
            model: replay.modelId,
            stream: true,
            messages,
          }),
          signal: guard.controller.signal,
        });

      const dshReminder = {
        role: "user",
        content:
          "<system-reminder>当前会话背景提醒（DSH 尾随注入）</system-reminder>",
      };

      const thinkWithTrailing = await collectSseStream(
        await post([
          { role: "user", content: "[REPLAY:STREAM_THINK] 首轮流式测试" },
          dshReminder,
        ]),
      );
      expect(thinkWithTrailing.reasoningFrameCount).toBeGreaterThanOrEqual(4);
      expect(thinkWithTrailing.content).toContain("灵动岛 live 态波形");
      expect(replay.stats().lastDirective).toBe("STREAM_THINK");

      const approvalWithTrailing = await collectSseStream(
        await post([
          { role: "user", content: "[REPLAY:APPROVAL_BOT] 首轮审批测试" },
          dshReminder,
        ]),
      );
      expect(approvalWithTrailing.finishReason).toBe("tool_calls");
      expect(approvalWithTrailing.toolCalls).toHaveLength(1);
      expect(approvalWithTrailing.toolCalls[0]?.name).toBe("create_bot");
      expect(replay.stats().lastDirective).toBe("APPROVAL_BOT");

      const holdWorkerWithTrailing = await collectSseStream(
        await post([
          { role: "user", content: "[REPLAY:SLOW_HOLD] 后台并行子任务 A" },
          dshReminder,
        ]),
      );
      expect(holdWorkerWithTrailing.content).toContain("后台回放子任务运行中");
      expect(replay.stats().lastDirective).toBe("SLOW_HOLD");

      const approvalResumeWithTrailing = await collectSseStream(
        await post([
          { role: "user", content: "[REPLAY:APPROVAL_BOT]" },
          {
            role: "user",
            content:
              'ChisaBot 已恢复并完成以下获授权操作。请根据这些真实回执继续，勿重复执行：\n[{"toolCallId":"call_1","result":{"content":"Created Bot"}}]',
          },
          dshReminder,
        ]),
      );
      expect(approvalResumeWithTrailing.finishReason).toBe("stop");
      expect(approvalResumeWithTrailing.toolCalls).toHaveLength(0);
      expect(approvalResumeWithTrailing.content).toContain("获授权操作已恢复");

      const approvalDeniedWithTrailing = await collectSseStream(
        await post([
          { role: "user", content: "[REPLAY:APPROVAL_BOT]" },
          {
            role: "user",
            content:
              'ChisaBot 已恢复并完成以下获授权操作。请根据这些真实回执继续，勿重复执行：\n[{"toolCallId":"call_1","result":{"content":"用户取消了这一步，操作没有执行。"}}]',
          },
          dshReminder,
        ]),
      );
      expect(approvalDeniedWithTrailing.finishReason).toBe("stop");
      expect(approvalDeniedWithTrailing.toolCalls).toHaveLength(0);
      expect(approvalDeniedWithTrailing.content).toContain("拒绝");

      // 确保不会跨越上一轮 assistant 边界误拾取旧回合的 [REPLAY:APPROVAL_BOT] 指令
      const nextPlainTurn = await collectSseStream(
        await post([
          { role: "user", content: "[REPLAY:APPROVAL_BOT]" },
          { role: "assistant", content: "上一轮已结束。" },
          { role: "user", content: "普通追问消息" },
          dshReminder,
        ]),
      );
      expect(nextPlainTurn.finishReason).toBe("stop");
      expect(nextPlainTurn.toolCalls).toHaveLength(0);
      expect(nextPlainTurn.content).toContain("快速回放成功");
      expect(replay.stats().lastDirective).toBe("FAST_OK");
    } finally {
      guard.dispose();
      await replay.close();
    }
  });
});
