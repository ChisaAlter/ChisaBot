import { describe, expect, test } from "bun:test";
import { isMediaOnly, splitBubbles } from "../../shared/chat-bubbles";
import { compactTurns } from "../src/components/channels/chat-transcript";
import { workCallFailed } from "../src/lib/chat/work-steps";

/**
 * DESIGN.md §93 / §123 / §168：思考与干活胶囊只在思考、干活或无回答失败时出现于对话顶部——
 * 一旦该轮产出可见回答并结束，顶部 `WorkRow` 收起（`quiet: true`），过程细节转入 `turnWork` 由页脚按钮按需展开；
 * 只有图片的段不画空气泡。
 * 复现 2026-10-16 18:39 用户那一轮：「k看我当前的电脑」→ 开场一句 → device_list → device_screenshot → 「这是你当前在线的 …屏幕：」+ 截图。
 */
type Item = Parameters<typeof compactTurns>[0][number];
const user = (id: string, text: string): Item =>
  ({ kind: "text", id, role: "user", text }) as Item;
const bot = (id: string, text: string): Item =>
  ({ kind: "text", id, role: "assistant", text }) as Item;
const call = (
  id: string,
  name: string,
  result: string | undefined = '"{\\"ok\\":true}"',
  args: Record<string, unknown> = {},
): Item =>
  ({
    kind: "tool",
    id,
    toolCall: {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    ...(result === undefined ? {} : { result }),
  }) as Item;

const LEAD = "我来查看你当前在线电脑的屏幕；如果有多台在线，会先确认设备列表。";
const SHOT_URL =
  "/api/devices/dev_d92955affc754d90b8be/screenshots/4742d801-cbce-4ee5-842a-af7c7e03b153";
const ANSWER = `这是你当前在线的 **DESKTOP-ES2O7G4** 屏幕：\n\n![当前电脑截图](${SHOT_URL})`;
const DEVICES = JSON.stringify(
  JSON.stringify({
    devices: [
      {
        deviceId: "dev_d92955affc754d90b8be",
        name: "DESKTOP-ES2O7G4",
        online: true,
      },
    ],
  }),
);
const SHOT = JSON.stringify(
  JSON.stringify({
    format: "png",
    width: 1600,
    height: 670,
    url: SHOT_URL,
    bytes: 796776,
  }),
);

const userTurn = (extra: Item[] = []): Item[] => [
  user("u1", "k看我当前的电脑"),
  bot("a1", LEAD),
  call("t1", "device_list", DEVICES),
  call("t2", "device_screenshot", SHOT, {
    deviceId: "dev_d92955affc754d90b8be",
  }),
  ...extra,
];

describe("2A / 统一 TurnTimeline 单过程槽（所有回合单一 30px 默认收起时间线 + 页脚受控联动）", () => {
  test("用户那一轮：做完有正文回答后单一 TurnTimeline 留位（quiet=false 默认收起）并同步 turnWork，正文与开场话稳定不撤回，仅终段挂操作栏", () => {
    const compact = compactTurns(
      [...userTurn(), bot("a2", ANSWER)],
      false,
      new Set(),
    );
    expect(compact.work.get("t1")?.quiet).toBe(false);
    expect(compact.work.get("t1")?.live).toBe(false);
    expect(compact.turnWork.get("a2")?.calls.map((c) => c.name)).toEqual([
      "device_list",
      "device_screenshot",
    ]);
    expect(compact.hidden.has("a1")).toBe(false);
    expect(compact.tone.get("a2")).toBe("final");
    expect(compact.hidden.has("a2")).toBe(false);
    expect(compact.endsResponse.has("a1")).toBe(false);
    expect(compact.endsResponse.has("a2")).toBe(true);
    expect(compact.work.get("t1")?.calls.map((c) => c.name)).toEqual([
      "device_list",
      "device_screenshot",
    ]);
  });

  test("还在跑：过程槽处于 live 态，开场正文稳定保留不被事后压扁", () => {
    const compact = compactTurns(userTurn(), true, new Set());
    expect(compact.work.get("t1")?.live).toBe(true);
    expect(compact.work.get("t1")?.quiet).toBe(false);
    expect(compact.hidden.has("a1")).toBe(false);
  });

  test("开场一句还没调工具：照旧露着（可能就是正在写的回答）", () => {
    const compact = compactTurns(
      [user("u1", "k看我当前的电脑"), bot("a1", LEAD)],
      true,
      new Set(),
    );
    expect(compact.hidden.has("a1")).toBe(false);
  });

  test("跑完了但没有看得见的回答（出错 / 中断）：过程槽保留可点开排查，下面挂「这一轮没有回答」", () => {
    const compact = compactTurns(userTurn(), false, new Set());
    expect(compact.work.get("t1")?.quiet).toBe(false);
    expect(compact.work.get("t1")?.answered).toBe(false);
    expect(compact.noAnswerAfter.get("t2")).toEqual({ last: true });
  });

  test("被停掉的一轮过程槽保留可回看，已有完整回答同步写入 turnWork 供页脚联动", () => {
    const withAnswer = compactTurns(
      [...userTurn(), bot("a2", ANSWER)],
      false,
      new Set(["u1"]),
    );
    expect(withAnswer.work.get("t1")?.quiet).toBe(false);
    expect(withAnswer.turnWork.get("a2")?.calls).toHaveLength(2);
    expect(
      compactTurns(userTurn(), false, new Set(["u1"])).work.get("t1")?.quiet,
    ).toBe(false);
    expect(
      compactTurns(userTurn(), true, new Set()).work.get("t1")?.quiet,
    ).toBe(false);
  });

  test("做完有回答：无论成功或曾失败，统一保留单一默认折叠过程槽（quiet=false）并同步 turnWork", () => {
    for (const bad of [
      '"Refused. 设备离线 可用设备：…"',
      '"This call produced no result: the surface was interrupted before it could answer. Do not assume it succeeded."',
      JSON.stringify(JSON.stringify({ error: "设备离线" })),
    ]) {
      const items = [
        user("u1", "看电脑"),
        bot("a1", LEAD),
        call("t1", "device_list", DEVICES),
        call("t2", "device_screenshot", bad),
        bot("a2", ANSWER),
      ];
      const compact = compactTurns(items, false, new Set());
      expect(compact.work.get("t1")?.quiet).toBe(false);
      expect(compact.turnWork.get("a2")?.calls).toHaveLength(2);
    }
  });

  test("多步搜索、命令与文件操作：结束后统一保持单一默认折叠时间线并同步 turnWork", () => {
    const web = [
      user("u1", "查"),
      call("t1", "web_search"),
      call("t2", "web_fetch"),
      bot("a2", "好了"),
    ];
    const webCompact = compactTurns(web, false, new Set());
    expect(webCompact.work.get("t1")?.quiet).toBe(false);
    expect(webCompact.turnWork.get("a2")?.calls).toHaveLength(2);
    for (const name of [
      "device_run_shell",
      "device_write_file",
      "device_input",
      "memory_save",
    ]) {
      const items = [
        user("u1", "做"),
        call("t1", "device_list", DEVICES),
        call("t2", name),
        bot("a2", "好了"),
      ];
      const compact = compactTurns(items, false, new Set());
      expect(compact.work.get("t1")?.quiet).toBe(false);
      expect(compact.turnWork.get("a2")).toBeDefined();
    }
  });

  test("超过 3 步：运行中、无回答与有回答统一由单一时间线槽承载并同步 turnWork", () => {
    const items = [
      user("u1", "看"),
      call("t1", "device_list"),
      call("t2", "device_system_info"),
      call("t3", "device_list_files"),
      call("t4", "device_read_file"),
      bot("a2", "好了"),
    ];
    const done = compactTurns(items, false, new Set());
    expect(done.work.get("t1")?.quiet).toBe(false);
    expect(done.turnWork.get("a2")?.calls).toHaveLength(4);
    expect(compactTurns(items, true, new Set()).work.get("t1")?.quiet).toBe(
      false,
    );
    expect(
      compactTurns(items.slice(0, 5), false, new Set()).work.get("t1")?.quiet,
    ).toBe(false);
  });

  test("准备动作（看技能）不算锚点，过程槽挂在首个真实干活工具上并同步 turnWork", () => {
    const items = [
      user("u1", "看"),
      call("s1", "skill_list"),
      call("t1", "device_screenshot", SHOT),
      bot("a2", ANSWER),
    ];
    const compact = compactTurns(items, false, new Set());
    expect(compact.work.get("t1")?.quiet).toBe(false);
    expect(compact.turnWork.get("a2")?.calls.map((c) => c.name)).toContain(
      "device_screenshot",
    );
  });

  test("跑命令的一轮与有失败的一轮：步骤完整记录在单槽与 turnWork 中", () => {
    const command = [
      user("u1", "装 Claude Code"),
      call(
        "c1",
        "computer_run_command",
        JSON.stringify(JSON.stringify({ exitCode: 0, stdout: "done" })),
      ),
      call(
        "c2",
        "computer_run_command",
        JSON.stringify(JSON.stringify({ exitCode: 0 })),
      ),
      bot("a2", "装好了：版本 2.1.303"),
    ];
    const compact = compactTurns(command, false, new Set());
    expect(compact.work.get("c1")?.quiet).toBe(false);
    expect(compact.work.get("c1")?.calls.map((c) => c.name)).toEqual([
      "computer_run_command",
      "computer_run_command",
    ]);
    expect(compact.turnWork.get("a2")?.calls.map((c) => c.name)).toEqual([
      "computer_run_command",
      "computer_run_command",
    ]);
    const failed = [
      user("u1", "装 Claude Code"),
      call(
        "c1",
        "computer_run_command",
        JSON.stringify(JSON.stringify({ exitCode: 0 })),
      ),
      call(
        "c2",
        "computer_run_command",
        "Error: signal is aborted without reason",
      ),
      bot("a2", "没装成。"),
    ];
    const failedCompact = compactTurns(failed, false, new Set());
    expect(failedCompact.work.get("c1")?.quiet).toBe(false);
    expect(failedCompact.turnWork.get("a2")?.calls).toHaveLength(2);
  });

  test("workCallFailed", () => {
    expect(workCallFailed(undefined)).toBe(true);
    expect(workCallFailed(DEVICES)).toBe(false);
    expect(workCallFailed(SHOT)).toBe(false);
    expect(workCallFailed('"Refused. no"')).toBe(true);
    expect(workCallFailed("Error: boom")).toBe(true);
    expect(workCallFailed('{"ok":false}')).toBe(true);
    expect(workCallFailed('{"ok":true,"note":"error handling is fine"}')).toBe(
      false,
    );
    expect(workCallFailed('"The vendor reported an error: 500"')).toBe(true);
  });
});

describe("只有图片的段不画空气泡（§93.2）", () => {
  test("用户那条回答：只剩引导句一个气泡（图片在下面的图片卡里）", () => {
    const segs = splitBubbles(ANSWER);
    expect(segs.map((s) => s.text)).toEqual([
      "这是你当前在线的 **DESKTOP-ES2O7G4** 屏幕：",
    ]);
  });
  test("流式写到一半的图片也不出空气泡", () => {
    expect(
      splitBubbles("这是屏幕：\n\n![当前电脑截图](/api/dev").map((s) => s.text),
    ).toEqual(["这是屏幕："]);
    expect(splitBubbles("这是屏幕：\n\n![当前").map((s) => s.text)).toEqual([
      "这是屏幕：",
    ]);
  });
  test("isMediaOnly", () => {
    expect(isMediaOnly(`![a](${SHOT_URL})`)).toBe(true);
    expect(isMediaOnly(`![a](/x.png)\n![b](/y.png)`)).toBe(true);
    expect(isMediaOnly('<img src="/x.png">')).toBe(true);
    expect(isMediaOnly(`看这张 ![a](/x.png)`)).toBe(false);
    expect(isMediaOnly("好的！")).toBe(false);
  });
});
