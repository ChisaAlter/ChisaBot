import { describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { lastValueFrom, of, toArray } from "rxjs";
import { WORK_STYLE_GUIDANCE } from "../../shared/bot-prompt";
import { defaultCapabilities } from "../../shared/devices";
import {
  answerFirstGuidance,
  answerFirstObligation,
  type AnswerFirstMessage,
} from "../src/agents/answer-first";
import { deviceGuidance } from "../src/devices/tools";
import { PersonalMemoryMiddleware } from "../src/memory/tools";
import { VAULT_GUIDANCE } from "../src/vault/service";

const offlineDevice = {
  id: "dev_offline",
  name: "书房电脑",
  platform: "linux",
  osVersion: null,
  paused: false,
  capabilities: defaultCapabilities(),
  lastSeenAt: new Date(Date.now() - 24 * 60_000).toISOString(),
};

const user = (content: unknown, id: string): AnswerFirstMessage => ({
  id,
  role: "user",
  content,
});
const assistant = (content: string, id: string): AnswerFirstMessage => ({
  id,
  role: "assistant",
  content,
});

class CaptureAgent extends AbstractAgent {
  readonly requests: RunAgentInput[] = [];
  run(input: RunAgentInput) {
    this.requests.push(input);
    return of<BaseEvent>({
      type: EventType.RUN_STARTED,
      runId: input.runId,
      threadId: input.threadId,
    });
  }
}

async function captureMiddlewareInput(messages: RunAgentInput["messages"]) {
  const agent = new CaptureAgent({ agentId: "bot" });
  await lastValueFrom(
    new PersonalMemoryMiddleware("bot", async () => "")
      .run(
        {
          runId: "run",
          threadId: "thread",
          messages,
          context: [],
          tools: [],
          state: {},
          forwardedProps: {},
        },
        agent,
      )
      .pipe(toArray()),
  );
  return agent.requests[0];
}

describe("answer-first thread obligation", () => {
  test("本地进程存活问题不会被设备离线背景改写为用户电脑在线状态", () => {
    const standingDeviceGuidance = deviceGuidance([offlineDevice], () => false);
    const messages: AnswerFirstMessage[] = [
      {
        id: "standing-device",
        role: "system",
        content: standingDeviceGuidance,
      },
      user("你本地的 Devin helper 还在跑吗？", "u1"),
      {
        id: "tool-offline",
        role: "tool",
        content: "书房电脑 offline，last connected 24 minutes ago",
      },
    ];

    const obligation = answerFirstObligation(messages);
    expect(obligation.currentAsk).toContain("Devin helper 还在跑吗");
    expect(obligation.currentAsk).not.toContain("书房电脑");
    expect(obligation.localAmbiguity).toBe(true);

    const guidance = answerFirstGuidance(messages);
    expect(guidance).toContain("你本地的 Devin helper 还在跑吗");
    expect(guidance).toContain("不一定是用户电脑");
    expect(guidance).toContain("不要默认改答成用户电脑是否在线");
  });

  test("obligation 经中间件每轮放到模型实际看到的消息里，并压过离线设备背景前的位置", async () => {
    const request = await captureMiddlewareInput([
      {
        id: "standing-device",
        role: "system",
        content: deviceGuidance([offlineDevice], () => false),
      },
      { id: "u1", role: "user", content: "你本地的 Devin helper 还在跑吗？" },
    ]);

    const obligationIndex = request?.messages.findIndex(
      (message) => message.id === "chisabot:answer-first",
    );
    const userIndex = request?.messages.findIndex(
      (message) => message.id === "u1",
    );
    const standingIndex = request?.messages.findIndex(
      (message) => message.id === "standing-device",
    );
    expect(obligationIndex).toBeGreaterThanOrEqual(0);
    expect(userIndex).toBeGreaterThanOrEqual(0);
    expect(standingIndex).toBeGreaterThanOrEqual(0);
    expect(obligationIndex).toBeLessThan(userIndex ?? -1);
    expect(obligationIndex).toBeLessThan(standingIndex ?? -1);
    const injected = String(
      request?.messages[obligationIndex ?? -1]?.content ?? "",
    );
    expect(injected).toContain("Devin helper 还在跑吗");
    expect(injected).toContain("先解决这件事");
  });

  test("用户纠正争辩时，仍然把上一轮要做的修改作为当前要先处理的事", () => {
    const messages: AnswerFirstMessage[] = [
      user("把 Max 登录态切到工作账号，别影响其他账号。", "u1"),
      assistant("我拿不到桌面端凭证，你先告诉我邮箱。", "a1"),
      user("别辩解了，按我刚才说的做。", "u2"),
    ];

    const obligation = answerFirstObligation(messages);
    expect(obligation.correcting).toBe(true);
    expect(obligation.currentAsk).toContain("把 Max 登录态切到工作账号");
    const guidance = answerFirstGuidance(messages);
    expect(guidance).toContain("把 Max 登录态切到工作账号");
    expect(guidance).toContain("不要先辩解");
    expect(guidance).toContain("不要转移话题");
  });

  test("已经提供的网关地址和凭据只标记类型、不复述值，并明确禁止再问有没有", () => {
    const endpoint = "https://gateway-unit.test/v1";
    const secret = "sk-test-cb152-not-a-real-key-000000";
    const messages: AnswerFirstMessage[] = [
      user(`网关地址：${endpoint}\nkey：${secret}`, "u1"),
      assistant("我还没有配置完成。", "a1"),
      user(`现在就用 ${endpoint} 和 ${secret} 把它配置好。`, "u2"),
    ];

    const obligation = answerFirstObligation(messages);
    expect(obligation.artifacts).toContain("credential");
    expect(obligation.artifacts).toContain("endpoint");

    const guidance = answerFirstGuidance(messages);
    expect(guidance).toContain("线程中已经提供");
    expect(guidance).toContain("凭据");
    expect(guidance).toContain("接口地址");
    expect(guidance).toContain("不要问“有没有”");
    expect(guidance).toContain("不要复述或泄露其中的值");
    expect(guidance).not.toContain(secret);
    expect(guidance).not.toContain(endpoint);
  });

  test("用户引用原问题并指出漏答时，当前问题取被引用的原问题", () => {
    const original = "你本地 devin 还在吧？";
    const messages: AnswerFirstMessage[] = [
      user(original, "u1"),
      assistant("你的电脑现在离线。", "a1"),
      user(`> ${original}\n你刚才的回答完全没按这个问题来。`, "u2"),
    ];

    const obligation = answerFirstObligation(messages);
    expect(obligation.correcting).toBe(true);
    expect(obligation.artifacts).toContain("quoted-question");
    expect(obligation.currentAsk).toBe(original);
    expect(answerFirstGuidance(messages)).toContain("被引用的原问题");
  });

  test("消息里的附件也作为已提供材料标记，而不是继续索要", () => {
    const obligation = answerFirstObligation([
      user(
        [
          { type: "text", text: "看看这张截图里报错是什么。" },
          {
            type: "image",
            source: { type: "url", value: "/api/attachments/att-1" },
            metadata: { attachmentId: "att-1" },
          },
        ],
        "u1",
      ),
    ]);
    expect(obligation.artifacts).toContain("attachment");
    expect(answerFirstGuidance([])).toContain("本轮最后一条用户消息");
  });
});

describe("standing guidance matches the structural rule", () => {
  test("离线设备指导明确不接管本地进程或你这边环境的问题", () => {
    const guidance = deviceGuidance([offlineDevice], () => false);
    expect(guidance).toContain(
      "only about reaching the person's linked computers",
    );
    expect(guidance).toContain(
      "your own environment or a process on your side",
    );
    expect(guidance).toContain("do not answer it as a PC-online question");
  });

  test("保险箱指导承认聊天里已贴的材料，但安全路径不变", () => {
    expect(VAULT_GUIDANCE).toContain("已经把密钥贴");
    expect(VAULT_GUIDANCE).toContain("不要问「你有没有");
    expect(VAULT_GUIDANCE).toContain("提醒他去重置");
    expect(VAULT_GUIDANCE).toContain("vault_request_secret");
  });

  test("长期说话方式明确要求先答当前问题、解决而不是争辩、不重复索要", () => {
    expect(WORK_STYLE_GUIDANCE).toContain("回答用户当前问的这件事本身");
    expect(WORK_STYLE_GUIDANCE).toContain("不要先辩解");
    expect(WORK_STYLE_GUIDANCE).toContain("不要重复索要用户已经提供的信息");
  });
});
