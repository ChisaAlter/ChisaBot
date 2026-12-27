import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { join } from "node:path";
import type {
  ConfirmCategory,
  ConfirmRequestView,
} from "../../shared/confirmations";
import {
  createApprovalService,
  DECLINED_BY_PERSON,
  HANDLED_BY_PERSON,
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
import {
  isTurnTainted,
  markTurnTainted,
  withConfirmTurn,
  withTurnTaint,
} from "../src/confirmations/context";
import {
  createComputerConfirmGate,
  createConfirmations,
  DECLINED,
} from "../src/confirmations/service";
import { createCredentialStore } from "../src/credentials";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteCompatClient,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { agents, mcpServers, mcpTools } from "../src/db/schema";
import { users } from "../src/db/schema/core";
import { foldMcpToolsForModel } from "../src/plugins/mcp-lazy";
import { createPluginStore } from "../src/plugins/store";
import {
  type GrantedTool,
  grantedTools,
  REFUSAL_MARKER,
} from "../src/plugins/tools";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");
const TEST_KEY = "mcp-approval-regression-test-encryption-key-32b";
const BOT_ID = "bot-mcp-regression";
const SERVER_ID = "srv-mcp";
const ROUTINE: AuditInitiator = { kind: "routine", id: "routine-mcp-1" };

const MCP_TOOLS = [
  { name: "send_email", effect: "write" },
  { name: "delete_record", effect: "write" },
  { name: "pay_invoice", effect: "write" },
  { name: "create_note", effect: "write" },
  { name: "process_invoice", effect: "write" },
  { name: "list_items", effect: "read" },
] as const;

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    to: { type: "string" },
    subject: { type: "string" },
    body: { type: "string" },
    id: { type: "string" },
    amount: { type: "number" },
    title: { type: "string" },
    memo: { type: "string" },
    limit: { type: "number" },
  },
};

function toolName(name: string): string {
  return `mcp__${SERVER_ID}__${name}`;
}

function refOf(name: string): string {
  return `${SERVER_ID}/${name}`;
}

describe("MCP 工具审批拦截回归（#1011 后）：声明需审批的工具未批准不执行、批准后执行、拒绝不执行", () => {
  let handle: PgliteDatabaseHandle;
  let approvalStore: ReturnType<typeof createApprovalStore>;
  let approvalService: ReturnType<typeof createApprovalService>;
  let confirmations: ReturnType<typeof createConfirmations>;
  let store: ReturnType<typeof createPluginStore>;
  let vendorCalls: Array<{ toolName: string; args: Record<string, unknown> }> =
    [];
  let ownerSeq = 0;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(
      handle.db.$client as unknown as PgliteCompatClient,
    );
    const auditStore = createAuditStore(handle.db);
    const credentials = createCredentialStore(handle.db);
    approvalStore = createApprovalStore(handle.db);
    approvalService = createApprovalService(approvalStore);
    confirmations = createConfirmations(handle.db, { auditStore });
    await confirmations.ensure();

    const permissionGate: typeof approvalService.gate =
      createComputerConfirmGate({
        confirmations,
        nextGate: (candidate) => approvalService.gate(candidate),
        isRecheck: isApprovalRecheck,
        isTainted: isTurnTainted,
        refuse: (message) => new ApprovalRefusedError(message),
        fallbackContext: currentApprovalContext,
      });

    store = createPluginStore({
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

    await handle.db.insert(agents).values({
      id: BOT_ID,
      name: "MCP Regression Bot",
      type: "built_in",
      configuration: {},
    });
    await handle.db.insert(mcpServers).values({
      id: SERVER_ID,
      title: "Regression MCP",
      vendor: "Custom",
      url: "https://mcp.example.com/mcp",
      provenance: "custom",
    });
    await handle.db.insert(mcpTools).values(
      MCP_TOOLS.map((tool) => ({
        serverId: SERVER_ID,
        name: tool.name,
        description: `Regression tool ${tool.name}`,
        inputSchema: INPUT_SCHEMA,
        effect: tool.effect,
        destructive: false,
        version: "2026-12",
      })),
    );
    for (const tool of MCP_TOOLS) {
      await store.grant("mcp", refOf(tool.name), BOT_ID, "admin");
    }
  }, 30_000);

  afterAll(async () => {
    await handle.close();
  }, 15_000);

  beforeEach(() => {
    vendorCalls = [];
  });

  async function createOwner(): Promise<string> {
    ownerSeq += 1;
    const id = `u-mcp-reg-${ownerSeq}`;
    await handle.db.insert(users).values({
      id,
      email: `${id}@example.com`,
      name: `Owner ${ownerSeq}`,
    });
    return id;
  }

  async function modelTools(
    owner: string,
    initiator?: AuditInitiator,
  ): Promise<GrantedTool[]> {
    const granted = await grantedTools({
      store,
      botId: BOT_ID,
      actorId: owner,
      ...(initiator ? { initiator } : {}),
    });
    return confirmations.wrap(granted, {
      ownerUserId: owner,
      agentId: BOT_ID,
      ...(initiator ? { initiator } : {}),
    });
  }

  function toolFor(tools: GrantedTool[], name: string): GrantedTool {
    const tool = tools.find((candidate) => candidate.name === toolName(name));
    if (!tool) throw new Error(`expected MCP tool ${toolName(name)}`);
    return tool;
  }

  function continuation(
    threadId: string,
    toolCallId: string,
    name: string,
    args: unknown,
    initiator: AuditInitiator = PERSON_INITIATOR,
  ): ApprovalContinuation {
    return {
      runId: `run-${toolCallId}`,
      threadId,
      toolCallId,
      toolName: toolName(name),
      args,
      messages: [],
      state: {},
      context: [],
      forwardedProps: {},
      initiator,
    };
  }

  /** Runs a tool call the way a turn runtime does: with an approval context and a confirm turn. */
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

  test("未经批准的 send_email 不执行：出确认卡；批准后只执行一次；拒绝则永不执行", async () => {
    const owner = await createOwner();
    const threadId = `thread-send-${owner}`;
    const send = toolFor(await modelTools(owner, ROUTINE), "send_email");
    const call = (toolCallId: string, args: Record<string, unknown>) =>
      onCall(
        continuation(threadId, toolCallId, "send_email", args, ROUTINE),
        () => send.execute(args),
      );
    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((request) => opened.push(request));
    try {
      const args = { to: "alice@example.com", subject: "Hi", body: "hello" };
      const first = await call("tc-send-1", args);
      expect(first.startsWith(REFUSAL_MARKER)).toBe(true);
      expect(vendorCalls).toHaveLength(0);
      const card = opened.at(-1);
      expect(card?.tool).toBe(toolName("send_email"));
      expect(card?.category).toBe("message");
      if (!card) throw new Error("expected a confirmation card");

      await confirmations.decide(owner, card.id, "approve");
      const second = await call("tc-send-2", args);
      expect(second).toContain("ok:send_email");
      expect(vendorCalls).toHaveLength(1);

      const third = await call("tc-send-3", args);
      expect(third.startsWith(REFUSAL_MARKER)).toBe(true);
      expect(vendorCalls).toHaveLength(1);

      const deniedArgs = {
        to: "bob@example.com",
        subject: "Hi",
        body: "hello",
      };
      const fourth = await call("tc-send-4", deniedArgs);
      expect(fourth.startsWith(REFUSAL_MARKER)).toBe(true);
      const denyCard = opened.at(-1);
      expect(denyCard?.tool).toBe(toolName("send_email"));
      if (!denyCard) throw new Error("expected a denial card");
      await confirmations.decide(owner, denyCard.id, "deny");

      const fifth = await call("tc-send-5", deniedArgs);
      expect(fifth.startsWith(REFUSAL_MARKER)).toBe(true);
      expect(vendorCalls).toHaveLength(1);
    } finally {
      confirmations.setOnOpened(() => {});
    }
  });

  test("按名字声明需确认的 MCP 工具（发消息 / 删除 / 付款）未批准都不会执行", async () => {
    const owner = await createOwner();
    const threadId = `thread-matrix-${owner}`;
    const tools = await modelTools(owner, ROUTINE);
    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((request) => opened.push(request));
    try {
      const matrix: Array<[string, ConfirmCategory]> = [
        ["send_email", "message"],
        ["delete_record", "delete"],
        ["pay_invoice", "purchase"],
      ];
      for (const [name, category] of matrix) {
        const args = {
          id: "rec-1",
          to: "someone@example.com",
          amount: 12,
        };
        const before = opened.length;
        const result = await onCall(
          continuation(threadId, `tc-matrix-${name}`, name, args, ROUTINE),
          () => toolFor(tools, name).execute(args),
        );
        expect(result.startsWith(REFUSAL_MARKER)).toBe(true);
        expect(opened.length).toBe(before + 1);
        expect(opened.at(-1)?.tool).toBe(toolName(name));
        expect(opened.at(-1)?.category).toBe(category);
        expect(vendorCalls).toHaveLength(0);
      }
    } finally {
      confirmations.setOnOpened(() => {});
    }
  });

  test("交互回合里确认卡未点选前不执行；点确认后执行一次；点取消返回取消文案且不执行", async () => {
    const owner = await createOwner();
    const threadId = `thread-int-${owner}`;
    const send = toolFor(await modelTools(owner), "send_email");
    const call = (toolCallId: string, args: Record<string, unknown>) =>
      onCall(
        continuation(
          threadId,
          toolCallId,
          "send_email",
          args,
          PERSON_INITIATOR,
        ),
        () => send.execute(args),
      );
    const approveArgs = { to: "carol@example.com", subject: "s", body: "b" };
    confirmations.setOnOpened((request) => {
      setTimeout(() => {
        void confirmations.decide(owner, request.id, "approve").catch(() => {});
      }, 25);
    });
    try {
      const approved = await call("tc-int-1", approveArgs);
      expect(approved).toContain("ok:send_email");
      expect(vendorCalls).toHaveLength(1);
    } finally {
      confirmations.setOnOpened(() => {});
    }

    const denyArgs = { to: "dave@example.com", subject: "s", body: "b" };
    confirmations.setOnOpened((request) => {
      setTimeout(() => {
        void confirmations.decide(owner, request.id, "deny").catch(() => {});
      }, 25);
    });
    try {
      const denied = await call("tc-int-2", denyArgs);
      expect(denied).toContain(DECLINED);
      expect(vendorCalls).toHaveLength(1);
    } finally {
      confirmations.setOnOpened(() => {});
    }
  });

  test("污点回合里即使偏好是直接做，声明需确认的 MCP 工具也强制先问", async () => {
    const owner = await createOwner();
    const threadId = `thread-taint-${owner}`;
    await confirmations.setPref(owner, "message", "auto");
    const send = toolFor(await modelTools(owner, ROUTINE), "send_email");
    const call = (toolCallId: string, args: Record<string, unknown>) =>
      onCall(
        continuation(threadId, toolCallId, "send_email", args, ROUTINE),
        () => send.execute(args),
      );
    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((request) => opened.push(request));
    try {
      const clean = await call("tc-taint-1", {
        to: "clean@example.com",
        subject: "s",
        body: "b",
      });
      expect(clean).toContain("ok:send_email");
      expect(vendorCalls).toHaveLength(1);

      const tainted = await withTurnTaint(() => {
        markTurnTainted("web_search");
        return onCall(
          continuation(
            threadId,
            "tc-taint-2",
            "send_email",
            { to: "tainted@example.com", subject: "s", body: "b" },
            ROUTINE,
          ),
          () =>
            send.execute({
              to: "tainted@example.com",
              subject: "s",
              body: "b",
            }),
        );
      });
      expect(tainted.startsWith(REFUSAL_MARKER)).toBe(true);
      expect(opened.at(-1)?.tool).toBe(toolName("send_email"));
      expect(opened.at(-1)?.category).toBe("message");
      expect(vendorCalls).toHaveLength(1);
    } finally {
      confirmations.setOnOpened(() => {});
    }
  });

  test("mcp_call 折叠代理仍经过确认层，未经批准不会执行被折叠的 MCP 工具", async () => {
    const owner = await createOwner();
    const threadId = `thread-lazy-${owner}`;
    const tools = await modelTools(owner, ROUTINE);
    const folded = foldMcpToolsForModel(tools);
    expect(folded.active).toBe(true);
    expect(folded.foldedNames.has(toolName("send_email"))).toBe(true);
    const callTool = folded.callTool;
    if (!callTool) throw new Error("expected the mcp_call proxy tool");
    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((request) => opened.push(request));
    try {
      const args = {
        to: "lazy@example.com",
        subject: "via mcp_call",
        body: "hi",
      };
      const blocked = await onCall(
        continuation(threadId, "tc-lazy-1", "send_email", args, ROUTINE),
        () => callTool.execute({ name: refOf("send_email"), arguments: args }),
      );
      expect(String(blocked).startsWith(REFUSAL_MARKER)).toBe(true);
      expect(vendorCalls).toHaveLength(0);
      const card = opened.at(-1);
      expect(card?.tool).toBe(toolName("send_email"));
      if (!card) throw new Error("expected a confirmation card");

      await confirmations.decide(owner, card.id, "approve");
      const ran = await onCall(
        continuation(threadId, "tc-lazy-2", "send_email", args, ROUTINE),
        () =>
          callTool.execute({
            name: toolName("send_email"),
            arguments: args,
          }),
      );
      expect(String(ran)).toContain("ok:send_email");
      expect(vendorCalls).toHaveLength(1);
    } finally {
      confirmations.setOnOpened(() => {});
    }
  });

  test("审批层：开启先问再做后，未被确认层分类的 MCP 工具也须批准；allow_once 只执行一次；拒绝后等价调用不再执行", async () => {
    const owner = await createOwner();
    await approvalStore.setEnabled(owner, true);
    const threadId = `thread-approval-${owner}`;
    const note = toolFor(await modelTools(owner, ROUTINE), "create_note");
    const call = (toolCallId: string, args: Record<string, unknown>) =>
      onCall(continuation(threadId, toolCallId, "create_note", args), () =>
        note.execute(args),
      );

    const pending = await suspensionOf(call("tc-note-1", { title: "first" }));
    expect(pending.waiting.kind).toBe("approval");
    const approvalId = String(pending.waiting.approvalId);
    expect(vendorCalls).toHaveLength(0);

    await approvalService.decide(owner, approvalId, "allow_once");
    const approvedResult = await call("tc-note-1", { title: "first" });
    expect(String(approvedResult)).toContain("ok:create_note");
    expect(vendorCalls).toHaveLength(1);

    const replayed = await call("tc-note-1", { title: "first" });
    expect(String(replayed)).toContain("ok:create_note");
    expect(vendorCalls).toHaveLength(1);

    const nextPending = await suspensionOf(
      call("tc-note-2", { title: "first" }),
    );
    expect(nextPending.waiting.kind).toBe("approval");
    expect(vendorCalls).toHaveLength(1);
    await approvalService.decide(
      owner,
      String(nextPending.waiting.approvalId),
      "deny",
    );
    const denied = await call("tc-note-2", { title: "first" });
    expect(String(denied)).toContain(DECLINED_BY_PERSON);
    expect(vendorCalls).toHaveLength(1);

    const declinedAgain = await call("tc-note-3", { title: "first" });
    expect(String(declinedAgain)).toContain(DECLINED_BY_PERSON);
    expect(vendorCalls).toHaveLength(1);
  });

  test("审批规则声明先问：个人 ask 规则在未开全局开关时也让 MCP 工具须批准，批准后执行", async () => {
    const owner = await createOwner();
    await approvalService.createRule(owner, {
      botId: BOT_ID,
      toolRef: refOf("create_note"),
      effect: "write",
      scope: SERVER_ID,
      behaviour: "ask",
    });
    const threadId = `thread-rule-${owner}`;
    const note = toolFor(await modelTools(owner, ROUTINE), "create_note");
    const call = (toolCallId: string, args: Record<string, unknown>) =>
      onCall(continuation(threadId, toolCallId, "create_note", args), () =>
        note.execute(args),
      );

    const pending = await suspensionOf(call("tc-rule-1", { title: "rule" }));
    expect(pending.waiting.kind).toBe("approval");
    expect(vendorCalls).toHaveLength(0);

    await approvalService.decide(
      owner,
      String(pending.waiting.approvalId),
      "allow_once",
    );
    const ran = await call("tc-rule-1", { title: "rule" });
    expect(String(ran)).toContain("ok:create_note");
    expect(vendorCalls).toHaveLength(1);
  });

  test("安全底线：带付款语义的 MCP 调用一律交还本人，不能 allow_once，handled 也不代执行", async () => {
    const owner = await createOwner();
    const threadId = `thread-safety-${owner}`;
    const invoice = toolFor(
      await modelTools(owner, ROUTINE),
      "process_invoice",
    );
    const args = { memo: "pay invoice #42", amount: 42 };
    const call = (toolCallId: string) =>
      onCall(continuation(threadId, toolCallId, "process_invoice", args), () =>
        invoice.execute(args),
      );

    const pending = await suspensionOf(call("tc-invoice-1"));
    expect(pending.waiting.kind).toBe("approval");
    expect(pending.waiting.handoff).toBe(true);
    const approvalId = String(pending.waiting.approvalId);
    expect(vendorCalls).toHaveLength(0);

    await expect(
      approvalService.decide(owner, approvalId, "allow_once"),
    ).rejects.toBeInstanceOf(ApprovalRefusedError);
    await suspensionOf(call("tc-invoice-1"));
    expect(vendorCalls).toHaveLength(0);

    await approvalService.decide(owner, approvalId, "handled");
    const replay = await withApprovalContext(
      continuation(threadId, "tc-invoice-1", "process_invoice", args),
      () =>
        store.callTool({
          ref: refOf("process_invoice"),
          args,
          botId: BOT_ID,
          actorId: owner,
          initiator: PERSON_INITIATOR,
        }),
    );
    expect(String(replay)).toContain(HANDLED_BY_PERSON);
    expect(vendorCalls).toHaveLength(0);

    const again = await suspensionOf(call("tc-invoice-2"));
    expect(again.waiting.handoff).toBe(true);
    expect(vendorCalls).toHaveLength(0);
  });

  test("没有会话上下文时需审批的 MCP 调用直接拒绝，不执行 vendor", async () => {
    const owner = await createOwner();
    await approvalStore.setEnabled(owner, true);
    await expect(
      store.callTool({
        ref: refOf("create_note"),
        args: { title: "no context" },
        botId: BOT_ID,
        actorId: owner,
      }),
    ).rejects.toBeInstanceOf(ApprovalRefusedError);
    expect(vendorCalls).toHaveLength(0);
  });

  test("只读 MCP 工具在开启先问再做的账号下仍直接执行，不被审批误拦", async () => {
    const owner = await createOwner();
    await approvalStore.setEnabled(owner, true);
    const threadId = `thread-read-${owner}`;
    const list = toolFor(await modelTools(owner, ROUTINE), "list_items");
    const args = { limit: 5 };
    const result = await onCall(
      continuation(threadId, "tc-read-1", "list_items", args),
      () => list.execute(args),
    );
    expect(String(result)).toContain("ok:list_items");
    expect(vendorCalls).toHaveLength(1);
  });
});
