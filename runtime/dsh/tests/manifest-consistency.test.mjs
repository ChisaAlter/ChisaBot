import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const MANIFEST_URL = new URL("../package.json", import.meta.url);
const LOCKFILE_URL = new URL("../package-lock.json", import.meta.url);
const PLUGIN_URL = new URL("../src/plugin.mjs", import.meta.url);

const manifest = JSON.parse(readFileSync(MANIFEST_URL, "utf8"));
const lockfile = JSON.parse(readFileSync(LOCKFILE_URL, "utf8"));
const pluginSource = readFileSync(PLUGIN_URL, "utf8");

const isDshPackageName = (name) =>
  name === "@deepseek-ai/dsh" || name.startsWith("@deepseek-ai/dsh-");

const parseSemver = (raw) => {
  assert.equal(typeof raw, "string", `Expected semver string, got ${raw}`);
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw);
  assert.ok(match, `Invalid exact semver string: ${raw}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
};

const compareSemver = (leftRaw, rightRaw) => {
  const left = parseSemver(leftRaw);
  const right = parseSemver(rightRaw);
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;
  const len = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const a = left.prerelease[i];
    const b = right.prerelease[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      const diff = Number(a) - Number(b);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
};

const extractPackageName = (lockKey) => {
  const marker = "node_modules/";
  const index = lockKey.lastIndexOf(marker);
  if (index === -1) return null;
  return lockKey.slice(index + marker.length);
};

const findLockEntries = (packageName) =>
  Object.entries(lockfile.packages ?? {}).filter(
    ([key]) => extractPackageName(key) === packageName,
  );

const assertUniqueHoistedMinVersion = (
  packageName,
  { minVersion, forbidBelow, maxExclusive },
) => {
  const entries = findLockEntries(packageName);
  assert.ok(
    entries.length > 0,
    `Expected ${packageName} in runtime/dsh/package-lock.json`,
  );

  for (const [key, entry] of entries) {
    assert.ok(
      compareSemver(entry.version, forbidBelow) >= 0,
      `Found vulnerable ${packageName}@${entry.version} at ${key} (< ${forbidBelow})`,
    );
  }

  assert.deepEqual(
    entries.map(([key]) => key),
    [`node_modules/${packageName}`],
    `Expected ${packageName} to be hoisted as a single top-level entry, found: ${entries
      .map(([key, entry]) => `${key}@${entry.version}`)
      .join(", ")}`,
  );

  const [[, topEntry]] = entries;
  assert.ok(
    compareSemver(topEntry.version, minVersion) >= 0,
    `Expected top-level ${packageName} >= ${minVersion}, got ${topEntry.version}`,
  );
  if (maxExclusive) {
    assert.ok(
      compareSemver(topEntry.version, maxExclusive) < 0,
      `Expected top-level ${packageName} < ${maxExclusive}, got ${topEntry.version}`,
    );
  }
};

test("all @deepseek-ai/dsh* dependencies stay lockstep with plugin health version and lockfile", () => {
  const deps = manifest.dependencies ?? {};
  const expectedVersion = deps["@deepseek-ai/dsh"];
  assert.ok(
    expectedVersion,
    "runtime/dsh/package.json must declare @deepseek-ai/dsh",
  );
  parseSemver(expectedVersion);

  const dshDeps = Object.entries(deps).filter(([name]) =>
    isDshPackageName(name),
  );
  assert.ok(
    dshDeps.length >= 10,
    `Expected at least 10 @deepseek-ai/dsh* direct dependencies, found ${dshDeps.length}`,
  );
  for (const [name, version] of dshDeps) {
    assert.equal(
      version,
      expectedVersion,
      `Direct dependency ${name} (${version}) drifted from @deepseek-ai/dsh (${expectedVersion})`,
    );
  }

  const healthMatch =
    /path:\s*"\/api\/chisabot\/health"[\s\S]*?Response\.json\(\{[\s\S]*?version:\s*"([^"]+)"/.exec(
      pluginSource,
    );
  assert.ok(
    healthMatch,
    "Could not locate /api/chisabot/health version in runtime/dsh/src/plugin.mjs",
  );
  assert.equal(
    healthMatch[1],
    expectedVersion,
    `Health endpoint version (${healthMatch[1]}) must equal @deepseek-ai/dsh (${expectedVersion})`,
  );

  const lockPackages = lockfile.packages ?? {};
  const rootLockDeps = lockPackages[""]?.dependencies ?? {};
  for (const [name, version] of dshDeps) {
    assert.equal(
      rootLockDeps[name],
      version,
      `Lockfile root dependency ${name} (${rootLockDeps[name]}) drifted from package.json (${version})`,
    );
  }

  const lockDshEntries = Object.entries(lockPackages).filter(([key]) => {
    const pkgName = extractPackageName(key);
    return pkgName !== null && isDshPackageName(pkgName);
  });
  assert.ok(
    lockDshEntries.length >= dshDeps.length,
    "Expected lockfile to contain resolved @deepseek-ai/dsh* entries",
  );
  for (const [key, entry] of lockDshEntries) {
    assert.equal(
      entry.version,
      expectedVersion,
      `Resolved lockfile package ${key} (${entry.version}) drifted from ${expectedVersion}`,
    );
  }

  const overrides = manifest.overrides ?? {};
  for (const [name, spec] of Object.entries(overrides)) {
    if (typeof spec === "string" && Object.hasOwn(deps, name)) {
      assert.equal(
        spec,
        `$${name}`,
        `Override for direct dependency ${name} must reference "$${name}" to satisfy npm 11 EOVERRIDE checks`,
      );
    }
  }
});

test("runtime/dsh lockfile collapses zod, undici, cross-spawn, fflate and ws to safe hoisted versions", () => {
  assertUniqueHoistedMinVersion("zod", {
    forbidBelow: "4.6.6",
    minVersion: "4.6.7",
  });
  assertUniqueHoistedMinVersion("undici", {
    forbidBelow: "8.12.2",
    minVersion: "8.12.2",
  });
  assertUniqueHoistedMinVersion("cross-spawn", {
    forbidBelow: "7.1.2",
    minVersion: "7.1.2",
    maxExclusive: "8.0.0",
  });
  assertUniqueHoistedMinVersion("fflate", {
    forbidBelow: "0.8.3",
    minVersion: "0.8.3",
  });
  assertUniqueHoistedMinVersion("ws", {
    forbidBelow: "8.23.1",
    minVersion: "8.23.1",
  });
});

test("runtime/dsh lockfile preserves cross-platform optional native dependencies", () => {
  const lockPackages = lockfile.packages ?? {};
  const requiredOptionalEntries = [
    "node_modules/@deepseek-ai/node-addon-system-linux-x64",
    "node_modules/@deepseek-ai/node-addon-system-linux-arm64",
    "node_modules/@deepseek-ai/node-addon-system-darwin-arm64",
    "node_modules/@deepseek-ai/libreoffice-kit-wasm",
    "node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64",
  ];
  for (const key of requiredOptionalEntries) {
    assert.ok(
      Object.hasOwn(lockPackages, key),
      `Expected cross-platform optional dependency ${key} to remain in runtime/dsh/package-lock.json`,
    );
  }
});
