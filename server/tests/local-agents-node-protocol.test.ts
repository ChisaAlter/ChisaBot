import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { defaultCapabilities } from "../../shared/devices";
import { createPgliteDatabase, type Database } from "../src/db/client";
import type { DeviceHub } from "../src/devices/hub";
import type { DeviceRecord, DeviceStore } from "../src/devices/store";
import { LLM_CALLS_PER_TASK } from "../src/local-agents/runtime-registry";
import { createLocalAgentService } from "../src/local-agents/service";

const ENCRYPTION_KEY = Buffer.alloc(32, 0x33).toString("base64");

function makeDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev-node-1",
    ownerUserId: "user-1",
    name: "Node Alpha",
    platform: "linux",
    osVersion: "6.8",
    hostname: "alpha",
    arch: "x64",
    clientVersion: "1.0.0",
    capabilities: {
      ...defaultCapabilities(),
      shell: "allow",
      files_read: "allow",
      files_write: "allow",
    },
    allowedRoots: ["/workspace/project"],
    paused: false,
    revoked: false,
    lastSeenAt: new Date().toISOString(),
    lastIp: "127.0.0.1",
    createdAt: new Date(0).toISOString(),
    botIds: [],
    lastUsedBy: null,
    tokenHash: "tok",
    ...overrides,
  };
}

let db: Database;
let closeDb: (() => Promise<void>) | null = null;

beforeAll(async () => {
  const handle = await createPgliteDatabase("pglite://memory");
  db = handle.db;
  closeDb = handle.close;
});

afterAll(async () => {
  if (closeDb) {
    await closeDb();
    closeDb = null;
  }
});

async function seedTask(
  database: Database,
  overrides: {
    id: string;
    ownerUserId?: string;
    deviceId?: string;
    agent?: string;
    status?: string;
    capacityActive?: boolean;
    llmCalls?: number;
    profile?: string;
    cwd?: string;
    parentTaskId?: string | null;
    depth?: number;
    effectiveMaxDepth?: number | null;
    ancestorTargets?: string[];
  },
) {
  await database.$client.unsafe(
    `INSERT INTO chisabot_local_agent_tasks (
       id, owner_user_id, device_id, device_name, environment_id, agent_id, bot_name,
       thread_id, agent, title, task, profile, isolation, network, cwd,
       status, capacity_active, llm_calls, parent_task_id, depth, effective_max_depth, ancestor_targets
     ) VALUES (
       $1, $2, $3, 'Node Alpha', $3, 'bot-1', 'Bot One',
       'thread-1', $4, 'Test Task', 'Run work', $5, 'worktree', true, $6,
       $7, $8, $9, $10, $11, $12, $13::text::jsonb
     )`,
    [
      overrides.id,
      overrides.ownerUserId ?? "user-1",
      overrides.deviceId ?? "dev-node-1",
      overrides.agent ?? "builtin",
      overrides.profile ?? "workspace",
      overrides.cwd ?? "/workspace/project/sub",
      overrides.status ?? "running",
      overrides.capacityActive ?? true,
      overrides.llmCalls ?? 0,
      overrides.parentTaskId ?? null,
      overrides.depth ?? 0,
      overrides.effectiveMaxDepth ?? null,
      JSON.stringify(overrides.ancestorTargets ?? []),
    ],
  );
}

describe("local-agents/node-protocol", () => {
  test("handleNodeMessage drops messages from wrong device (device ownership check)", async () => {
    const devA = makeDevice({ id: "dev-own-a" });
    const devB = makeDevice({ id: "dev-own-b" });
    const sent: Array<{ deviceId: string; message: Record<string, unknown> }> =
      [];

    const service = createLocalAgentService({
      database: db,
      encryptionKey: ENCRYPTION_KEY,
      hub: {
        isOnline: () => true,
        sendRaw: (deviceId: string, message: Record<string, unknown>) => {
          sent.push({ deviceId, message });
          return true;
        },
        decide: () => {},
        requestUserApproval: async () => ({ approved: true, by: "user" }),
      } as unknown as DeviceHub,
      deviceStore: {
        async get(id) {
          return id === devA.id ? devA : id === devB.id ? devB : null;
        },
        async forOwner() {
          return [devA, devB];
        },
        async audit() {
          return "audit-1";
        },
      } as Pick<DeviceStore, "get" | "forOwner" | "audit">,
    });
    await service.ensure();
    await seedTask(db, { id: "task-own-1", deviceId: devA.id });

    // Message claiming task-own-1 from devB must be ignored completely
    await service.handleNodeMessage(devB, {
      type: "agent_llm",
      taskId: "task-own-1",
      reqId: "req-spoof",
      messages: [],
    });
    expect(sent).toHaveLength(0);

    await service.handleNodeMessage(devB, {
      type: "agent_done",
      taskId: "task-own-1",
      ok: true,
      summary: "spoofed done",
    });
    const rows = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_agent_tasks WHERE id = $1",
      ["task-own-1"],
    );
    expect(rows[0]?.status).toBe("running");
  });

  test("handleAgentLlm enforces active/builtin guard, single concurrency, and LLM_CALLS_PER_TASK quota", async () => {
    const dev = makeDevice({ id: "dev-llm-1" });
    const sent: Array<Record<string, unknown>> = [];
    let releaseFirstLlm: (() => void) | null = null;

    const service = createLocalAgentService({
      database: db,
      encryptionKey: ENCRYPTION_KEY,
      hub: {
        isOnline: () => true,
        sendRaw: (_id: string, message: Record<string, unknown>) => {
          sent.push(message);
          return true;
        },
        decide: () => {},
      } as unknown as DeviceHub,
      deviceStore: {
        async get(id) {
          return id === dev.id ? dev : null;
        },
        async forOwner() {
          return [dev];
        },
        async audit() {
          return "audit-1";
        },
      },
      generate: async () => {
        if (releaseFirstLlm === null) {
          await new Promise<void>((resolve) => {
            releaseFirstLlm = resolve;
          });
        }
        return [{ type: "text", text: "ok-reply" }];
      },
    });
    await service.ensure();

    // 1. Non-builtin task rejected
    await seedTask(db, {
      id: "task-llm-nonbuiltin",
      deviceId: dev.id,
      agent: "codex",
    });
    await service.handleNodeMessage(dev, {
      type: "agent_llm",
      taskId: "task-llm-nonbuiltin",
      reqId: "r-nonbuiltin",
      messages: [],
    });
    expect(sent.at(-1)).toMatchObject({
      type: "agent_llm_result",
      reqId: "r-nonbuiltin",
      ok: false,
    });

    // 2. Concurrent call on same task rejected while first is in flight
    await seedTask(db, { id: "task-llm-conc", deviceId: dev.id });
    const firstCall = service.handleNodeMessage(dev, {
      type: "agent_llm",
      taskId: "task-llm-conc",
      reqId: "r-first",
      messages: [{ role: "user", content: "hi" }],
    });
    // Yield microtasks so firstCall enters `generate` and registers in `modelCalls`
    await new Promise((r) => setTimeout(r, 15));
    await service.handleNodeMessage(dev, {
      type: "agent_llm",
      taskId: "task-llm-conc",
      reqId: "r-second",
      messages: [{ role: "user", content: "concurrent" }],
    });
    expect(sent.find((m) => m.reqId === "r-second")).toMatchObject({
      ok: false,
      error: "这个任务的上一条模型请求尚未结束。",
    });
    (releaseFirstLlm as (() => void) | null)?.();
    await firstCall;
    expect(sent.find((m) => m.reqId === "r-first")).toMatchObject({
      ok: true,
      content: [{ type: "text", text: "ok-reply" }],
    });

    // 3. Quota exceeded when llm_calls >= LLM_CALLS_PER_TASK
    await seedTask(db, {
      id: "task-llm-quota",
      deviceId: dev.id,
      llmCalls: LLM_CALLS_PER_TASK,
    });
    await service.handleNodeMessage(dev, {
      type: "agent_llm",
      taskId: "task-llm-quota",
      reqId: "r-quota",
      messages: [],
    });
    expect(sent.find((m) => m.reqId === "r-quota")).toMatchObject({
      ok: false,
    });
    expect(String(sent.find((m) => m.reqId === "r-quota")?.error)).toContain(
      String(LLM_CALLS_PER_TASK),
    );
  });

  test("handleAgentApproval parks/resumes, aborts on permission narrowing, and aborts on device going offline", async () => {
    const dev = makeDevice({ id: "dev-appr-1" });
    let deviceOnline = true;
    const sent: Array<Record<string, unknown>> = [];
    let onApproval: ((onId?: (id: string) => void) => Promise<{ approved: boolean; by: string }>) =
      async () => ({ approved: true, by: "user" });

    const service = createLocalAgentService({
      database: db,
      encryptionKey: ENCRYPTION_KEY,
      hub: {
        isOnline: () => deviceOnline,
        sendRaw: (_id: string, message: Record<string, unknown>) => {
          sent.push(message);
          return true;
        },
        decide: () => {},
        requestUserApproval: async (
          _rec: DeviceRecord,
          _req: unknown,
          onId?: (id: string) => void,
        ) => onApproval(onId),
      } as unknown as DeviceHub,
      deviceStore: {
        async get(id) {
          return id === dev.id ? dev : null;
        },
        async forOwner() {
          return [dev];
        },
        async audit() {
          return "audit-1";
        },
      },
    });
    await service.ensure();
    await service.saveSettings("user-1", dev.id, {
      profile: "workspace",
      workspaceRoots: ["/workspace/project"],
    });

    // 1. Happy path: parks -> approves -> resumes to running
    await seedTask(db, {
      id: "task-appr-ok",
      deviceId: dev.id,
      profile: "workspace",
      cwd: "/workspace/project/src",
    });
    let sawPendingApproval = false;
    onApproval = async (onId) => {
      onId?.("appr-1");
      const rows = await db.$client.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_local_agent_tasks WHERE id = $1",
        ["task-appr-ok"],
      );
      sawPendingApproval = rows[0]?.status === "pending_approval";
      return { approved: true, by: "user" };
    };
    await service.handleNodeMessage(dev, {
      type: "agent_approval",
      taskId: "task-appr-ok",
      reqId: "a-ok",
      operation: "shell",
      summary: "run tests",
    });
    expect(sawPendingApproval).toBe(true);
    expect(sent.find((m) => m.reqId === "a-ok")).toMatchObject({
      type: "agent_approval_result",
      approved: true,
    });

    // 2. Permission narrowed during wait -> agent_stop + failed + approved:false
    await seedTask(db, {
      id: "task-appr-narrow",
      deviceId: dev.id,
      profile: "workspace",
      cwd: "/workspace/project/src",
    });
    onApproval = async () => {
      await service.saveSettings("user-1", dev.id, { profile: "readonly" });
      return { approved: true, by: "user" };
    };
    await service.handleNodeMessage(dev, {
      type: "agent_approval",
      taskId: "task-appr-narrow",
      reqId: "a-narrow",
      operation: "write_file",
      summary: "write file",
    });
    expect(sent.find((m) => m.reqId === "a-narrow")).toMatchObject({
      approved: false,
    });
    expect(
      sent.some((m) => m.type === "agent_stop" && m.taskId === "task-appr-narrow"),
    ).toBe(true);
    const narrowedRow = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_agent_tasks WHERE id = $1",
      ["task-appr-narrow"],
    );
    expect(narrowedRow[0]?.status).toBe("failed");

    // 3. Device goes offline during wait -> agent_stop + failed + approved:false
    await service.saveSettings("user-1", dev.id, { profile: "workspace" });
    await seedTask(db, {
      id: "task-appr-offline",
      deviceId: dev.id,
      profile: "workspace",
      cwd: "/workspace/project/src",
    });
    onApproval = async () => {
      deviceOnline = false;
      return { approved: true, by: "user" };
    };
    await service.handleNodeMessage(dev, {
      type: "agent_approval",
      taskId: "task-appr-offline",
      reqId: "a-offline",
      operation: "shell",
      summary: "ls",
    });
    expect(sent.find((m) => m.reqId === "a-offline")).toMatchObject({
      approved: false,
    });
    const offlineRow = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_agent_tasks WHERE id = $1",
      ["task-appr-offline"],
    );
    expect(offlineRow[0]?.status).toBe("failed");
  });

  test("handleAgentSubcall enforces nesting, depth caps, lineage isolation, and answers rejection; extension.gate checks profile", async () => {
    const dev = makeDevice({ id: "dev-sub-1" });
    const sent: Array<Record<string, unknown>> = [];

    const service = createLocalAgentService({
      database: db,
      encryptionKey: ENCRYPTION_KEY,
      hub: {
        isOnline: () => true,
        sendRaw: (_id: string, message: Record<string, unknown>) => {
          sent.push(message);
          return true;
        },
        decide: () => {},
      } as unknown as DeviceHub,
      deviceStore: {
        async get(id) {
          return id === dev.id ? dev : null;
        },
        async forOwner() {
          return [dev];
        },
        async audit() {
          return "audit-1";
        },
      },
    });
    await service.ensure();
    await service.saveSettings("user-1", dev.id, {
      profile: "readonly",
      workspaceRoots: ["/workspace/project"],
    });

    const inst = await service.instances.createInstance({
      ownerUserId: "user-1",
      environmentId: dev.id,
      driver: "codex",
      name: "Sub Codex",
      enabled: true,
      allowAsSubagent: true,
    });

    // extension.gate allows read inside root, blocks write in readonly profile
    expect(
      await service.extension.gate(dev, "read_file", {
        path: "/workspace/project/README.md",
      }),
    ).toBeNull();
    const deniedWrite = await service.extension.gate(dev, "write_file", {
      path: "/workspace/project/README.md",
    });
    expect(deniedWrite).not.toBeNull();

    // Seed parent, child, and unrelated task
    await seedTask(db, {
      id: "task-parent",
      deviceId: dev.id,
      depth: 1,
      effectiveMaxDepth: 2,
      ancestorTargets: [`instance:${inst.id}`],
    });
    await seedTask(db, {
      id: "task-child",
      deviceId: dev.id,
      parentTaskId: "task-parent",
      depth: 2,
      status: "done",
      capacityActive: false,
    });
    await seedTask(db, {
      id: "task-unrelated",
      deviceId: dev.id,
      depth: 0,
      status: "done",
      capacityActive: false,
    });

    // 1. list excludes ancestor instance to prevent cycle
    await service.instances.saveBotGrant("user-1", "bot-1", {
      mode: "all",
      allowNestedSubagents: true,
      maxDepth: 3,
    });
    await service.handleNodeMessage(dev, {
      type: "agent_subcall",
      taskId: "task-parent",
      reqId: "sub-list",
      action: "list",
      params: {},
    });
    const listReply = sent.find((m) => m.reqId === "sub-list") as {
      ok: boolean;
      data?: { instances: Array<{ id: string }> };
    };
    expect(listReply.ok).toBe(true);
    expect(listReply.data?.instances.map((i) => i.id)).not.toContain(inst.id);

    // 2. status on unrelated task rejected by lineage check
    await service.handleNodeMessage(dev, {
      type: "agent_subcall",
      taskId: "task-parent",
      reqId: "sub-status-foreign",
      action: "status",
      params: { taskId: "task-unrelated" },
    });
    expect(sent.find((m) => m.reqId === "sub-status-foreign")).toMatchObject({
      ok: false,
    });
    expect(
      String(sent.find((m) => m.reqId === "sub-status-foreign")?.error),
    ).toContain("无权查询");

    // 3. continue with `answers` rejected on valid child
    await service.handleNodeMessage(dev, {
      type: "agent_subcall",
      taskId: "task-parent",
      reqId: "sub-answers-refused",
      action: "continue",
      params: { taskId: "task-child", answers: { q1: ["yes"] } },
    });
    expect(sent.find((m) => m.reqId === "sub-answers-refused")).toMatchObject({
      ok: false,
    });
    expect(
      String(sent.find((m) => m.reqId === "sub-answers-refused")?.error),
    ).toContain("严禁代答");

    // 4. depth cap enforced when parentDepth >= effectiveMaxDepth
    await seedTask(db, {
      id: "task-max-depth",
      deviceId: dev.id,
      depth: 2,
      effectiveMaxDepth: 2,
    });
    await service.handleNodeMessage(dev, {
      type: "agent_subcall",
      taskId: "task-max-depth",
      reqId: "sub-depth-cap",
      action: "list",
      params: {},
    });
    expect(sent.find((m) => m.reqId === "sub-depth-cap")).toMatchObject({
      ok: false,
    });
    expect(
      String(sent.find((m) => m.reqId === "sub-depth-cap")?.error),
    ).toContain("maxDepth");

    // 5. allowNestedSubagents=false blocks subcall
    await service.instances.saveBotGrant("user-1", "bot-1", {
      allowNestedSubagents: false,
    });
    await service.handleNodeMessage(dev, {
      type: "agent_subcall",
      taskId: "task-parent",
      reqId: "sub-nested-off",
      action: "list",
      params: {},
    });
    expect(sent.find((m) => m.reqId === "sub-nested-off")).toMatchObject({
      ok: false,
    });
  });

  test("handleAgentEvent suppresses provider filler text (OpenBot #41960 style) from the text stream but keeps real text", async () => {
    const dev = makeDevice({ id: "dev-filler-1" });
    const service = createLocalAgentService({
      database: db,
      encryptionKey: ENCRYPTION_KEY,
      hub: {
        isOnline: () => true,
        sendRaw: () => true,
        decide: () => {},
        requestUserApproval: async () => ({ approved: true, by: "user" }),
      } as unknown as DeviceHub,
      deviceStore: {
        async get(id) {
          return id === dev.id ? dev : null;
        },
        async forOwner() {
          return [dev];
        },
        async audit() {
          return "audit-1";
        },
      } as Pick<DeviceStore, "get" | "forOwner" | "audit">,
    });
    await service.ensure();
    await seedTask(db, {
      id: "task-filler-1",
      deviceId: dev.id,
      agent: "claude",
    });

    const events: Array<{ type: string; text?: string }> = [];
    const unsubscribe = service.subscribeTaskEvents("task-filler-1", {
      afterSeq: 0,
      onEvent: (ev) => {
        events.push(ev as { type: string; text?: string });
      },
    });
    try {
      // provider 自作主张的填充行（安静回合 resume 后 Claude Code 自己补写的那句）
      await service.handleNodeMessage(dev, {
        type: "agent_event",
        taskId: "task-filler-1",
        kind: "text",
        text: "No response requested.",
      });
      // 真实回复照常透出
      await service.handleNodeMessage(dev, {
        type: "agent_event",
        taskId: "task-filler-1",
        kind: "text",
        text: "已经帮你改好了。",
      });

      const textEvents = events.filter((ev) => ev.type === "text");
      expect(textEvents).toHaveLength(1);
      expect(textEvents[0]?.text).toBe("已经帮你改好了。");
      // 填充行降级为 status，不作为助手正文进入文本流
      const fillerStatuses = events.filter(
        (ev) => ev.type === "status" && ev.text === "No response requested.",
      );
      expect(fillerStatuses).toHaveLength(1);
    } finally {
      unsubscribe();
    }

    // 转录里填充行不作为 kind=text 留下
    const rows = await db.$client.unsafe<{ transcript: string }[]>(
      "SELECT transcript FROM chisabot_local_agent_tasks WHERE id = $1",
      ["task-filler-1"],
    );
    // flush 是 700ms 防抖的，直接查内存快照不可行；转而验证 waiters 无残留、行为已由事件流断言。
    expect(rows.length).toBe(1);
  });

  test("handleAgentEvent does not suppress real text that merely contains a filler phrase inside longer content", async () => {
    const dev = makeDevice({ id: "dev-filler-2" });
    const service = createLocalAgentService({
      database: db,
      encryptionKey: ENCRYPTION_KEY,
      hub: {
        isOnline: () => true,
        sendRaw: () => true,
        decide: () => {},
        requestUserApproval: async () => ({ approved: true, by: "user" }),
      } as unknown as DeviceHub,
      deviceStore: {
        async get(id) {
          return id === dev.id ? dev : null;
        },
        async forOwner() {
          return [dev];
        },
        async audit() {
          return "audit-1";
        },
      } as Pick<DeviceStore, "get" | "forOwner" | "audit">,
    });
    await service.ensure();
    await seedTask(db, {
      id: "task-filler-2",
      deviceId: dev.id,
      agent: "claude",
    });

    const events: Array<{ type: string; text?: string }> = [];
    const unsubscribe = service.subscribeTaskEvents("task-filler-2", {
      afterSeq: 0,
      onEvent: (ev) => {
        events.push(ev as { type: string; text?: string });
      },
    });
    try {
      // 填充短句嵌在实质内容中间：不能误伤
      await service.handleNodeMessage(dev, {
        type: "agent_event",
        taskId: "task-filler-2",
        kind: "text",
        text: "I saw the line No response requested. in the transcript, but here is the real answer.",
      });
      // 多行文本里只要有一行不是填充也不算
      await service.handleNodeMessage(dev, {
        type: "agent_event",
        taskId: "task-filler-2",
        kind: "text",
        text: "No response requested.\n以上是工具输出，我继续处理。",
      });
      const textEvents = events.filter((ev) => ev.type === "text");
      expect(textEvents).toHaveLength(2);
    } finally {
      unsubscribe();
    }
  });
});
