import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentInstanceView,
  SERVER_ENVIRONMENT_ID,
} from "../../shared/agent-providers";
import { defaultCapabilities } from "../../shared/devices";
import { defaultAgentSettings } from "../../shared/local-agents";
import type { ChisaBotRole } from "../src/auth/roles";
import { createPgliteDatabase, type Database } from "../src/db/client";
import type { DeviceHub } from "../src/devices/hub";
import type { DeviceRecord, DeviceStore } from "../src/devices/store";
import {
  FALLBACK_ACP_REGISTRY,
  listAcpRegistryEntries,
} from "../src/local-agents/acp-registry";
import {
  createLocalAgentRuntimeRegistry,
  LocalAgentError,
} from "../src/local-agents/runtime-registry";
import {
  buildServerDeviceRecord,
  createServerAgentHost,
  parseEnvServerRoots,
} from "../src/local-agents/server-host";
import { guidanceText } from "../src/local-agents/tools";
import { createLocalAgentWorkspaceAuth } from "../src/local-agents/workspace-auth";

const SENSITIVE_SUBDIRS = [
  "db",
  "pglite",
  "postgres",
  "pgdata",
  "profiles",
  "profile",
  "dsh",
  "local-server",
  "secrets",
  "keys",
  "uploads",
  "backups",
  "sessions",
] as const;

function makeDevice(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "dev-desktop-1",
    ownerUserId: "user-1",
    name: "My Workstation",
    platform: process.platform,
    osVersion: "1.0",
    hostname: "workstation",
    arch: process.arch,
    clientVersion: "1.0.0",
    capabilities: {
      ...defaultCapabilities(),
      shell: "allow",
      files_read: "allow",
      files_write: "allow",
    },
    allowedRoots: [],
    paused: false,
    revoked: false,
    lastSeenAt: new Date().toISOString(),
    lastIp: "127.0.0.1",
    createdAt: new Date(0).toISOString(),
    botIds: [],
    lastUsedBy: null,
    tokenHash: "hash",
    ...overrides,
  };
}

let db: Database;
let closeDb: (() => Promise<void>) | null = null;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  const handle = await createPgliteDatabase("pglite://memory");
  db = handle.db;
  closeDb = handle.close;
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  if (closeDb) {
    await closeDb();
    closeDb = null;
  }
});

function createHarness(options: {
  devices?: DeviceRecord[];
  roles?: Record<string, ChisaBotRole | null>;
  defaultWorkspaceBaseDir?: string;
  excludedWorkspaceRoots?: readonly string[];
  hasServerHost?: boolean;
}) {
  const devices = new Map<string, DeviceRecord>(
    (options.devices ?? []).map((d) => [d.id, d]),
  );
  const audits: Array<{ deviceId: string; action: string; summary: string }> =
    [];
  const deviceStore: Pick<DeviceStore, "get" | "forOwner" | "audit"> = {
    async get(id) {
      return devices.get(id) ?? null;
    },
    async forOwner(ownerUserId) {
      return [...devices.values()].filter((d) => d.ownerUserId === ownerUserId);
    },
    async audit(entry) {
      audits.push({
        deviceId: entry.deviceId,
        action: entry.action,
        summary: entry.summary ?? "",
      });
      return "audit-1";
    },
  };
  const hub = {
    isOnline: () => true,
    sendRaw: () => true,
  } as unknown as DeviceHub;

  const fakeServerHost = options.hasServerHost
    ? {
        id: SERVER_ENVIRONMENT_ID,
        sendRaw: () => true,
        detect: async () => {},
        setPaused: () => {},
        stopAll: () => {},
        running: 0,
      }
    : null;

  const registry = createLocalAgentRuntimeRegistry({
    database: db,
    hub,
    deviceStore,
    serverHost: fakeServerHost,
    roleForUser: async (uid) => options.roles?.[uid] ?? "user",
  });

  const auth = createLocalAgentWorkspaceAuth({
    registry,
    defaultWorkspaceBaseDir: options.defaultWorkspaceBaseDir,
    excludedWorkspaceRoots: options.excludedWorkspaceRoots,
  });

  return { registry, auth, audits };
}

describe("local-agents/workspace-auth", () => {
  test("saveSettings enforces device ownership, mobile refusal, profile='full' refusal, and server host presence", async () => {
    const desktop = makeDevice({ id: "dev-save-1", ownerUserId: "owner-a" });
    const mobile = makeDevice({
      id: "dev-mobile-1",
      ownerUserId: "owner-a",
      platform: "android",
    });
    const { registry, auth, audits } = createHarness({
      devices: [desktop, mobile],
      hasServerHost: false,
    });
    await registry.ensureSchema();

    // Non-owner or missing device -> 404
    await expect(
      auth.saveSettings("owner-b", "dev-save-1", { network: false }),
    ).rejects.toThrow(LocalAgentError);
    await expect(
      auth.saveSettings("owner-a", "missing-dev", { network: false }),
    ).rejects.toThrow("没有这台设备");

    // Mobile device rejected -> 400
    await expect(
      auth.saveSettings("owner-a", "dev-mobile-1", { network: false }),
    ).rejects.toThrow("手机不能运行本地 agent");

    // profile: "full" rejected -> 400
    await expect(
      auth.saveSettings("owner-a", "dev-save-1", { profile: "full" }),
    ).rejects.toThrow("完全访问");

    // Server environment rejected when serverHost disabled
    await expect(
      auth.saveSettings("owner-a", SERVER_ENVIRONMENT_ID, {
        memberAccess: true,
      }),
    ).rejects.toThrow("未启用服务器本机智能体宿主");

    // Valid update persists and audits
    const saved = await auth.saveSettings("owner-a", "dev-save-1", {
      profile: "readonly",
      network: false,
      isolation: "copy",
      workspaceRoots: ["/tmp/work-a"],
    });
    expect(saved.profile).toBe("readonly");
    expect(saved.network).toBe(false);
    expect(saved.isolation).toBe("copy");
    expect(saved.workspaceRoots).toEqual(["/tmp/work-a"]);
    expect(audits.some((a) => a.action === "agent_profile_changed")).toBe(true);
  });

  test("authorizeDefaultWorkspace enforces admin checks on server host, creates sandbox dir with 0o700 on POSIX, and audits", async () => {
    const baseDir = makeTempDir("chisabot-ws-ok-");
    const desktop = makeDevice({ id: "dev-ws-ok", ownerUserId: "user-1" });
    const mobile = makeDevice({
      id: "dev-ws-mobile",
      ownerUserId: "user-1",
      platform: "ios",
    });
    const { registry, auth, audits } = createHarness({
      devices: [desktop, mobile],
      roles: { "user-1": "user", "admin-1": "admin" },
      defaultWorkspaceBaseDir: baseDir,
      hasServerHost: true,
    });
    await registry.ensureSchema();

    // Non-admin cannot authorize server host workspace
    try {
      await auth.authorizeDefaultWorkspace(
        { id: "user-1", role: "user" },
        SERVER_ENVIRONMENT_ID,
      );
      throw new Error("expected error");
    } catch (err) {
      expect(err).toBeInstanceOf(LocalAgentError);
      expect((err as LocalAgentError).status).toBe(403);
      expect((err as LocalAgentError).code).toBe("core_forbidden");
    }

    // Mobile device rejected
    await expect(
      auth.authorizeDefaultWorkspace(
        { id: "user-1", role: "user" },
        "dev-ws-mobile",
      ),
    ).rejects.toThrow("手机不能配置本地智能体工作区");

    // Unknown device rejected
    await expect(
      auth.authorizeDefaultWorkspace(
        { id: "user-1", role: "user" },
        "dev-does-not-exist",
      ),
    ).rejects.toThrow("没有这个运行环境");

    // Create sibling sensitive subdirectories to verify clean coexistence
    for (const sub of SENSITIVE_SUBDIRS) {
      mkdirSync(path.join(baseDir, sub), { recursive: true });
    }

    const res = await auth.authorizeDefaultWorkspace(
      { id: "user-1", role: "user" },
      "dev-ws-ok",
    );
    expect(res.ok).toBe(true);
    expect(res.workspaceRoot).toBe(
      path.join(realpathSync(baseDir), "workspaces", "default"),
    );
    expect(res.settings.workspaceRoots).toContain(res.workspaceRoot);
    expect(audits.some((a) => a.action === "default_workspace_authorized")).toBe(
      true,
    );

    if (process.platform !== "win32") {
      const wsMode = statSync(path.join(baseDir, "workspaces")).mode & 0o777;
      const defaultMode = statSync(res.workspaceRoot).mode & 0o777;
      expect(wsMode).toBe(0o700);
      expect(defaultMode).toBe(0o700);
    }
  });

  test("authorizeDefaultWorkspace rejects ancestor symlinks/junctions, non-directory items, and excludedWorkspaceRoots overlap", async () => {
    const desktop = makeDevice({ id: "dev-ws-neg", ownerUserId: "user-1" });

    // 1. Ancestor symlink / junction rejection
    const parent = makeTempDir("chisabot-ws-link-");
    const realTarget = path.join(parent, "real-target");
    mkdirSync(realTarget, { recursive: true });
    const linkBase = path.join(parent, "linked-base");
    symlinkSync(
      realTarget,
      linkBase,
      process.platform === "win32" ? "junction" : "dir",
    );

    const hLink = createHarness({
      devices: [desktop],
      defaultWorkspaceBaseDir: path.join(linkBase, "nested"),
    });
    await hLink.registry.ensureSchema();
    await expect(
      hLink.auth.authorizeDefaultWorkspace(
        { id: "user-1", role: "user" },
        "dev-ws-neg",
      ),
    ).rejects.toThrow("符号链接或目录联接");

    // 2. Non-directory item at workspaces/default
    const fileBase = makeTempDir("chisabot-ws-file-");
    mkdirSync(path.join(fileBase, "workspaces"), { recursive: true });
    writeFileSync(path.join(fileBase, "workspaces", "default"), "not a dir");
    const hFile = createHarness({
      devices: [desktop],
      defaultWorkspaceBaseDir: fileBase,
    });
    await hFile.registry.ensureSchema();
    await expect(
      hFile.auth.authorizeDefaultWorkspace(
        { id: "user-1", role: "user" },
        "dev-ws-neg",
      ),
    ).rejects.toThrow("非目录项");

    // 3. excludedWorkspaceRoots overlap (exact match or ancestor of default workspace)
    const exclBase = makeTempDir("chisabot-ws-excl-");
    const hExcl = createHarness({
      devices: [desktop],
      defaultWorkspaceBaseDir: exclBase,
      excludedWorkspaceRoots: [path.join(exclBase, "workspaces", "default")],
    });
    await hExcl.registry.ensureSchema();
    await expect(
      hExcl.auth.authorizeDefaultWorkspace(
        { id: "user-1", role: "user" },
        "dev-ws-neg",
      ),
    ).rejects.toThrow("受控排除边界校验");

    // 4. Sensitive subdir redirect into workspaces/default via symlink/junction
    const sensBase = makeTempDir("chisabot-ws-sens-");
    const expectedWs = path.join(sensBase, "workspaces", "default");
    mkdirSync(expectedWs, { recursive: true });
    for (const sub of SENSITIVE_SUBDIRS) {
      const subPath = path.join(sensBase, sub);
      symlinkSync(
        expectedWs,
        subPath,
        process.platform === "win32" ? "junction" : "dir",
      );
      const hSens = createHarness({
        devices: [desktop],
        defaultWorkspaceBaseDir: sensBase,
      });
      await hSens.registry.ensureSchema();
      await expect(
        hSens.auth.authorizeDefaultWorkspace(
          { id: "user-1", role: "user" },
          "dev-ws-neg",
        ),
      ).rejects.toThrow("受控排除边界校验");
      rmSync(subPath, { recursive: true, force: true });
    }
  });
});

describe("local-agents auxiliary helpers (server-host, acp-registry, tools)", () => {
  test("parseEnvServerRoots, buildServerDeviceRecord, and createServerAgentHost fallback", () => {
    expect(parseEnvServerRoots("")).toEqual([]);
    expect(parseEnvServerRoots("   ")).toEqual([]);
    expect(parseEnvServerRoots('["/srv/a", " /srv/b ", 123, ""]')).toEqual([
      "/srv/a",
      "/srv/b",
    ]);
    expect(parseEnvServerRoots("/srv/x; /srv/y\n/srv/z")).toEqual([
      "/srv/x",
      "/srv/y",
      "/srv/z",
    ]);

    const rec = buildServerDeviceRecord("admin-1", ["/srv/work"]);
    expect(rec.id).toBe(SERVER_ENVIRONMENT_ID);
    expect(rec.ownerUserId).toBe("admin-1");
    expect(rec.allowedRoots).toEqual(["/srv/work"]);
    expect(rec.capabilities.shell).toBe("allow");
    expect(rec.paused).toBe(false);
    expect(rec.revoked).toBe(false);

    // When runtime loader returns null, createServerAgentHost returns null (no fake online host)
    expect(
      createServerAgentHost({
        onMessage: () => {},
        loadRuntime: () => null,
      }),
    ).toBeNull();
  });

  test("FALLBACK_ACP_REGISTRY and offline listAcpRegistryEntries query filtering", async () => {
    expect(FALLBACK_ACP_REGISTRY.length).toBeGreaterThanOrEqual(5);
    for (const entry of FALLBACK_ACP_REGISTRY) {
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.name.length).toBeGreaterThan(0);
      expect(["npx", "uvx", "binary"]).toContain(entry.launcher);
    }

    const all = await listAcpRegistryEntries({ offlineOnly: true });
    expect(all.fromRemote).toBe(false);
    expect(all.entries.length).toBe(FALLBACK_ACP_REGISTRY.length);

    const filtered = await listAcpRegistryEntries({
      offlineOnly: true,
      query: "gemini",
    });
    expect(filtered.entries.some((e) => e.id === "gemini-cli")).toBe(true);
    expect(filtered.entries.length).toBeLessThan(all.entries.length);
  });

  test("guidanceText formats devices, granted instances, and optional DSH subagent", () => {
    const dev = makeDevice({ name: "MacBook Pro" });
    const settings = defaultAgentSettings(dev.id);
    const inst: AgentInstanceView = {
      id: "agi_1",
      slug: "codex-work",
      environmentId: dev.id,
      environmentName: dev.name,
      environmentOnline: true,
      driver: "codex",
      name: "Codex Worker",
      description: "Handles code refactors",
      enabled: true,
      allowAsCore: false,
      allowAsSubagent: true,
      exposeAsTool: true,
      toolName: "agent_codex_work",
      isDefaultSeed: false,
      sortOrder: 0,
      config: {},
      envVars: [],
      probe: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };

    const text = guidanceText([{ device: dev, settings }], [inst], {
      enabled: true,
      exposeAsTool: true,
      description: "Built-in DSH subagent",
      maxDepth: 3,
    });
    expect(text).toContain("MacBook Pro");
    expect(text).toContain("Codex Worker");
    expect(text).toContain("agent_codex_work");
    expect(text).toContain("agent_dsh");
    expect(text).toContain("Built-in DSH subagent");
  });
});
