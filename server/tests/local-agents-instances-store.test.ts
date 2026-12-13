import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createPgliteDatabase, type Database } from "../src/db/client";
import {
  AgentInstanceConfigCorruptError,
  AgentInstanceValidationError,
  createAgentInstancesStore,
} from "../src/local-agents/instances-store";

const KEY_A = Buffer.alloc(32, 0x11).toString("base64");
const KEY_B = Buffer.alloc(32, 0x22).toString("base64");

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

describe("local-agents/instances-store", () => {
  test("encrypts secrets at rest, redacts sensitive views, supports keepExisting, and migrates legacy plainValue rows", async () => {
    const onlineEnvs = new Set(["env-1"]);
    const store = createAgentInstancesStore({
      database: db,
      encryptionKey: KEY_A,
      resolveEnvMeta: async (_owner, envId) => ({
        name: `Host ${envId}`,
        online: onlineEnvs.has(envId),
      }),
    });
    await store.ensure();

    // Reserved slug rejected
    await expect(
      store.createInstance({
        ownerUserId: "u-env",
        environmentId: "env-1",
        driver: "codex",
        name: "My DSH",
        slug: "dsh",
      }),
    ).rejects.toBeInstanceOf(AgentInstanceValidationError);

    const created = await store.createInstance({
      ownerUserId: "u-env",
      environmentId: "env-1",
      driver: "codex",
      name: "Codex Primary",
      slug: "codex-primary",
      envVars: [
        { name: "OPENAI_API_KEY", value: "sk-secret-1234", sensitive: true },
        { name: "LOG_LEVEL", value: "debug", sensitive: false },
        { name: "INVALID-NAME!", value: "ignored", sensitive: false },
      ],
    });

    // Sensitive var is redacted in view; non-sensitive var is visible
    expect(created.envVars).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, hasValue: true },
      { name: "LOG_LEVEL", value: "debug", sensitive: false, hasValue: true },
    ]);

    // Raw DB row stores ciphertext, never plaintext secret
    const rawRow = await store.getRow("u-env", created.id);
    expect(rawRow).not.toBeNull();
    expect(JSON.stringify(rawRow?.env_vars)).not.toContain("sk-secret-1234");
    expect(JSON.stringify(rawRow?.env_vars)).not.toContain("debug");

    // Runtime spec decrypts both env vars accurately
    if (!rawRow) throw new Error("expected row");
    const spec = await store.toRuntimeSpec(rawRow);
    expect(spec.env).toEqual({
      OPENAI_API_KEY: "sk-secret-1234",
      LOG_LEVEL: "debug",
    });

    // Update with keepExisting=true preserves secret without re-submitting plaintext
    const updated = await store.updateInstance("u-env", created.id, {
      envVars: [
        { name: "OPENAI_API_KEY", sensitive: true, keepExisting: true },
        { name: "LOG_LEVEL", value: "info", sensitive: false },
      ],
    });
    expect(updated?.envVars).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, hasValue: true },
      { name: "LOG_LEVEL", value: "info", sensitive: false, hasValue: true },
    ]);
    const rowAfterUpdate = await store.getRow("u-env", created.id);
    if (!rowAfterUpdate) throw new Error("expected row");
    const specAfterUpdate = await store.toRuntimeSpec(rowAfterUpdate);
    expect(specAfterUpdate.env).toEqual({
      OPENAI_API_KEY: "sk-secret-1234",
      LOG_LEVEL: "info",
    });

    // Legacy plainValue row migrates idempotently to encryptedValue on read
    await db.$client.unsafe(
      "UPDATE chisabot_agent_instances SET env_vars = $2::text::jsonb WHERE id = $1",
      [
        created.id,
        JSON.stringify([
          {
            name: "LEGACY_TOKEN",
            sensitive: true,
            plainValue: "legacy-secret-999",
          },
        ]),
      ],
    );
    const legacyRow = await store.getRow("u-env", created.id);
    if (!legacyRow) throw new Error("expected legacyRow");
    const legacySpec = await store.toRuntimeSpec(legacyRow);
    expect(legacySpec.env).toEqual({ LEGACY_TOKEN: "legacy-secret-999" });
    const migratedRow = await store.getRow("u-env", created.id);
    expect(JSON.stringify(migratedRow?.env_vars)).not.toContain(
      "legacy-secret-999",
    );
    expect(JSON.stringify(migratedRow?.env_vars)).toContain("encryptedValue");
  });

  test("fails closed with AgentInstanceConfigCorruptError on wrong encryption key or corrupt ciphertext", async () => {
    const storeA = createAgentInstancesStore({
      database: db,
      encryptionKey: KEY_A,
      resolveEnvMeta: async () => ({ name: "Host", online: true }),
    });
    const storeB = createAgentInstancesStore({
      database: db,
      encryptionKey: KEY_B,
      resolveEnvMeta: async () => ({ name: "Host", online: true }),
    });
    await storeA.ensure();

    const inst = await storeA.createInstance({
      ownerUserId: "u-corrupt",
      environmentId: "env-c",
      driver: "claude",
      name: "Claude Secret",
      envVars: [
        { name: "ANTHROPIC_API_KEY", value: "sk-ant-abc", sensitive: true },
        { name: "PUBLIC_FLAG", value: "1", sensitive: false },
      ],
    });

    // Wrong key store: toView stays readable for repair, but verifyEnvDecryptable=false and toRuntimeSpec throws 409
    const rowFromB = await storeB.getRow("u-corrupt", inst.id);
    if (!rowFromB) throw new Error("expected row");
    const viewFromB = await storeB.toView(rowFromB);
    expect(viewFromB.id).toBe(inst.id);
    expect(viewFromB.envVars).toEqual([
      {
        name: "ANTHROPIC_API_KEY",
        value: "",
        sensitive: true,
        hasValue: true,
      },
      { name: "PUBLIC_FLAG", value: "", sensitive: false, hasValue: true },
    ]);
    expect(await storeB.verifyEnvDecryptable(rowFromB)).toBe(false);
    await expect(storeB.toRuntimeSpec(rowFromB)).rejects.toBeInstanceOf(
      AgentInstanceConfigCorruptError,
    );

    // Corrupt ciphertext even with right key fails closed
    await db.$client.unsafe(
      "UPDATE chisabot_agent_instances SET env_vars = $2::text::jsonb WHERE id = $1",
      [
        inst.id,
        JSON.stringify([
          {
            name: "ANTHROPIC_API_KEY",
            sensitive: true,
            encryptedValue: "not-valid-envelope",
          },
        ]),
      ],
    );
    const corruptRow = await storeA.getRow("u-corrupt", inst.id);
    if (!corruptRow) throw new Error("expected corruptRow");
    expect(await storeA.verifyEnvDecryptable(corruptRow)).toBe(false);
    try {
      await storeA.toRuntimeSpec(corruptRow);
      throw new Error("expected AgentInstanceConfigCorruptError");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentInstanceConfigCorruptError);
      expect((err as AgentInstanceConfigCorruptError).status).toBe(409);
      expect((err as AgentInstanceConfigCorruptError).code).toBe(
        "core_config_corrupt",
      );
    }
  });

  test("manages bot grants (all/selected/none, maxDepth clamping) and filters listGrantedInstances", async () => {
    const store = createAgentInstancesStore({
      database: db,
      encryptionKey: KEY_A,
      resolveEnvMeta: async (_owner, envId) => ({
        name: envId,
        online: envId === "env-online",
      }),
    });
    await store.ensure();

    const instOnline = await store.createInstance({
      ownerUserId: "u-grant",
      environmentId: "env-online",
      driver: "codex",
      name: "Online Sub",
      enabled: true,
      allowAsSubagent: true,
    });
    const instOffline = await store.createInstance({
      ownerUserId: "u-grant",
      environmentId: "env-offline",
      driver: "codex",
      name: "Offline Sub",
      enabled: true,
      allowAsSubagent: true,
    });
    const instDisabled = await store.createInstance({
      ownerUserId: "u-grant",
      environmentId: "env-online",
      driver: "codex",
      name: "Disabled Sub",
      enabled: false,
      allowAsSubagent: true,
    });
    const instNoSubagent = await store.createInstance({
      ownerUserId: "u-grant",
      environmentId: "env-online",
      driver: "codex",
      name: "Core Only",
      enabled: true,
      allowAsSubagent: false,
    });

    // Default grant is mode="all"
    const defGrant = await store.getBotGrant("u-grant", "bot-1");
    expect(defGrant.mode).toBe("all");
    const allGranted = await store.listGrantedInstances("u-grant", "bot-1");
    expect(allGranted.instances.map((i) => i.id)).toEqual(
      expect.arrayContaining([instOnline.id, instOffline.id]),
    );
    expect(allGranted.instances.map((i) => i.id)).not.toContain(instDisabled.id);
    expect(allGranted.instances.map((i) => i.id)).not.toContain(
      instNoSubagent.id,
    );

    // onlineOnly filters out offline environment
    const onlineOnly = await store.listGrantedInstances("u-grant", "bot-1", {
      onlineOnly: true,
    });
    expect(onlineOnly.instances.map((i) => i.id)).toEqual([instOnline.id]);

    // mode="selected" deduplicates IDs and clamps maxDepth to [1, 5]
    const selectedGrant = await store.saveBotGrant("u-grant", "bot-1", {
      mode: "selected",
      instanceIds: [instOffline.id, instOffline.id, "  "],
      maxDepth: 99,
      allowNestedSubagents: false,
    });
    expect(selectedGrant.mode).toBe("selected");
    expect(selectedGrant.instanceIds).toEqual([instOffline.id]);
    expect(selectedGrant.maxDepth).toBe(5);
    expect(selectedGrant.allowNestedSubagents).toBe(false);

    const selectedList = await store.listGrantedInstances("u-grant", "bot-1");
    expect(selectedList.instances.map((i) => i.id)).toEqual([instOffline.id]);

    // mode="none" returns empty list and clamps low maxDepth to 1
    const noneGrant = await store.saveBotGrant("u-grant", "bot-1", {
      mode: "none",
      maxDepth: 0,
    });
    expect(noneGrant.maxDepth).toBe(1);
    const noneList = await store.listGrantedInstances("u-grant", "bot-1");
    expect(noneList.instances).toEqual([]);
  });
});
