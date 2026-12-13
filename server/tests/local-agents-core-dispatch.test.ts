import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SERVER_ENVIRONMENT_ID } from "../../shared/agent-providers";
import { defaultCapabilities } from "../../shared/devices";
import type { LocalAgentPendingInput } from "../../shared/local-agents";
import type { PinnedCoreConfigSnapshot } from "../src/agents/core-store";
import { createPgliteDatabase, type Database } from "../src/db/client";
import type { DeviceHub } from "../src/devices/hub";
import type { DeviceRecord, DeviceStore } from "../src/devices/store";
import { LocalAgentError } from "../src/local-agents/runtime-registry";
import { createLocalAgentService } from "../src/local-agents/service";

const ENCRYPTION_KEY = Buffer.alloc(32, 0x44).toString("base64");

function makeDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev-core-1",
    ownerUserId: "user-1",
    name: "Core Host",
    platform: "linux",
    osVersion: "6.8",
    hostname: "core-host",
    arch: "x64",
    clientVersion: "1.0.0",
    capabilities: {
      ...defaultCapabilities(),
      shell: "allow",
      files_read: "allow",
      files_write: "allow",
    },
    allowedRoots: ["/workspace/repo"],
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

describe("local-agents/core-dispatch", () => {
  test("dispatchCoreAttempt enforces enablement, host role, pinned config snapshot, and dispatches valid core attempt", async () => {
    const dev = makeDevice({ id: "dev-dispatch-1" });
    const sent: Array<{ deviceId: string; message: Record<string, unknown> }> =
      [];
    let resolveAgentRun: (() => void) | null = null;
    const agentRunDelivered = new Promise<void>((resolve) => {
      resolveAgentRun = resolve;
    });

    const fakeServerHost = {
      id: SERVER_ENVIRONMENT_ID,
      sendRaw: (message: Record<string, unknown>) => {
        sent.push({ deviceId: SERVER_ENVIRONMENT_ID, message });
        return true;
      },
      detect: async () => {},
      setPaused: () => {},
      stopAll: () => {},
      running: 0,
    };

    const service = createLocalAgentService({
      database: db,
      encryptionKey: ENCRYPTION_KEY,
      serverHost: fakeServerHost,
      roleForUser: async (uid) => (uid === "admin-1" ? "admin" : "user"),
      hub: {
        isOnline: () => true,
        sendRaw: (deviceId: string, message: Record<string, unknown>) => {
          sent.push({ deviceId, message });
          if (message.type === "agent_run") resolveAgentRun?.();
          return true;
        },
        decide: () => {},
      } as unknown as DeviceHub,
      deviceStore: {
        async get(id) {
          return id === dev.id ? dev : null;
        },
        async forOwner(uid) {
          return uid === dev.ownerUserId ? [dev] : [];
        },
        async audit() {
          return "audit-1";
        },
      } as Pick<DeviceStore, "get" | "forOwner" | "audit">,
    });
    await service.ensure();
    await service.saveSettings("user-1", dev.id, {
      profile: "workspace",
      workspaceRoots: ["/workspace/repo"],
    });

    // Missing instance -> 404 core_instance_missing
    await expect(
      service.dispatchCoreAttempt({
        ownerUserId: "user-1",
        botId: "bot-1",
        botName: "Bot One",
        threadId: "t-1",
        runId: "run-1",
        attempt: 1,
        instanceId: "agi_missing",
        prompt: "hello",
        ancestors: [],
      }),
    ).rejects.toMatchObject({ status: 404, code: "core_instance_missing" });

    // Disabled instance -> 409 core_forbidden
    const disabledInst = await service.instances.createInstance({
      ownerUserId: "user-1",
      environmentId: dev.id,
      driver: "codex",
      name: "Disabled Core",
      enabled: false,
      allowAsCore: true,
    });
    await expect(
      service.dispatchCoreAttempt({
        ownerUserId: "user-1",
        botId: "bot-1",
        botName: "Bot One",
        threadId: "t-1",
        runId: "run-1",
        attempt: 1,
        instanceId: disabledInst.id,
        prompt: "hello",
        ancestors: [],
      }),
    ).rejects.toMatchObject({ status: 409, code: "core_forbidden" });

    // allowAsCore=false -> 403 core_forbidden
    const nonCoreInst = await service.instances.createInstance({
      ownerUserId: "user-1",
      environmentId: dev.id,
      driver: "codex",
      name: "Subagent Only",
      enabled: true,
      allowAsCore: false,
    });
    await expect(
      service.dispatchCoreAttempt({
        ownerUserId: "user-1",
        botId: "bot-1",
        botName: "Bot One",
        threadId: "t-1",
        runId: "run-1",
        attempt: 1,
        instanceId: nonCoreInst.id,
        prompt: "hello",
        ancestors: [],
      }),
    ).rejects.toMatchObject({ status: 403, code: "core_forbidden" });

    // Non-admin targeting server host when memberAccess=false -> 403 core_forbidden
    const serverInst = await service.instances.createInstance({
      ownerUserId: "user-1",
      environmentId: SERVER_ENVIRONMENT_ID,
      driver: "codex",
      name: "Server Core",
      enabled: true,
      allowAsCore: true,
    });
    await expect(
      service.dispatchCoreAttempt({
        ownerUserId: "user-1",
        botId: "bot-1",
        botName: "Bot One",
        threadId: "t-1",
        runId: "run-1",
        attempt: 1,
        instanceId: serverInst.id,
        prompt: "hello",
        ancestors: [],
      }),
    ).rejects.toMatchObject({ status: 403, code: "core_forbidden" });

    // Valid core instance with pinnedConfigSnapshot drift check
    const coreInst = await service.instances.createInstance({
      ownerUserId: "user-1",
      environmentId: dev.id,
      driver: "codex",
      name: "Valid Core",
      enabled: true,
      allowAsCore: true,
      config: { model: "o4-mini" },
    });

    const driftedSnapshot: PinnedCoreConfigSnapshot = {
      canonicalTarget: `instance:${coreInst.id}`,
      instanceId: coreInst.id,
      environmentId: dev.id,
      workspaceRoot: "/workspace/repo",
      profileOverride: null,
      effectiveProfile: "workspace",
      driver: "codex",
      commandPath: null,
      model: "gpt-4o-stale",
      baseUrl: null,
      protocolMode: null,
      configFingerprint: "fp-1",
    };
    await expect(
      service.dispatchCoreAttempt({
        ownerUserId: "user-1",
        botId: "bot-1",
        botName: "Bot One",
        threadId: "t-1",
        runId: "run-1",
        attempt: 1,
        instanceId: coreInst.id,
        prompt: "hello",
        ancestors: [`instance:${coreInst.id}`],
        pinnedConfigSnapshot: driftedSnapshot,
      }),
    ).rejects.toMatchObject({ status: 409, code: "core_config_corrupt" });

    const matchingSnapshot: PinnedCoreConfigSnapshot = {
      ...driftedSnapshot,
      model: "o4-mini",
    };
    const dispatched = await service.dispatchCoreAttempt({
      ownerUserId: "user-1",
      botId: "bot-1",
      botName: "Bot One",
      threadId: "t-1",
      runId: "run-core-ok",
      attempt: 1,
      instanceId: coreInst.id,
      prompt: "inspect tests",
      ancestors: [`instance:${coreInst.id}`],
      pinnedConfigSnapshot: matchingSnapshot,
    });
    expect(dispatched.taskId).toBeTruthy();
    await agentRunDelivered;
    expect(
      sent.some(
        (s) =>
          s.deviceId === dev.id &&
          s.message.type === "agent_run" &&
          s.message.taskId === dispatched.taskId,
      ),
    ).toBe(true);

    // Clean up active core task so subsequent tests start fresh
    await service.stop("user-1", dispatched.taskId, "user");
  });

  test("start enforces bot grant and decideSubagentDelegation depth/cycle guards", async () => {
    const dev = makeDevice({ id: "dev-start-1" });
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
      },
    });
    await service.ensure();
    await service.saveSettings("user-1", dev.id, {
      profile: "workspace",
      workspaceRoots: ["/workspace/repo"],
    });

    const subInst = await service.instances.createInstance({
      ownerUserId: "user-1",
      environmentId: dev.id,
      driver: "codex",
      name: "Sub Worker",
      enabled: true,
      allowAsSubagent: true,
    });

    // Grant mode="none" -> 403
    await service.instances.saveBotGrant("user-1", "bot-start", {
      mode: "none",
    });
    await expect(
      service.start({
        ownerUserId: "user-1",
        botId: "bot-start",
        botName: "Bot Start",
        threadId: "t-start",
        instance: subInst.id,
        task: "do work",
        cwd: "/workspace/repo",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Grant mode="all" with cycle in parentAncestors -> 409
    await service.instances.saveBotGrant("user-1", "bot-start", {
      mode: "all",
      allowNestedSubagents: true,
      maxDepth: 3,
    });
    await expect(
      service.start({
        ownerUserId: "user-1",
        botId: "bot-start",
        botName: "Bot Start",
        threadId: "t-start",
        instance: subInst.id,
        task: "cycle call",
        cwd: "/workspace/repo",
        parentDepth: 1,
        parentAncestors: [`instance:${subInst.id}`],
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Depth cap exceeded -> 409
    await expect(
      service.start({
        ownerUserId: "user-1",
        botId: "bot-start",
        botName: "Bot Start",
        threadId: "t-start",
        instance: subInst.id,
        task: "too deep",
        cwd: "/workspace/repo",
        parentDepth: 3,
        parentAncestors: ["native:dsh"],
      }),
    ).rejects.toMatchObject({ status: 409 });

    // allowNestedSubagents=false at depth >= 1 -> 403
    await service.instances.saveBotGrant("user-1", "bot-start", {
      mode: "all",
      allowNestedSubagents: false,
      maxDepth: 3,
    });
    await expect(
      service.start({
        ownerUserId: "user-1",
        botId: "bot-start",
        botName: "Bot Start",
        threadId: "t-start",
        instance: subInst.id,
        task: "nested forbidden",
        cwd: "/workspace/repo",
        parentDepth: 1,
        parentAncestors: ["native:dsh"],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  test("answerPendingInput enforces transactional CAS, redacts secret answers from transcript, and rejects replays", async () => {
    const dev = makeDevice({ id: "dev-ans-1" });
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

    const pending: LocalAgentPendingInput = {
      reqId: "req-cas-1",
      attempt: 1,
      askedAt: new Date().toISOString(),
      questions: [
        {
          id: "q_secret",
          header: "API Key",
          question: "Provide secret token",
          required: true,
        },
      ],
    };
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_agent_tasks (
         id, owner_user_id, device_id, device_name, environment_id, agent_id, bot_name,
         thread_id, agent, title, task, profile, isolation, network, cwd,
         status, capacity_active, pending_input, pending_input_request_id, turn_count
       ) VALUES (
         'task-cas-1', 'user-1', $1, 'Core Host', $1, 'bot-1', 'Bot One',
         't-cas', 'codex', 'CAS Task', 'Ask user', 'workspace', 'worktree', true, '/workspace/repo',
         'needs_input', true, $2::text::jsonb, 'req-cas-1', 1
       )`,
      [dev.id, JSON.stringify(pending)],
    );

    // Missing requestId -> 400
    await expect(
      service.answerPendingInput("user-1", "task-cas-1", { q_secret: "val" }),
    ).rejects.toBeInstanceOf(LocalAgentError);

    // Mismatched requestId -> 409
    await expect(
      service.answerPendingInput(
        "user-1",
        "task-cas-1",
        { q_secret: "val" },
        { requestId: "wrong-req", attempt: 1 },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Mismatched attempt -> 409
    await expect(
      service.answerPendingInput(
        "user-1",
        "task-cas-1",
        { q_secret: "val" },
        { requestId: "req-cas-1", attempt: 2 },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Valid answer succeeds once, delivers plaintext to device, and NEVER stores plaintext in transcript
    const secretAnswer = "SUPER-SECRET-ANSWER-TOKEN-98765";
    const view = await service.answerPendingInput(
      "user-1",
      "task-cas-1",
      { q_secret: secretAnswer },
      { requestId: "req-cas-1", attempt: 1 },
    );
    expect(view.status).toBe("running");
    expect(view.pendingInput).toBeNull();
    expect(
      sent.find(
        (m) =>
          m.type === "agent_user_input_result" && m.reqId === "req-cas-1",
      ),
    ).toMatchObject({
      taskId: "task-cas-1",
      answers: { q_secret: [secretAnswer] },
    });

    // Transcript must NOT contain the secret answer plaintext
    const transcriptStr = JSON.stringify(view.lines);
    expect(transcriptStr).toContain("已脱敏");
    expect(transcriptStr).not.toContain(secretAnswer);

    // Replay of the same CAS tuple -> 409
    await expect(
      service.answerPendingInput(
        "user-1",
        "task-cas-1",
        { q_secret: secretAnswer },
        { requestId: "req-cas-1", attempt: 1 },
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  test("stop cancels pending_input and cascades stopChildrenForParentTask to descendants", async () => {
    const dev = makeDevice({ id: "dev-stop-1" });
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

    const pending: LocalAgentPendingInput = {
      reqId: "req-stop-cancel",
      attempt: 1,
      askedAt: new Date().toISOString(),
      questions: [{ id: "q1", question: "Continue?", required: true }],
    };

    // Parent task (needs_input) -> child (running) -> grandchild (running)
    await db.$client.unsafe(
      `INSERT INTO chisabot_local_agent_tasks (
         id, owner_user_id, device_id, device_name, environment_id, agent_id, bot_name,
         thread_id, agent, title, task, profile, isolation, network, cwd,
         status, capacity_active, pending_input, pending_input_request_id, parent_task_id, depth
       ) VALUES
       ('task-stop-root', 'user-1', $1, 'Core Host', $1, 'bot-1', 'Bot One', 't-stop', 'codex', 'Root', 'root', 'workspace', 'worktree', true, '/workspace/repo', 'needs_input', true, $2::text::jsonb, 'req-stop-cancel', NULL, 0),
       ('task-stop-child', 'user-1', $1, 'Core Host', $1, 'bot-1', 'Bot One', 't-stop', 'codex', 'Child', 'child', 'workspace', 'worktree', true, '/workspace/repo', 'running', true, NULL, NULL, 'task-stop-root', 1),
       ('task-stop-grandchild', 'user-1', $1, 'Core Host', $1, 'bot-1', 'Bot One', 't-stop', 'codex', 'Grandchild', 'grandchild', 'workspace', 'worktree', true, '/workspace/repo', 'running', true, NULL, NULL, 'task-stop-child', 2)`,
      [dev.id, JSON.stringify(pending)],
    );

    const stopped = await service.stop("user-1", "task-stop-root", "user");
    expect(stopped.status).toBe("cancelled");

    // Pending input was cancelled on the device
    expect(
      sent.some(
        (m) =>
          m.type === "agent_user_input_result" &&
          m.reqId === "req-stop-cancel" &&
          m.cancelled === true,
      ),
    ).toBe(true);

    // Child and grandchild were recursively cascaded to cancelled
    const statuses = await db.$client.unsafe<
      { id: string; status: string }[]
    >(
      "SELECT id, status FROM chisabot_local_agent_tasks WHERE id IN ('task-stop-root','task-stop-child','task-stop-grandchild') ORDER BY id",
    );
    expect([...statuses]).toEqual([
      { id: "task-stop-child", status: "cancelled" },
      { id: "task-stop-grandchild", status: "cancelled" },
      { id: "task-stop-root", status: "cancelled" },
    ]);
  });
});
