#!/usr/bin/env bun
/**
 * 容器镜像、s6 启动脚本与信任边界静态校验（CI `container-checks` 单信源）。
 *
 * 检查项：
 * 1. 五份 Dockerfile 的所有非 `--from=<stage>` COPY 源路径均存在于仓库（允许 overlay 模板声明的构建期产物）；
 * 2. `agent-computer/Dockerfile` 覆盖 `agent-computer/src/` 经 TS AST 提取的全部 `../../shared/*` 导入；
 * 3. Playwright 版本一致性（根 `package.json` `playwright-core`、 `agent-computer/package.json` `playwright`，
 *    且 `Dockerfile` 与 `agent-computer/Dockerfile` 不得硬编码漂移版本）；
 * 4. 含根 `package.json` 的 workspace `bun install --frozen-lockfile` 阶段必须包含 `COPY patches/` 与 `--linker hoisted`；
 * 5. 对全部 7 个 `docker/s6/` 脚本、`deploy/migrate-wait.sh` 及 `scripts/ops/check-trust-boundary.sh` 执行 `sh -n` 语法校验，
 *    并运行 `sh scripts/ops/check-trust-boundary.sh`。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export type ContainerViolation = {
  check: string;
  file: string;
  line?: number;
  message: string;
};

export const TRACKED_DOCKERFILES = [
  "Dockerfile",
  "server/Dockerfile",
  "agent-computer/Dockerfile",
  "deploy/Dockerfile.zh",
  "deploy/updater/Dockerfile.update",
] as const;

export const CONTAINER_SHELL_SCRIPTS = [
  "docker/s6/s6-rc.d/api/run",
  "docker/s6/s6-rc.d/computer/run",
  "docker/s6/s6-rc.d/postgres/run",
  "docker/s6/scripts/computer-token.sh",
  "docker/s6/scripts/database-identity.sh",
  "docker/s6/scripts/migrate.sh",
  "docker/s6/scripts/postgres-init.sh",
  "deploy/migrate-wait.sh",
  "scripts/ops/check-trust-boundary.sh",
] as const;

/** overlay / 在线更新 Dockerfile 依赖前置脚本写入上下文的构建期产物。 */
const GENERATED_BUILD_CONTEXT_PATHS: Record<string, ReadonlySet<string>> = {
  "deploy/Dockerfile.zh": new Set(["app/dist"]),
  "deploy/updater/Dockerfile.update": new Set([
    "app/dist",
    "browser-extension/dist",
    "build-info.json",
  ]),
};

type DockerfileInstruction = {
  keyword: string;
  args: string;
  line: number;
};

type DockerfileStage = {
  name: string | null;
  base: string;
  line: number;
  instructions: DockerfileInstruction[];
};

export function parseDockerfileInstructions(
  text: string,
): DockerfileInstruction[] {
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const out: DockerfileInstruction[] = [];
  let buf = "";
  let startLine = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const trimmed = raw.trim();
    if (!buf) {
      if (!trimmed || trimmed.startsWith("#")) continue;
      startLine = i + 1;
    } else if (trimmed.startsWith("#")) {
      // Dockerfile 允许续行块内夹杂注释行
      continue;
    }

    if (raw.trimEnd().endsWith("\\")) {
      buf += `${raw.trimEnd().slice(0, -1)} `;
      continue;
    }

    const full = `${buf}${raw}`.trim();
    buf = "";
    if (!full) continue;
    const match = /^([A-Za-z]+)\s+([\s\S]*)$/.exec(full);
    if (!match) continue;
    out.push({
      keyword: match[1].toUpperCase(),
      args: match[2].trim(),
      line: startLine,
    });
  }

  if (buf.trim()) {
    const match = /^([A-Za-z]+)\s+([\s\S]*)$/.exec(buf.trim());
    if (match) {
      out.push({
        keyword: match[1].toUpperCase(),
        args: match[2].trim(),
        line: startLine,
      });
    }
  }

  return out;
}

function splitDockerfileStages(
  instructions: readonly DockerfileInstruction[],
): DockerfileStage[] {
  const stages: DockerfileStage[] = [];
  let current: DockerfileStage | null = null;

  for (const inst of instructions) {
    if (inst.keyword === "FROM") {
      const tokens = inst.args.split(/\s+/).filter(Boolean);
      const nonFlag = tokens.filter((t) => !t.startsWith("--"));
      const base = nonFlag[0] ?? "";
      const asIdx = nonFlag.findIndex((t) => t.toUpperCase() === "AS");
      const name = asIdx >= 0 && nonFlag[asIdx + 1] ? nonFlag[asIdx + 1] : null;
      current = { name, base, line: inst.line, instructions: [] };
      stages.push(current);
      continue;
    }
    if (current) {
      current.instructions.push(inst);
    }
  }

  return stages;
}

type ParsedCopy = {
  fromStage: string | null;
  sources: string[];
  destination: string;
  line: number;
};

export function parseCopyInstruction(
  inst: DockerfileInstruction,
): ParsedCopy | null {
  if (inst.keyword !== "COPY") return null;
  const rawTokens = inst.args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  let fromStage: string | null = null;
  const positional: string[] = [];

  for (const token of rawTokens) {
    if (token.startsWith("--")) {
      if (token.startsWith("--from=")) {
        fromStage = token.slice("--from=".length);
      }
      continue;
    }
    positional.push(token.replace(/^["']|["']$/g, ""));
  }

  // 支持 JSON 数组形式 COPY ["src", "dest"]
  if (positional.length === 1 && positional[0].startsWith("[")) {
    try {
      const arr = JSON.parse(positional[0]) as unknown;
      if (Array.isArray(arr) && arr.length >= 2) {
        const strs = arr.map((v) => String(v));
        return {
          fromStage,
          sources: strs.slice(0, -1),
          destination: strs[strs.length - 1],
          line: inst.line,
        };
      }
    } catch {
      return null;
    }
  }

  if (positional.length < 2) return null;
  return {
    fromStage,
    sources: positional.slice(0, -1),
    destination: positional[positional.length - 1],
    line: inst.line,
  };
}

function normalizeRepoPath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function stripVersionPrefix(version: string): string {
  return version.trim().replace(/^[^0-9]*/, "");
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

/** 用 TypeScript AST 提取 `agent-computer/src/` 对 `../../shared/*` 的全部静态导入路径（规范化为 `shared/...`）。 */
export function collectAgentComputerSharedImports(rootDir: string): string[] {
  const srcDir = path.join(rootDir, "agent-computer", "src");
  const files = collectTsFiles(srcDir);
  const imported = new Set<string>();

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(
      file,
      content,
      ts.ScriptTarget.Latest,
      false,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node: ts.Node) => {
      let spec: string | null = null;
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        spec = node.moduleSpecifier.text;
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        spec = node.moduleSpecifier.text;
      }
      if (spec?.startsWith("../")) {
        const resolved = path.resolve(path.dirname(file), spec);
        const rel = path.relative(rootDir, resolved).replace(/\\/g, "/");
        if (rel.startsWith("shared/")) {
          const withTs = existsSync(path.join(rootDir, `${rel}.ts`))
            ? `${rel}.ts`
            : existsSync(path.join(rootDir, rel))
              ? rel
              : `${rel}.ts`;
          imported.add(withTs);
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
  }

  return [...imported].sort();
}

export function validateDockerfileText(options: {
  relPath: string;
  text: string;
  rootDir: string;
  hasPatchedDependencies: boolean;
  expectedPlaywrightVersion: string;
  agentComputerSharedImports?: readonly string[];
}): ContainerViolation[] {
  const {
    relPath,
    text,
    rootDir,
    hasPatchedDependencies,
    expectedPlaywrightVersion,
    agentComputerSharedImports,
  } = options;
  const violations: ContainerViolation[] = [];
  const instructions = parseDockerfileInstructions(text);
  const stages = splitDockerfileStages(instructions);
  const generatedAllowed =
    GENERATED_BUILD_CONTEXT_PATHS[relPath] ?? new Set<string>();

  if (stages.length === 0) {
    violations.push({
      check: "dockerfile-stages",
      file: relPath,
      message: "Dockerfile must declare at least one FROM stage",
    });
    return violations;
  }

  // 1. 校验非 stage COPY 源路径存在
  const copiedRepoSources: { src: string; dest: string; line: number }[] = [];
  for (const inst of instructions) {
    const copy = parseCopyInstruction(inst);
    if (!copy || copy.fromStage) continue;
    for (const rawSrc of copy.sources) {
      const normalized = normalizeRepoPath(rawSrc);
      if (!normalized || normalized.includes("*") || normalized.includes("$")) {
        continue;
      }
      copiedRepoSources.push({
        src: normalized,
        dest: copy.destination,
        line: copy.line,
      });
      if (generatedAllowed.has(normalized)) continue;
      if (!existsSync(path.join(rootDir, normalized))) {
        violations.push({
          check: "dockerfile-copy-exists",
          file: relPath,
          line: copy.line,
          message: `COPY source "${rawSrc}" does not exist in repository`,
        });
      }
    }
  }

  // 2. 校验根 workspace `bun install --frozen-lockfile` 阶段的 patches/ 与 --linker hoisted
  for (const stage of stages) {
    const copiesRootPkg = stage.instructions.some((inst) => {
      const copy = parseCopyInstruction(inst);
      if (!copy || copy.fromStage) return false;
      return copy.sources.some(
        (s) => normalizeRepoPath(s) === "package.json",
      );
    });
    if (!copiesRootPkg) continue;

    const copiesPatches = stage.instructions.some((inst) => {
      const copy = parseCopyInstruction(inst);
      if (!copy || copy.fromStage) return false;
      return copy.sources.some((s) => normalizeRepoPath(s) === "patches");
    });

    const rootInstallRuns = stage.instructions.filter(
      (inst) =>
        inst.keyword === "RUN" &&
        /\bbun\s+install\b/.test(inst.args) &&
        /--frozen-lockfile/.test(inst.args) &&
        !/\bcd\s+agent-computer\b/.test(inst.args),
    );
    if (rootInstallRuns.length === 0) continue;

    if (hasPatchedDependencies && !copiesPatches) {
      violations.push({
        check: "dockerfile-workspace-patches",
        file: relPath,
        line: rootInstallRuns[0].line,
        message:
          "Root workspace install stage must COPY patches/ before bun install --frozen-lockfile when patchedDependencies is configured",
      });
    }

    for (const runInst of rootInstallRuns) {
      if (!/--linker(?:=|\s+)hoisted\b/.test(runInst.args)) {
        violations.push({
          check: "dockerfile-hoisted-linker",
          file: relPath,
          line: runInst.line,
          message:
            "Root workspace bun install must pass --linker hoisted so shared/ resolves workspace dependencies",
        });
      }
    }
  }

  // 3. 校验 Playwright 版本一致性（针对安装 playwright 的 Dockerfile）
  if (relPath === "Dockerfile" || relPath === "agent-computer/Dockerfile") {
    const playwrightInstallInst = instructions.find(
      (inst) =>
        inst.keyword === "RUN" && /playwright@/.test(inst.args),
    );
    if (playwrightInstallInst) {
      const argPlaywright = instructions.find(
        (inst) =>
          inst.keyword === "ARG" &&
          /^PLAYWRIGHT_VERSION=/.test(inst.args),
      );
      if (argPlaywright) {
        const pinned = stripVersionPrefix(
          argPlaywright.args.slice("PLAYWRIGHT_VERSION=".length),
        );
        if (pinned !== expectedPlaywrightVersion) {
          violations.push({
            check: "playwright-version-parity",
            file: relPath,
            line: argPlaywright.line,
            message: `Pinned PLAYWRIGHT_VERSION=${pinned} drifts from agent-computer/package.json (${expectedPlaywrightVersion}); read it dynamically from agent-computer/package.json`,
          });
        }
      } else {
        const readsManifest =
          /agent-computer-package\.json/.test(playwrightInstallInst.args) ||
          /agent-computer\/package\.json/.test(playwrightInstallInst.args);
        if (!readsManifest) {
          violations.push({
            check: "playwright-version-parity",
            file: relPath,
            line: playwrightInstallInst.line,
            message:
              "Playwright install step must read PLAYWRIGHT_VERSION dynamically from agent-computer/package.json",
          });
        }
      }
    }
  }

  // 4. 校验 agent-computer/Dockerfile 覆盖全部 ../../shared/* 导入
  if (
    relPath === "agent-computer/Dockerfile" &&
    agentComputerSharedImports &&
    agentComputerSharedImports.length > 0
  ) {
    const isCoveredByCopy = (sharedRel: string): boolean => {
      for (const entry of copiedRepoSources) {
        if (entry.src === "shared") return true;
        if (entry.src === sharedRel) return true;
        if (sharedRel.startsWith(`${entry.src}/`)) return true;
      }
      return false;
    };

    for (const sharedRel of agentComputerSharedImports) {
      if (!isCoveredByCopy(sharedRel)) {
        violations.push({
          check: "agent-computer-shared-copy",
          file: relPath,
          message: `agent-computer/src imports "${sharedRel}" but agent-computer/Dockerfile does not COPY it into /shared/`,
        });
      }
    }
  }

  return violations;
}

export function resolvePosixSh(): string | null {
  const fromPath = Bun.which("sh");
  if (fromPath) return fromPath;
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Git\\bin\\sh.exe",
      "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function checkShellScriptsSyntax(
  rootDir: string,
  scripts: readonly string[] = CONTAINER_SHELL_SCRIPTS,
): ContainerViolation[] {
  const violations: ContainerViolation[] = [];
  const shBin = resolvePosixSh();
  if (!shBin) {
    violations.push({
      check: "shell-syntax",
      file: scripts[0] ?? "scripts/check-containers.ts",
      message: "POSIX sh executable not found in PATH for sh -n validation",
    });
    return violations;
  }

  for (const rel of scripts) {
    const full = path.join(rootDir, rel);
    if (!existsSync(full)) {
      violations.push({
        check: "shell-syntax",
        file: rel,
        message: `Expected shell script "${rel}" does not exist`,
      });
      continue;
    }
    const res = spawnSync(shBin, ["-n", full], {
      cwd: rootDir,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      violations.push({
        check: "shell-syntax",
        file: rel,
        message: `sh -n failed: ${(res.stderr || res.stdout || "syntax error").trim()}`,
      });
    }
  }

  return violations;
}

export function checkTrustBoundaryScript(
  rootDir: string,
): ContainerViolation[] {
  const shBin = resolvePosixSh();
  const rel = "scripts/ops/check-trust-boundary.sh";
  const full = path.join(rootDir, rel);
  if (!shBin) {
    return [
      {
        check: "trust-boundary",
        file: rel,
        message: "POSIX sh executable not found in PATH",
      },
    ];
  }
  if (!existsSync(full)) {
    return [
      {
        check: "trust-boundary",
        file: rel,
        message: `Missing ${rel}`,
      },
    ];
  }
  const res = spawnSync(shBin, [full], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    return [
      {
        check: "trust-boundary",
        file: rel,
        message: `check-trust-boundary.sh exited ${res.status}: ${(res.stderr || res.stdout || "").trim()}`,
      },
    ];
  }
  return [];
}

export function validateRepositoryContainers(
  rootDir: string,
): ContainerViolation[] {
  const violations: ContainerViolation[] = [];

  const rootPkg = JSON.parse(
    readFileSync(path.join(rootDir, "package.json"), "utf8"),
  ) as {
    dependencies?: Record<string, string>;
    patchedDependencies?: Record<string, string>;
  };
  const acPkg = JSON.parse(
    readFileSync(
      path.join(rootDir, "agent-computer", "package.json"),
      "utf8",
    ),
  ) as {
    dependencies?: Record<string, string>;
  };

  const rootPw = stripVersionPrefix(
    rootPkg.dependencies?.["playwright-core"] ?? "",
  );
  const acPw = stripVersionPrefix(acPkg.dependencies?.playwright ?? "");
  if (!rootPw || !acPw || rootPw !== acPw) {
    violations.push({
      check: "playwright-version-parity",
      file: "agent-computer/package.json",
      message: `Playwright version mismatch: package.json playwright-core=${rootPw || "<missing>"} vs agent-computer/package.json playwright=${acPw || "<missing>"}`,
    });
  }

  const hasPatchedDependencies =
    Object.keys(rootPkg.patchedDependencies ?? {}).length > 0;
  const agentComputerSharedImports = collectAgentComputerSharedImports(rootDir);

  for (const rel of TRACKED_DOCKERFILES) {
    const full = path.join(rootDir, rel);
    if (!existsSync(full)) {
      violations.push({
        check: "dockerfile-exists",
        file: rel,
        message: `Tracked Dockerfile "${rel}" does not exist`,
      });
      continue;
    }
    const text = readFileSync(full, "utf8");
    violations.push(
      ...validateDockerfileText({
        relPath: rel,
        text,
        rootDir,
        hasPatchedDependencies,
        expectedPlaywrightVersion: acPw,
        agentComputerSharedImports,
      }),
    );
  }

  violations.push(...checkShellScriptsSyntax(rootDir));
  violations.push(...checkTrustBoundaryScript(rootDir));

  return violations;
}

if (import.meta.main) {
  const rootDir = path.resolve(import.meta.dir, "..");
  const violations = validateRepositoryContainers(rootDir);
  if (violations.length > 0) {
    console.error(
      `Container check failed with ${violations.length} violation(s):`,
    );
    for (const v of violations) {
      console.error(
        `  [${v.check}] ${v.line ? `${v.file}:${v.line}` : v.file} — ${v.message}`,
      );
    }
    process.exit(1);
  }
  console.log(
    `OK: Container static checks passed (${TRACKED_DOCKERFILES.length} Dockerfiles, ${CONTAINER_SHELL_SCRIPTS.length} shell scripts, trust boundary clean).`,
  );
}
