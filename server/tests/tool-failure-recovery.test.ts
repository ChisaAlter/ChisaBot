import { expect, test } from "bun:test";
import { type BaseEvent, EventType } from "@ag-ui/client";
import { Observable } from "rxjs";
import { guaranteeFinalAnswer } from "../src/agents/final-answer-guard";
import {
  failureReplyRecovered,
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

test("中间步骤失败后模型改用其他工具成功推进并产出完整实质回复：不误挂「抱歉，这一轮没能完成」", async () => {
  const events = await collect([
    call("c1", "web_fetch"),
    result("c1", `${REFUSAL_MARKER} 读取失败：HTTP 403 拒绝访问`),
    call("c2", "web_search"),
    result("c2", JSON.stringify({ results: [{ title: "Liquid Glass 介绍" }] })),
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-ok",
      delta:
        "我已经通过联网搜索查到了完整资料：Liquid Glass 是新一代半透明界面设计语言，强调层次感和动态光影折射。",
    } as BaseEvent,
    finish(),
  ]);
  const answer = assistantText(events);
  expect(answer).toContain("半透明界面设计语言");
  expect(answer).not.toContain("抱歉，这一轮没能完成");
});

test("预期内的前置探测失败后模型清楚解释并完成后续步骤：不误挂「抱歉，这一轮没能完成」", async () => {
  const events = await collect([
    call("c1", "device_read_file"),
    result("c1", "Error: ENOENT: no such file or directory"),
    call("c2", "device_write_file"),
    result("c2", JSON.stringify({ ok: true, path: "/etc/app.json" })),
    call("c3", "device_run_shell"),
    result("c3", JSON.stringify({ exitCode: 0, stdout: "healthy" })),
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-expected",
      delta:
        "一开始读取旧配置时文件不存在（首次初始化属预期情况），随后我已写入默认配置并启动校验成功，目前服务运行正常。",
    } as BaseEvent,
    finish(),
  ]);
  const answer = assistantText(events);
  expect(answer).toContain("服务运行正常");
  expect(answer).not.toContain("抱歉，这一轮没能完成");
});

test("中间步骤失败后虽有后续工具执行，但模型停留在未完成失败陈述或敷衍占位：仍补兜底", async () => {
  const eventsStillFailing = await collect([
    call("c1", "device_open"),
    result("c1", offline),
    call("c2", "device_list"),
    result("c2", JSON.stringify({ devices: [] })),
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-still-bad",
      delta: "虽然我查了设备列表，但书房电脑还是连不上。",
    } as BaseEvent,
    finish(),
  ]);
  expect(assistantText(eventsStillFailing)).toContain("抱歉，这一轮没能完成");

  const eventsFiller = await collect([
    call("c1", "device_open"),
    result("c1", offline),
    call("c2", "device_list"),
    result("c2", JSON.stringify({ devices: [] })),
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m-filler",
      delta: "好的。",
    } as BaseEvent,
    finish(),
  ]);
  expect(assistantText(eventsFiller)).toContain("抱歉，这一轮没能完成");
});

test("failureReplyRecovered 单元测试边界：区分真实恢复、静默与未完成", () => {
  expect(
    failureReplyRecovered({
      replyAfterTools: "",
      subsequentSuccesses: 2,
    }),
  ).toBe(false);
  expect(
    failureReplyRecovered({
      replyAfterTools: "已保存完毕。",
      replyAfterFailure:
        "原链接无法直接打开，但我已改用搜索获取全文并总结如下：核心结论 A/B/C。已保存完毕。",
      subsequentSuccesses: 2,
    }),
  ).toBe(true);
  expect(
    failureReplyRecovered({
      replyAfterTools: "没有可用设备。",
      subsequentSuccesses: 1,
    }),
  ).toBe(false);
});
