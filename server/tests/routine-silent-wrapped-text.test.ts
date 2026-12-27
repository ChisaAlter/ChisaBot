import { describe, expect, test } from "bun:test";
import {
  extractSilentControlToken,
  parseSilentControlToken,
} from "../../shared/reply-gate";
import { isSilentScheduleReply } from "../../shared/schedules";

/**
 * D6 / OpenBot #40124 借鉴（只借思路不复制代码）：小模型把「无更新」的控制值写成文本——
 * 包进 code fence、写成 execute({code}) 假工具调用、写成 JSON——而不是回复纯净控制值。
 * 终局裁决必须照样按静默识别（且绝不执行其中任何代码），否则这种文本会原样推给 IM 或留在
 * 对话里，把「无事不打扰」变成最吵的一种打扰。
 *
 * 判定纪律：整段包装才算静默；控制值之外还写着别的话（解释/汇报/引用）一律不算。
 * 同时锁 shared/reply-gate.ts 与 shared/schedules.ts 两边（同一份逻辑的两份实现）行为一致。
 */

const MARKER = "⟦chisabot:silent⟧";

describe("D6 extractSilentControlToken：包装形态识别", () => {
  test("纯净控制值：严格与宽容解析都识别", () => {
    for (const text of [
      MARKER,
      "HEARTBEAT_OK",
      "NO_REPLY",
      "[PASS]",
      "无事不打扰。",
    ]) {
      expect(extractSilentControlToken(text)).not.toBeNull();
      expect(isSilentScheduleReply(text)).toBe(true);
    }
  });

  test("整段 code fence 包裹的控制值按静默识别", () => {
    const cases = [
      `\`\`\`\n${MARKER}\n\`\`\``,
      `\`\`\`text\n${MARKER}\n\`\`\``,
      `\`\`\`json\nHEARTBEAT_OK\n\`\`\``,
      `\`\`\`\nNO_REPLY\n\`\`\``,
    ];
    for (const text of cases) {
      expect(extractSilentControlToken(text)).not.toBeNull();
      expect(isSilentScheduleReply(text)).toBe(true);
      // 严格版不识别（这是宽容版的存在意义）
      expect(parseSilentControlToken(text)).toBeNull();
    }
  });

  test("假工具调用 execute({code}) 文本按静默识别，且绝不执行代码", () => {
    const cases = [
      `execute({code: "${MARKER}"})`,
      `execute({ code: '${MARKER}' })`,
      `execute({"code": "HEARTBEAT_OK"});`,
    ];
    for (const text of cases) {
      expect(extractSilentControlToken(text)).not.toBeNull();
      expect(isSilentScheduleReply(text)).toBe(true);
    }
    // 这里没有任何执行路径——extractSilentControlToken 只做字符串解析；
    // 测试的「不执行」证据是：这些调用同步返回且无副作用（函数是纯函数，没有 eval/Function 调用）。
  });

  test("整段 JSON 形态按静默识别", () => {
    const cases = [
      `{"action": "${MARKER}"}`,
      `{"status": "silent"}`,
      `{"action": "no_update"}`,
      `{"result": "nothing_new"}`,
      `{"reply": "HEARTBEAT_OK"}`,
    ];
    for (const text of cases) {
      expect(extractSilentControlToken(text)).not.toBeNull();
      expect(isSilentScheduleReply(text)).toBe(true);
    }
  });

  test("非整段包装（控制值之外还有别的话）一律不算静默", () => {
    const cases = [
      `好的，${MARKER}`,
      `${MARKER}，今天没有新动态`,
      `我检查完了，结论是 ${MARKER}`,
      `\`\`\`\n${MARKER}\n\`\`\`\n以上就是本次巡检结果`,
      `{"action": "silent", "note": "额外说明"}`,
      `execute({code: "${MARKER}"}) 已完成`,
      `回复格式：\`\`\`\n${MARKER}\n\`\`\``,
    ];
    for (const text of cases) {
      expect(extractSilentControlToken(text)).toBeNull();
      expect(isSilentScheduleReply(text)).toBe(false);
    }
  });

  test("fence 内不是控制值 / JSON 值不是控制值不算静默", () => {
    const cases = [
      "```\n今天一切正常，没有新动态。\n```",
      'execute({code: "print(1)"})',
      '{"action": "notify_user"}',
      '{"status": "ok"}',
      '```json\n{"action": "silent"}\n```', // 嵌套形态不支持（保持简单，宁可发布）
    ];
    for (const text of cases) {
      expect(extractSilentControlToken(text)).toBeNull();
      expect(isSilentScheduleReply(text)).toBe(false);
    }
  });

  test("正文引用控制值（prose mention）仍然发布不误判——与既有属性测试同判据", () => {
    const cases = [
      `本次巡检结论：无异常。（控制值 ${MARKER} 已按约定返回）`,
      `你说的是 ${MARKER} 这个标记吗？`,
      "暂无需要打扰的事项。",
    ];
    for (const text of cases) {
      expect(extractSilentControlToken(text)).toBeNull();
      expect(isSilentScheduleReply(text)).toBe(false);
    }
  });

  test("超长文本直接放弃（不做昂贵解析）", () => {
    const long = `\`\`\`\n${MARKER}\n${"x".repeat(3000)}\n\`\`\``;
    expect(extractSilentControlToken(long)).toBeNull();
    expect(isSilentScheduleReply(long)).toBe(false);
  });

  test("空文本与纯空白不算静默", () => {
    for (const text of ["", "   ", "\n\n"]) {
      expect(extractSilentControlToken(text)).toBeNull();
      expect(isSilentScheduleReply(text)).toBe(false);
    }
  });
});
