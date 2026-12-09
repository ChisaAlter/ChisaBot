#!/usr/bin/env node
"use strict";
/**
 * 跨平台（Windows / macOS）PC 客户端发版打包准备与清单收尾脚本（单信源）。
 * 消除 .github/workflows/release.yml 与 .github/actions/build-pc-mac/action.yml 重复胶水：
 *
 *   1. --configure：写入 src/build-config.json、同步 package.json publish.url、
 *      按 flavor/tag 准备 src/update-keys.json、并现场生成 src/shell-fingerprint.json。
 *   2. --finalize-manifest：为 latest.yml / latest-mac.yml 盖章（--stamp）、
 *      跨平台校验安装包 sha512、写出 flavor.txt 并拷贝 update-keys.json 供 pc-sign 验签。
 */
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PC_ROOT = path.resolve(__dirname, "..");

function argValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : "";
}

function runNodeScript(scriptName, args, { allowFail = false } = {}) {
  const scriptPath = path.join(__dirname, scriptName);
  try {
    execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: PC_ROOT,
      stdio: "inherit",
    });
    return true;
  } catch (error) {
    if (allowFail) return false;
    throw error;
  }
}

function configureReleaseBuild({
  flavor = "generic",
  repo = "",
  tag = "",
  serverUrl = "",
  pcFeed = "",
  dryRun = false,
} = {}) {
  const isCustom = flavor === "custom";
  const server = isCustom ? String(serverUrl || "") : "";
  const feed = isCustom ? String(pcFeed || "") : "";
  const publishUrl = feed
    ? `${feed.replace(/\/+$/, "")}/`
    : `https://github.com/${repo}/releases/latest/download/`;

  const buildConfigObj = {
    serverUrl: server,
    updateFeed: feed,
    githubRepo: repo,
  };

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: "configure",
          dryRun: true,
          flavor,
          buildConfig: buildConfigObj,
          publishUrl,
        },
        null,
        2,
      ),
    );
    return;
  }

  const buildConfigPath = path.join(PC_ROOT, "src", "build-config.json");
  fs.writeFileSync(
    buildConfigPath,
    `${JSON.stringify(buildConfigObj, null, 2)}\n`,
    "utf8",
  );

  const pkgPath = path.join(PC_ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.build = pkg.build || {};
  pkg.build.publish = [
    { provider: "generic", url: publishUrl, channel: "latest" },
  ];
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  console.log(fs.readFileSync(buildConfigPath, "utf8").trim());
  console.log(`publish.url=${publishUrl}`);

  if (isCustom) {
    runNodeScript("sign-update.js", ["--keys-from-env"]);
  } else if (tag) {
    runNodeScript("sign-update.js", ["--require-keys"]);
  } else {
    const ok = runNodeScript("sign-update.js", ["--require-keys"], {
      allowFail: true,
    });
    if (!ok) {
      console.log(
        "::warning::src/update-keys.json 没有公钥：这个构建不验签（只构建不发布）",
      );
    }
  }
  const updateKeysPath = path.join(PC_ROOT, "src", "update-keys.json");
  if (fs.existsSync(updateKeysPath)) {
    console.log(fs.readFileSync(updateKeysPath, "utf8").trim());
  }

  runNodeScript("shell-fingerprint.js", ["--write"]);
}

function parseTopField(yamlText, field) {
  const re = new RegExp(`^${field}:\\s*(.+)$`, "m");
  const match = re.exec(yamlText);
  if (!match) return "";
  return match[1].trim().replace(/^['"]|['"]$/g, "");
}

function finalizeManifest({
  manifestPath,
  flavor = "generic",
  distDir = path.join(PC_ROOT, "dist"),
} = {}) {
  if (!manifestPath)
    throw new Error("--finalize-manifest 需要 --manifest 路径");
  const resolvedManifest = path.resolve(PC_ROOT, manifestPath);
  const resolvedDist = path.resolve(PC_ROOT, distDir);

  runNodeScript("shell-fingerprint.js", ["--stamp", resolvedManifest]);

  const yamlText = fs.readFileSync(resolvedManifest, "utf8");
  console.log(yamlText.trim());

  const pkgFile = parseTopField(yamlText, "path");
  const wantSha = parseTopField(yamlText, "sha512");
  if (!pkgFile || !wantSha) {
    throw new Error(`${resolvedManifest} 缺少 path 或 sha512 字段`);
  }
  const artifactPath = path.join(resolvedDist, pkgFile);
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`找不到清单声明的安装包文件：${artifactPath}`);
  }
  const gotSha = crypto
    .createHash("sha512")
    .update(fs.readFileSync(artifactPath))
    .digest("base64");
  if (wantSha !== gotSha) {
    throw new Error(
      `${path.basename(resolvedManifest)} sha512 与 ${pkgFile} 不符`,
    );
  }

  fs.writeFileSync(
    path.join(resolvedDist, "flavor.txt"),
    `${flavor}\n`,
    "utf8",
  );
  fs.copyFileSync(
    path.join(PC_ROOT, "src", "update-keys.json"),
    path.join(resolvedDist, "update-keys.json"),
  );
  console.log(
    `manifest verified: ${path.basename(resolvedManifest)} -> ${pkgFile} (flavor=${flavor})`,
  );
}

function main(argv) {
  if (argv.includes("--configure")) {
    configureReleaseBuild({
      flavor: argValue(argv, "--flavor") || process.env.FLAVOR || "generic",
      repo: argValue(argv, "--repo") || process.env.REPO || "",
      tag: argValue(argv, "--tag") || process.env.TAG || "",
      serverUrl: argValue(argv, "--server-url") || process.env.SERVER_URL || "",
      pcFeed: argValue(argv, "--pc-feed") || process.env.PC_FEED || "",
      dryRun: argv.includes("--dry-run"),
    });
    return 0;
  }
  if (argv.includes("--finalize-manifest")) {
    finalizeManifest({
      manifestPath: argValue(argv, "--manifest"),
      flavor: argValue(argv, "--flavor") || process.env.FLAVOR || "generic",
      distDir: argValue(argv, "--dist-dir") || "dist",
    });
    return 0;
  }
  throw new Error("请指定 --configure 或 --finalize-manifest");
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`prepare-release-build 失败：${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  configureReleaseBuild,
  finalizeManifest,
  parseTopField,
};
