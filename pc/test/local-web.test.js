"use strict";

const { after, describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const stageWebBundleMod = require("../scripts/stage-web-bundle");
const {
  META_NAME,
  MANIFEST_NAME,
  createLocalWebController,
  shouldReloadForModeChange,
} = require("../src/local-web");

const ORIGIN = "https://ayase.cn:8443";
const COMMIT_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COMMIT_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const COMMIT_C = "cccccccccccccccccccccccccccccccccccccccc";

const tempRoots = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function createBundleDir({ version = "0.1.218", commit } = {}) {
  const root = makeTempDir("chisabot-localweb-");
  const bundleDir = path.join(root, "web-bundle");
  writeFile(path.join(bundleDir, "index.html"), "<!doctype html><html></html>");
  writeFile(path.join(bundleDir, "assets", "app.js"), "console.log('local');");
  const meta = {
    version,
    buildId: `pc-${version}`,
    ...(commit !== undefined ? { commit } : {}),
  };
  writeFile(path.join(bundleDir, META_NAME), JSON.stringify(meta, null, 2));
  writeFile(
    path.join(bundleDir, MANIFEST_NAME),
    JSON.stringify(["/index.html", "/assets/app.js"]),
  );
  return bundleDir;
}

describe("stage-web-bundle commit metadata", () => {
  test("resolveCommit prioritizes explicit arg > CHISABOT_COMMIT > GITHUB_SHA > git rev-parse HEAD", () => {
    const fakeGit = () => `${COMMIT_C}\n`;
    assert.equal(
      stageWebBundleMod.resolveCommit({
        commit: COMMIT_A.toUpperCase(),
        env: { CHISABOT_COMMIT: COMMIT_B, GITHUB_SHA: COMMIT_C },
        execFileSyncImpl: fakeGit,
      }),
      COMMIT_A,
    );
    assert.equal(
      stageWebBundleMod.resolveCommit({
        env: { CHISABOT_COMMIT: COMMIT_A, GITHUB_SHA: COMMIT_B },
        execFileSyncImpl: fakeGit,
      }),
      COMMIT_A,
    );
    assert.equal(
      stageWebBundleMod.resolveCommit({
        env: { CHISABOT_COMMIT: "not-a-sha", GITHUB_SHA: COMMIT_B },
        execFileSyncImpl: fakeGit,
      }),
      COMMIT_B,
    );
    assert.equal(
      stageWebBundleMod.resolveCommit({
        env: {},
        execFileSyncImpl: fakeGit,
      }),
      COMMIT_C,
    );
  });

  test("stageWebBundle writes version, buildId and commit into chisabot-web-meta.json", () => {
    const root = makeTempDir("chisabot-stage-web-");
    const fromDir = path.join(root, "dist");
    const targetDir = path.join(root, "web-bundle");
    writeFile(path.join(fromDir, "index.html"), "<html></html>");
    writeFile(path.join(fromDir, "assets", "main.js"), "console.log(1);");
    writeFile(path.join(fromDir, "assets", "main.js.gz"), "transport-only");
    writeFile(path.join(fromDir, "assets", "download.gz"), "ordinary asset");

    const res = stageWebBundleMod.stageWebBundle({
      fromDir,
      targetDir,
      version: "0.1.219",
      env: { CHISABOT_COMMIT: COMMIT_A.toUpperCase() },
      execFileSyncImpl: () => {
        throw new Error("should not invoke git when env commit is valid");
      },
    });

    assert.deepEqual(res.files, ["/assets/download.gz", "/assets/main.js", "/index.html"]);
    assert.equal(fs.existsSync(path.join(targetDir, "assets", "main.js.gz")), false);
    assert.deepEqual(res.meta, {
      version: "0.1.219",
      buildId: "pc-0.1.219",
      commit: COMMIT_A,
    });
    const written = JSON.parse(
      fs.readFileSync(path.join(targetDir, META_NAME), "utf8"),
    );
    assert.deepEqual(written, res.meta);
  });
});

describe("local-web version and commit mode switching", () => {
  test("same version with different commit switches to remote and passthroughs document/assets", () => {
    const bundleDir = createBundleDir({ version: "0.1.218", commit: COMMIT_A });
    const events = [];
    const ctrl = createLocalWebController({
      bundleDir,
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
      onModeChange: (evt) => events.push(evt),
    });

    assert.equal(ctrl.bundledCommit, COMMIT_A);
    assert.equal(ctrl.activeMode(ORIGIN), "local");
    assert.equal(
      ctrl.classifyRequest({ url: `${ORIGIN}/`, method: "GET" }).action,
      "local-file",
    );

    ctrl.recordServerVersion(ORIGIN, {
      version: "0.1.218",
      commit: COMMIT_B,
      buildId: "img-2",
    });

    assert.equal(ctrl.activeMode(ORIGIN), "remote");
    assert.equal(
      ctrl.classifyRequest({ url: `${ORIGIN}/`, method: "GET" }).action,
      "passthrough",
    );
    assert.equal(
      ctrl.classifyRequest({ url: `${ORIGIN}/assets/app.js`, method: "GET" })
        .action,
      "passthrough",
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].prevMode, "local");
    assert.equal(events[0].mode, "remote");
    assert.equal(events[0].serverCommit, COMMIT_B);
    assert.equal(shouldReloadForModeChange(events[0], ORIGIN), true);
  });

  test("same version with identical commit (case-insensitive) stays local", () => {
    const bundleDir = createBundleDir({ version: "0.1.218", commit: COMMIT_A });
    const events = [];
    const ctrl = createLocalWebController({
      bundleDir,
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
      onModeChange: (evt) => events.push(evt),
    });

    ctrl.recordServerVersion(ORIGIN, {
      version: "0.1.218",
      commit: COMMIT_A.toUpperCase(),
      buildId: "img-1",
    });

    assert.equal(ctrl.activeMode(ORIGIN), "local");
    assert.equal(
      ctrl.classifyRequest({ url: `${ORIGIN}/`, method: "GET" }).action,
      "local-file",
    );
    assert.equal(events.length, 1);
    assert.equal(shouldReloadForModeChange(events[0], ORIGIN), false);
    assert.deepEqual(ctrl.statusFor(ORIGIN), {
      hasLocalBundle: true,
      mode: "local",
      bundledVersion: "0.1.218",
      bundledCommit: COMMIT_A,
      serverVersion: "0.1.218",
      serverCommit: COMMIT_A,
      serverBuildId: "img-1",
    });
  });

  test("legacy local bundle missing commit switches to remote when server reports a commit at the same version", () => {
    const bundleDir = createBundleDir({ version: "0.1.218" });
    const events = [];
    const ctrl = createLocalWebController({
      bundleDir,
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
      onModeChange: (evt) => events.push(evt),
    });

    assert.equal(ctrl.bundledCommit, "");
    assert.equal(ctrl.activeMode(ORIGIN), "local");

    ctrl.recordServerVersion(ORIGIN, {
      version: "0.1.218",
      commit: COMMIT_B,
      buildId: "img-2",
    });

    assert.equal(ctrl.activeMode(ORIGIN), "remote");
    assert.equal(events.length, 1);
    assert.equal(shouldReloadForModeChange(events[0], ORIGIN), true);
  });

  test("same version without server commit stays local", () => {
    const bundleDir = createBundleDir({ version: "0.1.218", commit: COMMIT_A });
    const ctrl = createLocalWebController({
      bundleDir,
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
    });

    ctrl.recordServerVersion(ORIGIN, {
      version: "0.1.218",
      buildId: "dev",
    });
    assert.equal(ctrl.activeMode(ORIGIN), "local");
  });

  test("higher server version switches to remote regardless of commit; lower server version stays local even if commit differs", () => {
    const bundleDir = createBundleDir({ version: "0.1.218", commit: COMMIT_A });
    const ctrl = createLocalWebController({
      bundleDir,
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
    });

    ctrl.recordServerVersion(ORIGIN, {
      version: "0.1.217",
      commit: COMMIT_B,
      buildId: "old",
    });
    assert.equal(ctrl.activeMode(ORIGIN), "local");

    ctrl.recordServerVersion(ORIGIN, "0.1.219");
    assert.equal(ctrl.activeMode(ORIGIN), "remote");

    ctrl.recordServerVersion(ORIGIN, {
      version: "0.1.217",
      commit: COMMIT_C,
      buildId: "older",
    });
    assert.equal(ctrl.activeMode(ORIGIN), "local");
  });

  test("repeated polling with identical commit does not re-trigger onModeChange or reload loop, while subsequent commit change reloads once", async () => {
    const bundleDir = createBundleDir({ version: "0.1.218", commit: COMMIT_A });
    let reloadCount = 0;
    const events = [];
    const ctrl = createLocalWebController({
      bundleDir,
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
      onModeChange: (evt) => {
        events.push(evt);
        if (shouldReloadForModeChange(evt, ORIGIN)) {
          reloadCount += 1;
        }
      },
    });

    const mockFetch = (payload) => async () => ({
      ok: true,
      json: async () => payload,
    });

    // 首次探测到同版本新 commit → 切 remote 并触发 1 次 reload。
    await ctrl.probeVersion({
      origin: ORIGIN,
      fetchImpl: mockFetch({
        version: "0.1.218",
        commit: COMMIT_B,
        buildId: "build-b",
      }),
    });
    assert.equal(ctrl.activeMode(ORIGIN), "remote");
    assert.equal(events.length, 1);
    assert.equal(reloadCount, 1);

    // 多次重复轮询相同版本与 commit → 零新增事件、零 reload。
    for (let i = 0; i < 4; i++) {
      await ctrl.probeVersion({
        origin: ORIGIN,
        fetchImpl: mockFetch({
          version: "0.1.218",
          commit: COMMIT_B,
          buildId: "build-b",
        }),
      });
    }
    assert.equal(events.length, 1);
    assert.equal(reloadCount, 1);

    // 远端再次热修部署新 commit → 触发 1 次 reload。
    await ctrl.probeVersion({
      origin: ORIGIN,
      fetchImpl: mockFetch({
        version: "0.1.218",
        commit: COMMIT_C,
        buildId: "build-c",
      }),
    });
    assert.equal(ctrl.activeMode(ORIGIN), "remote");
    assert.equal(events.length, 2);
    assert.equal(reloadCount, 2);

    // 新 commit 稳定后继续轮询 → 零 reload。
    await ctrl.probeVersion({
      origin: ORIGIN,
      fetchImpl: mockFetch({
        version: "0.1.218",
        commit: COMMIT_C,
        buildId: "build-c",
      }),
    });
    assert.equal(events.length, 2);
    assert.equal(reloadCount, 2);
  });

  test("shouldReloadForModeChange ignores first commit sight when already remote (no bundle) and ignores unrelated origins", () => {
    const events = [];
    const ctrl = createLocalWebController({
      bundleDir: "",
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
      onModeChange: (evt) => events.push(evt),
    });

    ctrl.recordServerVersion(ORIGIN, {
      version: "0.1.218",
      commit: COMMIT_A,
      buildId: "build-a",
    });
    assert.equal(events.length, 1);
    assert.equal(shouldReloadForModeChange(events[0], ORIGIN), false);

    ctrl.recordServerVersion("https://other.example", {
      version: "0.1.219",
      commit: COMMIT_B,
    });
    assert.equal(shouldReloadForModeChange(events[1], ORIGIN), false);
  });

  test("protocol /api/version sniffing captures commit in both directFetch and net.request paths", async () => {
    // 1. ses.fetch（directFetch）路径
    const bundleDir1 = createBundleDir({
      version: "0.1.218",
      commit: COMMIT_A,
    });
    const ctrl1 = createLocalWebController({
      bundleDir: bundleDir1,
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
    });
    const handlers1 = new Map();
    const fakeSession1 = {
      protocol: {
        handle(scheme, fn) {
          handlers1.set(scheme, fn);
        },
      },
      async fetch() {
        return new Response(
          JSON.stringify({
            version: "0.1.218",
            commit: COMMIT_B,
            buildId: "sniff-direct",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    };
    assert.equal(ctrl1.installSessionProtocol(fakeSession1), true);
    const res1 = await handlers1.get("https")(
      new Request(`${ORIGIN}/api/version`, { method: "GET" }),
    );
    assert.equal(res1.status, 200);
    // 等待异步 clone().json() 嗅探微任务落盘
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ctrl1.activeMode(ORIGIN), "remote");
    assert.equal(ctrl1.statusFor(ORIGIN).serverCommit, COMMIT_B);

    // 2. net.request 回退路径
    const bundleDir2 = createBundleDir({
      version: "0.1.218",
      commit: COMMIT_A,
    });
    const ctrl2 = createLocalWebController({
      bundleDir: bundleDir2,
      localVersion: "0.1.218",
      getServerOrigin: () => ORIGIN,
      netImpl: {
        request() {
          const req = new EventEmitter();
          req.write = () => {};
          req.abort = () => {};
          req.end = () => {
            queueMicrotask(() => {
              const res = new EventEmitter();
              res.statusCode = 200;
              res.headers = { "content-type": "application/json" };
              req.emit("response", res);
              res.emit(
                "data",
                Buffer.from(
                  JSON.stringify({
                    version: "0.1.218",
                    commit: COMMIT_C,
                    buildId: "sniff-net",
                  }),
                ),
              );
              res.emit("end");
            });
          };
          return req;
        },
      },
    });
    const handlers2 = new Map();
    const fakeSession2 = {
      protocol: {
        handle(scheme, fn) {
          handlers2.set(scheme, fn);
        },
      },
    };
    assert.equal(ctrl2.installSessionProtocol(fakeSession2), true);
    const res2 = await handlers2.get("https")(
      new Request(`${ORIGIN}/api/version`, { method: "GET" }),
    );
    const body2 = await res2.json();
    assert.equal(body2.commit, COMMIT_C);
    assert.equal(ctrl2.activeMode(ORIGIN), "remote");
    assert.equal(ctrl2.statusFor(ORIGIN).serverCommit, COMMIT_C);
  });
});
