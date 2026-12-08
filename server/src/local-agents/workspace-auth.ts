import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  type AgentEnvironmentSummary,
  type AgentInstanceView,
  type AgentProbeState,
  SERVER_ENVIRONMENT_ID,
} from "../../../shared/agent-providers";
import { isMobilePlatform } from "../../../shared/devices";
import {
  AGENT_PROFILES,
  type DeviceAgentSettings,
  effectiveRoots,
  ISOLATION_INFO,
  ISOLATIONS,
  isInsideRoots,
  LOCAL_AGENT_INFO,
  LOCAL_AGENT_KINDS,
  PROFILE_INFO,
} from "../../../shared/local-agents";
import type { ChisaBotRole } from "../auth/roles";
import type { DeviceRecord } from "../devices/store";
import {
  effectiveProfile,
  LocalAgentError,
  type LocalAgentRuntimeRegistry,
  serverAllowedRoots,
} from "./runtime-registry";
import { buildServerDeviceRecord, parseEnvServerRoots } from "./server-host";

export const settingsPatchSchema = z
  .object({
    profile: z.enum(AGENT_PROFILES).optional(),
    workspaceRoots: z.array(z.string().min(1).max(1000)).max(20).optional(),
    network: z.boolean().optional(),
    isolation: z.enum(ISOLATIONS).optional(),
    defaultAgent: z.enum(LOCAL_AGENT_KINDS).optional(),
    builtinModel: z
      .union([
        z.object({ kind: z.literal("server") }),
        z.object({
          kind: z.literal("local"),
          baseUrl: z.string().url().max(500),
          model: z.string().min(1).max(200),
        }),
      ])
      .optional(),
    containerImage: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[\w./:@-]+$/u, "镜像名只能有字母、数字和 ./:@-")
      .optional(),
    memberAccess: z.boolean().optional(),
  })
  .strict();

export type SettingsPatchInput = z.infer<typeof settingsPatchSchema>;

export type WorkspaceAuthDeps = {
  registry: LocalAgentRuntimeRegistry;
  /** 一键授权默认沙箱工作区的基准数据目录（如 `<localDataDir>`，由配置层注入）。 */
  defaultWorkspaceBaseDir?: string;
  /** 可选：需要严格禁止默认工作区落入或重叠的额外敏感根目录（如 DB/profile 真实路径）。 */
  excludedWorkspaceRoots?: readonly string[];
};

export type LocalAgentWorkspaceAuth = ReturnType<
  typeof createLocalAgentWorkspaceAuth
>;

/**
 * 工作区授权、设备/宿主设置持久化、环境列表与实例探活模块。
 */
export function createLocalAgentWorkspaceAuth(deps: WorkspaceAuthDeps) {
  const { registry } = deps;
  const {
    sql,
    hub,
    deviceStore,
    serverHost,
    settingsCache,
    instancesStore,
    probePending,
    settingsFor,
    writeSettings,
    isEnvironmentOnline,
    sendToEnvironment,
    serverHostAllowedFor,
    resolveTargetDevice,
    cleanupEnvironmentRuntimeState,
  } = registry;

  /** 只有用户自己（网页 / 手机 / PC 里的网页）能改档位；机器人没有改档位的工具。 */
  async function saveSettings(
    actorId: string,
    deviceId: string,
    patch: SettingsPatchInput,
  ) {
    let device: DeviceRecord;
    if (deviceId === SERVER_ENVIRONMENT_ID) {
      if (!serverHost)
        throw new LocalAgentError("当前部署未启用服务器本机智能体宿主。", 400);
      device = buildServerDeviceRecord("system", parseEnvServerRoots());
    } else {
      const found = await deviceStore.get(deviceId);
      if (!found || found.ownerUserId !== actorId)
        throw new LocalAgentError("没有这台设备。", 404);
      if (isMobilePlatform(found.platform))
        throw new LocalAgentError("手机不能运行本地 agent。", 400);
      device = found;
    }
    if (patch.profile === "full")
      throw new LocalAgentError(
        "「完全访问」在 设置 → 设备 → 权限 里打开（有时限，到期自动回到这里选的档位）。",
        400,
      );
    const before = await settingsFor(deviceId);
    const next: DeviceAgentSettings = {
      ...before,
      ...patch,
      // memberAccess 只对服务器本机环境有意义；普通设备行不写这个键。
      memberAccess:
        deviceId === SERVER_ENVIRONMENT_ID
          ? (patch.memberAccess ?? before.memberAccess)
          : before.memberAccess,
      saved: true,
    } as DeviceAgentSettings;
    await writeSettings(device, next);
    const changes: string[] = [];
    if (before.memberAccess !== next.memberAccess)
      changes.push(
        next.memberAccess
          ? "服务器本机智能体：放开给普通用户"
          : "服务器本机智能体：仅管理员可用",
      );
    if (before.profile !== next.profile)
      changes.push(
        `档位：${PROFILE_INFO[before.profile].label} → ${PROFILE_INFO[next.profile].label}`,
      );
    if (before.isolation !== next.isolation)
      changes.push(`隔离：${ISOLATION_INFO[next.isolation].label}`);
    if (before.network !== next.network)
      changes.push(next.network ? "本地 agent 可以联网" : "本地 agent 断网");
    if (before.defaultAgent !== next.defaultAgent)
      changes.push(`默认 agent：${LOCAL_AGENT_INFO[next.defaultAgent].label}`);
    if (before.workspaceRoots.join("|") !== next.workspaceRoots.join("|"))
      changes.push(
        `工作区文件夹：${next.workspaceRoots.length || "沿用允许的文件夹"}`,
      );
    if (
      JSON.stringify(before.builtinModel) !== JSON.stringify(next.builtinModel)
    )
      changes.push(
        `内置 agent 模型：${next.builtinModel.kind === "server" ? "服务器" : `本地 ${next.builtinModel.model}`}`,
      );
    if (changes.length)
      await deviceStore
        .audit({
          deviceId,
          ownerUserId: device.ownerUserId,
          actorType: "user",
          actorId,
          actorName: null,
          action: "agent_profile_changed",
          summary: changes.join("；"),
          outcome: "succeeded",
          detail: null,
          durationMs: null,
        })
        .catch(() => {});
    return settingsFor(deviceId);
  }

  /**
   * 一键创建并显式授权 `<localDataDir>/workspaces/default` 沙箱工作区（desktop-local 零静默扩权）：
   * - 从文件系统根起逐级 `lstat` 核验所有祖先与末级目录（严禁任何符号链接/目录联接重定向）；
   * - 以目录身份（`dev`/`ino`）+ POSIX `O_NOFOLLOW` 文件描述符 `fchmod(0o700)` 消除 TOCTOU；
   * - 核对实际数据根、profile 与数据库目录排除边界后显式写入 `workspaceRoots` 并记录审计日志。
   */
  async function authorizeDefaultWorkspace(
    actor: { id: string; role: ChisaBotRole },
    envId: string,
  ): Promise<{
    ok: true;
    workspaceRoot: string;
    settings: DeviceAgentSettings;
  }> {
    if (envId === SERVER_ENVIRONMENT_ID && actor.role !== "admin") {
      throw new LocalAgentError(
        "只有管理员可以修改服务器本机的受控工作区目录。",
        403,
        "core_forbidden",
      );
    }
    const target = await resolveTargetDevice(actor.id, envId);
    if (!target) {
      throw new LocalAgentError("没有这个运行环境。", 404);
    }
    if (
      target.id !== SERVER_ENVIRONMENT_ID &&
      isMobilePlatform(target.platform)
    ) {
      throw new LocalAgentError("手机不能配置本地智能体工作区。", 400);
    }
    const baseDir = path.resolve(
      deps.defaultWorkspaceBaseDir?.trim() || path.resolve(".data"),
    );
    const sameCanonicalPath = (a: string, b: string) =>
      process.platform === "win32"
        ? a.toLowerCase() === b.toLowerCase()
        : a === b;
    const isDarwinSystemRootAlias = (fullPath: string): boolean =>
      process.platform === "darwin" &&
      (fullPath === "/var" || fullPath === "/tmp" || fullPath === "/etc");

    // 逐级从根核验 baseDir 的全部祖先目录，严禁任何上游或末级符号链接/目录联接绕过边界。
    const parsedBase = path.parse(baseDir);
    const baseSegments = baseDir
      .slice(parsedBase.root.length)
      .split(path.sep)
      .filter(Boolean);
    let walked = parsedBase.root;
    let firstMissingIdx = -1;
    for (let i = 0; i < baseSegments.length; i += 1) {
      const seg = baseSegments[i];
      if (!seg) continue;
      walked = path.join(walked, seg);
      try {
        const st = await lstat(walked);
        if (st.isSymbolicLink()) {
          if (isDarwinSystemRootAlias(walked)) {
            continue;
          }
          throw new LocalAgentError(
            "默认沙箱基准目录或其祖先路径包含符号链接或目录联接，已拒绝授权。",
            400,
            "core_workspace_required",
          );
        }
        if (!st.isDirectory()) {
          throw new LocalAgentError(
            "默认沙箱基准目录或其祖先路径包含非目录项，已拒绝授权。",
            400,
            "core_workspace_required",
          );
        }
      } catch (error) {
        if (error instanceof LocalAgentError) throw error;
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          firstMissingIdx = i;
          break;
        }
        throw error;
      }
    }
    if (firstMissingIdx >= 0) {
      let createCur = path.join(
        parsedBase.root,
        ...baseSegments.slice(0, firstMissingIdx),
      );
      for (let i = firstMissingIdx; i < baseSegments.length; i += 1) {
        const seg = baseSegments[i];
        if (!seg) continue;
        createCur = path.join(createCur, seg);
        try {
          await mkdir(createCur, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
        }
        const createdSt = await lstat(createCur);
        if (createdSt.isSymbolicLink() || !createdSt.isDirectory()) {
          throw new LocalAgentError(
            "默认沙箱基准目录未通过受控边界校验。",
            400,
            "core_workspace_required",
          );
        }
      }
    }

    const baseLstat = await lstat(baseDir);
    if (baseLstat.isSymbolicLink() || !baseLstat.isDirectory()) {
      throw new LocalAgentError(
        "默认沙箱基准目录不能是符号链接或非目录路径。",
        400,
        "core_workspace_required",
      );
    }
    const realBase = await realpath(baseDir);
    const expectedRealBase =
      process.platform === "darwin" &&
      (baseDir.startsWith("/var/") ||
        baseDir.startsWith("/tmp/") ||
        baseDir.startsWith("/etc/"))
        ? `/private${baseDir}`
        : baseDir;
    if (!sameCanonicalPath(realBase, expectedRealBase)) {
      throw new LocalAgentError(
        "默认沙箱基准目录实际解析路径发生重定向偏移，已拒绝授权。",
        400,
        "core_workspace_required",
      );
    }
    const realBaseStat = await stat(realBase);
    if (
      Number(realBaseStat.dev) !== Number(baseLstat.dev) ||
      Number(realBaseStat.ino) !== Number(baseLstat.ino)
    ) {
      throw new LocalAgentError(
        "默认沙箱基准目录身份校验不一致，已拒绝授权。",
        400,
        "core_workspace_required",
      );
    }

    const ensureSafeSegment = async (
      parentReal: string,
      segment: string,
    ): Promise<{ realPath: string; dev: number; ino: number }> => {
      const candidate = path.join(parentReal, segment);
      let exists = false;
      try {
        const st = await lstat(candidate);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new LocalAgentError(
            "默认沙箱工作区路径包含符号链接、目录联接或非目录项，已拒绝授权。",
            400,
            "core_workspace_required",
          );
        }
        exists = true;
      } catch (error) {
        if (error instanceof LocalAgentError) throw error;
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
      if (!exists) {
        try {
          await mkdir(candidate, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
        }
      }
      const beforeLstat = await lstat(candidate);
      if (beforeLstat.isSymbolicLink() || !beforeLstat.isDirectory()) {
        throw new LocalAgentError(
          "默认沙箱工作区路径包含符号链接或目录联接，已拒绝授权。",
          400,
          "core_workspace_required",
        );
      }
      const expectedDev = Number(beforeLstat.dev);
      const expectedIno = Number(beforeLstat.ino);

      if (process.platform !== "win32") {
        // 以 O_DIRECTORY | O_NOFOLLOW 打开已验证目录句柄并直接执行 fchmod，根治校验与 chmod 间 TOCTOU。
        const dirFlags =
          fsConstants.O_RDONLY |
          (fsConstants.O_DIRECTORY ?? 0) |
          (fsConstants.O_NOFOLLOW ?? 0);
        const fh = await open(candidate, dirFlags);
        try {
          const fhStat = await fh.stat();
          if (
            !fhStat.isDirectory() ||
            Number(fhStat.dev) !== expectedDev ||
            Number(fhStat.ino) !== expectedIno
          ) {
            throw new LocalAgentError(
              "默认沙箱工作区目录身份在权限收紧期间发生变更，已拒绝授权。",
              400,
              "core_workspace_required",
            );
          }
          await fh.chmod(0o700);
          const afterFhStat = await fh.stat();
          if (
            Number(afterFhStat.dev) !== expectedDev ||
            Number(afterFhStat.ino) !== expectedIno ||
            (afterFhStat.mode & 0o077) !== 0
          ) {
            throw new LocalAgentError(
              "默认沙箱工作区目录权限未能收敛至 0700，已拒绝授权。",
              400,
              "core_workspace_required",
            );
          }
        } finally {
          await fh.close();
        }
      }

      const postLstat = await lstat(candidate);
      if (
        postLstat.isSymbolicLink() ||
        !postLstat.isDirectory() ||
        Number(postLstat.dev) !== expectedDev ||
        Number(postLstat.ino) !== expectedIno
      ) {
        throw new LocalAgentError(
          "默认沙箱工作区目录身份复核失败，已拒绝授权。",
          400,
          "core_workspace_required",
        );
      }
      const realSeg = await realpath(candidate);
      const expectedCanonical = path.join(parentReal, segment);
      if (
        !sameCanonicalPath(realSeg, expectedCanonical) ||
        sameCanonicalPath(realSeg, parentReal)
      ) {
        throw new LocalAgentError(
          "默认沙箱工作区路径发生重定向逃逸，已拒绝授权。",
          400,
          "core_workspace_required",
        );
      }
      const realSegStat = await stat(realSeg);
      if (
        !realSegStat.isDirectory() ||
        Number(realSegStat.dev) !== expectedDev ||
        Number(realSegStat.ino) !== expectedIno
      ) {
        throw new LocalAgentError(
          "默认沙箱工作区真实路径身份不匹配，已拒绝授权。",
          400,
          "core_workspace_required",
        );
      }
      return { realPath: realSeg, dev: expectedDev, ino: expectedIno };
    };

    const workspacesSeg = await ensureSafeSegment(realBase, "workspaces");
    const defaultSeg = await ensureSafeSegment(
      workspacesSeg.realPath,
      "default",
    );
    const realWorkspaces = workspacesSeg.realPath;
    const realWorkspace = defaultSeg.realPath;

    // 显式核对与数据根、实际 profile、数据库与密钥目录的排除边界。
    const sensitiveSubdirs = [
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
    ];
    const excludedCandidates: string[] = [
      realBase,
      realWorkspaces,
      ...sensitiveSubdirs.map((sub) => path.join(realBase, sub)),
      ...(deps.excludedWorkspaceRoots ?? []).map((p) => path.resolve(p)),
    ];
    const resolvedExclusions: string[] = [];
    for (const rawExcl of excludedCandidates) {
      resolvedExclusions.push(rawExcl);
      try {
        resolvedExclusions.push(await realpath(rawExcl));
      } catch {
        // 不存在时按词法路径保留排除边界
      }
    }
    const overlapsExcluded = resolvedExclusions.some((excl) => {
      if (
        sameCanonicalPath(excl, realBase) ||
        sameCanonicalPath(excl, realWorkspaces)
      ) {
        // realWorkspace 本身位于 realBase/workspaces/default，禁止等于祖先本身
        return sameCanonicalPath(realWorkspace, excl);
      }
      return (
        sameCanonicalPath(realWorkspace, excl) ||
        isInsideRoots(realWorkspace, [excl], process.platform) ||
        isInsideRoots(excl, [realWorkspace], process.platform)
      );
    });

    if (
      overlapsExcluded ||
      !sameCanonicalPath(
        realWorkspace,
        path.join(realBase, "workspaces", "default"),
      ) ||
      !isInsideRoots(realWorkspace, [realWorkspaces], process.platform)
    ) {
      throw new LocalAgentError(
        "默认沙箱工作区路径未通过受控排除边界校验。",
        400,
        "core_workspace_required",
      );
    }
    const current = await settingsFor(target.id);
    const nextRoots = [...new Set([...current.workspaceRoots, realWorkspace])];
    const updated = await saveSettings(actor.id, target.id, {
      workspaceRoots: nextRoots,
    });
    await deviceStore
      .audit({
        deviceId: target.id,
        ownerUserId: target.ownerUserId,
        actorType: "user",
        actorId: actor.id,
        actorName: null,
        action: "default_workspace_authorized",
        summary: `一键授权默认沙箱工作区：${realWorkspace}`,
        outcome: "succeeded",
        detail: null,
        durationMs: null,
      })
      .catch(() => {});
    return {
      ok: true,
      workspaceRoot: realWorkspace,
      settings: updated,
    };
  }

  /** 删设备时一起删。 */
  async function forgetDevice(deviceId: string) {
    settingsCache.delete(deviceId);
    cleanupEnvironmentRuntimeState(deviceId);
    await sql.unsafe(
      "DELETE FROM chisabot_device_agent_settings WHERE device_id = $1",
      [deviceId],
    );
    await sql.unsafe(
      "DELETE FROM chisabot_agent_instances WHERE environment_id = $1",
      [deviceId],
    );
  }

  async function listEnvironments(
    actorId: string,
  ): Promise<AgentEnvironmentSummary[]> {
    const [devices, allInstances] = await Promise.all([
      deviceStore.forOwner(actorId),
      instancesStore.listRows(actorId),
    ]);
    const countsByEnv = new Map<string, { total: number; enabled: number }>();
    for (const r of allInstances) {
      const cur = countsByEnv.get(r.environment_id) ?? { total: 0, enabled: 0 };
      cur.total++;
      if (r.enabled) cur.enabled++;
      countsByEnv.set(r.environment_id, cur);
    }

    const list: AgentEnvironmentSummary[] = [];
    if (await serverHostAllowedFor(actorId)) {
      const sSettings = await settingsFor(SERVER_ENVIRONMENT_ID);
      const sRoots = serverAllowedRoots(sSettings);
      const sRecord = buildServerDeviceRecord(actorId, sRoots);
      const c = countsByEnv.get(SERVER_ENVIRONMENT_ID) ?? {
        total: 0,
        enabled: 0,
      };
      list.push({
        id: SERVER_ENVIRONMENT_ID,
        name: "服务器本机",
        kind: "server",
        online: true,
        platform: process.platform,
        profile: effectiveProfile(sSettings, sRecord),
        isolation: sSettings.isolation,
        network: sSettings.network,
        workspaceRoots: sRoots,
        detectedAt: sSettings.detected?.checkedAt ?? null,
        instanceCount: c.total,
        enabledCount: c.enabled,
      });
    }

    for (const dev of devices) {
      if (isMobilePlatform(dev.platform) || dev.revoked) continue;
      const dSettings = await settingsFor(dev.id);
      const c = countsByEnv.get(dev.id) ?? { total: 0, enabled: 0 };
      list.push({
        id: dev.id,
        name: dev.name,
        kind: "device",
        online: hub.isOnline(dev.id),
        platform: dev.platform,
        profile: effectiveProfile(dSettings, dev),
        isolation: dSettings.isolation,
        network: dSettings.network,
        workspaceRoots: effectiveRoots(dSettings, dev.allowedRoots),
        detectedAt: dSettings.detected?.checkedAt ?? null,
        instanceCount: c.total,
        enabledCount: c.enabled,
      });
    }
    return list;
  }

  async function probeInstance(
    actorId: string,
    instanceId: string,
  ): Promise<AgentInstanceView> {
    const row = await instancesStore.getRow(actorId, instanceId);
    if (!row) throw new LocalAgentError("没有这个智能体实例。", 404);
    if (
      row.environment_id === SERVER_ENVIRONMENT_ID &&
      !(await serverHostAllowedFor(actorId))
    )
      throw new LocalAgentError("没有这个智能体实例。", 404);
    if (!isEnvironmentOnline(row.environment_id)) {
      const offlineProbe: AgentProbeState = {
        status: "unknown",
        version: row.probe?.version ?? null,
        resolvedPath: row.probe?.resolvedPath ?? null,
        authenticated: row.probe?.authenticated ?? null,
        authLabel: row.probe?.authLabel ?? null,
        runtimeSource: row.probe?.runtimeSource ?? null,
        homePath: row.probe?.homePath ?? null,
        message: "宿主当前离线，无法检测",
        checkedAt: new Date().toISOString(),
      };
      const saved = await instancesStore.saveProbe(
        actorId,
        row.id,
        offlineProbe,
      );
      if (!saved) throw new LocalAgentError("没有这个智能体实例。", 404);
      return saved;
    }
    const spec = await instancesStore.toRuntimeSpec(row);
    const reqId = `probe_${randomUUID().slice(0, 12)}`;
    const result = await new Promise<Omit<AgentProbeState, "checkedAt">>(
      (resolve) => {
        const timer = setTimeout(() => {
          probePending.delete(reqId);
          resolve({
            status: "error",
            version: null,
            resolvedPath: null,
            authenticated: null,
            authLabel: null,
            message: "检测超时（15 秒未响应）",
          });
        }, 15_000);
        timer.unref?.();
        probePending.set(reqId, (probe) => {
          clearTimeout(timer);
          resolve(probe);
        });
        if (
          !sendToEnvironment(row.environment_id, {
            type: "agent_probe",
            reqId,
            instance: spec,
          })
        ) {
          clearTimeout(timer);
          probePending.delete(reqId);
          resolve({
            status: "unknown",
            version: null,
            resolvedPath: null,
            authenticated: null,
            authLabel: null,
            message: "宿主离线",
          });
        }
      },
    );
    const fullProbe: AgentProbeState = {
      ...result,
      checkedAt: new Date().toISOString(),
    };
    const updated = await instancesStore.saveProbe(actorId, row.id, fullProbe);
    if (!updated) throw new LocalAgentError("没有这个智能体实例。", 404);
    return updated;
  }

  async function probeEnvironment(
    actorId: string,
    environmentId: string,
  ): Promise<AgentInstanceView[]> {
    const target = await resolveTargetDevice(actorId, environmentId);
    if (!target) throw new LocalAgentError("没有这个运行环境。", 404);
    sendToEnvironment(environmentId, { type: "agent_detect" });
    const rows = await instancesStore.listRows(actorId, environmentId);
    const updated: AgentInstanceView[] = [];
    for (const row of rows) {
      updated.push(await probeInstance(actorId, row.id));
    }
    return updated;
  }

  async function reprobeEnvironmentAntigravityInstances(
    environmentId: string,
  ): Promise<void> {
    const rows = await sql.unsafe<{ id: string; owner_user_id: string }[]>(
      "SELECT id, owner_user_id FROM chisabot_agent_instances WHERE environment_id = $1 AND driver = $2",
      [environmentId, "antigravity"],
    );
    await Promise.allSettled(
      rows.map((row) => probeInstance(row.owner_user_id, row.id)),
    );
  }

  return {
    saveSettings,
    authorizeDefaultWorkspace,
    forgetDevice,
    listEnvironments,
    probeInstance,
    probeEnvironment,
    reprobeEnvironmentAntigravityInstances,
  };
}
