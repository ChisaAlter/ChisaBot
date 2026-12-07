/**
 * DSH 运行时动态模块加载器（真·Lazy DSH，严禁打包内联 `runtime/dsh` 与 `@deepseek-ai/*`）。
 *
 * 根因与契约：
 * - `bun build --target=node` 若遇到未标 `--external` 的 `runtime/dsh/src/*.mjs` 导入，
 *   会把 `runtime/dsh` 与 `@deepseek-ai/dsh-llm` 直接内联进单文件 `local-server/server.mjs`，导致
 *   `@deepseek-ai/dsh-llm` 顶层 `createRequire(import.meta.url)("../package.json")` 与 `readiness.mjs`
 *   相对 `../package.json` 读取在桌面本地包启动瞬间崩溃。
 * - 同时遵循 `server/tests/no-raw-fetch.test.ts` Rule C3：所有动态 `import(...)` 均使用静态字面量字符串，
 *   仅针对 3 个受控生产候选路径（`./runtime/dsh/src/*`、`../runtime/dsh/src/*`、`../../../runtime/dsh/src/*`）
 *   并在 `pc/scripts/stage-local-server.js` 中显式以 `--external` 外置：
 *   1. `desktop-local` 启动阶段零加载 DSH 模块、零拉起 DSH 进程；
 *   2. 真正执行 DSH 回合或显式探活时，从暂存/源码磁盘目录原生加载，各自相对 `../package.json` 完全正确；
 *   3. 同一 `srcDir` 按模块名缓存，并与源码直接 `import` 共享同一 ESM 模块实例。
 */

import { realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DshHostClient,
  expandActiveAttempt,
} from "../../../runtime/dsh/src/client.mjs";
import { defaultRuntimeEnvironment } from "../config";

const LOADER_DIR = dirname(fileURLToPath(import.meta.url));

export type DshRuntimeEntryOptions = {
  baseDir?: string;
  runtimeEntry?: string;
  environment?: Record<string, string | undefined>;
  /** 仅限单测对自定义临时目录注入外部模块加载器；生产路径一律走静态字面量候选分支。 */
  loadModule?: (filePath: string) => Promise<unknown>;
};

export type DshClientModule = {
  DshHostClient: typeof DshHostClient;
  expandActiveAttempt: typeof expandActiveAttempt;
};

export type DshReadinessInspection = {
  ok: true;
  version: string;
  protocol: number;
  sessions: number;
  running: number;
  watermarks: { sessionId: string; cursor: number }[];
};

export type DshReadinessModule = {
  inspectDshRuntime: (input: {
    target: { ownerUserId: string; connectionFile: string };
    ownerUserId: string;
    sessionIds?: string[];
    expected?: { protocol: number; runtimeVersion: string };
    signal?: AbortSignal;
  }) => Promise<DshReadinessInspection>;
};

export type DshStaticOrigin = "local" | "parent" | "grandparent" | "repo";

export type DshInstallationDescriptor = {
  ok: true;
  entryPath: string;
  srcDir: string;
  clientPath: string;
  readinessPath: string;
  origin: DshStaticOrigin | "injected";
};

export type DshInstallationFailure = {
  ok: false;
  reason: "missing_entry" | "missing_module" | "unsupported_explicit_layout";
  error: string;
};

export type DshInstallationResult =
  | DshInstallationDescriptor
  | DshInstallationFailure;

function isRegularFile(targetPath: string): boolean {
  try {
    return statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function normalizePathForCompare(targetPath: string): string {
  let resolved = resolve(targetPath);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // 路径尚不存在或无法 realpath 时回退规范化绝对路径。
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function buildStaticCandidates(dir: string): readonly {
  origin: DshStaticOrigin;
  entryPath: string;
}[] {
  return [
    { origin: "local", entryPath: resolve(dir, "runtime/dsh/src/start.mjs") },
    {
      origin: "parent",
      entryPath: resolve(dir, "../runtime/dsh/src/start.mjs"),
    },
    {
      origin: "grandparent",
      entryPath: resolve(dir, "../../runtime/dsh/src/start.mjs"),
    },
    {
      origin: "repo",
      entryPath: resolve(dir, "../../../runtime/dsh/src/start.mjs"),
    },
  ];
}

function verifyInstallationFiles(
  entryPath: string,
  origin: DshStaticOrigin | "injected",
): DshInstallationResult {
  const srcDir = dirname(entryPath);
  const clientPath = join(srcDir, "client.mjs");
  const readinessPath = join(srcDir, "readiness.mjs");
  if (!isRegularFile(entryPath)) {
    return {
      ok: false,
      reason: "missing_entry",
      error: "未找到 DSH 运行时入口文件（runtime/dsh/src/start.mjs）。",
    };
  }
  if (!isRegularFile(clientPath) || !isRegularFile(readinessPath)) {
    return {
      ok: false,
      reason: "missing_module",
      error:
        "DSH 运行时安装不完整（缺少 client.mjs 或 readiness.mjs 普通文件），请检查 runtime/dsh 安装包完整性。",
    };
  }
  return {
    ok: true,
    entryPath,
    srcDir,
    clientPath,
    readinessPath,
    origin,
  };
}

/**
 * 单一已验证 DSH 安装描述符：
 * - 强制要求 `start.mjs` / `client.mjs` / `readiness.mjs` 均为普通文件（拒绝同名目录冒充）；
 * - 生产路径中静态 `import()` 的基准目录恒为当前加载器所在目录（`LOADER_DIR`），
 *   仅当目标 `srcDir` 与 `LOADER_DIR` 的静态候选路径一致时才标记为可静态装载；
 * - 若调用方传入自定义 `baseDir`（且与 `LOADER_DIR` 不同）或非标准 `CHISABOT_DSH_RUNTIME_ENTRY`，
 *   仅在显式提供测试 DI `loadModule` 时放行，否则解析器与加载器保持完全一致拒绝。
 */
export function inspectDshInstallation(
  options: DshRuntimeEntryOptions = {},
): DshInstallationResult {
  const env = options.environment ?? defaultRuntimeEnvironment();
  const loaderCandidates = buildStaticCandidates(LOADER_DIR);
  const searchDir = options.baseDir ? resolve(options.baseDir) : LOADER_DIR;
  const searchCandidates =
    normalizePathForCompare(searchDir) === normalizePathForCompare(LOADER_DIR)
      ? loaderCandidates
      : buildStaticCandidates(searchDir);

  const matchLoaderStaticOrigin = (
    entryPath: string,
  ): DshStaticOrigin | null => {
    const targetSrc = normalizePathForCompare(dirname(entryPath));
    for (const candidate of loaderCandidates) {
      if (targetSrc === normalizePathForCompare(dirname(candidate.entryPath))) {
        return candidate.origin;
      }
    }
    return null;
  };

  const resolveOriginForEntry = (
    entryPath: string,
  ): DshStaticOrigin | "injected" | null => {
    const loaderOrigin = matchLoaderStaticOrigin(entryPath);
    if (loaderOrigin) return loaderOrigin;
    if (options.loadModule) return "injected";
    return null;
  };

  const explicit =
    options.runtimeEntry?.trim() || env.CHISABOT_DSH_RUNTIME_ENTRY?.trim();
  if (explicit) {
    const resolvedExplicit = resolve(explicit);
    if (!isRegularFile(resolvedExplicit)) {
      return {
        ok: false,
        reason: "missing_entry",
        error:
          "未找到 CHISABOT_DSH_RUNTIME_ENTRY 指定的 DSH 运行时入口文件（start.mjs）。",
      };
    }
    const origin = resolveOriginForEntry(resolvedExplicit);
    if (!origin) {
      return {
        ok: false,
        reason: "unsupported_explicit_layout",
        error:
          "CHISABOT_DSH_RUNTIME_ENTRY 指向非标准 DSH 目录布局，无法通过静态外置加载器安全装载；请使用标准 runtime/dsh 安装目录。",
      };
    }
    return verifyInstallationFiles(resolvedExplicit, origin);
  }

  for (const candidate of searchCandidates) {
    if (isRegularFile(candidate.entryPath)) {
      const origin = resolveOriginForEntry(candidate.entryPath);
      if (!origin) {
        return {
          ok: false,
          reason: "unsupported_explicit_layout",
          error:
            "自定义 baseDir 下的 runtime/dsh 与静态外置加载器实际基准目录不一致，无法安全装载。",
        };
      }
      return verifyInstallationFiles(candidate.entryPath, origin);
    }
  }
  return {
    ok: false,
    reason: "missing_entry",
    error: "未找到 DSH 运行时入口文件（runtime/dsh/src/start.mjs）。",
  };
}

/**
 * 解析真实磁盘上已验证且可装载的 DSH 运行时入口（`runtime/dsh/src/start.mjs`），兼容：
 * - 显式配置（`runtimeEntry` / `CHISABOT_DSH_RUNTIME_ENTRY`，须符合受控标准目录布局）
 * - 桌面端暂存/打包后的 `local-server/runtime/dsh/src/start.mjs`
 * - 服务端构建产物 `dist/` 同级 `../runtime/dsh/src/start.mjs` / `../../runtime/dsh/src/start.mjs`
 * - 源码仓 `server/src/conversations/` 相对 `../../../runtime/dsh/src/start.mjs`
 */
export function resolveDshRuntimeEntry(
  options: DshRuntimeEntryOptions = {},
): string | null {
  const inspected = inspectDshInstallation(options);
  return inspected.ok ? inspected.entryPath : null;
}

/** 解析真实磁盘上已验证且可装载的 `runtime/dsh/src` 目录。 */
export function resolveDshSrcDir(
  options: DshRuntimeEntryOptions = {},
): string | null {
  const inspected = inspectDshInstallation(options);
  return inspected.ok ? inspected.srcDir : null;
}

const clientModuleCache = new Map<string, Promise<DshClientModule>>();
const readinessModuleCache = new Map<string, Promise<DshReadinessModule>>();
let lastLoadedClientModule: DshClientModule | null = null;

async function importStaticClient(
  origin: DshStaticOrigin,
): Promise<DshClientModule> {
  if (origin === "local") {
    // @ts-expect-error -- 桌面端暂存/打包后的 local-server/server.mjs 同级存在 ./runtime/dsh/src/client.mjs，构建时由 --external 外置
    const mod = await import("./runtime/dsh/src/client.mjs");
    return mod as DshClientModule;
  }
  if (origin === "parent") {
    // @ts-expect-error -- 服务端产物同级存在 ../runtime/dsh/src/client.mjs，构建时由 --external 外置
    const mod = await import("../runtime/dsh/src/client.mjs");
    return mod as DshClientModule;
  }
  if (origin === "grandparent") {
    // @ts-expect-error -- 服务端 dist 产物存在 ../../runtime/dsh/src/client.mjs，构建时由 --external 外置
    const mod = await import("../../runtime/dsh/src/client.mjs");
    return mod as DshClientModule;
  }
  const mod = await import("../../../runtime/dsh/src/client.mjs");
  return mod as DshClientModule;
}

async function importStaticReadiness(
  origin: DshStaticOrigin,
): Promise<DshReadinessModule> {
  if (origin === "local") {
    // @ts-expect-error -- 桌面端暂存/打包后的 local-server/server.mjs 同级存在 ./runtime/dsh/src/readiness.mjs，构建时由 --external 外置
    const mod = await import("./runtime/dsh/src/readiness.mjs");
    return mod as DshReadinessModule;
  }
  if (origin === "parent") {
    // @ts-expect-error -- 服务端产物同级存在 ../runtime/dsh/src/readiness.mjs，构建时由 --external 外置
    const mod = await import("../runtime/dsh/src/readiness.mjs");
    return mod as DshReadinessModule;
  }
  if (origin === "grandparent") {
    // @ts-expect-error -- 服务端 dist 产物存在 ../../runtime/dsh/src/readiness.mjs，构建时由 --external 外置
    const mod = await import("../../runtime/dsh/src/readiness.mjs");
    return mod as DshReadinessModule;
  }
  const mod = await import("../../../runtime/dsh/src/readiness.mjs");
  return mod as DshReadinessModule;
}

function assertValidClientModule(mod: unknown): DshClientModule {
  const candidate = mod as Partial<DshClientModule> | null | undefined;
  if (
    !candidate ||
    typeof candidate.DshHostClient !== "function" ||
    typeof candidate.expandActiveAttempt !== "function"
  ) {
    throw new Error(
      "DSH 客户端模块缺少必需导出（DshHostClient / expandActiveAttempt），请检查 runtime/dsh 安装包完整性。",
    );
  }
  return candidate as DshClientModule;
}

function assertValidReadinessModule(mod: unknown): DshReadinessModule {
  const candidate = mod as Partial<DshReadinessModule> | null | undefined;
  if (!candidate || typeof candidate.inspectDshRuntime !== "function") {
    throw new Error(
      "DSH 探活模块缺少必需导出（inspectDshRuntime），请检查 runtime/dsh 安装包完整性。",
    );
  }
  return candidate as DshReadinessModule;
}

async function loadModuleForEntry<T>(
  resolved: DshInstallationDescriptor,
  fileName: "client.mjs" | "readiness.mjs",
  loadModule?: (filePath: string) => Promise<unknown>,
): Promise<T> {
  const filePath =
    fileName === "client.mjs" ? resolved.clientPath : resolved.readinessPath;
  const loaded = loadModule
    ? await loadModule(filePath)
    : resolved.origin === "injected"
      ? (() => {
          throw new Error(
            "DSH 模块加载器缺少显式注入处理器，无法装载非标准目录模块。",
          );
        })()
      : fileName === "client.mjs"
        ? await importStaticClient(resolved.origin)
        : await importStaticReadiness(resolved.origin);
  return (
    fileName === "client.mjs"
      ? assertValidClientModule(loaded)
      : assertValidReadinessModule(loaded)
  ) as T;
}

/** 同步读取已缓存的 `client.mjs` 模块（绝不触发懒加载，供 `dsh-events.ts` 同步快路径复用）。 */
export function getLoadedDshClientModule(): DshClientModule | null {
  return lastLoadedClientModule;
}

/** 按需动态加载真实磁盘上的 `runtime/dsh/src/client.mjs`（按 `srcDir` 缓存，零闲置加载）。 */
export function loadDshClientModule(
  options: DshRuntimeEntryOptions = {},
): Promise<DshClientModule> {
  const resolved = inspectDshInstallation(options);
  if (!resolved.ok) {
    return Promise.reject(new Error(resolved.error));
  }
  if (!options.loadModule) {
    const cached = clientModuleCache.get(resolved.srcDir);
    if (cached) return cached;
  }
  const loading = loadModuleForEntry<DshClientModule>(
    resolved,
    "client.mjs",
    options.loadModule,
  ).then(
    (mod) => {
      if (!options.loadModule) lastLoadedClientModule = mod;
      return mod;
    },
    (error) => {
      if (!options.loadModule) clientModuleCache.delete(resolved.srcDir);
      throw error;
    },
  );
  if (!options.loadModule) clientModuleCache.set(resolved.srcDir, loading);
  return loading;
}

/** 按需动态加载真实磁盘上的 `runtime/dsh/src/readiness.mjs`（按 `srcDir` 缓存，零闲置加载）。 */
export function loadDshReadinessModule(
  options: DshRuntimeEntryOptions = {},
): Promise<DshReadinessModule> {
  const resolved = inspectDshInstallation(options);
  if (!resolved.ok) {
    return Promise.reject(new Error(resolved.error));
  }
  if (!options.loadModule) {
    const cached = readinessModuleCache.get(resolved.srcDir);
    if (cached) return cached;
  }
  const loading = loadModuleForEntry<DshReadinessModule>(
    resolved,
    "readiness.mjs",
    options.loadModule,
  ).catch((error) => {
    if (!options.loadModule) readinessModuleCache.delete(resolved.srcDir);
    throw error;
  });
  if (!options.loadModule) readinessModuleCache.set(resolved.srcDir, loading);
  return loading;
}
