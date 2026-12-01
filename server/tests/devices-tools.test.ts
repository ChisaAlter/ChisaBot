import { describe, expect, test } from "bun:test";
import { defaultCapabilities } from "../../shared/devices";
import type { DeviceHub } from "../src/devices/hub";
import type { DeviceRecord, DeviceStore } from "../src/devices/store";
import {
  agoText,
  deviceGuidance,
  deviceTools,
  resolveDevice,
} from "../src/devices/tools";
import { toolCarriedGuidance } from "../src/plugins/tools";

function record(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev_1",
    ownerUserId: "u1",
    name: "书房电脑",
    platform: "win32",
    osVersion: null,
    hostname: "STUDY",
    arch: "x64",
    clientVersion: "0.1.0",
    capabilities: { ...defaultCapabilities(), clipboard: "allow" },
    allowedRoots: [],
    paused: false,
    revoked: false,
    lastSeenAt: null,
    lastIp: null,
    createdAt: new Date().toISOString(),
    // 旧的按机器人授权：空列表也不影响使用。
    botIds: [],
    lastUsedBy: null,
    tokenHash: "x",
    ...overrides,
  };
}

function harness(devices: DeviceRecord[], online: string[]) {
  const calls: Array<{ deviceId: string; botId: string; operation: string }> =
    [];
  const store = {
    get: async (id: string) =>
      devices.find((device) => device.id === id) ?? null,
    forOwner: async (owner: string) =>
      devices.filter(
        (device) => device.ownerUserId === owner && !device.revoked,
      ),
  } as unknown as DeviceStore;
  const hub = {
    isOnline: (id: string) => online.includes(id),
    invoke: async (input: {
      device: DeviceRecord;
      operation: string;
      bot: { id: string };
    }) => {
      calls.push({
        deviceId: input.device.id,
        botId: input.bot.id,
        operation: input.operation,
      });
      return { ok: true, device: input.device.id };
    },
  } as unknown as DeviceHub;
  const toolsFor = (botId: string, actorId = "u1") =>
    deviceTools({
      store,
      hub,
      botId,
      actorId,
      devices: devices.filter((d) => online.includes(d.id)),
    });
  return { calls, store, hub, toolsFor };
}

describe("device tools are shared by every bot of the owner", () => {
  test("two different bots get the same device and can both use it", async () => {
    const { calls, toolsFor } = harness([record()], ["dev_1"]);
    for (const botId of ["bot-a", "bot-b"]) {
      const tools = toolsFor(botId);
      expect(tools.map((tool) => tool.name)).toContain("device_clipboard");
      const list = JSON.parse(String(await tools[0]!.execute({})));
      expect(list.devices.map((d: { deviceId: string }) => d.deviceId)).toEqual(
        ["dev_1"],
      );
      // 只有一台在线：deviceId 可以省略。
      await tools
        .find((tool) => tool.name === "device_clipboard")!
        .execute({ action: "read" });
    }
    expect(calls).toEqual([
      { deviceId: "dev_1", botId: "bot-a", operation: "clipboard_read" },
      { deviceId: "dev_1", botId: "bot-b", operation: "clipboard_read" },
    ]);
  });

  test("capabilities stay off by default: no shell tool when shell is off", () => {
    const { toolsFor } = harness([record()], ["dev_1"]);
    expect(toolsFor("bot-a").map((tool) => tool.name)).not.toContain(
      "device_run_shell",
    );
  });

  test("a selector is required when several devices are online, and may be a name", async () => {
    const devices = [
      record(),
      record({ id: "dev_2", name: "笔记本", hostname: "LAPTOP" }),
    ];
    const { store } = harness(devices, ["dev_1", "dev_2"]);
    const online = (id: string) => id === "dev_1" || id === "dev_2";
    expect(await resolveDevice(store, "u1", undefined, online)).toContain(
      "2 台设备在线",
    );
    expect(
      ((await resolveDevice(store, "u1", "笔记本", online)) as DeviceRecord).id,
    ).toBe("dev_2");
    expect(
      ((await resolveDevice(store, "u1", "study", online)) as DeviceRecord).id,
    ).toBe("dev_1");
    expect(
      ((await resolveDevice(store, "u1", "dev_1", online)) as DeviceRecord).id,
    ).toBe("dev_1");
  });

  test("another person's device is never reachable", async () => {
    const { store } = harness([record({ ownerUserId: "u2" })], ["dev_1"]);
    expect(typeof (await resolveDevice(store, "u1", "dev_1", () => true))).toBe(
      "string",
    );
  });
});

describe("the bot knows whether the person's computer is linked and online (2026-10-13)", () => {
  const all = (devices: DeviceRecord[], online: string[]) => {
    const { store, hub } = harness(devices, online);
    return (botId = "bot-a") =>
      deviceTools({ store, hub, botId, actorId: "u1", devices });
  };

  test("no linked device: no tools and nothing said", () => {
    expect(all([], [])()).toEqual([]);
    expect(deviceGuidance([], () => false)).toBe("");
  });

  test("linked but offline: enabled operate tools stay callable as structured offline refusals", async () => {
    const seen = new Date(Date.now() - 15 * 3600_000).toISOString();
    const tools = all([record({ lastSeenAt: seen })], [])();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain("device_list");
    expect(names).toContain("device_system_info");
    expect(names).toContain("device_clipboard");
    const guidance = toolCarriedGuidance(tools).join("\n");
    expect(guidance).toContain("书房电脑");
    expect(guidance).toContain("offline");
    expect(guidance).toContain("约 15 小时前");
    expect(guidance).toContain("ChisaBot desktop app");
    expect(guidance).toContain("Never invent");
    const listTool = tools.find((tool) => tool.name === "device_list");
    const list = JSON.parse(String(await listTool!.execute({})));
    expect(list.devices[0]).toMatchObject({
      deviceId: "dev_1",
      online: false,
      lastSeen: "约 15 小时前",
    });
  });

  test("offline operate refusal names the computer, last-seen time and next step without invoking the device", async () => {
    const seen = new Date(Date.now() - 24 * 60_000).toISOString();
    const device = record({
      capabilities: { ...defaultCapabilities(), shell: "allow" },
      lastSeenAt: seen,
    });
    const { store, hub, calls } = harness([device], []);
    const tools = deviceTools({
      store,
      hub,
      botId: "bot-a",
      actorId: "u1",
      devices: [device],
    });
    const shell = tools.find((tool) => tool.name === "device_run_shell");
    expect(shell).toBeDefined();
    const out = String(await shell!.execute({ command: "Start-Process uu" }));
    expect(out).toContain("Refused.");
    expect(out).toContain("「书房电脑」当前离线");
    expect(out).toContain("最后在线：24 分钟前");
    expect(out).toContain("打开 ChisaBot 桌面客户端");
    expect(out).toContain("托盘图标变蓝");
    expect(out).toContain("重新登记这台电脑");
    expect(out).toContain("直接在电脑本地处理");
    expect(out).not.toContain("工具未注册");
    expect(out).not.toContain("没有加载");
    expect(calls).toEqual([]);
  });

  test("online: guidance says yes, names the enabled capabilities, and tells the bot not to deny it", () => {
    const tools = all([record()], ["dev_1"])();
    expect(tools.map((tool) => tool.name)).toContain("device_system_info");
    const guidance = toolCarriedGuidance(tools);
    // 只挂一次（在 device_list 上），不会在提示词里重复。
    expect(guidance).toHaveLength(1);
    expect(guidance[0]).toContain("ONLINE now");
    expect(guidance[0]).toContain("剪贴板");
    expect(guidance[0]).toContain(
      "Never claim you only have an isolated browser",
    );
  });

  test("online with every capability off: still told it is online, and how to turn capabilities on", () => {
    const tools = all(
      [record({ capabilities: defaultCapabilities() })],
      ["dev_1"],
    )();
    expect(tools.map((tool) => tool.name)).toEqual([
      "device_list",
      "device_system_info",
    ]);
    const [guidance] = toolCarriedGuidance(tools);
    expect(guidance).toContain("none yet");
    expect(guidance).toContain("设置 → 设备");
  });

  test("operation tools only reflect online devices", () => {
    const devices = [
      record({ capabilities: defaultCapabilities() }),
      record({
        id: "dev_2",
        name: "旧电脑",
        capabilities: { ...defaultCapabilities(), shell: "allow" },
      }),
    ];
    const names = all(devices, ["dev_1"])().map((tool) => tool.name);
    expect(names).not.toContain("device_run_shell");
  });

  test("agoText", () => {
    const now = Date.parse("2026-10-13T02:00:00Z");
    expect(agoText(null, now)).toBe("从未连接过");
    expect(agoText("2026-10-13T01:57:00Z", now)).toBe("3 分钟前");
    expect(agoText("2026-10-12T10:08:00Z", now)).toBe("约 16 小时前");
    expect(agoText("2026-10-09T02:00:00Z", now)).toBe("4 天前");
  });
});

describe("device_run_shell never strands the turn on a foreground wait", () => {
  const shellTools = (invoke: DeviceHub["invoke"]) => {
    const device = record({
      capabilities: { ...defaultCapabilities(), shell: "allow" },
    });
    const store = {
      get: async () => device,
      forOwner: async () => [device],
    } as unknown as DeviceStore;
    const hub = { isOnline: () => true, invoke } as unknown as DeviceHub;
    return deviceTools({
      store,
      hub,
      botId: "bot-a",
      actorId: "u1",
      devices: [device],
    });
  };

  const shellTool = (invoke: DeviceHub["invoke"]) =>
    shellTools(invoke).find((tool) => tool.name === "device_run_shell")!;

  test("the description itself steers interactive programs away from the foreground", () => {
    const tool = shellTool(async () => ({}));
    expect(tool.description).toContain("交互式");
    expect(tool.description).toContain("stdin");
    expect(tool.description).toContain("device_shell_output");
  });

  test("a timedOut result comes back with timeoutSec and the next-step note", async () => {
    const tool = shellTool(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      truncated: false,
      timedOut: true,
      durationMs: 300_000,
    }));
    const out = JSON.parse(
      String(await tool.execute({ command: "npm run build", timeoutSec: 300 })),
    );
    expect(out.timedOut).toBe(true);
    expect(out.timeoutSec).toBe(300);
    expect(out.note).toContain("不要原样重跑");
    expect(out.note).toContain("background: true");
    expect(out.note).toContain("stdin");
  });

  test("a hub-level timeout error also carries the note instead of a bare refusal", async () => {
    const tool = shellTool(async () => {
      throw new Error("PC 端 620 秒内没有返回结果。");
    });
    const out = String(
      await tool.execute({ command: "devin login", timeoutSec: 600 }),
    );
    expect(out).toContain("设备操作失败");
    expect(out).toContain("不要原样重跑");
    expect(out).toContain("等输入");
  });

  test("a normal result passes through untouched", async () => {
    const tool = shellTool(async () => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      truncated: false,
      timedOut: false,
      durationMs: 1200,
    }));
    const out = JSON.parse(String(await tool.execute({ command: "echo ok" })));
    expect(out).toEqual({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      truncated: false,
      timedOut: false,
      durationMs: 1200,
    });
  });
});
