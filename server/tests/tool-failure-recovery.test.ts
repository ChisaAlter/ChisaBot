import { expect, test } from "bun:test";
import { type BaseEvent, EventType } from "@ag-ui/client";
import { Observable } from "rxjs";
import { guaranteeFinalAnswer } from "../src/agents/final-answer-guard";
import {
  finalAnswerForFailure,
  toolFailureGuidance,
  toolFailureOf,
  withToolFailureRecovery,
} from "../src/agents/tool-failure-recovery";
import { REFUSAL_MARKER } from "../src/plugins/tools";

function collect(input: BaseEvent[]): Promise<BaseEvent[]> {
  const output: BaseEvent[] = [];
  return new Promise((resolve, reject) =>
    guaranteeFinalAnswer(
      new Observable<BaseEvent>((subscriber) => {
        for (const event of input) subscriber.next(event);
        subscriber.complete();
      }),
    ).subscribe({
      next: (event) => output.push(event),
      error: reject,
      complete: () => resolve(output),
    }),
  );
}

function call(id: string, name: string): BaseEvent {
  return {
    type: EventType.TOOL_CALL_START,
    toolCallId: id,
    toolCallName: name,
  } as BaseEvent;
}

function result(id: string, content: string): BaseEvent {
  return {
    type: EventType.TOOL_CALL_RESULT,
    toolCallId: id,
    content: JSON.stringify(content),
  } as BaseEvent;
}

function finish(): BaseEvent {
  return {
    type: EventType.RUN_FINISHED,
    threadId: "thread",
    runId: "run",
  } as BaseEvent;
}

function assistantText(events: BaseEvent[]): string {
  return events
    .filter(
      (event) =>
        event.type === EventType.TEXT_MESSAGE_CONTENT ||
        event.type === EventType.TEXT_MESSAGE_CHUNK,
    )
    .map((event) => String((event as { delta?: unknown }).delta ?? ""))
    .join("");
}

const offline = `${REFUSAL_MARKER} 「书房电脑」当前离线（最后在线：24 分钟前），这一步没有执行。\n下一步：请在这台电脑上打开 ChisaBot 桌面客户端，等托盘图标变蓝后再试。`;

test("toolFailureGuidance 从失败结果给出步骤名、原因和具体下一步", () => {
  const failure = toolFailureOf("device_open", offline);
  expect(failure).toMatchObject({ name: "device_open" });
  const guidance = toolFailureGuidance(failure ? [failure] : []);
  expect(guidance).toContain("步骤「在用户的电脑上打开网址 / 文件」");
  expect(guidance).toContain("失败原因：「书房电脑」当前离线");
  expect(guidance).toContain("打开 ChisaBot 桌面客户端");
  expect(guidance).toContain("重新登记这台电脑");
  expect(guidance).toContain("不要只说「工具没加载」「设备离线」");
});

test("withToolFailureRecovery 只追加失败结果，成功结果与重复包装保持不变", () => {
  const ok = JSON.stringify({ ok: true });
  expect(withToolFailureRecovery("device_open", ok)).toBe(ok);
  const once = withToolFailureRecovery("device_open", offline);
  expect(once).toContain("【系统提示：工具失败恢复】");
  expect(withToolFailureRecovery("device_open", once)).toBe(once);
});

test("非设备超时失败的兜底答复包含原因和可执行下一步", () => {
  const answer = finalAnswerForFailure({
    name: "web_fetch",
    reason: "读取失败：请求超时",
  });
  expect(answer).toContain("读取网页");
  expect(answer).toContain("请求超时");
  expect(answer).toContain("再发一次");
  expect(answer).toContain("网页正文或关键截图");
});

test("设备操作失败后只做了诊断性 device_list：空答复仍按离线失败补最终答案", async () => {
  const events = await collect([
    call("c1", "device_open"),
    result("c1", offline),
    call("c2", "device_list"),
    result("c2", JSON.stringify({ devices: [] })),
    finish(),
  ]);
  const answer = assistantText(events);
  expect(answer).toContain("打开网址 / 文件");
  expect(answer).toContain("书房电脑");
  expect(answer).toContain("离线");
  expect(answer).toContain("打开 ChisaBot 桌面客户端");
  expect(answer).toContain("重新登记这台电脑");
});

test("同一工具之后成功重试：旧失败不再触发工具失败兜底", async () => {
  const events = await collect([
    call("c1", "web_fetch"),
    result("c1", `${REFUSAL_MARKER} 读取失败：请求超时`),
    call("c2", "web_fetch"),
    result("c2", "标题：示例\n正文"),
    finish(),
  ]);
  expect(assistantText(events)).toBe("");
});

test("诊断成功之后只留下半截离线事实：补充下一步而不是让半截事实收尾", async () => {
  const bare = {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: "m1",
    delta: "书房电脑现在离线（最后在线：24 分钟前），设备工具用不了。",
  } as BaseEvent;
  const events = await collect([
    call("c1", "device_open"),
    result("c1", offline),
    call("c2", "device_list"),
    result("c2", JSON.stringify({ devices: [] })),
    bare,
    finish(),
  ]);
  const answer = assistantText(events);
  expect(answer).toContain("设备工具用不了");
  expect(answer).toContain("打开 ChisaBot 桌面客户端");
  expect(answer).toContain("重新登记这台电脑");
});
