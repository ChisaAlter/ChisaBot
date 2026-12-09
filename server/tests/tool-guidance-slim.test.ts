import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { ComputerGateway } from "../src/computer/gateway";
import { createHeadlessComputerTools } from "../src/computer/headless-tools";
import type { DeviceHub } from "../src/devices/hub";
import type { DeviceRecord, DeviceStore } from "../src/devices/store";
import { deviceGuidance, deviceTools } from "../src/devices/tools";
import { executeRenderUi, renderUiTools } from "../src/generative-ui/render-ui";
import { lintPanelSpec, PANEL_DESIGN_GUIDE } from "../src/live-panels/design";
import {
  createLivePanelService,
  LIVE_PANEL_GUIDANCE,
} from "../src/live-panels/service";
import type { LivePanelRow, LivePanelStore } from "../src/live-panels/store";
import { MEMORY_GUIDANCE } from "../src/memory-notes/service";
import type { PluginStore } from "../src/plugins/store";
import {
  type GrantedTool,
  grantedToolGuidance,
  REFUSAL_MARKER,
} from "../src/plugins/tools";
import { createChisaSkills, SKILL_GUIDANCE } from "../src/skills-chisa/tools";
import { createDelegationTools } from "../src/workers/tools";
import {
  inspectRenderUiSpec,
  jsonRenderCatalog,
  RENDER_UI_SHOWN,
  renderUiPrompt,
} from "../../shared/json-render/catalog";

function dummyTool(name: string, ref: string): GrantedTool {
  return {
    name,
    ref,
    description: name,
    parameters: z.object({}),
    execute: async () => "ok",
  };
}

describe("Slice 2 tool-guidance-slim", () => {
  test("renderUiPrompt is compact Chinese <= 3500 chars and never references proposePanelDraft", () => {
    const prompt = renderUiPrompt();
    expect(prompt.length).toBeLessThanOrEqual(3500);
    expect(prompt).not.toContain("proposePanelDraft");
    expect(prompt).toContain("render_ui");
    expect(prompt).toContain("panel_create");
    for (const component of jsonRenderCatalog.componentNames) {
      expect(prompt).toContain(component);
    }

    const tools = renderUiTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.description.length ?? 0).toBeLessThanOrEqual(3500);
    expect(tools[0]?.description).not.toContain("proposePanelDraft");
  });

  test("inspectRenderUiSpec and executeRenderUi return path + error code + valid enum self-healing hints", () => {
    const unknownChild = inspectRenderUiSpec({
      root: "r",
      elements: {
        r: { type: "Stack", props: {}, children: ["bad"] },
        bad: { type: "Kanban", props: {} },
      },
    });
    expect(unknownChild.ok).toBe(false);
    if (!unknownChild.ok) {
      const joined = unknownChild.issues.join("\n");
      expect(joined).toContain("[UNKNOWN_COMPONENT]");
      expect(joined).toContain("/elements/bad/type");
      expect(joined).toContain("Card");
      expect(joined).toContain("Metric");
    }

    const badEnum = executeRenderUi({
      spec: JSON.stringify({
        root: "r",
        elements: {
          r: { type: "Stack", props: {}, children: ["c"] },
          c: { type: "Chart", props: { kind: "pie", data: [1, 2, 3] } },
        },
      }),
    });
    expect(badEnum.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(badEnum).toContain("[INVALID_PROP_ENUM]");
    expect(badEnum).toContain("/elements/c/props/kind");
    expect(badEnum).toContain("line | area | bar");

    const missingProp = inspectRenderUiSpec({
      root: "r",
      elements: {
        r: { type: "Metric", props: { label: "CPU" } },
      },
    });
    expect(missingProp.ok).toBe(false);
    if (!missingProp.ok) {
      const joined = missingProp.issues.join("\n");
      expect(joined).toContain("[MISSING_REQUIRED_PROP]");
      expect(joined).toContain("/elements/r/props/value");
    }

    const badAction = inspectRenderUiSpec({
      root: "r",
      elements: {
        r: {
          type: "Button",
          props: { label: "Go" },
          on: { press: { action: "unknown_act", params: {} } },
        },
      },
    });
    expect(badAction.ok).toBe(false);
    if (!badAction.ok) {
      const joined = badAction.issues.join("\n");
      expect(joined).toContain("[UNKNOWN_ACTION]");
      expect(joined).toContain("/elements/r/on/press/action");
      expect(joined).toContain("send_message");
    }

    const validJsonl = [
      JSON.stringify({ op: "add", path: "/root", value: "r" }),
      JSON.stringify({
        op: "add",
        path: "/elements/r",
        value: {
          type: "Button",
          props: { label: "确认", variant: "primary" },
          on: { press: { action: "send_message", params: { message: "go" } } },
        },
      }),
    ].join("\n");
    const validRes = executeRenderUi({ spec: validJsonl });
    expect(validRes.startsWith(RENDER_UI_SHOWN)).toBe(true);
  });

  test("LIVE_PANEL_GUIDANCE is slim <= 450 chars without PANEL_DESIGN_GUIDE or boilerplate; panel_create & lintPanelSpec expose designGuide + path/code", async () => {
    expect(LIVE_PANEL_GUIDANCE.length).toBeLessThanOrEqual(450);
    expect(LIVE_PANEL_GUIDANCE).not.toContain(PANEL_DESIGN_GUIDE);
    expect(LIVE_PANEL_GUIDANCE).not.toContain("【面板设计规范】");
    expect(LIVE_PANEL_GUIDANCE).not.toContain("好的，正在做");
    expect(LIVE_PANEL_GUIDANCE).not.toContain("有用的下一步");

    const lintIssues = lintPanelSpec(
      JSON.stringify({
        root: "r",
        elements: {
          r: { type: "Card", props: { title: "天气" }, children: ["g", "cl"] },
          g: { type: "Grid", props: { columns: 4 }, children: [] },
          cl: { type: "Clock", props: { timezone: "Mars/Olympus" } },
        },
      }),
      "天气",
    );
    const lintJoined = lintIssues.join("\n");
    expect(lintJoined).toContain("[PANEL_NO_CARD]");
    expect(lintJoined).toContain("/elements/r/type");
    expect(lintJoined).toContain("Stack");
    expect(lintJoined).toContain("[PANEL_GRID_COLUMNS]");
    expect(lintJoined).toContain("/elements/g/props/columns");
    expect(lintJoined).toContain("1 | 2 | 3");
    expect(lintJoined).toContain("[PANEL_INVALID_TIMEZONE]");
    expect(lintJoined).toContain("/elements/cl/props/timezone");
    expect(lintJoined).toContain("Asia/Shanghai");

    const rows = new Map<string, LivePanelRow>();
    const fakeStore: Partial<LivePanelStore> = {
      list: async () => [...rows.values()],
      create: async (actorId, botId, input) => {
        const row: LivePanelRow = {
          id: "panel_1",
          ownerUserId: actorId,
          botId,
          title: input.title,
          status: "building",
          spec: null,
          sources: [],
          dataSources: input.dataSources ?? [],
          instruction: input.instruction,
          refreshMinutes: input.refreshMinutes ?? 60,
          refreshAt: input.refreshAt ?? null,
          model: null,
          modelNotice: null,
          error: null,
          refreshedAt: null,
          nextRefreshAt: null,
          leaseUntil: null,
          previous: null,
          sourceState: {},
          failures: 0,
          position: 0,
          removed: false,
          removedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        rows.set(row.id, row);
        return row;
      },
      get: async (_actorId, id) => {
        const hit = rows.get(id);
        if (!hit) throw new Error("missing");
        return hit;
      },
    };
    const service = createLivePanelService({
      store: fakeStore as LivePanelStore,
      runHeadless: async () => {},
      log: () => {},
    });
    const tools = service.tools("user_1", "bot_1");
    const panelCreate = tools.find((t) => t.name === "panel_create");
    const panelUpdate = tools.find((t) => t.name === "panel_update");
    expect(panelCreate).toBeDefined();
    expect(panelUpdate).toBeDefined();
    if (!panelCreate || !panelUpdate) {
      throw new Error("expected panel_create and panel_update");
    }

    const createOut = JSON.parse(
      await panelCreate.execute({
        title: "BTC 价格",
        instruction: "查询 BTC 现价",
      }),
    ) as { id?: string; designGuide?: string };
    expect(createOut.id).toBe("panel_1");
    expect(createOut.designGuide).toBe(PANEL_DESIGN_GUIDE);

    const updateRefused = await panelUpdate.execute({
      id: "panel_1",
      spec: JSON.stringify({
        root: "r",
        elements: {
          r: { type: "Card", props: {}, children: ["m"] },
          m: { type: "Metric", props: { label: "现价", value: "$80,000" } },
        },
      }),
      sources: [{ name: "CoinGecko", url: "https://api.coingecko.com" }],
    });
    expect(updateRefused.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(updateRefused).toContain("[PANEL_NO_CARD]");
    expect(updateRefused).toContain("/elements/r/type");
    expect(updateRefused).toContain(PANEL_DESIGN_GUIDE);
  });

  test("computer_run_command carries sunk openpyxl, python-docx, UTF-8 and cp936 instructions", () => {
    const tools = createHeadlessComputerTools({
      gateway: {} as ComputerGateway,
      botId: "bot_1",
      actor: { id: "user_1", userId: "user_1" },
    });
    const cmdTool = tools.find(
      (t) => t.definition.name === "computer_run_command",
    );
    expect(cmdTool).toBeDefined();
    if (!cmdTool) {
      throw new Error("expected computer_run_command");
    }
    const desc = cmdTool.definition.description;
    expect(desc).toContain("openpyxl");
    expect(desc).toContain("python-docx");
    expect(desc).toContain("encoding='utf-8'");
    expect(desc).toContain("cp936");
    expect(desc).toContain("PYTHONUTF8");
  });

  test("deviceGuidance is Chinese <= 550 chars and tool SOPs live on device_* tools", () => {
    const baseDevice: DeviceRecord = {
      id: "dev_1",
      ownerUserId: "user_1",
      name: "WorkPC",
      platform: "win32",
      osVersion: "Windows 11",
      hostname: "workpc",
      arch: "x64",
      clientVersion: "1.0.0",
      paused: false,
      revoked: false,
      allowedRoots: ["C:\\work"],
      botIds: ["bot_1"],
      lastIp: null,
      lastUsedBy: null,
      tokenHash: "hash",
      createdAt: "2026-12-09T00:00:00.000Z",
      capabilities: {
        shell: "ask",
        files_read: "allow",
        files_write: "ask",
        screenshot: "allow",
        input: "ask",
        open: "off",
        clipboard: "allow",
      },
      lastSeenAt: "2026-12-09T00:00:00.000Z",
    };

    const onlineText = deviceGuidance([baseDevice], () => true);
    expect(onlineText.length).toBeLessThanOrEqual(550);
    expect(onlineText).toContain("WorkPC");
    expect(onlineText).toContain("在线");
    expect(onlineText).toContain("device_list_files");
    expect(onlineText).not.toContain("work like a careful engineer");
    expect(onlineText).not.toContain("The person's own computers");

    const offlineText = deviceGuidance(
      [baseDevice],
      () => false,
      new Date("2026-12-09T01:00:00Z").getTime(),
    );
    expect(offlineText.length).toBeLessThanOrEqual(550);
    expect(offlineText).toContain("WorkPC");
    expect(offlineText).toContain("离线");
    expect(offlineText).toContain("重新登记这台电脑");
    expect(offlineText).not.toContain("None of them is online");

    expect(deviceGuidance([], () => true)).toBe("");

    const fullAccessText = deviceGuidance(
      [
        {
          ...baseDevice,
          fullAccessUntil: "2099-01-01T00:00:00Z",
        },
      ],
      () => true,
    );
    expect(fullAccessText.length).toBeLessThanOrEqual(550);
    expect(fullAccessText).toContain("完全访问");

    const fakeStore: Pick<DeviceStore, "forOwner"> = {
      forOwner: async () => [baseDevice],
    };
    const fakeHub: Pick<DeviceHub, "isOnline" | "invoke" | "supports"> = {
      isOnline: () => true,
      supports: () => true,
      invoke: async () => ({}),
    };
    const dTools = deviceTools({
      store: fakeStore as DeviceStore,
      hub: fakeHub as DeviceHub,
      botId: "bot_1",
      actorId: "user_1",
      devices: [baseDevice],
    });
    const byName = new Map(dTools.map((t) => [t.name, t]));
    expect(byName.get("device_edit_file")?.description).toContain(
      "device_search",
    );
    expect(byName.get("device_edit_file")?.description).toContain(
      "device_run_shell",
    );
    expect(byName.get("device_apply_patch")?.description).toContain(
      "unified diff",
    );
    expect(byName.get("device_run_shell")?.description).toContain(
      "background: true",
    );
    expect(byName.get("device_windows")?.description).toContain(
      "ACTION_NOT_SUPPORTED",
    );
    expect(byName.get("device_desktop_snapshot")?.description).toContain(
      "device_desktop_act",
    );
    expect(byName.get("device_desktop_act")?.description).toContain(
      "ACTION_NOT_SUPPORTED",
    );
  });

  test("grantedToolGuidance ignores built-in or non-__ tools, never emits 'this deployment', and formats external MCP connectors in Chinese", () => {
    const builtInSet: GrantedTool[] = [
      dummyTool("web_search", "web/web_search"),
      dummyTool("render_ui", "generative-ui/render_ui"),
      dummyTool("panel_create", "live-panels/panel_create"),
      dummyTool("delegate_task", "chisabot/delegate_task"),
      dummyTool("memory_save", "memory/memory_save"),
      dummyTool("skill_load", "skills/skill_load"),
      dummyTool("device_list", "devices/list"),
      dummyTool("mcp__chisabot__internal", "chisabot/internal"),
      dummyTool("mcp__generative-ui__render_ui", "generative-ui/render_ui"),
      dummyTool("app__my_app__run", "app:app_1/run"),
    ];
    expect(grantedToolGuidance(builtInSet, [])).toBe("");
    expect(grantedToolGuidance([], [])).toBe("");

    const withExternal = grantedToolGuidance(
      [
        ...builtInSet,
        dummyTool("mcp__github__list_issues", "github/list_issues"),
      ],
      ["google-drive"],
    );
    expect(withExternal).not.toBe("");
    expect(withExternal).not.toContain("this deployment");
    expect(withExternal).not.toContain("administrator can grant");
    expect(withExternal).toContain("github: list_issues");
    expect(withExternal).toContain("google-drive");
    expect(withExternal).not.toContain("web_search");
    expect(withExternal).not.toContain("render_ui");

    const missingOnly = grantedToolGuidance(builtInSet, ["notion"]);
    expect(missingOnly).toContain("notion");
    expect(missingOnly).not.toContain("this deployment");
  });

  test("memory, skill, and worker guidance restrain forced proactivity phrases", () => {
    for (const banned of ["直接做完再汇报", "不要停在半路问"]) {
      expect(MEMORY_GUIDANCE).not.toContain(banned);
      expect(SKILL_GUIDANCE).not.toContain(banned);
    }
    expect(MEMORY_GUIDANCE).not.toContain("高频主动记");
    expect(MEMORY_GUIDANCE).not.toContain("主动记日志与闭环追踪");
    expect(SKILL_GUIDANCE).not.toContain("不要停下来问「要不要存成技能」");
    expect(SKILL_GUIDANCE).not.toContain("直接主动调用 skill_save");

    const skillsSvc = createChisaSkills({
      store: {} as PluginStore,
      actorFor: async () => ({ id: "u1", isAdmin: false }),
    });
    const skillTools = skillsSvc.tools("u1", "bot_1");
    const skillSave = skillTools.find((t) => t.name === "skill_save");
    expect(skillSave?.description).not.toContain("无需事先询问");

    const workerTools = createDelegationTools(
      {
        start: async () => {
          throw new Error("unused");
        },
        steer: async () => {},
        cancel: async () => ({
          cancelled: true,
          status: "cancelled",
          irreversible: false,
        }),
        list: async () => [],
      },
      { ownerUserId: "u1", agentId: "b1", threadId: "t1" },
    );
    const delegateTask = workerTools.find((t) => t.name === "delegate_task");
    expect(delegateTask?.guidance ?? "").not.toContain("主动并发拆解");
    expect(delegateTask?.guidance ?? "").not.toContain("绝不串行干等");
    expect(delegateTask?.guidance ?? "").not.toContain("直接做完再汇报");
  });
});
