import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

/**
 * scripts/check-release-assets.mjs + release.yml 的回归测试（RV-03 / RV-26）。
 *
 * 前半部分用临时目录模拟 download-artifact 的 merge-multiple：generic 和 custom 产物同名，
 * 谁后写谁覆盖——证明把关脚本在干净 generic、整包被 custom 覆盖、latest.yml 与安装包分属两个
 * flavor 这三种情况下给出正确判定。后半部分直接解析 .github/workflows/release.yml，固定住
 * 工作流上的几个不变量（通用版必须完成签名、只下载通用签名产物、
 * 上传前一定先跑把关脚本）。
 */

const SCRIPT = join(import.meta.dir, "check-release-assets.mjs");
const WORKFLOW = join(
  import.meta.dir,
  "..",
  ".github",
  "workflows",
  "release.yml",
);
const MAC_BUILD_ACTION = join(
  import.meta.dir,
  "..",
  ".github",
  "actions",
  "build-pc-mac",
  "action.yml",
);

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "release-assets-"));
  cleanups.push(dir);
  return dir;
}

function sha512(file: string) {
  return createHash("sha512").update(readFileSync(file)).digest("base64");
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function run(dir: string, ...args: string[]) {
  const p = Bun.spawnSync({
    cmd: ["node", SCRIPT, dir, ...args],
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}

const EXE = "ChisaBot-1.0.0-x64-setup.exe";
const ZIP = "ChisaBot-1.0.0-x64-portable.zip";
const APK = "ChisaBot-Android-1.0.0.apk";

/** 写一份 pc job 上传的 <flavor> 产物（文件名与 flavor 无关，和线上一样）。 */
function makePcArtifact(flavor: "generic" | "custom", { signed = false } = {}) {
  const dir = join(tmp(), `artifact-${flavor}${signed ? "-signed" : ""}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, EXE), `${flavor} installer bytes`);
  writeFileSync(join(dir, `${EXE}.blockmap`), `${flavor} blockmap`);
  writeFileSync(join(dir, ZIP), `${flavor} portable`);
  writeFileSync(join(dir, "update-keys.json"), '{"keys": []}\n');
  writeFileSync(join(dir, "flavor.txt"), `${flavor}\n`);
  const yml = [
    "version: 1.0.0",
    "files:",
    `  - url: ${EXE}`,
    `    sha512: ${sha512(join(dir, EXE))}`,
    `    size: ${Buffer.byteLength(`${flavor} installer bytes`)}`,
    `path: ${EXE}`,
    `sha512: ${sha512(join(dir, EXE))}`,
    "releaseDate: '2026-01-01T00:00:00.000Z'",
    "chisabotShell: deadbeef",
    signed
      ? "chisabotSig: 'abcd1234:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='"
      : "",
    "",
  ]
    .filter((l) => l !== "")
    .join("\n");
  writeFileSync(join(dir, "latest.yml"), yml);
  return dir;
}

function makeAndroidArtifact({
  split = false,
  minSdk = 26,
  httpsUrls = false,
}: {
  split?: boolean;
  minSdk?: number;
  httpsUrls?: boolean;
} = {}) {
  const dir = join(tmp(), "artifact-android");
  mkdirSync(dir, { recursive: true });
  const toUrl = (name: string) =>
    httpsUrls
      ? `https://github.com/org/repo/releases/download/v1.0.0/${name}`
      : name;
  if (!split) {
    writeFileSync(join(dir, APK), "apk bytes");
    writeFileSync(
      join(dir, "chisabot-android.json"),
      JSON.stringify({
        version: "1.0.0",
        versionCode: 389,
        minSdk,
        url: toUrl(APK),
        sha256: sha256(join(dir, APK)),
      }),
    );
    return dir;
  }

  const abis: Record<string, { url: string; sha256: string }> = {};
  for (const abi of ["arm64-v8a", "armeabi-v7a", "x86_64"]) {
    const fileName = `ChisaBot-Android-1.0.0-${abi}.apk`;
    writeFileSync(join(dir, fileName), `apk bytes ${abi}`);
    abis[abi] = {
      url: toUrl(fileName),
      sha256: sha256(join(dir, fileName)),
    };
  }
  const primary = abis["arm64-v8a"];
  writeFileSync(
    join(dir, "chisabot-android.json"),
    JSON.stringify({
      version: "1.0.0",
      versionCode: 389,
      minSdk,
      url: primary.url,
      sha256: primary.sha256,
      abis,
    }),
  );
  return dir;
}

/** 模拟 merge-multiple: 把若干产物目录的文件平铺进同一个资产目录，同名后者覆盖。 */
function merge(...artifactDirs: string[]) {
  const assets = join(tmp(), "release-assets");
  mkdirSync(assets, { recursive: true });
  for (const dir of artifactDirs)
    for (const name of readdirSync(dir))
      copyFileSync(join(dir, name), join(assets, name));
  return assets;
}

describe("check-release-assets.mjs", () => {
  test("generic 产物合并（未签名路径）：通过，flavor.txt / update-keys.json 被剔出上传清单", () => {
    const assets = merge(makePcArtifact("generic"), makeAndroidArtifact());
    const r = run(assets, "--expect-unsigned", "--version", "1.0.0");
    expect(r.code).toBe(0);
    expect(existsSync(join(assets, "flavor.txt"))).toBe(false);
    expect(existsSync(join(assets, "update-keys.json"))).toBe(false);
    expect(existsSync(join(assets, EXE))).toBe(true);
  });

  test("generic 产物合并（签名路径）：通过", () => {
    const assets = merge(
      makePcArtifact("generic", { signed: true }),
      makeAndroidArtifact(),
    );
    expect(run(assets, "--expect-signed", "--version", "1.0.0").code).toBe(0);
  });

  test("merge-multiple 把 custom 产物也合进来（RV-03 事故形态）：flavor 标记拦下", () => {
    const assets = merge(
      makePcArtifact("generic"),
      makePcArtifact("custom"),
      makeAndroidArtifact(),
    );
    const r = run(assets, "--expect-unsigned", "--version", "1.0.0");
    expect(r.code).toBe(1);
    expect(r.out).toContain("generic");
  });

  test("latest.yml 是 generic 的、安装包是 custom 的（同名覆盖后的 split-brain）：sha512 拦下", () => {
    const generic = makePcArtifact("generic");
    const custom = makePcArtifact("custom");
    const assets = join(tmp(), "release-assets");
    mkdirSync(assets, { recursive: true });
    for (const name of readdirSync(generic))
      copyFileSync(join(generic, name), join(assets, name));
    // 只有安装包被 custom 的同名文件覆盖，latest.yml 还是 generic 的。
    copyFileSync(join(custom, EXE), join(assets, EXE));
    const r = run(assets, "--expect-unsigned", "--version", "1.0.0");
    expect(r.code).toBe(1);
    expect(r.out).toContain("sha512");
  });

  test("flavor 标记缺失 / 被写成 custom：都拒绝", () => {
    const missing = merge(makeAndroidArtifact());
    expect(run(missing, "--expect-unsigned").code).toBe(1);
    const custom = merge(makePcArtifact("custom"), makeAndroidArtifact());
    expect(run(custom, "--expect-unsigned").code).toBe(1);
  });

  test("白名单外的文件 / 子目录：拒绝", () => {
    const a1 = merge(makePcArtifact("generic"), makeAndroidArtifact());
    writeFileSync(join(a1, "evil.dll"), "x");
    expect(run(a1, "--expect-unsigned").code).toBe(1);
    const a2 = merge(makePcArtifact("generic"), makeAndroidArtifact());
    mkdirSync(join(a2, "nested"));
    expect(run(a2, "--expect-unsigned").code).toBe(1);
  });

  test("签名在场性必须和发布开关一致", () => {
    const unsigned = merge(makePcArtifact("generic"), makeAndroidArtifact());
    expect(run(unsigned, "--expect-signed").code).toBe(1);
    const signed = merge(
      makePcArtifact("generic", { signed: true }),
      makeAndroidArtifact(),
    );
    expect(run(signed, "--expect-unsigned").code).toBe(1);
  });

  test("version 对不上 config 输出的版本：拒绝", () => {
    const assets = merge(makePcArtifact("generic"), makeAndroidArtifact());
    expect(run(assets, "--expect-unsigned", "--version", "9.9.9").code).toBe(1);
  });

  test("Android 多 ABI 分包与 chisabot-android.json 校验：通过且拦截缺包/篡改/孤儿/未签名包", () => {
    const okAssets = merge(
      makePcArtifact("generic", { signed: true }),
      makeAndroidArtifact({ split: true, minSdk: 26, httpsUrls: true }),
    );
    expect(run(okAssets, "--expect-signed", "--version", "1.0.0").code).toBe(0);

    // 缺少任一 ABI 分包 APK：拒绝
    const missingAbi = merge(
      makePcArtifact("generic", { signed: true }),
      makeAndroidArtifact({ split: true, httpsUrls: true }),
    );
    rmSync(join(missingAbi, "ChisaBot-Android-1.0.0-x86_64.apk"));
    const missingRes = run(missingAbi, "--expect-signed", "--version", "1.0.0");
    expect(missingRes.code).toBe(1);
    expect(missingRes.out).toContain("abis.x86_64");

    // 某 ABI 分包字节被篡改：sha256 拒绝
    const tamperedAbi = merge(
      makePcArtifact("generic", { signed: true }),
      makeAndroidArtifact({ split: true }),
    );
    writeFileSync(
      join(tamperedAbi, "ChisaBot-Android-1.0.0-armeabi-v7a.apk"),
      "tampered",
    );
    const tamperedRes = run(
      tamperedAbi,
      "--expect-signed",
      "--version",
      "1.0.0",
    );
    expect(tamperedRes.code).toBe(1);
    expect(tamperedRes.out).toContain("sha256");

    // 出现未登记的孤儿 APK 或 *-unsigned.apk：拒绝
    const orphanApk = merge(
      makePcArtifact("generic", { signed: true }),
      makeAndroidArtifact({ split: true }),
    );
    writeFileSync(join(orphanApk, "ChisaBot-Android-1.0.0-extra.apk"), "x");
    const orphanRes = run(orphanApk, "--expect-signed", "--version", "1.0.0");
    expect(orphanRes.code).toBe(1);
    expect(orphanRes.out).toContain("孤儿 APK");

    // 存在 APK 但缺 chisabot-android.json：拒绝
    const missingJson = merge(
      makePcArtifact("generic", { signed: true }),
      makeAndroidArtifact({ split: true }),
    );
    rmSync(join(missingJson, "chisabot-android.json"));
    expect(run(missingJson, "--expect-signed", "--version", "1.0.0").code).toBe(
      1,
    );
  });
});

// ---------- release.yml 的不变量（改动工作流前这些断言会失败） ----------

type WorkflowStep = Record<string, unknown>;

type Job = {
  needs?: string | string[];
  if?: string;
  "runs-on"?: string;
  environment?: string;
  outputs?: Record<string, string>;
  steps?: WorkflowStep[];
};

type WorkflowDoc = {
  on?: {
    workflow_dispatch?: {
      inputs?: Record<string, Record<string, unknown>>;
    };
  };
  jobs: Record<string, Job>;
};

type CompositeActionDoc = {
  name?: string;
  inputs?: Record<string, Record<string, unknown>>;
  runs?: {
    using?: string;
    steps?: WorkflowStep[];
  };
};

const workflow = parse(readFileSync(WORKFLOW, "utf8")) as WorkflowDoc;
const jobs = workflow.jobs;
const macBuildAction = parse(
  readFileSync(MAC_BUILD_ACTION, "utf8"),
) as CompositeActionDoc;

function needsOf(job: Job) {
  return Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
}

function ghaExpr(body: string) {
  return `$${`{{ ${body} }}`}`;
}

function shVar(body: string) {
  return `$${`{${body}}`}`;
}

function extractMinSdkSedSpec(stepRun: string) {
  const match = stepRun.match(
    /min_sdk=\$\(sed -nE "(s\/([^/]+)\/\\([1-9])\/p)" \/tmp\/badging \| head -n 1\)/,
  );
  if (!match) {
    throw new Error(`未在步骤脚本中找到 sed -nE minSdk 提取命令:\n${stepRun}`);
  }
  const [, sedExpr, pattern, groupStr] = match;
  return {
    sedExpr,
    pattern,
    groupIndex: Number(groupStr),
  };
}

function runMinSdkExtractor(
  badging: string,
  pattern: string,
  groupIndex: number,
) {
  const regex = new RegExp(pattern);
  for (const line of badging.split(/\r?\n/)) {
    if (regex.test(line)) {
      return line.replace(regex, `$${groupIndex}`);
    }
  }
  return "";
}

describe("release.yml invariants", () => {
  test("generic release requires signing success and never downloads unsigned artifacts", () => {
    expect(needsOf(jobs.release)).toContain("pc-sign");
    expect(needsOf(jobs.release)).toContain("pc-mac");
    expect(needsOf(jobs.release)).toContain("pc-mac-fallback");
    const releaseIf = String(jobs.release.if);
    expect(releaseIf).toContain("!cancelled()");
    expect(releaseIf).toContain("needs.config.outputs.tag != ''");
    expect(releaseIf).toContain("needs.config.result == 'success'");
    expect(releaseIf).toContain("needs.pc.result == 'success'");
    expect(releaseIf).toContain("needs.android.result == 'success'");
    expect(releaseIf).toContain("needs.pc-sign.result == 'success'");
    expect(releaseIf).toContain(
      "(needs.pc-mac.result == 'success' || needs.pc-mac-fallback.result == 'success')",
    );
    expect(releaseIf).not.toContain("skipped");
    const downloads = (jobs.release.steps ?? []).filter((s) =>
      String(s.uses ?? "").includes("download-artifact"),
    );
    expect(downloads).toHaveLength(1);
    expect((downloads[0]?.with as Record<string, unknown>)?.pattern).toBe(
      "*-generic",
    );
  });
  test("上传前一定先跑 check-release-assets.mjs", () => {
    const steps = jobs.release.steps ?? [];
    const checkAt = steps.findIndex((s) =>
      String(s.run ?? "").includes("check-release-assets.mjs"),
    );
    const uploadAt = steps.findIndex((s) =>
      String(s.run ?? "").includes("gh release upload"),
    );
    expect(checkAt).toBeGreaterThanOrEqual(0);
    expect(uploadAt).toBeGreaterThanOrEqual(0);
    expect(checkAt).toBeLessThan(uploadAt);
  });

  test("generic signing cannot be disabled by a repository variable", () => {
    expect(JSON.stringify(jobs)).not.toContain("CHISABOT_PC_UPDATE_UNSIGNED");
    expect(jobs["pc-sign"].environment).toBe("pc-release");
    const signIf = String(jobs["pc-sign"].if);
    expect(signIf).toContain("!cancelled()");
    expect(signIf).toContain("needs.config.outputs.tag != ''");
    expect(signIf).toContain("needs.config.result == 'success'");
    expect(signIf).toContain("needs.pc.result == 'success'");
    expect(signIf).toContain(
      "(needs.pc-mac.result == 'success' || needs.pc-mac-fallback.result == 'success')",
    );
    expect(signIf).not.toContain("skipped");
    const verifications = (jobs["pc-sign"].steps ?? []).filter((step) =>
      String(step.run ?? "").includes("--verify"),
    );
    expect(verifications).toHaveLength(2);
    for (const verification of verifications) {
      expect(String(verification.run)).toContain("--tamper-check");
    }
    const check = (jobs.release.steps ?? []).find((step) =>
      String(step.run ?? "").includes("check-release-assets.mjs"),
    );
    expect(String(check?.run)).toContain("--expect-signed");
    expect(String(check?.run)).not.toContain("--expect-unsigned");
  });

  test("generic public keys are retained while custom builds keep their existing key source", () => {
    const step = (jobs.pc.steps ?? []).find(
      (step) => step.name === "Update keys",
    );
    const run = String(step?.run ?? "");
    expect(run).toContain('if [ "$FLAVOR" = custom ]');
    expect(run).toContain("--keys-from-env");
    expect(run).toContain("--require-keys");
    expect(run).not.toContain('CHISABOT_UPDATE_PUBKEYS=""');
  });
  test("flavor 标记随产物走，update-keys.json 不进签名产物", () => {
    const pcJob = JSON.stringify(jobs.pc);
    expect(pcJob).toContain("flavor.txt");
    const signUploads = (jobs["pc-sign"].steps ?? []).filter(
      (s) =>
        typeof s.uses === "string" &&
        (s.uses as string).includes("upload-artifact"),
    );
    expect(signUploads).toHaveLength(2);
    for (const signUpload of signUploads) {
      const signPath = String(
        (signUpload.with as Record<string, unknown>)?.path ?? "",
      );
      expect(signPath).toContain("flavor.txt");
      expect(signPath).not.toContain("update-keys.json");
    }
  });

  test("macOS 构建隔离主/备双池且不再单点绑定 macos-latest", () => {
    expect(JSON.stringify(jobs)).not.toContain("macos-latest");

    const macRunnerInput = workflow.on?.workflow_dispatch?.inputs?.mac_runner;
    expect(macRunnerInput?.type).toBe("choice");
    expect(macRunnerInput?.default).toBe("macos-15-intel");
    expect(macRunnerInput?.options).toEqual([
      "macos-15-intel",
      "macos-15",
      "macos-26-intel",
      "macos-26",
    ]);

    expect(jobs.config.outputs?.mac_primary_runner).toBe(
      ghaExpr("steps.c.outputs.mac_primary_runner"),
    );
    expect(jobs.config.outputs?.mac_fallback_runner).toBe(
      ghaExpr("steps.c.outputs.mac_fallback_runner"),
    );
    const configRun = String(
      (jobs.config.steps ?? []).find((s) => s.id === "c")?.run ?? "",
    );
    expect(configRun).toContain(
      `mac_primary="${shVar("INPUT_MAC_RUNNER:-macos-15-intel")}"`,
    );
    expect(configRun).toContain('macos-15-intel) mac_fallback="macos-15"');
    expect(configRun).toContain(
      'macos-15)       mac_fallback="macos-15-intel"',
    );
    expect(configRun).toContain('macos-26-intel) mac_fallback="macos-26"');
    expect(configRun).toContain(
      'macos-26)       mac_fallback="macos-26-intel"',
    );

    const primaryJob = jobs["pc-mac"];
    const fallbackJob = jobs["pc-mac-fallback"];
    expect(primaryJob["runs-on"]).toBe(
      ghaExpr("needs.config.outputs.mac_primary_runner"),
    );
    expect(fallbackJob["runs-on"]).toBe(
      ghaExpr("needs.config.outputs.mac_fallback_runner"),
    );
    expect(needsOf(fallbackJob)).toEqual([
      "config",
      "pc-test",
      "web-bundle",
      "local-server-bundle",
      "pc-mac",
    ]);
    expect(String(fallbackJob.if)).toBe(
      ghaExpr(
        "!cancelled() && needs.config.result == 'success' && needs.pc-test.result == 'success' && needs.web-bundle.result == 'success' && needs.local-server-bundle.result == 'success' && needs.pc-mac.result != 'success'",
      ),
    );

    const primaryAction = (primaryJob.steps ?? []).find((s) =>
      String(s.uses ?? "").includes("build-pc-mac"),
    );
    const fallbackAction = (fallbackJob.steps ?? []).find((s) =>
      String(s.uses ?? "").includes("build-pc-mac"),
    );
    expect(primaryAction?.uses).toBe("$/.github/actions/build-pc-mac");
    expect(fallbackAction?.uses).toBe("$/.github/actions/build-pc-mac");
    const flavorExpr = ghaExpr("matrix.flavor");
    expect(
      (primaryAction?.with as Record<string, unknown>)?.artifact_name,
    ).toBe(`pc-mac-primary-${flavorExpr}-unsigned`);
    expect(
      (fallbackAction?.with as Record<string, unknown>)?.artifact_name,
    ).toBe(`pc-mac-fallback-${flavorExpr}-unsigned`);

    expect(needsOf(jobs["pc-sign"])).toEqual([
      "config",
      "pc",
      "pc-mac",
      "pc-mac-fallback",
    ]);
    const macDownloads = (jobs["pc-sign"].steps ?? []).filter((s) => {
      const uses = String(s.uses ?? "");
      const name = String((s.with as Record<string, unknown>)?.name ?? "");
      return uses.includes("download-artifact") && name.startsWith("pc-mac-");
    });
    expect(macDownloads).toHaveLength(2);
    expect(macDownloads[0]?.if).toBe("needs.pc-mac.result == 'success'");
    expect((macDownloads[0]?.with as Record<string, unknown>)?.name).toBe(
      `pc-mac-primary-${flavorExpr}-unsigned`,
    );
    expect(macDownloads[1]?.if).toBe(
      "needs.pc-mac.result != 'success' && needs.pc-mac-fallback.result == 'success'",
    );
    expect((macDownloads[1]?.with as Record<string, unknown>)?.name).toBe(
      `pc-mac-fallback-${flavorExpr}-unsigned`,
    );
  });

  test("build-pc-mac 复合 Action 与 release.yml 满足 zizmor 安全不变量", () => {
    expect(macBuildAction.runs?.using).toBe("composite");
    const actionSteps = macBuildAction.runs?.steps ?? [];
    expect(actionSteps.length).toBeGreaterThan(0);

    for (const spec of Object.values(macBuildAction.inputs ?? {})) {
      expect(spec.type).toBeUndefined();
    }

    const setupNode = actionSteps.find((s) =>
      String(s.uses ?? "").startsWith("actions/setup-node@"),
    );
    expect(
      (setupNode?.with as Record<string, unknown>)?.["package-manager-cache"],
    ).toBe(false);

    const uploadStep = actionSteps.find((s) =>
      String(s.uses ?? "").startsWith("actions/upload-artifact@"),
    );
    expect((uploadStep?.with as Record<string, unknown>)?.name).toBe(
      ghaExpr("inputs.artifact_name"),
    );

    const actionText = JSON.stringify(actionSteps);
    expect(actionText).toContain(
      "dist/mac-arm64/ChisaBot.app/Contents/Resources/app.asar",
    );
    expect(actionText).toContain(
      "dist/mac/ChisaBot.app/Contents/Resources/app.asar",
    );
    expect(actionText).toContain(
      "shell-fingerprint.js --stamp dist/latest-mac.yml",
    );
    expect(actionText).toContain("flavor.txt");

    for (const step of actionSteps) {
      if (typeof step.run === "string") {
        expect(step.shell).toBe("bash");
        expect(step["working-directory"]).toBe("pc");
        expect(step.run).not.toContain("${{");
      }
    }

    const allSteps: WorkflowStep[] = [
      ...actionSteps,
      ...Object.values(jobs).flatMap((job) => job.steps ?? []),
    ];
    for (const step of allSteps) {
      if (typeof step.uses === "string") {
        if (step.uses.startsWith("$/")) {
          expect(step.uses).toMatch(/^\$\/\.github\/actions\/[a-z0-9-]+$/);
        } else {
          expect(step.uses).not.toMatch(/^\.\//);
          expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
        }
        if (step.uses.startsWith("actions/checkout@")) {
          expect(
            (step.with as Record<string, unknown>)?.["persist-credentials"],
          ).toBe(false);
        }
      }
      if (typeof step.run === "string") {
        expect(step.run).not.toContain("${{");
      }
      if (typeof step.if === "string") {
        expect(step.if).not.toContain("\n");
      }
    }

    for (const job of Object.values(jobs)) {
      if (typeof job.if === "string") {
        expect(job.if).not.toContain("\n");
      }
    }
  });

  test("android 与外部签名 APK 均兼容 aapt2 37.0 minSdkVersion 与旧版 sdkVersion 解析", () => {
    const androidStep = (jobs.android?.steps ?? []).find(
      (step) => step.name === "APK + feed json",
    );
    const externalApkStep = (jobs.release?.steps ?? []).find(
      (step) => step.name === "Externally signed APK",
    );
    expect(typeof androidStep?.run).toBe("string");
    expect(typeof externalApkStep?.run).toBe("string");

    const androidSpec = extractMinSdkSedSpec(String(androidStep?.run ?? ""));
    const externalSpec = extractMinSdkSedSpec(
      String(externalApkStep?.run ?? ""),
    );
    expect(androidSpec.sedExpr).toBe(externalSpec.sedExpr);
    expect(androidSpec.sedExpr).toContain("minSdkVersion");
    expect(androidSpec.sedExpr).toContain("sdkVersion");

    const aapt2v37Badging = [
      "package: name='cn.ayase.chisabot' versionCode='389' versionName='0.1.209' platformBuildVersionName='14' platformBuildVersionCode='34' compileSdkVersion='34' compileSdkVersionCodename='14'",
      "minSdkVersion:'24'",
      "targetSdkVersion:'34'",
      "uses-permission: name='android.permission.WRITE_EXTERNAL_STORAGE' maxSdkVersion='28'",
    ].join("\n");
    expect(
      runMinSdkExtractor(
        aapt2v37Badging,
        androidSpec.pattern,
        androidSpec.groupIndex,
      ),
    ).toBe("24");

    const legacyBadging = [
      "package: name='cn.ayase.chisabot' versionCode='388' versionName='0.1.208'",
      "sdkVersion:'24'",
      "targetSdkVersion:'34'",
    ].join("\n");
    expect(
      runMinSdkExtractor(
        legacyBadging,
        androidSpec.pattern,
        androidSpec.groupIndex,
      ),
    ).toBe("24");

    const minSdk26Badging = [
      "package: name='cn.ayase.chisabot' versionCode='390' versionName='0.1.210'",
      "minSdkVersion:'26'",
      "targetSdkVersion:'34'",
    ].join("\n");
    expect(
      runMinSdkExtractor(
        minSdk26Badging,
        androidSpec.pattern,
        androidSpec.groupIndex,
      ),
    ).toBe("26");

    const missingMinSdkBadging = [
      "package: name='cn.ayase.chisabot' compileSdkVersion='34'",
      "targetSdkVersion:'34'",
    ].join("\n");
    expect(
      runMinSdkExtractor(
        missingMinSdkBadging,
        androidSpec.pattern,
        androidSpec.groupIndex,
      ),
    ).toBe("");
  });

  test("release.yml 支持三架构 ABI 分包验证与多 ABI 清单生成，且外部签名兜底清除陈旧 abis", () => {
    const androidStepRun = String(
      (jobs.android?.steps ?? []).find(
        (step) => step.name === "APK + feed json",
      )?.run ?? "",
    );
    expect(androidStepRun).toContain(
      'TARGET_ABIS="arm64-v8a armeabi-v7a x86_64"',
    );
    expect(androidStepRun).toContain("native-code:");
    expect(androidStepRun).toContain('"abis": abis');
    expect(androidStepRun).toContain('primary = abis["arm64-v8a"]');

    const externalApkRun = String(
      (jobs.release?.steps ?? []).find(
        (step) => step.name === "Externally signed APK",
      )?.run ?? "",
    );
    expect(externalApkRun).toContain('d.pop("abis", None)');

    const signedRequiredRun = String(
      (jobs.release?.steps ?? []).find(
        (step) => step.name === "Signed APK required",
      )?.run ?? "",
    );
    expect(signedRequiredRun).toContain("ls release-assets/*-unsigned.apk");
    expect(signedRequiredRun).not.toContain("grep -vq unsigned");
  });

  test("local-server-bundle 独立暂存内置服务端，并在 Windows 与 macOS 打包后校验 resources/local-server", () => {
    const bundleJob = jobs["local-server-bundle"];
    expect(bundleJob).toBeDefined();
    expect(bundleJob["runs-on"]).toBe("ubuntu-latest");
    expect(needsOf(bundleJob)).toEqual(["config"]);

    const bundleSteps = bundleJob.steps ?? [];
    const setupBun = bundleSteps.find((s) =>
      String(s.uses ?? "").startsWith("oven-sh/setup-bun@"),
    );
    expect((setupBun?.with as Record<string, unknown>)?.["bun-version"]).toBe(
      "1.3.14",
    );
    expect((setupBun?.with as Record<string, unknown>)?.["no-cache"]).toBe(
      true,
    );

    const setupNode = bundleSteps.find((s) =>
      String(s.uses ?? "").startsWith("actions/setup-node@"),
    );
    expect(
      (setupNode?.with as Record<string, unknown>)?.["package-manager-cache"],
    ).toBe(false);

    const buildStep = bundleSteps.find(
      (s) =>
        typeof s.run === "string" &&
        s.run.includes("pc/scripts/stage-local-server.js"),
    );
    const buildRun = String(buildStep?.run ?? "");
    expect(buildRun).toContain(
      "bun install --frozen-lockfile --omit=peer --linker hoisted",
    );
    expect(buildRun).toContain(
      'node pc/scripts/stage-local-server.js --version "$VERSION"',
    );
    expect(buildRun).toContain(
      "node pc/scripts/stage-local-server.js --verify-dir pc/build-stage/local-server",
    );

    const uploadStep = bundleSteps.find((s) =>
      String(s.uses ?? "").startsWith("actions/upload-artifact@"),
    );
    expect((uploadStep?.with as Record<string, unknown>)?.name).toBe(
      "local-server-bundle-dist",
    );
    expect((uploadStep?.with as Record<string, unknown>)?.path).toBe(
      "pc/build-stage/local-server",
    );
    expect(
      (uploadStep?.with as Record<string, unknown>)?.["if-no-files-found"],
    ).toBe("error");

    expect(needsOf(jobs.pc)).toContain("local-server-bundle");
    expect(needsOf(jobs["pc-mac"])).toContain("local-server-bundle");

    const winSteps = jobs.pc.steps ?? [];
    const winDownload = winSteps.find(
      (s) =>
        String(s.uses ?? "").startsWith("actions/download-artifact@") &&
        (s.with as Record<string, unknown>)?.name ===
          "local-server-bundle-dist",
    );
    expect((winDownload?.with as Record<string, unknown>)?.path).toBe(
      "pc/build-stage/local-server",
    );
    const winBuildIdx = winSteps.findIndex(
      (s) => s.name === "electron-builder",
    );
    const winVerifyIdx = winSteps.findIndex((s) =>
      String(s.run ?? "").includes(
        "stage-local-server.js --verify-dir dist/win-unpacked/resources/local-server",
      ),
    );
    expect(winBuildIdx).toBeGreaterThanOrEqual(0);
    expect(winVerifyIdx).toBeGreaterThan(winBuildIdx);

    const macSteps = macBuildAction.runs?.steps ?? [];
    const macDownload = macSteps.find(
      (s) =>
        String(s.uses ?? "").startsWith("actions/download-artifact@") &&
        (s.with as Record<string, unknown>)?.name ===
          "local-server-bundle-dist",
    );
    expect((macDownload?.with as Record<string, unknown>)?.path).toBe(
      "pc/build-stage/local-server",
    );
    const macBuildIdx = macSteps.findIndex(
      (s) => s.name === "electron-builder",
    );
    const macVerifyStep = macSteps.find(
      (s) =>
        typeof s.run === "string" &&
        s.run.includes("stage-local-server.js --verify-dir"),
    );
    const macVerifyIdx = macSteps.indexOf(macVerifyStep as WorkflowStep);
    const macUploadIdx = macSteps.findIndex((s) =>
      String(s.uses ?? "").startsWith("actions/upload-artifact@"),
    );
    expect(macBuildIdx).toBeGreaterThanOrEqual(0);
    expect(macVerifyIdx).toBeGreaterThan(macBuildIdx);
    expect(macVerifyIdx).toBeLessThan(macUploadIdx);
    expect(String(macVerifyStep?.run ?? "")).toContain(
      "dist/mac-arm64/ChisaBot.app/Contents/Resources/local-server",
    );
    expect(String(macVerifyStep?.run ?? "")).toContain(
      "dist/mac/ChisaBot.app/Contents/Resources/local-server",
    );
  });
});
