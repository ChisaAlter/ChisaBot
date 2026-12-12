#!/usr/bin/env node
/**
 * 校验发版涉及的五份清单版本号完全一致，并按需校验发布标签 v<version>。
 *
 * 检查范围（仅限五份发版清单，不含内部 workspace 包）：
 *   1. package.json -> version
 *   2. pc/package.json -> version
 *   3. pc/package-lock.json -> version 与 packages[""].version
 *   4. browser-extension/manifest.json -> version
 *   5. android/app/build.gradle.kts -> versionName（严格 X.Y.Z）与 versionCode（正整数）
 *
 * 用法：
 *   node scripts/check-version-parity.mjs [--tag <vX.Y.Z>]
 *
 * 退出码：0 通过；1 版本不一致或格式非法；2 用法错误。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const USAGE = "用法：node scripts/check-version-parity.mjs [--tag <vX.Y.Z>]";

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFile(rootDir, relPath, errors) {
  const fullPath = path.join(rootDir, relPath);
  let raw;
  try {
    raw = fs.readFileSync(fullPath, "utf8");
  } catch (error) {
    errors.push(`无法读取 ${relPath}：${error.message}`);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    errors.push(`${relPath} JSON 解析失败：${error.message}`);
    return null;
  }
  if (!isPlainObject(parsed)) {
    errors.push(`${relPath} 根节点必须为 JSON 对象`);
    return null;
  }
  return parsed;
}

function validateSemver(label, value, errors) {
  if (typeof value !== "string" || !SEMVER_RE.test(value)) {
    const shown = value === undefined ? "缺失" : JSON.stringify(value);
    errors.push(`${label} 版本号无效（期望 X.Y.Z）：${shown}`);
    return null;
  }
  return value;
}

/**
 * 校验五份发版清单的版本一致性（及可选的 --tag）。
 * @param {{ rootDir?: string, tag?: string }} [options]
 * @returns {{
 *   ok: boolean,
 *   version: string | null,
 *   versionCode: number | null,
 *   versions: Record<string, string | null>,
 *   errors: string[],
 * }}
 */
export function checkVersionParity(options = {}) {
  const rootDir = options.rootDir ?? process.cwd();
  const tag = options.tag ?? "";
  const errors = [];
  const versions = {
    "package.json": null,
    "pc/package.json": null,
    "pc/package-lock.json": null,
    'pc/package-lock.json#packages[""]': null,
    "browser-extension/manifest.json": null,
    "android/app/build.gradle.kts": null,
  };

  const rootPkg = readJsonFile(rootDir, "package.json", errors);
  if (rootPkg) {
    versions["package.json"] = validateSemver(
      "package.json#version",
      rootPkg.version,
      errors,
    );
  }

  const pcPkg = readJsonFile(rootDir, "pc/package.json", errors);
  if (pcPkg) {
    versions["pc/package.json"] = validateSemver(
      "pc/package.json#version",
      pcPkg.version,
      errors,
    );
  }

  const pcLock = readJsonFile(rootDir, "pc/package-lock.json", errors);
  if (pcLock) {
    versions["pc/package-lock.json"] = validateSemver(
      "pc/package-lock.json#version",
      pcLock.version,
      errors,
    );
    const rootLockPkg =
      isPlainObject(pcLock.packages) && isPlainObject(pcLock.packages[""])
        ? pcLock.packages[""]
        : null;
    versions['pc/package-lock.json#packages[""]'] = validateSemver(
      'pc/package-lock.json#packages[""].version',
      rootLockPkg?.version,
      errors,
    );
  }

  const extManifest = readJsonFile(
    rootDir,
    "browser-extension/manifest.json",
    errors,
  );
  if (extManifest) {
    versions["browser-extension/manifest.json"] = validateSemver(
      "browser-extension/manifest.json#version",
      extManifest.version,
      errors,
    );
  }

  let versionCode = null;
  const gradleRel = "android/app/build.gradle.kts";
  const gradlePath = path.join(rootDir, gradleRel);
  let gradleText = null;
  try {
    gradleText = fs.readFileSync(gradlePath, "utf8");
  } catch (error) {
    errors.push(`无法读取 ${gradleRel}：${error.message}`);
  }

  if (gradleText !== null) {
    const versionNameMatch = /^\s*versionName\s*=\s*"([^"]*)"/m.exec(
      gradleText,
    );
    versions[gradleRel] = validateSemver(
      `${gradleRel}#versionName`,
      versionNameMatch ? versionNameMatch[1] : undefined,
      errors,
    );

    const versionCodeMatch = /^\s*versionCode\s*=\s*([^\s/]+)/m.exec(
      gradleText,
    );
    const rawCode = versionCodeMatch ? versionCodeMatch[1] : undefined;
    if (typeof rawCode !== "string" || !POSITIVE_INT_RE.test(rawCode)) {
      const shown = rawCode === undefined ? "缺失" : JSON.stringify(rawCode);
      errors.push(`${gradleRel}#versionCode 必须为正整数：${shown}`);
    } else {
      const parsedCode = Number.parseInt(rawCode, 10);
      if (!Number.isSafeInteger(parsedCode) || parsedCode <= 0) {
        errors.push(`${gradleRel}#versionCode 必须为正整数：${rawCode}`);
      } else {
        versionCode = parsedCode;
      }
    }
  }

  const presentVersions = Object.entries(versions).filter(
    ([, value]) => value !== null,
  );
  const distinct = new Set(presentVersions.map(([, value]) => value));
  if (distinct.size > 1) {
    const summary = Object.entries(versions)
      .map(([file, value]) => `${file}=${value ?? "缺失/无效"}`)
      .join(", ");
    errors.push(`五份发版清单版本号不一致：${summary}`);
  }

  const canonicalVersion =
    distinct.size === 1 &&
    presentVersions.length === Object.keys(versions).length
      ? presentVersions[0][1]
      : null;

  if (tag) {
    if (canonicalVersion !== null && tag !== `v${canonicalVersion}`) {
      errors.push(`发布标签 ${tag} 与清单版本 v${canonicalVersion} 不一致`);
    } else if (canonicalVersion === null && !tag.startsWith("v")) {
      errors.push(`发布标签格式无效（期望 vX.Y.Z）：${tag}`);
    }
  }

  return {
    ok: errors.length === 0,
    version: errors.length === 0 ? canonicalVersion : null,
    versionCode,
    versions,
    errors,
  };
}

export function main(argv, options = {}) {
  let tag = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        console.error(USAGE);
        return 2;
      }
      tag = next;
      i += 1;
    } else if (arg.startsWith("--tag=")) {
      const value = arg.slice("--tag=".length);
      if (!value) {
        console.error(USAGE);
        return 2;
      }
      tag = value;
    } else {
      console.error(`未知参数：${arg}\n${USAGE}`);
      return 2;
    }
  }

  const result = checkVersionParity({
    rootDir: options.rootDir ?? process.cwd(),
    tag,
  });

  if (!result.ok) {
    for (const message of result.errors) {
      console.error(`::error::check-version-parity: ${message}`);
    }
    return 1;
  }

  const tagInfo = tag ? `, tag=${tag}` : "";
  console.log(
    `version parity ok: ${result.version} (versionCode=${result.versionCode}${tagInfo})`,
  );
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const code = main(process.argv.slice(2));
  if (code !== 0) process.exitCode = code;
}
