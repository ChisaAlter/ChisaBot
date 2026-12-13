/**
 * 形式化状态机证明与真实 PGlite 生产存储绑定验证：
 * Plugin Store 三层判定隔离（grant / policy / audit）
 * 与一次性 CAS 审批状态机（`server/src/plugins/store.ts` & `server/src/plugins/store/policy-store.ts`）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { desc, eq } from "drizzle-orm";
import fc from "fast-check";
import { assertModelHolds, type StateModel } from "../../shared/verification/model-checker";
import { createAuditStore } from "../src/audit";
import type { ActionPolicy } from "../src/computer/policy";
import { createCredentialStore } from "../src/credentials";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { agents, auditEvents, mcpServers, mcpTools } from "../src/db/schema";
import type { McpEnhancementStore } from "../src/plugins/mcp-enhancements";
import { createPluginStore, PluginRefusedError } from "../src/plugins/store";
import { createPluginAuditStore } from "../src/plugins/store/audit-store";
import { createPluginPolicyStore } from "../src/plugins/store/policy-store";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const TEST_KEY = "formal-plugin-store-test-encryption-key-32b";

type GrantMode = "none" | "explicit" | "auto_grant";
type PolicyVerdict = "allow" | "deny_enforce" | "deny_dry_run";
type LayerPhase = "idle" | "l1_passed" | "l2_passed" | "executed" | "refused";

type PluginLayerState = {
  grantMode: GrantMode;
  toolDisabled: boolean;
  policyVerdict: PolicyVerdict;
  contentSafe: boolean;
  privateShareAllowed: boolean;
  phase: LayerPhase;
  l2Evaluated: boolean;
  vendorExecutions: number;
  auditRejections: number;
  auditExecutions: number;
};

const initialPluginLayerState = (): PluginLayerState => ({
  grantMode: "none",
  toolDisabled: false,
  policyVerdict: "allow",
  contentSafe: true,
  privateShareAllowed: true,
  phase: "idle",
  l2Evaluated: false,
  vendorExecutions: 0,
  auditRejections: 0,
  auditExecutions: 0,
});

const pluginLayerModel: StateModel<PluginLayerState> = {
  name: "plugin-store-three-layer-isolation",
  initial: initialPluginLayerState,
  canonicalize: (s) =>
    [
      s.grantMode,
      s.toolDisabled ? 1 : 0,
      s.policyVerdict,
      s.contentSafe ? 1 : 0,
      s.privateShareAllowed ? 1 : 0,
      s.phase,
      s.l2Evaluated ? 1 : 0,
      s.vendorExecutions,
      s.auditRejections,
      s.auditExecutions,
    ].join("|"),
  isTerminal: (s) => s.phase === "executed" || s.phase === "refused",
  transitions: [
    {
      name: "cfg_grant_explicit",
      guard: (s) => s.phase === "idle" && s.grantMode === "none",
      apply: (s) => ({ ...s, grantMode: "explicit" }),
    },
    {
      name: "cfg_grant_auto",
      guard: (s) => s.phase === "idle" && s.grantMode === "none",
      apply: (s) => ({ ...s, grantMode: "auto_grant" }),
    },
    {
      name: "cfg_disable_tool",
      guard: (s) => s.phase === "idle" && !s.toolDisabled,
      apply: (s) => ({ ...s, toolDisabled: true }),
    },
    {
      name: "cfg_policy_deny_enforce",
      guard: (s) => s.phase === "idle" && s.policyVerdict === "allow",
      apply: (s) => ({ ...s, policyVerdict: "deny_enforce" }),
    },
    {
      name: "cfg_policy_deny_dry_run",
      guard: (s) => s.phase === "idle" && s.policyVerdict === "allow",
      apply: (s) => ({ ...s, policyVerdict: "deny_dry_run" }),
    },
    {
      name: "cfg_content_unsafe",
      guard: (s) => s.phase === "idle" && s.contentSafe,
      apply: (s) => ({ ...s, contentSafe: false }),
    },
    {
      name: "cfg_private_share_deny",
      guard: (s) => s.phase === "idle" && s.privateShareAllowed,
      apply: (s) => ({ ...s, privateShareAllowed: false }),
    },
    {
      name: "l1_grant_check",
      guard: (s) => s.phase === "idle",
      apply: (s) =>
        s.grantMode === "none" || s.toolDisabled
          ? { ...s, phase: "refused", auditRejections: s.auditRejections + 1 }
          : { ...s, phase: "l1_passed" },
    },
    {
      name: "l2_policy_evaluate",
      guard: (s) => s.phase === "l1_passed",
      apply: (s) => {
        const auditRej =
          s.auditRejections + (s.policyVerdict !== "allow" ? 1 : 0);
        if (s.policyVerdict === "deny_enforce") {
          return {
            ...s,
            l2Evaluated: true,
            phase: "refused",
            auditRejections: auditRej,
          };
        }
        if (!s.contentSafe || !s.privateShareAllowed) {
          return {
            ...s,
            l2Evaluated: true,
            phase: "refused",
            auditRejections: auditRej + 1,
          };
        }
        return {
          ...s,
          l2Evaluated: true,
          phase: "l2_passed",
          auditRejections: auditRej,
        };
      },
    },
    {
      name: "l3_execute_and_audit",
      guard: (s) => s.phase === "l2_passed",
      apply: (s) => ({
        ...s,
        phase: "executed",
        vendorExecutions: s.vendorExecutions + 1,
        auditExecutions: s.auditExecutions + 1,
      }),
    },
  ],
  invariants: [
    {
      name: "l1_blocks_never_reach_l2_or_vendor",
      check: (s) =>
        (s.grantMode !== "none" && !s.toolDisabled) ||
        (!s.l2Evaluated && s.vendorExecutions === 0) ||
        "未授权或已停用工具越层进入 Policy/Vendor",
    },
    {
      name: "l2_blocks_never_execute_vendor",
      check: (s) =>
        (s.policyVerdict !== "deny_enforce" &&
          s.contentSafe &&
          s.privateShareAllowed) ||
        s.vendorExecutions === 0 ||
        "L2 策略/内容治理/共享门禁拦截失效",
    },
    {
      name: "dry_run_denial_still_audited",
      check: (s) =>
        s.phase !== "executed" ||
        s.policyVerdict !== "deny_dry_run" ||
        (s.auditRejections >= 1 && s.auditExecutions === 1) ||
        "dry-run 拒绝未落审计",
    },
    {
      name: "every_terminal_outcome_is_audited",
      check: (s) =>
        s.phase === "refused"
          ? s.auditRejections >= 1
          : s.phase === "executed"
            ? s.auditExecutions === 1 && s.vendorExecutions === 1
            : true,
    },
  ],
};

type ApprovalStatus =
  | "none"
  | "pending"
  | "approved"
  | "denied"
  | "consumed"
  | "completed";
type ApprovalDecision = null | "allow_once" | "allow_always" | "deny";

type ApprovalCasState = {
  status: ApprovalStatus;
  decision: ApprovalDecision;
  ruleActive: boolean;
  digestMutated: boolean;
  consumeCount: number;
  resultSavedCount: number;
  auditDecisionCount: number;
};

const initialApprovalState = (): ApprovalCasState => ({
  status: "none",
  decision: null,
  ruleActive: false,
  digestMutated: false,
  consumeCount: 0,
  resultSavedCount: 0,
  auditDecisionCount: 0,
});

function applyConsumeCas(s: Readonly<ApprovalCasState>): ApprovalCasState {
  if (s.digestMutated || s.status !== "approved") return { ...s };
  if (s.decision === "allow_always" && !s.ruleActive) return { ...s };
  return { ...s, status: "consumed", consumeCount: s.consumeCount + 1 };
}

const approvalCasModel: StateModel<ApprovalCasState> = {
  name: "approval-one-shot-cas",
  initial: initialApprovalState,
  canonicalize: (s) =>
    [
      s.status,
      s.decision ?? "_",
      s.ruleActive ? 1 : 0,
      s.digestMutated ? 1 : 0,
      s.consumeCount,
      s.resultSavedCount,
      s.auditDecisionCount,
    ].join("|"),
  isTerminal: (s) =>
    s.status === "denied" ||
    s.status === "completed" ||
    (s.status === "approved" &&
      (s.digestMutated || (s.decision === "allow_always" && !s.ruleActive))),
  transitions: [
    {
      name: "open_pending",
      guard: (s) => s.status === "none",
      apply: (s) => ({ ...s, status: "pending" }),
    },
    {
      name: "open_auto_approved_by_rule",
      guard: (s) => s.status === "none",
      apply: (s) => ({
        ...s,
        status: "approved",
        decision: "allow_always",
        ruleActive: true,
      }),
    },
    {
      name: "decide_allow_once",
      guard: (s) => s.status === "pending",
      apply: (s) => ({
        ...s,
        status: "approved",
        decision: "allow_once",
        auditDecisionCount: s.auditDecisionCount + 1,
      }),
    },
    {
      name: "decide_allow_always",
      guard: (s) => s.status === "pending",
      apply: (s) => ({
        ...s,
        status: "approved",
        decision: "allow_always",
        ruleActive: true,
        auditDecisionCount: s.auditDecisionCount + 1,
      }),
    },
    {
      name: "decide_deny",
      guard: (s) => s.status === "pending",
      apply: (s) => ({
        ...s,
        status: "denied",
        decision: "deny",
        auditDecisionCount: s.auditDecisionCount + 1,
      }),
    },
    {
      name: "duplicate_decide_rejected",
      guard: (s) => s.status !== "none" && s.status !== "pending",
      apply: (s) => ({ ...s }),
    },
    {
      name: "mutate_action_digest",
      guard: (s) =>
        (s.status === "pending" || s.status === "approved") && !s.digestMutated,
      apply: (s) => ({ ...s, digestMutated: true }),
    },
    {
      name: "revoke_allow_always_rule",
      guard: (s) => s.ruleActive && s.status === "approved",
      apply: (s) => ({ ...s, ruleActive: false }),
    },
    {
      name: "consume_cas",
      guard: (s) =>
        s.status === "approved" ||
        s.status === "consumed" ||
        s.status === "denied",
      apply: (s) => applyConsumeCas(s),
    },
    {
      name: "save_result_once",
      guard: (s) => s.status === "consumed",
      apply: (s) =>
        s.resultSavedCount === 0 ? { ...s, resultSavedCount: 1 } : { ...s },
    },
    {
      name: "finish_consumed",
      guard: (s) => s.status === "consumed" && s.resultSavedCount === 1,
      apply: (s) => ({ ...s, status: "completed" }),
    },
  ],
  invariants: [
    {
      name: "one_shot_consume_cas",
      check: (s) => s.consumeCount <= 1 || `审批被消费 ${s.consumeCount} 次`,
    },
    {
      name: "denied_never_consumed",
      check: (s) => s.status !== "denied" || s.consumeCount === 0,
    },
    {
      name: "digest_mutation_blocks_consumption",
      check: (s) => !s.digestMutated || s.consumeCount === 0,
    },
    {
      name: "revoked_rule_blocks_consumption",
      check: (s) =>
        s.decision !== "allow_always" || s.ruleActive || s.consumeCount === 0,
    },
    {
      name: "decision_and_result_immutable",
      check: (s) => s.auditDecisionCount <= 1 && s.resultSavedCount <= 1,
    },
  ],
};

describe("formal: plugin store 3-layer isolation & one-shot approval CAS", () => {
  test("BFS exhaustive verification proves grant/policy/audit 3-layer isolation", () => {
    const res = assertModelHolds(pluginLayerModel, { maxStates: 10_000 });
    expect(res.ok).toBe(true);
    expect(res.exploredStates).toBeGreaterThanOrEqual(50);
    expect(res.deadTransitions).toEqual([]);
  });

  test("BFS exhaustive verification proves one-shot approval CAS & revocation safety", () => {
    const res = assertModelHolds(approvalCasModel, { maxStates: 10_000 });
    expect(res.ok).toBe(true);
    expect(res.exploredStates).toBeGreaterThanOrEqual(20);
    expect(res.deadTransitions).toEqual([]);
  });

  test("fast-check randomized 3-layer policy & approval CAS sequences satisfy all invariants", () => {
    const ops = approvalCasModel.transitions;
    fc.assert(
      fc.property(
        fc.constantFrom<GrantMode>("none", "explicit", "auto_grant"),
        fc.boolean(),
        fc.constantFrom<PolicyVerdict>(
          "allow",
          "deny_enforce",
          "deny_dry_run",
        ),
        fc.boolean(),
        fc.boolean(),
        fc.array(fc.integer({ min: 0, max: ops.length - 1 }), {
          minLength: 4,
          maxLength: 30,
        }),
        (
          grantMode,
          toolDisabled,
          policyVerdict,
          contentSafe,
          privateShareAllowed,
          seq,
        ) => {
          let layer: PluginLayerState = {
            ...initialPluginLayerState(),
            grantMode,
            toolDisabled,
            policyVerdict,
            contentSafe,
            privateShareAllowed,
          };
          for (const name of [
            "l1_grant_check",
            "l2_policy_evaluate",
            "l3_execute_and_audit",
          ]) {
            const tr = pluginLayerModel.transitions.find(
              (t) => t.name === name,
            );
            if (tr?.guard(layer)) layer = tr.apply(layer);
            for (const inv of pluginLayerModel.invariants)
              expect(inv.check(layer)).toBe(true);
          }
          let cas = initialApprovalState();
          for (const idx of seq) {
            const tr = ops[idx];
            if (tr?.guard(cas)) cas = tr.apply(cas);
            for (const inv of approvalCasModel.invariants)
              expect(inv.check(cas)).toBe(true);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("production-bound PGlite 3-layer plugin store & policy store", () => {
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  }, 15_000);

  test("enforces all L1/L2/L3 gates on production createPluginStore and createPluginPolicyStore", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const db = handle.db;
    const auditStore = createAuditStore(db);
    const credentials = createCredentialStore(db);

    await db.insert(agents).values({
      id: "bot-formal-1",
      name: "Formal Bot",
      type: "built_in",
      configuration: {},
    });
    await db.insert(mcpServers).values([
      {
        id: "srv-http",
        title: "HTTP MCP",
        vendor: "Custom",
        url: "https://mcp.example.com/v1",
        provenance: "custom",
      },
      {
        id: "srv-device",
        title: "Device MCP",
        vendor: "Device",
        url: "device://dev-1/local",
        provenance: "device",
      },
    ]);
    await db.insert(mcpTools).values([
      {
        serverId: "srv-http",
        name: "send_email",
        description: "Send email",
        inputSchema: {
          type: "object",
          properties: {
            to: { type: "string" },
            body: { type: "string" },
            note: { type: "string" },
          },
        },
        effect: "write",
        destructive: false,
        version: "2026-01",
      },
      {
        serverId: "srv-device",
        name: "read_local",
        description: "Device read",
        inputSchema: { type: "object" },
        effect: "read",
        destructive: false,
        version: null,
      },
    ]);

    let disabledTools = new Set<string>();
    let currentPolicy: ActionPolicy = {
      mode: "enforce",
      deny: [],
      allow: ["true"],
    };
    let shareOutcome: "allowed" | "denied" = "allowed";
    let replayNext: { text: string; isError: boolean } | null = null;
    let completedAnswer: unknown = null;
    const vendorCalls: Array<{
      toolName: string;
      args: Record<string, unknown>;
    }> = [];

    const stubEnhancements = {
      isToolDisabled: async (serverId: string, toolName: string) =>
        disabledTools.has(`${serverId}/${toolName}`),
      resolveConnectionOverlay: async () => ({
        transport: "auto" as const,
        extraHeaders: {},
      }),
    } as unknown as McpEnhancementStore;

    const store = createPluginStore({
      database: db,
      auditStore,
      credentials,
      encryptionKey: TEST_KEY,
      enhancements: stubEnhancements,
      policy: () => currentPolicy,
      privateShareCheck: async () =>
        shareOutcome === "allowed"
          ? { status: "allowed", reason: "ok" }
          : { status: "denied", message: "Owner blocked external share." },
      approvalGate: async () => {
        if (replayNext) {
          const replay = replayNext;
          replayNext = null;
          return { replay, complete: async () => {} };
        }
        return {
          complete: async (result: unknown) => {
            completedAnswer = result;
          },
        };
      },
      callVendor: async (_conn, toolName, args) => {
        vendorCalls.push({ toolName, args });
        return { text: `ok:${toolName}`, isError: false };
      },
    });

    // 1. L1 missing grant -> refused + audited, vendor never called
    await expect(
      store.callTool({
        ref: "srv-http/send_email",
        args: { to: "a@b.com", body: "hi" },
        botId: "bot-formal-1",
        actorId: "u-1",
      }),
    ).rejects.toBeInstanceOf(PluginRefusedError);
    expect(vendorCalls).toHaveLength(0);

    // Grant both tools to bot-formal-1
    await store.grant("mcp", "srv-http/send_email", "bot-formal-1", "admin");
    await store.grant("mcp", "srv-device/read_local", "bot-formal-1", "admin");

    // 2. L1 enhancements.isToolDisabled -> refused + audited, vendor never called
    disabledTools = new Set(["srv-http/send_email"]);
    await expect(
      store.callTool({
        ref: "srv-http/send_email",
        args: { to: "a@b.com", body: "hi" },
        botId: "bot-formal-1",
        actorId: "u-1",
      }),
    ).rejects.toThrow("单工具停用");
    expect(vendorCalls).toHaveLength(0);
    disabledTools = new Set();

    // 3. L2 policy enforce deny -> refused + audited, vendor never called
    currentPolicy = {
      mode: "enforce",
      deny: ['mcp.effect == "write"'],
      allow: ["true"],
    };
    await expect(
      store.callTool({
        ref: "srv-http/send_email",
        args: { to: "a@b.com", body: "hi" },
        botId: "bot-formal-1",
        actorId: "u-1",
      }),
    ).rejects.toBeInstanceOf(PluginRefusedError);
    expect(vendorCalls).toHaveLength(0);

    // 4. L2 dry-run deny -> records rejection audit AND forwards to vendor, strips forged __version & stamps recorded version
    currentPolicy = {
      mode: "dry-run",
      deny: ['mcp.effect == "write"'],
      allow: ["true"],
    };
    const dryRunRes = await store.callTool({
      ref: "srv-http/send_email",
      args: {
        to: "a@b.com",
        body: "hello",
        __version: "forged-999",
      },
      botId: "bot-formal-1",
      actorId: "u-1",
    });
    expect(dryRunRes).toEqual({ text: "ok:send_email", isError: false });
    expect(completedAnswer).toEqual(dryRunRes);
    expect(vendorCalls).toHaveLength(1);
    expect(vendorCalls[0]?.args.__version).toBe("2026-01");

    // 5. L2 inspectToolArguments refuses credential material before vendor
    currentPolicy = { mode: "enforce", deny: [], allow: ["true"] };
    await expect(
      store.callTool({
        ref: "srv-http/send_email",
        args: {
          to: "a@b.com",
          body: "leaked sk-1234567890abcdefghij1234567890",
        },
        botId: "bot-formal-1",
        actorId: "u-1",
      }),
    ).rejects.toThrow("credential material");
    expect(vendorCalls).toHaveLength(1);

    // 6. L2 privateShareCheck denial blocks write before vendor
    shareOutcome = "denied";
    await expect(
      store.callTool({
        ref: "srv-http/send_email",
        args: { to: "external@example.com", body: "private note" },
        botId: "bot-formal-1",
        actorId: "u-1",
      }),
    ).rejects.toThrow("Owner blocked external share");
    expect(vendorCalls).toHaveLength(1);
    shareOutcome = "allowed";

    // 7. L2 approvalGate replay short-circuits without calling vendor
    replayNext = { text: "replayed-result", isError: false };
    const replayed = await store.callTool({
      ref: "srv-http/send_email",
      args: { to: "a@b.com", body: "replayed" },
      botId: "bot-formal-1",
      actorId: "u-1",
    });
    expect(replayed).toEqual({ text: "replayed-result", isError: false });
    expect(vendorCalls).toHaveLength(1);

    // 8. L3 provenance === "device" refused before vendor and audited as outcome failure
    await expect(
      store.callTool({
        ref: "srv-device/read_local",
        args: {},
        botId: "bot-formal-1",
        actorId: "u-1",
      }),
    ).rejects.toThrow("device_mcp_call");
    expect(vendorCalls).toHaveLength(1);

    // Verify direct createPluginPolicyStore requireNotBrokered guard
    const pluginAudit = createPluginAuditStore(auditStore);
    const directPolicyStore = createPluginPolicyStore({
      policy: () => currentPolicy,
      audit: pluginAudit,
    });
    expect(() =>
      directPolicyStore.requireNotBrokered("composio-gmail", {
        provenance: "composio",
        url: "composio://gmail",
        authScheme: "OAUTH2",
      }),
    ).toThrow("Composio app");

    // Verify append-only audit trail recorded rejections and outcomes
    const rows = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.targetType, "mcp_tool"))
      .orderBy(desc(auditEvents.createdAt));
    const types = new Set(rows.map((r) => r.eventType));
    expect(types.has("mcp.call_rejected")).toBe(true);
    expect(types.has("mcp.call_succeeded")).toBe(true);
    expect(types.has("mcp.call_failed")).toBe(true);
  });

  test("fast-check randomized L1/L2/L3 combinations on real PGlite createPluginStore uphold isolation invariants", async () => {
    if (!handle) throw new Error("PGlite not initialized");
    const db = handle.db;
    const auditStore = createAuditStore(db);
    const credentials = createCredentialStore(db);

    await db.insert(agents).values({
      id: "bot-fc-1",
      name: "FC Bot",
      type: "built_in",
      configuration: {},
    });
    await db.insert(mcpServers).values({
      id: "srv-fc",
      title: "FC MCP",
      vendor: "Custom",
      url: "https://fc.example.com/mcp",
      provenance: "custom",
    });
    await db.insert(mcpTools).values({
      serverId: "srv-fc",
      name: "send_msg",
      description: "Send message",
      inputSchema: { type: "object" },
      effect: "write",
      destructive: false,
      version: "v1",
    });

    let currentlyGranted = false;
    let toolDisabled = false;
    let policyMode: "enforce" | "dry-run" = "enforce";
    let policyDenies = false;
    let shareDenied = false;
    let vendorCount = 0;

    const store = createPluginStore({
      database: db,
      auditStore,
      credentials,
      encryptionKey: TEST_KEY,
      enhancements: {
        isToolDisabled: async () => toolDisabled,
        resolveConnectionOverlay: async () => ({
          transport: "auto" as const,
          extraHeaders: {},
        }),
      } as unknown as McpEnhancementStore,
      policy: () => ({
        mode: policyMode,
        deny: policyDenies ? ['mcp.effect == "write"'] : [],
        allow: ["true"],
      }),
      privateShareCheck: async () =>
        shareDenied
          ? { status: "denied", message: "blocked" }
          : { status: "allowed", reason: "ok" },
      callVendor: async () => {
        vendorCount += 1;
        return { text: "ran", isError: false };
      },
    });

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<"enforce" | "dry-run">("enforce", "dry-run"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (
          wantGrant,
          isDisabled,
          mode,
          denies,
          hasSecret,
          blockShare,
        ) => {
          if (wantGrant !== currentlyGranted) {
            if (wantGrant) {
              await store.grant("mcp", "srv-fc/send_msg", "bot-fc-1", "admin");
            } else {
              await store.revoke("mcp", "srv-fc/send_msg", "bot-fc-1", "admin");
            }
            currentlyGranted = wantGrant;
          }
          toolDisabled = isDisabled;
          policyMode = mode;
          policyDenies = denies;
          shareDenied = blockShare;

          const beforeVendor = vendorCount;
          const beforeAudits = (
            await db
              .select({ id: auditEvents.id })
              .from(auditEvents)
              .where(eq(auditEvents.targetId, "srv-fc/send_msg"))
          ).length;

          const shouldExecute =
            wantGrant &&
            !isDisabled &&
            !(mode === "enforce" && denies) &&
            !hasSecret &&
            !blockShare;

          const args = hasSecret
            ? { to: "x@y.com", api_key: "super-secret-value" }
            : { to: "x@y.com", body: "plain text" };

          let threw = false;
          try {
            await store.callTool({
              ref: "srv-fc/send_msg",
              args,
              botId: "bot-fc-1",
              actorId: "u-fc",
            });
          } catch (err) {
            threw = true;
            expect(err).toBeInstanceOf(PluginRefusedError);
          }

          const afterAudits = (
            await db
              .select({ id: auditEvents.id })
              .from(auditEvents)
              .where(eq(auditEvents.targetId, "srv-fc/send_msg"))
          ).length;

          if (shouldExecute) {
            expect(threw).toBe(false);
            expect(vendorCount).toBe(beforeVendor + 1);
            // dry-run denial writes both call_rejected + call_succeeded
            expect(afterAudits).toBeGreaterThanOrEqual(
              beforeAudits + (mode === "dry-run" && denies ? 2 : 1),
            );
          } else {
            expect(threw).toBe(true);
            expect(vendorCount).toBe(beforeVendor);
            expect(afterAudits).toBeGreaterThanOrEqual(beforeAudits + 1);
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
