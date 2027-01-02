import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const patches = require("../scripts/apply-dsh-patches.cjs");

function writeFixtureFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function buildFixture({
  version = patches.DSH_APP_BOOT_VERSION,
  mutateIndex,
  mutateWorker,
  omitIndex = false,
  omitWorker = false,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "chisabot-dsh-patches-"));
  const nodeModulesDir = join(root, "node_modules");
  const packageDir = join(
    nodeModulesDir,
    ...patches.DSH_APP_BOOT_PACKAGE.split("/"),
  );
  writeFixtureFile(
    join(packageDir, "package.json"),
    JSON.stringify({ name: patches.DSH_APP_BOOT_PACKAGE, version }),
  );
  const baseSource = (label) =>
    `// ${label}\n${patches.DSH_APP_BOOT_ANCHOR}\n\tconst esm = esmModule.getOrInitializeCascadedLoader();\n\treturn { esm };\n}\nexport { internalModules };\n`;
  if (!omitIndex) {
    let indexSource = baseSource("lib/index.js");
    if (mutateIndex) indexSource = mutateIndex(indexSource);
    writeFixtureFile(join(packageDir, "lib", "index.js"), indexSource);
  }
  if (!omitWorker) {
    let workerSource = baseSource("lib/worker/profile-resolution-bootstrap.js");
    if (mutateWorker) workerSource = mutateWorker(workerSource);
    writeFixtureFile(
      join(packageDir, "lib", "worker", "profile-resolution-bootstrap.js"),
      workerSource,
    );
  }
  return { root, nodeModulesDir, packageDir };
}

function readPatchedFile(nodeModulesDir, rel) {
  return readFileSync(
    join(
      nodeModulesDir,
      ...patches.DSH_APP_BOOT_PACKAGE.split("/"),
      ...rel.split("/"),
    ),
    "utf8",
  );
}

test("applyDshPatches patches both files, is idempotent and verifyDshPatches passes", () => {
  const fixture = buildFixture();
  try {
    const first = patches.applyDshPatches({
      nodeModulesDir: fixture.nodeModulesDir,
    });
    assert.deepEqual(first.patchedFiles, patches.DSH_APP_BOOT_PATCH_FILES);
    assert.deepEqual(first.alreadyPatchedFiles, []);
    for (const rel of patches.DSH_APP_BOOT_PATCH_FILES) {
      const source = readPatchedFile(fixture.nodeModulesDir, rel);
      assert.equal(
        source.split(patches.DSH_APP_BOOT_PATCH_MARKER).length - 1,
        1,
        `${rel} marker count`,
      );
      assert.equal(source.includes(patches.DSH_APP_BOOT_ANCHOR), false);
      assert.equal(source.includes("addon.requireBuiltin("), false);
      assert.match(source, /loadBuiltin\("internal\/modules\/esm\/loader"\)/);
      assert.match(source, /loadBuiltin\("internal\/modules\/esm\/resolve"\)/);
    }
    const second = patches.applyDshPatches({
      nodeModulesDir: fixture.nodeModulesDir,
    });
    assert.deepEqual(second.patchedFiles, []);
    assert.deepEqual(
      second.alreadyPatchedFiles,
      patches.DSH_APP_BOOT_PATCH_FILES,
    );
    const verified = patches.verifyDshPatches({
      nodeModulesDir: fixture.nodeModulesDir,
    });
    assert.deepEqual(verified.files, patches.DSH_APP_BOOT_PATCH_FILES);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("applyDshPatches fails closed on missing package, version mismatch, missing/duplicate anchors and corrupt markers", () => {
  const missingPackage = mkdtempSync(join(tmpdir(), "chisabot-dsh-missing-"));
  try {
    assert.throws(
      () =>
        patches.applyDshPatches({
          nodeModulesDir: join(missingPackage, "node_modules"),
        }),
      /缺少 @deepseek-ai\/dsh-app-boot/,
    );
  } finally {
    rmSync(missingPackage, { recursive: true, force: true });
  }

  const wrongVersion = buildFixture({ version: "0.2.3" });
  try {
    assert.throws(
      () =>
        patches.applyDshPatches({
          nodeModulesDir: wrongVersion.nodeModulesDir,
        }),
      /版本不匹配：期望 0\.2\.2-rc\.1，实际 0\.2\.3/,
    );
  } finally {
    rmSync(wrongVersion.root, { recursive: true, force: true });
  }

  const missingAnchor = buildFixture({
    mutateIndex: (source) => source.replace("function internalModules() {", ""),
  });
  try {
    assert.throws(
      () =>
        patches.applyDshPatches({
          nodeModulesDir: missingAnchor.nodeModulesDir,
        }),
      /锚点不唯一或缺失（预期恰好 1 处，实际 0 处）/,
    );
  } finally {
    rmSync(missingAnchor.root, { recursive: true, force: true });
  }

  const duplicateAnchor = buildFixture({
    mutateIndex: (source) => `${source}\n${patches.DSH_APP_BOOT_ANCHOR}\n`,
  });
  try {
    assert.throws(
      () =>
        patches.applyDshPatches({
          nodeModulesDir: duplicateAnchor.nodeModulesDir,
        }),
      /锚点不唯一或缺失（预期恰好 1 处，实际 2 处）/,
    );
  } finally {
    rmSync(duplicateAnchor.root, { recursive: true, force: true });
  }

  const corruptMarker = buildFixture({
    mutateWorker: (source) =>
      `${source}\n// ${patches.DSH_APP_BOOT_PATCH_MARKER}\nconst addon = { requireBuiltin() {} };\n`,
  });
  try {
    assert.throws(
      () =>
        patches.applyDshPatches({
          nodeModulesDir: corruptMarker.nodeModulesDir,
        }),
      /未应用或损坏 ChisaBot Electron Node 模式补丁（marker=1）/,
    );
  } finally {
    rmSync(corruptMarker.root, { recursive: true, force: true });
  }

  const missingWorkerFile = buildFixture({ omitWorker: true });
  try {
    assert.throws(
      () =>
        patches.applyDshPatches({
          nodeModulesDir: missingWorkerFile.nodeModulesDir,
        }),
      /缺少 @deepseek-ai\/dsh-app-boot\/lib\/worker\/profile-resolution-bootstrap\.js/,
    );
  } finally {
    rmSync(missingWorkerFile.root, { recursive: true, force: true });
  }
});

test("verifyDshPatches rejects unpatched installs", () => {
  const fixture = buildFixture();
  try {
    assert.throws(
      () =>
        patches.verifyDshPatches({
          nodeModulesDir: fixture.nodeModulesDir,
        }),
      /未应用或损坏 ChisaBot Electron Node 模式补丁（marker=0）/,
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("patched loadBuiltin prefers require(internal) with --expose-internals and keeps the addon fallback", () => {
  const fixture = buildFixture();
  try {
    patches.applyDshPatches({ nodeModulesDir: fixture.nodeModulesDir });
    const source = readPatchedFile(fixture.nodeModulesDir, "lib/index.js");
    const start = source.indexOf("const loadBuiltin = (id) => {");
    const end = source.indexOf('\tconst esmModule = loadBuiltin("internal/modules/esm/loader");');
    assert.equal(start >= 0 && end > start, true, "loadBuiltin block present");
    const block = source.slice(start, end);
    const loadBuiltinFactory = new Function(
      "requireFromHere",
      "process",
      `${block}\nreturn loadBuiltin;`,
    );

    // 分支 1：--expose-internals 下优先 require(internal/...)，绝不触碰 addon。
    const exposedCalls = [];
    const exposedRequire = (id) => {
      exposedCalls.push(id);
      if (id === "node-addon-require-builtin") {
        throw new Error("addon must not be called when require(internal) succeeds");
      }
      return { loadedVia: "require", id };
    };
    const exposedLoad = loadBuiltinFactory(exposedRequire, {
      execArgv: ["--expose-internals"],
    });
    assert.deepEqual(exposedLoad("internal/modules/esm/loader"), {
      loadedVia: "require",
      id: "internal/modules/esm/loader",
    });
    assert.deepEqual(exposedCalls, ["internal/modules/esm/loader"]);

    // 分支 2：带 --expose-internals 但 require(internal) 抛错时回退 addon。
    const fallbackCalls = [];
    const fallbackRequire = (id) => {
      fallbackCalls.push(id);
      if (id === "node-addon-require-builtin") {
        return { requireBuiltin: (builtinId) => ({ loadedVia: "addon", id: builtinId }) };
      }
      throw new Error("internal modules are not exposed in this runtime");
    };
    const fallbackLoad = loadBuiltinFactory(fallbackRequire, {
      execArgv: ["--expose-internals"],
    });
    assert.deepEqual(fallbackLoad("internal/modules/esm/resolve"), {
      loadedVia: "addon",
      id: "internal/modules/esm/resolve",
    });
    assert.deepEqual(fallbackCalls, [
      "internal/modules/esm/resolve",
      "node-addon-require-builtin",
    ]);

    // 分支 3：无 --expose-internals 的普通 Node 直接走 addon，不尝试 require(internal)。
    const plainCalls = [];
    const plainRequire = (id) => {
      plainCalls.push(id);
      if (id === "node-addon-require-builtin") {
        return { requireBuiltin: (builtinId) => ({ loadedVia: "addon", id: builtinId }) };
      }
      throw new Error("plain Node cannot require internal modules");
    };
    const plainLoad = loadBuiltinFactory(plainRequire, { execArgv: [] });
    assert.deepEqual(plainLoad("internal/modules/helpers"), {
      loadedVia: "addon",
      id: "internal/modules/helpers",
    });
    assert.deepEqual(plainCalls, ["node-addon-require-builtin"]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
