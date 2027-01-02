import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createAgentProfileStore } from "../src/agents/profile-store";
import {
  buildDesktopLocalConfig,
  federationHostUrl,
  sanitizeDesktopLocalEnvironment,
} from "../src/config";
import { createCredentialStore } from "../src/credentials";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { createDeviceHub } from "../src/devices/hub";
import type { DeviceRecord } from "../src/devices/store";
import { createFederationService } from "../src/federation/routes";
import { createLocalConversations } from "../src/local-conversations";
import { resolveDshRoot } from "../src/runtime/agent-core-wiring";
import { createModelRuntimeStack } from "../src/runtime/model-stack";
import { loadTenantPackage } from "../src/tenant-package";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 0x37).toString("base64");
const TEST_LOCAL_TOKEN = "d".repeat(64);

test("local HTTP app origins stay out of the federation identity", () => {
  const identity = (publicUrl: string) => createFederationService({
    encryptionKey: TEST_ENCRYPTION_KEY,
    hostUrl: federationHostUrl(publicUrl),
  }).identity();
  for (const host of ["localhost", "127.0.0.1", "[::1]", "192.168.1.2"]) {
    expect(identity(`http://${host}:3001`).url).toBeUndefined();
  }
  expect(identity("https://bot.example.com").url).toBe("https://bot.example.com");
  expect(() => identity("http://bot.example.com")).toThrow();
});

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

function withTemporaryProcessEnv<T>(
  patch: Record<string, string | undefined>,
  run: () => Promise<T> | T,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    saved.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return Promise.resolve()
    .then(run)
    .finally(() => {
      for (const [key, value] of saved.entries()) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });
}

describe("desktop-local config and runtime isolation", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-desktop-local-iso-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  }, 15_000);

  test("buildDesktopLocalConfig strips cloud/model/DB/gateway/DSH host env vars and locks builtin kernel", () => {
    const pollutedHostEnv: Record<string, string | undefined> = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/tester",
      TEMP: "/tmp",
      NODE_ENV: "production",
      PROFILES_DIR: "/local/profiles",
      TENANT_PACKAGE_DIR: "/local/tenant",
      APP_DIST_DIR: "/local/app-dist",
      CHISABOT_MIGRATIONS_DIR: "/local/migrations",
      CHISABOT_OPS_METRICS_PATH: "/local/ops.json",
      // Cloud/model/provider/DB/gateway/auth/DSH variables (including mixed-case keys)
      OPENAI_API_KEY: "sk-cloud-openai",
      openai_base_url: "https://cloud-openai.example.com/v1",
      ANTHROPIC_API_KEY: "sk-cloud-anthropic",
      Anthropic_Base_Url: "https://cloud-anthropic.example.com/v1",
      DEEPSEEK_API_KEY: "sk-cloud-deepseek",
      GEMINI_API_KEY: "sk-cloud-gemini",
      GOOGLE_API_KEY: "sk-cloud-google",
      AZURE_OPENAI_API_KEY: "sk-cloud-azure",
      AZURE_OPENAI_ENDPOINT: "https://azure.example.com",
      BOT_PROVIDER: "anthropic",
      BOT_MODEL: "claude-cloud-secret",
      MAGPIE_ADMIN_URL: "https://magpie.example.com",
      MAGPIE_WEB_KEY: "1234567890abcdef1234567890abcdef",
      CHISABOT_PUBLIC_URL: "https://cloud.example.com",
      CHISABOT_APP_URL: "https://app.example.com",
      TRUSTED_ORIGINS: "https://cloud.example.com",
      AGENT_COMPUTER_URL: "https://computer.example.com",
      COMPUTER_TOKEN: "cloud-computer-token",
      CHISABOT_GATEWAY_SECRET: "cloud-gateway-secret-value",
      CHISABOT_AGENT_KERNEL: "dsh",
      CHISABOT_DSH_ROOT: "/cloud/dsh",
      CHISABOT_DSH_HOME: "/cloud/dsh-home",
      CHISABOT_DSH_NODE: "C:\\Program Files\\ChisaBot\\ChisaBot.exe",
      CHISABOT_DSH_TARGETS_FILE: "/cloud/dsh-targets.json",
      CHISABOT_DSH_TOOL_GATEWAY_URL: "https://cloud.example.com/dsh-tools",
      CHISABOT_SINGLE_USER: "false",
      CHISABOT_BIND_HOST: "0.0.0.0",
      DATABASE_URL: "postgres://cloud:pass@db.example.com:5432/chisabot",
      PGHOST: "db.example.com",
      PGPASSWORD: "cloud-db-password",
      GOOGLE_OAUTH_CLIENT_ID: "cloud-oauth-id",
      GOOGLE_OAUTH_CLIENT_SECRET: "cloud-oauth-secret",
      BETTER_AUTH_SECRET: "x".repeat(48),
      BETTER_AUTH_URL: "https://cloud.example.com",
      CHISABOT_MODEL_FALLBACKS: "cloud/fallback-1,cloud/fallback-2",
    };

    const config = buildDesktopLocalConfig(
      {
        keyEncryptionKey: TEST_ENCRYPTION_KEY,
        localSessionToken: TEST_LOCAL_TOKEN,
        port: 18431,
        databaseUrl: "pglite://memory",
      },
      pollutedHostEnv,
    );

    expect(config.desktopLocal).toBe(true);
    expect(config.singleUser).toBe(true);
    expect(config.bindHost).toBe("127.0.0.1");
    expect(config.port).toBe(18431);
    expect(config.databaseUrl).toBe("pglite://memory");
    expect(config.dshKernel).toBeUndefined();
    expect(config.environment.CHISABOT_AGENT_KERNEL).toBe("builtin");
    expect(config.publicUrl).toBeUndefined();
    expect(config.appUrl).toBeUndefined();
    expect(config.computer).toBeUndefined();
    expect(config.auth).toBeUndefined();
    expect(config.providerBaseUrls).toEqual({});

    // Preserved local/OS runtime variables
    expect(config.environment.PATH).toBe("/usr/bin:/bin");
    expect(config.environment.HOME).toBe("/home/tester");
    expect(config.environment.CHISABOT_DSH_NODE).toBe(
      "C:\\Program Files\\ChisaBot\\ChisaBot.exe",
    );
    expect(config.profilesDir).toBe("/local/profiles");
    expect(config.tenantPackageDirectory).toBe("/local/tenant");
    expect(config.appDistDir).toBe("/local/app-dist");
    expect(config.migrationsDir).toBe("/local/migrations");
    expect(config.opsMetricsPath).toBe("/local/ops.json");

    // Stripped cloud variables must not exist in config.environment
    for (const forbidden of [
      "OPENAI_API_KEY",
      "openai_base_url",
      "OPENAI_BASE_URL",
      "ANTHROPIC_API_KEY",
      "Anthropic_Base_Url",
      "ANTHROPIC_BASE_URL",
      "DEEPSEEK_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "AZURE_OPENAI_API_KEY",
      "BOT_PROVIDER",
      "BOT_MODEL",
      "MAGPIE_ADMIN_URL",
      "MAGPIE_WEB_KEY",
      "CHISABOT_PUBLIC_URL",
      "CHISABOT_APP_URL",
      "TRUSTED_ORIGINS",
      "AGENT_COMPUTER_URL",
      "CHISABOT_GATEWAY_SECRET",
      "CHISABOT_DSH_ROOT",
      "CHISABOT_DSH_HOME",
      "CHISABOT_DSH_TARGETS_FILE",
      "CHISABOT_DSH_TOOL_GATEWAY_URL",
      "PGHOST",
      "PGPASSWORD",
      "CHISABOT_MODEL_FALLBACKS",
    ]) {
      expect(config.environment[forbidden]).toBeUndefined();
    }
  });

  test("buildDesktopLocalConfig keeps CHISABOT_DSH_NODE but still strips other CHISABOT_DSH_* vars", () => {
    const config = buildDesktopLocalConfig(
      {
        keyEncryptionKey: TEST_ENCRYPTION_KEY,
        localSessionToken: TEST_LOCAL_TOKEN,
        databaseUrl: "pglite://memory",
      },
      {
        CHISABOT_DSH_NODE: "C:\\x\\ChisaBot.exe",
        CHISABOT_DSH_HOME: "/cloud/dsh-home",
        CHISABOT_DSH_ROOT: "/cloud/dsh-root",
        CHISABOT_DSH_TARGETS_FILE: "/cloud/dsh-targets.json",
        CHISABOT_DSH_TOOL_GATEWAY_URL: "https://cloud.example.com/dsh-tools",
        CHISABOT_DSH_CUSTOM: "should-not-leak",
      },
    );
    expect(config.environment.CHISABOT_DSH_NODE).toBe("C:\\x\\ChisaBot.exe");
    for (const stripped of [
      "CHISABOT_DSH_HOME",
      "CHISABOT_DSH_ROOT",
      "CHISABOT_DSH_TARGETS_FILE",
      "CHISABOT_DSH_TOOL_GATEWAY_URL",
      "CHISABOT_DSH_CUSTOM",
    ]) {
      expect(config.environment[stripped]).toBeUndefined();
    }
    const sanitized = sanitizeDesktopLocalEnvironment({
      CHISABOT_DSH_NODE: "C:\\x\\ChisaBot.exe",
      CHISABOT_DSH_HOME: "/cloud/dsh-home",
    });
    expect(sanitized.CHISABOT_DSH_NODE).toBe("C:\\x\\ChisaBot.exe");
    expect(sanitized.CHISABOT_DSH_HOME).toBeUndefined();
    const mixedCase = sanitizeDesktopLocalEnvironment({
      chisabot_dsh_node: "C:\\mixed-case\\ChisaBot.exe",
    });
    expect(mixedCase.CHISABOT_DSH_NODE).toBe("C:\\mixed-case\\ChisaBot.exe");
  });

  test("sanitizeDesktopLocalEnvironment strips remote postgres DATABASE_URL but keeps pglite:// DATABASE_URL", () => {
    const remoteSanitized = sanitizeDesktopLocalEnvironment({
      DATABASE_URL: "postgres://user:pass@remote.example.com:5432/chisabot",
    });
    expect(remoteSanitized.DATABASE_URL).toBeUndefined();
    expect(() =>
      buildDesktopLocalConfig(
        {
          keyEncryptionKey: TEST_ENCRYPTION_KEY,
          localSessionToken: TEST_LOCAL_TOKEN,
          port: 18432,
        },
        {
          DATABASE_URL: "postgres://user:pass@remote.example.com:5432/chisabot",
        },
      ),
    ).toThrow("DATABASE_URL must be configured");

    const localConfig = buildDesktopLocalConfig(
      {
        keyEncryptionKey: TEST_ENCRYPTION_KEY,
        localSessionToken: TEST_LOCAL_TOKEN,
        port: 18432,
      },
      {
        database_url: "pglite://memory",
      },
    );
    expect(localConfig.databaseUrl).toBe("pglite://memory");
  });

  test("buildDesktopLocalConfig strips host SERVER_PORT so CLI PORT env never conflicts", () => {
    const config = buildDesktopLocalConfig(
      {
        keyEncryptionKey: TEST_ENCRYPTION_KEY,
        localSessionToken: TEST_LOCAL_TOKEN,
      },
      {
        PORT: "18439",
        SERVER_PORT: "3001",
        server_port: "3002",
        DATABASE_URL: "pglite://memory",
      },
    );
    expect(config.port).toBe(18439);
    expect(config.environment.SERVER_PORT).toBeUndefined();
    expect(config.environment.server_port).toBeUndefined();
  });

  test("buildDesktopLocalConfig honors explicit programmatic agentKernel/dshRoot overrides", () => {
    const config = buildDesktopLocalConfig(
      {
        keyEncryptionKey: TEST_ENCRYPTION_KEY,
        localSessionToken: TEST_LOCAL_TOKEN,
        port: 18433,
        databaseUrl: "pglite://memory",
        agentKernel: "dsh",
        dshRoot: "/explicit/local/dsh",
      },
      {
        CHISABOT_AGENT_KERNEL: "builtin",
        CHISABOT_DSH_ROOT: "/cloud/ignored-dsh",
      },
    );
    expect(config.dshKernel).toEqual({ root: "/explicit/local/dsh" });
  });

  test("createModelRuntimeStack and loadTenantPackage in desktop-local mode ignore polluted process.env", async () => {
    if (!handle) throw new Error("PGlite handle not initialized");
    const db = handle.db;

    const pkgDir = mkdtempSync(join(tempRoot, "tenant-pkg-"));
    writeFileSync(
      join(pkgDir, "brand.yaml"),
      "tenant:\n  id: local-test\n  product_name: ChisaBot Local\n",
      "utf8",
    );
    writeFileSync(
      join(pkgDir, "agents.yaml"),
      [
        "agents:",
        "  - id: local-bot",
        "    name: Local Bot",
        "    title: Assistant",
        "    role_description: Local helper",
        "    type: built-in",
        "    system_prompt: You are helpful.",
        "  - id: cloud-remote-bot",
        "    name: Cloud Remote",
        "    title: Remote",
        "    role_description: Should be omitted when env is isolated",
        "    type: remote-ag-ui",
        `${"    endpoint: $"}{CLOUD_REMOTE_AGENT_URL:-}`,
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(pkgDir, "channels.yaml"),
      [
        "channels:",
        "  - id: general",
        "    name: General",
        "    description: Main",
        "    permitted_agents:",
        "      - local-bot",
        "    allowed_groups: []",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(pkgDir, "model.yaml"),
      "model:\n  provider: openai\n  credential_secret_ref: openai-api-key\n  default_model: local-default-model\n",
      "utf8",
    );
    writeFileSync(join(pkgDir, "knowledge.yaml"), "sources: []\n", "utf8");

    await withTemporaryProcessEnv(
      {
        OPENAI_BASE_URL: "https://cloud-gateway.example.com/v1",
        OPENAI_API_KEY: "sk-cloud-leaked-key",
        ANTHROPIC_BASE_URL: "https://cloud-anthropic.example.com",
        ANTHROPIC_API_KEY: "sk-ant-leaked-key",
        BOT_PROVIDER: "anthropic",
        BOT_MODEL: "cloud-hijacked-model",
        CLOUD_REMOTE_AGENT_URL: "https://cloud-agent.example.com/ag-ui",
      },
      async () => {
        const config = buildDesktopLocalConfig({
          keyEncryptionKey: TEST_ENCRYPTION_KEY,
          localSessionToken: TEST_LOCAL_TOKEN,
          port: 18434,
          databaseUrl: toPgliteUrl(join(tempRoot, "pgdata")),
        });
        const tenantPackage = await loadTenantPackage(
          pkgDir,
          config.environment,
        );

        // Polluted process.env.CLOUD_REMOTE_AGENT_URL must NOT expand into local tenant package
        expect(tenantPackage.agents.map((agent) => agent.id)).toEqual([
          "local-bot",
        ]);
        expect(tenantPackage.omittedAgentIds).toEqual(["cloud-remote-bot"]);

        const credentialStore = createCredentialStore(db);
        const agentProfileStore = createAgentProfileStore(db, undefined, {
          store: credentialStore,
          encryptionKey: config.keyEncryptionKey,
        });
        const localBackend = await createLocalConversations(db);
        const modelStack = createModelRuntimeStack({
          config: { ...config, modelCatalogRefreshMinutes: 0 },
          database: db,
          tenantPackage,
          credentialStore,
          agentProfileStore,
          localBackend,
        });

        expect(modelStack.runtimeModel.provider).toBe("openai");
        expect(modelStack.runtimeModel.defaultModel).toBe(
          "local-default-model",
        );

        const resolved = await modelStack.modelSettings.resolve();
        expect(resolved.provider).toBe("openai");
        expect(resolved.model).toBe("local-default-model");
        expect(resolved.baseUrl).toBe("https://api.openai.com/v1");
        expect(resolved.apiKey).toBeNull();
        expect(resolved.source).toBe("environment");

        // desktop-local model stack must not mutate host process.env either
        expect(process.env.ANTHROPIC_BASE_URL).toBe(
          "https://cloud-anthropic.example.com",
        );
      },
    );
  });

  test("resolveDshRoot anchors desktop-local DSH directory next to PGlite dataDir instead of cwd .data/dsh", () => {
    const pgdataDir = join(tempRoot, "isolated-app", "pgdata");
    const desktopConfig = buildDesktopLocalConfig({
      keyEncryptionKey: TEST_ENCRYPTION_KEY,
      localSessionToken: TEST_LOCAL_TOKEN,
      port: 18435,
      databaseUrl: toPgliteUrl(pgdataDir),
    });

    const resolvedRoot = resolveDshRoot({
      ...desktopConfig,
      isTestRuntime: false,
    });
    expect(resolvedRoot).toBe(join(dirname(resolve(pgdataDir)), "dsh"));
    expect(resolvedRoot).not.toBe(".data/dsh");

    const memoryDesktopConfig = buildDesktopLocalConfig({
      keyEncryptionKey: TEST_ENCRYPTION_KEY,
      localSessionToken: TEST_LOCAL_TOKEN,
      port: 18436,
      databaseUrl: "pglite://memory",
    });
    expect(
      resolveDshRoot({ ...memoryDesktopConfig, isTestRuntime: false }),
    ).toBeUndefined();

    // Non-desktop server mode retains .data/dsh fallback
    expect(
      resolveDshRoot({
        desktopLocal: false,
        databaseUrl: "postgres://localhost:5432/chisabot",
        isTestRuntime: false,
        environment: {},
      }),
    ).toBe(".data/dsh");
  });

  test("createDeviceHub honors explicit desktopLocal=true even when process.env.CHISABOT_DESKTOP_LOCAL is unset", async () => {
    await withTemporaryProcessEnv(
      { CHISABOT_DESKTOP_LOCAL: undefined },
      async () => {
        const seededCalls: Array<{ id: string; roots: string[] }> = [];
        const device: DeviceRecord = {
          id: "dev_local_1",
          ownerUserId: "dev-local-user",
          name: "Local PC",
          tokenHash: "hash",
          platform: "win32",
          arch: "x64",
          osVersion: "11",
          hostname: "my-pc",
          clientVersion: "0.1.220",
          lastSeenAt: null,
          lastIp: null,
          createdAt: new Date().toISOString(),
          revoked: false,
          paused: false,
          capabilities: {
            shell: "off",
            files_read: "ask",
            files_write: "off",
            screenshot: "off",
            input: "off",
            open: "off",
            clipboard: "off",
          },
          allowedRoots: [],
          botIds: [],
          lastUsedBy: null,
          fullAccessUntil: null,
        };
        const store: Parameters<typeof createDeviceHub>[0]["store"] = {
          get: async () => device,
          touch: async () => {},
          update: async () => device,
          audit: async () => "audit_1",
          finishAudit: async () => {},
          seedRoots: async (id, roots) => {
            seededCalls.push({
              id,
              roots: Array.isArray(roots) ? roots.map(String) : [],
            });
            return true;
          },
        };

        const hub = createDeviceHub({
          store,
          desktopLocal: true,
          environment: {},
        });
        const sent: string[] = [];
        const ws = {
          send: (data: string) => {
            sent.push(data);
          },
          close: () => {},
        };
        const session = hub.attach(device, ws, "127.0.0.1");
        try {
          await session.onMessage(
            JSON.stringify({
              type: "hello",
              platform: "win32",
              hostname: "my-pc",
              suggestedRoots: ["C:\\Users\\tester\\Desktop"],
            }),
          );
        } finally {
          session.onClose();
        }

        // Must NOT silently write suggestedRoots in desktop-local mode
        expect(seededCalls).toEqual([]);
        expect(sent.length).toBeGreaterThan(0);

        // Contrast: non-desktopLocal server hub still seeds suggestedRoots
        const serverHub = createDeviceHub({
          store,
          desktopLocal: false,
          environment: {},
        });
        const serverSession = serverHub.attach(device, ws, "127.0.0.1");
        try {
          await serverSession.onMessage(
            JSON.stringify({
              type: "hello",
              platform: "win32",
              hostname: "my-pc",
              suggestedRoots: ["C:\\Users\\tester\\Desktop"],
            }),
          );
        } finally {
          serverSession.onClose();
        }
        expect(seededCalls).toEqual([
          { id: "dev_local_1", roots: ["C:\\Users\\tester\\Desktop"] },
        ]);
      },
    );
  });
});
