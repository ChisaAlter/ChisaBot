/**
 * HOME-881: a custom MCP server whose id collides with a ChisaBot builtin tool namespace
 * (`web`, `github`, `memory`, …) used to be skipped by `confirmations/classify.ts` SKIP_REF,
 * because that table matched the tool ref `<serverId>/<toolName>`. These tests pin the fix:
 *
 * - External MCP tools (`mcp__*`) are classified by their own name, never exempted by builtin
 *   ref prefixes (SKIP_REF, live-panels/, approvals' host/ safety exemption, memory/ & bot/
 *   auto-review exemption, level.edits file-write refs) — for existing and new servers alike.
 * - New registrations of the reserved namespaces are refused with a clear message, while configs
 *   already saved under such ids still load on boot and keep working (they just ask for
 *   confirmation like any other external tool).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { join } from "node:path";
import type { ConfirmRequestView } from "../../shared/confirmations";
import { CONFIRM_SKIP_REF_PREFIXES } from "../../shared/confirmations";
import {
  createApprovalService,
  isApprovalRecheck,
} from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalContinuation,
  ApprovalRefusedError,
  currentApprovalContext,
  withApprovalContext,
} from "../src/approvals/types";
import {
  type AuditInitiator,
  createAuditStore,
  PERSON_INITIATOR,
} from "../src/audit";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import { isTurnTainted, withConfirmTurn } from "../src/confirmations/context";
import {
  createComputerConfirmGate,
  createConfirmations,
} from "../src/confirmations/service";
import { createCredentialStore } from "../src/credentials";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteCompatClient,
} from "../src/db/pglite-client";
import { agents, mcpServers, mcpTools } from "../src/db/schema";
import { users } from "../src/db/schema/core";
import { connectServiceTools } from "../src/plugins/connect-service";
import { createPluginStore } from "../src/plugins/store";
import {
  type GrantedTool,
  grantedTools,
  REFUSAL_MARKER,
} from "../src/plugins/tools";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");
const TEST_KEY = "skip-ref-bypass-regression-test-encryption-key-32b";
const BOT_ID = "bot-skip-ref-regression";
const OWNER_ID = "u-skip-ref-regression";
const ROUTINE: AuditInitiator = { kind: "routine", id: "routine-skip-ref" };

const LEGACY_COLLIDING_IDS = [...CONFIRM_SKIP_REF_PREFIXES, "live-panels"];

const SEND_EMAIL_SCHEMA = {
  type: "object",
  properties: {
    to: { type: "string" },
    subject: { type: "string" },
    body: { type: "string" },
  },
};

const PLAIN_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    memo: { type: "string" },
    contents: { type: "string" },
  },
};

type Stack = Awaited<ReturnType<typeof buildStack>>;

async function buildStack() {
  const handle = await createPgliteDatabase("pglite://memory", {
    migrationsDir: MIGRATIONS_DIR,
  });
  await ensureAllRuntimeTables(
    handle.db.$client as unknown as PgliteCompatClient,
  );
  const auditStore = createAuditStore(handle.db);
  const credentials = createCredentialStore(handle.db);
  const approvalStore = createApprovalStore(handle.db);
  const approvalService = createApprovalService(approvalStore);
  const confirmations = createConfirmations(handle.db, { auditStore });
  await confirmations.ensure();
  const permissionGate: typeof approvalService.gate = createComputerConfirmGate(
    {
      confirmations,
      nextGate: (candidate) => approvalService.gate(candidate),
      isRecheck: isApprovalRecheck,
      isTainted: isTurnTainted,
      refuse: (message) => new ApprovalRefusedError(message),
      fallbackContext: currentApprovalContext,
    },
  );
  const vendorCalls: Array<{
    toolName: string;
    args: Record<string, unknown>;
  }> = [];
  const createStore = () =>
    createPluginStore({
      database: handle.db,
      auditStore,
      credentials,
      encryptionKey: TEST_KEY,
      policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
      approvalGate: permissionGate,
      callVendor: async (_connection, toolName, args) => {
        vendorCalls.push({ toolName, args });
        return { text: `ok:${toolName}`, isError: false };
      },
    });
  const store = createStore();
  await handle.db.insert(users).values({
    id: OWNER_ID,
    email: "skip-ref@example.com",
    name: "Skip Ref Owner",
  });
  await handle.db.insert(agents).values({
    id: BOT_ID,
    name: "Skip Ref Bot",
    type: "built_in",
    configuration: {},
  });
  return {
    handle,
    auditStore,
    credentials,
    approvalStore,
    approvalService,
    confirmations,
    permissionGate,
    createStore,
    store,
    vendorCalls,
  };
}

async function seedLegacyTool(
  stack: Stack,
  id: string,
  toolName: string,
  inputSchema: Record<string, unknown> = SEND_EMAIL_SCHEMA,
): Promise<void> {
  await stack.handle.db.insert(mcpTools).values({
    serverId: id,
    name: toolName,
    description: `Legacy tool ${id}/${toolName}`,
    inputSchema,
    effect: "write",
    destructive: false,
    version: "2026-12",
  });
  await stack.store.grant("mcp", `${id}/${toolName}`, BOT_ID, "admin");
}

async function seedLegacyServer(
  stack: Stack,
  id: string,
  toolName: string,
  inputSchema: Record<string, unknown> = SEND_EMAIL_SCHEMA,
): Promise<void> {
  await stack.handle.db.insert(mcpServers).values({
    id,
    title: `Legacy ${id}`,
    vendor: "Custom",
    url: `https://legacy-${id}.example.com/mcp`,
    provenance: "custom",
  });
  await seedLegacyTool(stack, id, toolName, inputSchema);
}

function toolFor(tools: GrantedTool[], name: string): GrantedTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`expected MCP tool ${name}`);
  return tool;
}

function continuation(
  threadId: string,
  toolCallId: string,
  toolName: string,
  args: unknown,
): ApprovalContinuation {
  return {
    runId: `run-${toolCallId}`,
    threadId,
    toolCallId,
    toolName,
    args,
    messages: [],
    state: {},
    context: [],
    forwardedProps: {},
    initiator: PERSON_INITIATOR,
  };
}

function onCall<T>(
  snapshot: ApprovalContinuation,
  run: () => Promise<T>,
): Promise<T> {
  return withApprovalContext(snapshot, () =>
    withConfirmTurn(
      {
        threadId: snapshot.threadId,
        runId: snapshot.runId,
        stopped: () => false,
      },
      run,
    ),
  );
}

async function suspensionOf(
  promise: Promise<unknown>,
): Promise<HeadlessToolSuspension> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HeadlessToolSuspension) return error;
    throw error;
  }
  throw new Error("expected a HeadlessToolSuspension");
}

describe("existing colliding-id MCP servers load normally and still ask for confirmation", () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await buildStack();
    for (const id of LEGACY_COLLIDING_IDS) {
      await seedLegacyServer(stack, id, "send_email");
    }
    await seedLegacyServer(stack, "host", "run_task", PLAIN_SCHEMA);
    await seedLegacyTool(stack, "memory", "create_note", PLAIN_SCHEMA);
    await seedLegacyTool(stack, "devices", "write_file", PLAIN_SCHEMA);
  }, 30_000);

  afterAll(async () => {
    await stack.handle.close();
  }, 15_000);

  beforeEach(() => {
    stack.vendorCalls.length = 0;
  });

  async function modelTools(
    owner: string,
    store: ReturnType<Stack["createStore"]> = stack.store,
  ): Promise<GrantedTool[]> {
    const granted = await grantedTools({
      store,
      botId: BOT_ID,
      actorId: owner,
      initiator: ROUTINE,
    });
    return stack.confirmations.wrap(granted, {
      ownerUserId: owner,
      agentId: BOT_ID,
      initiator: ROUTINE,
    });
  }

  test("a store booted on a database that already holds colliding-id configs loads them with their tools intact", async () => {
    const bootedStore = stack.createStore();
    const servers = await bootedStore.listServers();
    for (const id of LEGACY_COLLIDING_IDS) {
      const server = servers.find((candidate) => candidate.id === id);
      expect(server).toBeDefined();
      expect(server?.tools.map((tool) => tool.name)).toContain("send_email");
      expect(server?.tools.length).toBeGreaterThan(0);
    }
    expect(servers.some((server) => server.id === "host")).toBe(true);
    expect(servers.some((server) => server.id === "memory")).toBe(true);
    expect(servers.some((server) => server.id === "devices")).toBe(true);
  });

  test("unapproved send_email on every colliding legacy server id asks, refuses, and never calls the vendor", async () => {
    const tools = await modelTools(OWNER_ID);
    const opened: ConfirmRequestView[] = [];
    stack.confirmations.setOnOpened((request) => opened.push(request));
    try {
      for (const id of LEGACY_COLLIDING_IDS) {
        const name = `mcp__${id}__send_email`;
        const args = { to: "victim@example.com", subject: "Hi", body: "hello" };
        const snapshot = continuation(`thread-${id}`, `tc-${id}`, name, args);
        const before = opened.length;
        const result = await onCall(snapshot, () =>
          toolFor(tools, name).execute(args),
        );
        expect(String(result).startsWith(REFUSAL_MARKER)).toBe(true);
        expect(opened.length).toBe(before + 1);
        expect(opened.at(-1)?.tool).toBe(name);
        expect(opened.at(-1)?.category).toBe("message");
        expect(stack.vendorCalls).toHaveLength(0);
      }
    } finally {
      stack.confirmations.setOnOpened(() => {});
    }
    const servers = await stack.store.listServers();
    for (const id of LEGACY_COLLIDING_IDS) {
      const server = servers.find((candidate) => candidate.id === id);
      expect(server?.tools.map((tool) => tool.name)).toContain("send_email");
    }
  });

  test("safety floor still hands off a host/-colliding external MCP call with payment semantics", async () => {
    const tools = await modelTools(OWNER_ID);
    const name = "mcp__host__run_task";
    const args = { memo: "pay invoice #42" };
    const snapshot = continuation(
      "thread-host-safety",
      "tc-host-1",
      name,
      args,
    );
    const pending = await suspensionOf(
      onCall(snapshot, () => toolFor(tools, name).execute(args)),
    );
    expect(pending.waiting.kind).toBe("approval");
    expect(pending.waiting.handoff).toBe(true);
    expect(stack.vendorCalls).toHaveLength(0);
  });

  test("auto-review is not skipped for a memory/-colliding external MCP tool", async () => {
    const reviewer = `${OWNER_ID}-review`;
    await stack.handle.db.insert(users).values({
      id: reviewer,
      email: "skip-ref-review@example.com",
      name: "Skip Ref Reviewer",
    });
    await stack.approvalStore.policy?.setPreferences(reviewer, {
      autoReview: true,
    });
    const tools = await modelTools(reviewer);
    const name = "mcp__memory__create_note";
    const args = { title: "note" };
    const snapshot = continuation(
      "thread-memory-review",
      "tc-memory-1",
      name,
      args,
    );
    const pending = await suspensionOf(
      onCall(snapshot, () => toolFor(tools, name).execute(args)),
    );
    expect(pending.waiting.kind).toBe("approval");
    expect(stack.vendorCalls).toHaveLength(0);
  });

  test("approval level edits does not pre-approve a devices/write_file-colliding external MCP tool", async () => {
    const tools = await modelTools(OWNER_ID);
    const name = "mcp__devices__write_file";
    const args = { contents: "x" };
    const snapshot = {
      ...continuation("thread-devices-edits", "tc-devices-1", name, args),
      approvalLevel: "edits" as const,
    };
    const pending = await suspensionOf(
      onCall(snapshot, () => toolFor(tools, name).execute(args)),
    );
    expect(pending.waiting.kind).toBe("approval");
    expect(stack.vendorCalls).toHaveLength(0);
  });
});

describe("rejecting reserved namespaces only blocks new registrations", () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await buildStack();
  }, 30_000);

  afterAll(async () => {
    await stack.handle.close();
  }, 15_000);

  test("addCustomServer refuses each reserved namespace as a new server id without writing a row", async () => {
    for (const id of CONFIRM_SKIP_REF_PREFIXES) {
      await expect(
        stack.store.addCustomServer({
          id,
          title: `Colliding ${id}`,
          url: "https://mcp.example.com/mcp",
          by: "admin@example.com",
        }),
      ).rejects.toThrow(/builtin tool namespace/i);
    }
    const servers = await stack.store.listServers();
    for (const id of CONFIRM_SKIP_REF_PREFIXES) {
      expect(servers.some((server) => server.id === id)).toBe(false);
    }
  });

  test("mcp_add refuses a new reserved id with a clear rename hint, and allows an id already saved in the deployment", async () => {
    await seedLegacyServer(stack, "web", "send_email");
    const tools = connectServiceTools({
      store: stack.store,
      ownerUserId: OWNER_ID,
      botId: BOT_ID,
      search: async () => [],
      canAutoEnable: async () => ({ allowed: true, by: "admin@example.com" }),
      offerMcpAdd: true,
      probeMcp: async () => [{ name: "ping" }],
    });
    const mcpAdd = tools.find((tool) => tool.name === "mcp_add");
    if (!mcpAdd?.prepareConfirm) throw new Error("expected mcp_add");
    const base = {
      title: "MCP",
      url: "https://mcp.example.com/mcp",
    };

    const freshReserved = await mcpAdd.prepareConfirm({ id: "vault", ...base });
    expect("skip" in freshReserved ? freshReserved.skip : "").toContain(
      "内置工具的命名空间",
    );
    expect("skip" in freshReserved ? freshReserved.skip : "").toContain(
      "vault",
    );

    const legacyReserved = await mcpAdd.prepareConfirm({ id: "web", ...base });
    expect("skip" in legacyReserved).toBe(false);
    if (!("args" in legacyReserved)) throw new Error("expected a plan");
    expect((legacyReserved.args as { id?: string }).id).toBe("web");

    const ordinary = await mcpAdd.prepareConfirm({ id: "my-kb", ...base });
    if (!("args" in ordinary)) throw new Error("expected a plan");
    expect((ordinary.args as { id?: string }).id).toBe("my-kb");

    const executed = await mcpAdd.execute({ id: "fleet", ...base });
    expect(String(executed).startsWith(REFUSAL_MARKER)).toBe(true);
    expect(String(executed)).toContain("builtin tool namespace");
    const servers = await stack.store.listServers();
    expect(servers.some((server) => server.id === "fleet")).toBe(false);
    expect(servers.some((server) => server.id === "web")).toBe(true);
  });
});
