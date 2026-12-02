import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DshHostClient } from "../src/client.mjs";
import {
  estimateMessageTokens,
  MAX_PREAMBLE_CHARS,
  STOPPED_EMPTY_REPLY_ID_PREFIX,
  STOPPED_EMPTY_REPLY_TEXT,
  stripPriorTurnPreambles,
  stripPriorTurnPreamblesWithStats,
} from "../src/preamble-prune.mjs";

const START_SCRIPT = fileURLToPath(
  new URL("../src/start.mjs", import.meta.url),
);

function userMsg(id, text, source = { kind: "user" }) {
  return {
    id,
    role: "user",
    content: [{ type: "text", text }],
    source,
  };
}

function assistantMsg(
  id,
  content,
  source = { kind: "model", provider: "fixture", model: "available" },
) {
  return {
    id,
    role: "assistant",
    content,
    source,
  };
}

function toolResultMsg(id, toolCallId, text) {
  return {
    id,
    role: "tool",
    toolCallId,
    content: [{ type: "text", text }],
    source: { kind: "tool", callId: toolCallId },
  };
}

test("stripPriorTurnPreambles prunes closed historical work-turn preambles while keeping tool-calls, reasoning, and final answers intact", () => {
  const preamble1 = "好的，我马上帮你检索今天的线上部署状态，请稍等片刻。";
  const stepTransition = "我顺便再核对一下监控指标。";
  const preamble2 = "正在查询监控告警数据。";
  const final1 = "今天部署状态正常，当前版本为 v0.1.208，监控无告警。";
  const currentPreamble = "收到，我现在继续查询明日排班。";

  const original = [
    {
      id: "sys-1",
      role: "system",
      content: [{ type: "text", text: "You are helpful." }],
      source: { kind: "system-prompt" },
    },
    userMsg("u1", "查一下部署和监控状态"),
    userMsg("ctx-1", "Current runtime context: ok", {
      kind: "runtime-context",
    }),
    assistantMsg("a1-lead", [{ type: "text", text: "我先看看工具列表。" }]),
    assistantMsg(
      "a1-step1",
      [
        { type: "reasoning", text: "Need to query deploy status first." },
        { type: "text", text: preamble1 },
        {
          type: "tool-call",
          id: "call_1",
          name: "web_search",
          arguments: '{"q":"deploy"}',
        },
      ],
      {
        kind: "model",
        provider: "fixture",
        model: "available",
        replayState: { blocks: [1, 2, 3] },
      },
    ),
    toolResultMsg("t1", "call_1", "deploy=green"),
    assistantMsg("a1-mid", [{ type: "text", text: stepTransition }]),
    assistantMsg("a1-step2", [
      { type: "text", text: preamble2 },
      {
        type: "tool-call",
        id: "call_2",
        name: "web_fetch",
        arguments: '{"url":"https://example.test/metrics"}',
      },
    ]),
    toolResultMsg("t2", "call_2", "alerts=0"),
    assistantMsg("a1-final", [{ type: "text", text: final1 }]),
    // 当前轮（index >= lastUserIndex），即使已发过工具和过程话也绝不裁剪
    userMsg("u2", "顺便查下明天排班"),
    userMsg("ctx-2", "Current runtime context: refreshed", {
      kind: "runtime-context",
    }),
    assistantMsg("a2-step1", [
      { type: "text", text: currentPreamble },
      {
        type: "tool-call",
        id: "call_3",
        name: "calendar_list",
        arguments: "{}",
      },
    ]),
    toolResultMsg("t3", "call_3", "oncall=alice"),
  ];

  // 冻结输入以验证纯只读零变更
  for (const msg of original) Object.freeze(msg);
  Object.freeze(original);

  const { messages: pruned, stats } =
    stripPriorTurnPreamblesWithStats(original);

  // 纯文本过渡消息 a1-lead / a1-mid 整条省略（不留空 assistant 壳）
  assert.equal(
    pruned.some((m) => m.id === "a1-lead" || m.id === "a1-mid"),
    false,
  );
  // 携带 tool-call 的 a1-step1 / a1-step2 仅移除 text 块，完整保留 reasoning 与 tool-call，并清除 replayState
  const step1 = pruned.find((m) => m.id === "a1-step1");
  assert.ok(step1);
  assert.deepEqual(
    step1.content.map((b) => b.type),
    ["reasoning", "tool-call"],
  );
  assert.equal(step1.content[1].id, "call_1");
  assert.equal(step1.source.replayState, undefined);

  const step2 = pruned.find((m) => m.id === "a1-step2");
  assert.ok(step2);
  assert.deepEqual(
    step2.content.map((b) => b.type),
    ["tool-call"],
  );
  assert.equal(step2.content[0].id, "call_2");

  // 终段正文与工具结果完整保留
  assert.equal(pruned.find((m) => m.id === "t1")?.toolCallId, "call_1");
  assert.equal(pruned.find((m) => m.id === "t2")?.toolCallId, "call_2");
  assert.equal(
    pruned.find((m) => m.id === "a1-final")?.content[0].text,
    final1,
  );

  // 当前轮（包含 runtime-context 之后）100% 保护，原引用不变
  const currentStep = pruned.find((m) => m.id === "a2-step1");
  assert.equal(
    currentStep,
    original.find((m) => m.id === "a2-step1"),
  );
  assert.equal(currentStep.content[0].text, currentPreamble);

  // 字符数与估算 token 可测下降
  assert.equal(stats.strippedTextMessages, 2);
  assert.equal(stats.omittedMessages, 2);
  assert.equal(stats.prunedMessages, 4);
  assert.ok(stats.removedChars > 0);
  assert.equal(stats.charsBefore - stats.charsAfter, stats.removedChars);
  assert.ok(stats.estimatedTokensAfter < stats.estimatedTokensBefore);
  assert.equal(
    stats.savedTokens,
    stats.estimatedTokensBefore - stats.estimatedTokensAfter,
  );
});

test("stripPriorTurnPreambles respects all safety guardrails (memory_*, no-tool, stopped/CB-150, render_ui, code fences, >400 chars, compaction)", () => {
  const longPreamble = "长".repeat(MAX_PREAMBLE_CHARS + 1);
  const codePreamble =
    "先给出初版草稿：\n```draft\n标题：周报\n内容：一切正常\n```";

  // 1. 纯 memory_* 回合：100% 免疫
  const memoryOnly = [
    userMsg("u1", "记住我喜欢浅色主题"),
    assistantMsg("a1", [
      { type: "text", text: "好的，我先记到长期记忆里。" },
      { type: "tool-call", id: "m1", name: "memory_save", arguments: "{}" },
    ]),
    toolResultMsg("t1", "m1", "saved"),
    assistantMsg("a2", [{ type: "text", text: "已经记住了。" }]),
    userMsg("u2", "下一题"),
  ];
  assert.equal(stripPriorTurnPreambles(memoryOnly), memoryOnly);

  // 2. 无工具直答轮：100% 免疫
  const directAnswer = [
    userMsg("u1", "你好"),
    assistantMsg("a1", [{ type: "text", text: "你好，有什么可以帮你？" }]),
    userMsg("u2", "再问个问题"),
  ];
  assert.equal(stripPriorTurnPreambles(directAnswer), directAnswer);

  // 3. 无终答停止轮 / 仅分隔线终段 / 缺失 tool result：100% 免疫
  const stoppedNoFinal = [
    userMsg("u1", "查一下 A"),
    assistantMsg("a1", [
      { type: "text", text: "我先帮你查一下 A。" },
      { type: "tool-call", id: "c1", name: "web_search", arguments: "{}" },
    ]),
    toolResultMsg("t1", "c1", "ok"),
    assistantMsg("a2", [{ type: "text", text: "---" }]),
    userMsg("u2", "继续"),
  ];
  assert.equal(stripPriorTurnPreambles(stoppedNoFinal), stoppedNoFinal);

  const missingResult = [
    userMsg("u1", "查一下 B"),
    assistantMsg("a1", [
      { type: "text", text: "我先帮你查一下 B。" },
      { type: "tool-call", id: "c2", name: "web_search", arguments: "{}" },
    ]),
    assistantMsg("a2", [{ type: "text", text: "假装结束" }]),
    userMsg("u2", "继续"),
  ];
  assert.equal(stripPriorTurnPreambles(missingResult), missingResult);

  // 4. CB-150 stopped-empty-reply 终段与过程话护栏：100% 免疫
  const cb150Final = [
    userMsg("u1", "查一下 C"),
    assistantMsg("a1", [
      { type: "text", text: "正在查询 C。" },
      { type: "tool-call", id: "c3", name: "web_search", arguments: "{}" },
    ]),
    toolResultMsg("t3", "c3", "ok"),
    assistantMsg(`${STOPPED_EMPTY_REPLY_ID_PREFIX}run-1`, [
      { type: "text", text: STOPPED_EMPTY_REPLY_TEXT },
    ]),
    userMsg("u2", "重试"),
  ];
  assert.equal(stripPriorTurnPreambles(cb150Final), cb150Final);

  // 5. 仅 render_ui 收尾轮（无后续正文）：100% 免疫
  const renderUiOnly = [
    userMsg("u1", "画张卡片"),
    assistantMsg("a1", [
      { type: "text", text: "好的，我先整理成对比卡片。" },
      { type: "tool-call", id: "r1", name: "render_ui", arguments: "{}" },
    ]),
    toolResultMsg("tr1", "r1", "RENDER_UI_SHOWN"),
    userMsg("u2", "谢谢"),
  ];
  assert.equal(stripPriorTurnPreambles(renderUiOnly), renderUiOnly);

  // 6. 代码块 / ```draft / 超过 400 字的过程话：保留不裁，但同回合其余短过程话照常裁剪
  const guardedPreamble = [
    userMsg("u1", "写草稿再核验"),
    assistantMsg("a1-draft", [
      { type: "text", text: codePreamble },
      { type: "tool-call", id: "g1", name: "web_search", arguments: "{}" },
    ]),
    toolResultMsg("tg1", "g1", "ok"),
    assistantMsg("a1-long", [
      { type: "text", text: longPreamble },
      { type: "tool-call", id: "g2", name: "web_fetch", arguments: "{}" },
    ]),
    toolResultMsg("tg2", "g2", "ok"),
    assistantMsg("a1-short", [
      { type: "text", text: "最后再确认一下数据。" },
      { type: "tool-call", id: "g3", name: "web_fetch", arguments: "{}" },
    ]),
    toolResultMsg("tg3", "g3", "ok"),
    assistantMsg("a1-final", [{ type: "text", text: "全部核验通过。" }]),
    userMsg("u2", "好的"),
  ];
  const guardedOut = stripPriorTurnPreambles(guardedPreamble);
  assert.equal(
    guardedOut.find((m) => m.id === "a1-draft")?.content[0].text,
    codePreamble,
  );
  assert.equal(
    guardedOut.find((m) => m.id === "a1-long")?.content[0].text,
    longPreamble,
  );
  assert.deepEqual(
    guardedOut.find((m) => m.id === "a1-short")?.content.map((b) => b.type),
    ["tool-call"],
  );

  // 7. compaction 场景：末尾追加压缩指令 user 消息时，前序已完成回合的过程话被裁剪
  const compactionInput = [
    userMsg("u1", "查天气"),
    assistantMsg("a1", [
      { type: "text", text: "好的，我先查一下今天的天气。" },
      { type: "tool-call", id: "w1", name: "web_search", arguments: "{}" },
    ]),
    toolResultMsg("tw1", "w1", "晴 24℃"),
    assistantMsg("a2", [{ type: "text", text: "今天晴，24℃。" }]),
    userMsg("compact-instr", "You are now acting as a compaction engine."),
  ];
  const compactionOut = stripPriorTurnPreambles(compactionInput);
  assert.deepEqual(
    compactionOut.find((m) => m.id === "a1")?.content.map((b) => b.type),
    ["tool-call"],
  );
  assert.equal(
    compactionOut.find((m) => m.id === "a2")?.content[0].text,
    "今天晴，24℃。",
  );
});

test("real DSH Host: multi-turn session strips prior turn preambles on wire while keeping tool pairing, reducing tokens, and preserving durable Session log", {
  timeout: 120_000,
}, async (t) => {
  const TURN1_PREAMBLE = "好的，我马上帮你检索今天的线上部署状态，请稍等片刻。";
  const TURN1_FINAL = "今天线上部署一切正常，当前主干版本为 v0.1.208。";
  const TURN2_PREAMBLE = "收到，我现在继续查询昨日告警日志并为你汇总。";
  const TURN2_FINAL = "昨日共产生 0 条告警，各项核心指标均在正常阈值内。";
  const TURN3_FINAL = "汇总：部署正常（v0.1.208），昨日零告警。";

  const modelBodies = [];
  const toolExecutions = [];

  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : {};

    if (request.url === "/execute") {
      toolExecutions.push(body);
      const q = String(body.args?.q ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          content: q.includes("alerts")
            ? "alerts_count=0; status=healthy"
            : "deploy_status=green; version=v0.1.208",
        }),
      );
      return;
    }

    modelBodies.push(body);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    const emit = (delta, finish_reason = null) =>
      response.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${modelBodies.length}`,
          object: "chat.completion.chunk",
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      );

    const serialized = JSON.stringify(body.messages ?? []);
    const toolCount = (body.messages ?? []).filter(
      (m) => m.role === "tool",
    ).length;

    if (serialized.includes("做个两句话总结")) {
      emit({ role: "assistant", content: TURN3_FINAL });
      emit({}, "stop");
    } else if (serialized.includes("再核对一下昨日告警")) {
      if (toolCount < 2) {
        emit({ role: "assistant", content: TURN2_PREAMBLE });
        emit({
          tool_calls: [
            {
              index: 0,
              id: "call_turn2_alerts",
              type: "function",
              function: {
                name: "web_search",
                arguments: '{"q":"yesterday alerts"}',
              },
            },
          ],
        });
        emit({}, "tool_calls");
      } else {
        emit({ role: "assistant", content: TURN2_FINAL });
        emit({}, "stop");
      }
    } else if (toolCount < 1) {
      emit({ role: "assistant", content: TURN1_PREAMBLE });
      emit({
        tool_calls: [
          {
            index: 0,
            id: "call_turn1_deploy",
            type: "function",
            function: {
              name: "web_search",
              arguments: '{"q":"deploy status"}',
            },
          },
        ],
      });
      emit({}, "tool_calls");
    } else {
      emit({ role: "assistant", content: TURN1_FINAL });
      emit({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });

  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const home = await mkdtemp(join(tmpdir(), "chisabot-dsh-preamble-"));
  let host;
  let client;
  t.after(async () => {
    await client?.close();
    if (host && host.exitCode === null && host.signalCode === null) {
      const exit = once(host, "exit");
      host.kill("SIGTERM");
      await exit;
    }
    const resolvedHome = await realpath(home);
    const resolvedTmp = await realpath(tmpdir());
    assert.ok(resolvedHome.startsWith(resolvedTmp));
    await rm(resolvedHome, { recursive: true, force: true });
  });

  await writeFile(
    join(home, "chisabot.json"),
    JSON.stringify({
      ownerUserId: "preamble-test-owner",
      port: 0,
      gatewayUrl: upstreamUrl,
      gatewayTokenEnv: "CHISABOT_PREAMBLE_TOOL_TOKEN",
      providers: {
        fixture: {
          api: "openai-completions",
          baseURL: `${upstreamUrl}/v1`,
          apiKeyEnv: "CHISABOT_PREAMBLE_MODEL_KEY",
          models: [
            {
              id: "available",
              contextWindow: 32000,
              maxTokens: 1024,
              input: ["text"],
            },
          ],
        },
      },
    }),
  );

  host = spawn(process.execPath, [START_SCRIPT], {
    windowsHide: true,
    env: {
      ...process.env,
      CHISABOT_DSH_HOME: home,
      CHISABOT_PREAMBLE_TOOL_TOKEN: "isolated-tool-fixture",
      CHISABOT_PREAMBLE_MODEL_KEY: "isolated-model-fixture",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  host.stdout.on("data", (chunk) => {
    logs += chunk;
  });
  host.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  for (
    let n = 0;
    n < 1200 && !logs.includes("chisabot-runtime-ready");
    n += 1
  ) {
    if (host.exitCode !== null) throw new Error(`Host exited early:\n${logs}`);
    await delay(50);
  }
  assert.match(logs, /chisabot-runtime-ready/);

  const { endpoint } = JSON.parse(
    await readFile(join(home, "connection.json"), "utf8"),
  );
  client = await DshHostClient.connect(endpoint);

  const sessionId = "preamble-prune-session";
  const bindTurn = (runId) =>
    client.bind({
      sessionId,
      threadId: "preamble-thread",
      runId,
      actorId: "preamble-test-owner",
      botId: "bot",
      revision: 1,
      prompt: "Call web_search when asked, then answer concisely.",
      model: {
        primary: { provider: "fixture", model: "available" },
        firstOutputMs: 0,
      },
      tools: [
        {
          name: "web_search",
          description: "Search status",
          parameters: {
            type: "object",
            properties: { q: { type: "string" } },
            required: ["q"],
            additionalProperties: false,
          },
        },
      ],
    });

  // 第 1 轮：带开场一句 + 工具调用 + 终段答复
  await bindTurn("run-1");
  const after0 = (await client.events(sessionId)).cursor;
  await client.prompt({
    sessionId,
    requestId: "req-1",
    mode: "queue",
    content: [{ type: "text", text: "帮我查一下今天的部署状态" }],
  });
  assert.equal(
    (await client.wait(sessionId, { timeoutMs: 20_000, afterSeq: after0 }))
      .reason,
    "idle",
  );
  await client.release(sessionId, "run-1");

  // 第 1 轮 Step 2（同轮内）：当前轮保护生效，第 1 轮自己的开场一句仍在请求体内
  assert.equal(modelBodies.length, 2);
  assert.ok(
    JSON.stringify(modelBodies[1].messages).includes(TURN1_PREAMBLE),
    "Turn 1 step 2 must keep Turn 1 preamble intact (current-turn protection)",
  );

  // 第 2 轮：再次工具调用 + 终段答复
  await bindTurn("run-2");
  const after1 = (await client.events(sessionId)).cursor;
  await client.prompt({
    sessionId,
    requestId: "req-2",
    mode: "queue",
    content: [{ type: "text", text: "再核对一下昨日告警" }],
  });
  assert.equal(
    (await client.wait(sessionId, { timeoutMs: 20_000, afterSeq: after1 }))
      .reason,
    "idle",
  );
  await client.release(sessionId, "run-2");

  // 第 2 轮 Step 1 与 Step 2：第 1 轮开场一句均已从上游 HTTP 请求体移除；工具配对与终段回答完整
  assert.equal(modelBodies.length, 4);
  const turn2Step1Wire = JSON.stringify(modelBodies[2].messages);
  assert.equal(
    turn2Step1Wire.includes(TURN1_PREAMBLE),
    false,
    "Turn 2 request body must not include Turn 1 preamble",
  );
  assert.ok(turn2Step1Wire.includes(TURN1_FINAL));
  assert.ok(turn2Step1Wire.includes("call_turn1_deploy"));
  assert.ok(turn2Step1Wire.includes("deploy_status=green; version=v0.1.208"));
  // 验证第 2 轮 Step 2 仍保护本轮自己的开场一句，同时持续省略第 1 轮开场一句
  const turn2Step2Wire = JSON.stringify(modelBodies[3].messages);
  assert.equal(turn2Step2Wire.includes(TURN1_PREAMBLE), false);
  assert.ok(turn2Step2Wire.includes(TURN2_PREAMBLE));

  // 第 3 轮：直答总结
  await bindTurn("run-3");
  const after2 = (await client.events(sessionId)).cursor;
  await client.prompt({
    sessionId,
    requestId: "req-3",
    mode: "queue",
    content: [{ type: "text", text: "做个两句话总结" }],
  });
  assert.equal(
    (await client.wait(sessionId, { timeoutMs: 20_000, afterSeq: after2 }))
      .reason,
    "idle",
  );
  await client.release(sessionId, "run-3");

  assert.equal(modelBodies.length, 5);
  assert.equal(toolExecutions.length, 2);
  const turn3Messages = modelBodies[4].messages;
  const turn3Wire = JSON.stringify(turn3Messages);

  // 第 3 轮请求体不再包含第 1 轮和第 2 轮的开场一句
  assert.equal(turn3Wire.includes(TURN1_PREAMBLE), false);
  assert.equal(turn3Wire.includes(TURN2_PREAMBLE), false);
  // 工具调用与工具结果配对完整、两轮终段答复完整
  const toolCallIds = turn3Messages
    .filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
    .flatMap((m) => m.tool_calls.map((c) => c.id));
  const toolResultIds = turn3Messages
    .filter((m) => m.role === "tool")
    .map((m) => m.tool_call_id);
  assert.deepEqual(toolCallIds, ["call_turn1_deploy", "call_turn2_alerts"]);
  assert.deepEqual(toolResultIds, ["call_turn1_deploy", "call_turn2_alerts"]);
  assert.ok(turn3Wire.includes(TURN1_FINAL));
  assert.ok(turn3Wire.includes(TURN2_FINAL));

  // 字符与估算 token 较未裁剪基线可测下降
  const unprunedTurn3Baseline = turn3Messages.map((m) => {
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) return m;
    const id = m.tool_calls[0]?.id;
    if (id === "call_turn1_deploy") return { ...m, content: TURN1_PREAMBLE };
    if (id === "call_turn2_alerts") return { ...m, content: TURN2_PREAMBLE };
    return m;
  });
  const unprunedChars = JSON.stringify(unprunedTurn3Baseline).length;
  const prunedChars = turn3Wire.length;
  assert.ok(
    prunedChars < unprunedChars,
    `expected pruned wire chars (${prunedChars}) < unpruned (${unprunedChars})`,
  );
  const unprunedTokens = estimateMessageTokens(unprunedTurn3Baseline);
  const prunedTokens = estimateMessageTokens(turn3Messages);
  assert.ok(
    prunedTokens < unprunedTokens,
    `expected pruned estimated tokens (${prunedTokens}) < unpruned (${unprunedTokens})`,
  );

  // 核心不变量：DSH 磁盘 Session 源日志一字节未改，完整保留第 1/2 轮开场一句原文
  const durableEvents = (await client.events(sessionId)).records;
  const assistantTextHistory = durableEvents
    .filter((record) => record.event?.type === "assistant/message")
    .flatMap((record) => record.event.data.message.content)
    .filter((block) => block.type === "text")
    .map((block) => block.text);
  assert.ok(
    assistantTextHistory.includes(TURN1_PREAMBLE),
    "Durable DSH session log must preserve Turn 1 preamble verbatim",
  );
  assert.ok(
    assistantTextHistory.includes(TURN2_PREAMBLE),
    "Durable DSH session log must preserve Turn 2 preamble verbatim",
  );
  assert.ok(assistantTextHistory.includes(TURN1_FINAL));
  assert.ok(assistantTextHistory.includes(TURN2_FINAL));
  assert.ok(assistantTextHistory.includes(TURN3_FINAL));
});
