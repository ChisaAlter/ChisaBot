"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  createPermissionPolicy,
  isAudioOnly,
  originOf,
} = require("../src/main/permission-policy");
const {
  assertSupportedNodeVersion,
  isSupportedNodeVersion,
} = require("../src/local-server/manager");

const PC_ROOT = path.resolve(__dirname, "..");

describe("PLAT-03 Electron permission policy", () => {
  const policy = createPermissionPolicy({
    getServerOrigin: () => "https://bot.example.com",
  });

  test("allows audio-only media for the active server origin", async () => {
    assert.equal(
      await policy.handleRequest({
        permission: "media",
        requestingUrl: "https://bot.example.com/chat",
        mediaTypes: ["audio"],
      }),
      true,
    );
    assert.equal(
      await policy.handleRequest({
        permission: "media",
        requestingUrl: "https://bot.example.com/chat",
        mediaTypes: ["audio", "video"],
      }),
      false,
    );
    assert.equal(
      await policy.handleRequest({
        permission: "media",
        requestingUrl: "https://bot.example.com/chat",
        mediaTypes: [],
      }),
      false,
    );
  });

  test("denies untrusted origins and high-risk permissions", async () => {
    for (const permission of [
      "geolocation",
      "usb",
      "serial",
      "hid",
      "midi",
      "display-capture",
      "clipboard-read",
      "clipboard-sanitized-write",
      "clipboard-write",
      "notifications",
    ]) {
      assert.equal(
        await policy.handleRequest({
          permission,
          requestingUrl: "https://evil.example.net/",
          mediaTypes: ["audio"],
        }),
        false,
        permission,
      );
    }
    assert.equal(
      await policy.handleRequest({
        permission: "display-capture",
        requestingUrl: "https://bot.example.com/chat",
      }),
      false,
    );
    assert.equal(
      await policy.handleRequest({
        permission: "geolocation",
        requestingUrl: "https://bot.example.com/chat",
      }),
      false,
    );
  });

  test("allows notifications, fullscreen and clipboard permissions only on server origin", async () => {
    for (const permission of [
      "notifications",
      "fullscreen",
      "clipboard-read",
      "clipboard-sanitized-write",
      "clipboard-write",
    ]) {
      assert.equal(
        await policy.handleRequest({
          permission,
          requestingUrl: "https://bot.example.com/settings",
        }),
        true,
        permission,
      );
      assert.equal(
        policy.check({ permission, requestingUrl: "https://bot.example.com/settings" }),
        true,
        permission,
      );
      assert.equal(
        policy.check({ permission, requestingUrl: "https://other.example.com/" }),
        false,
        permission,
      );
    }
  });

  test("asks for macOS microphone access and fails closed when denied", async () => {
    let asked = 0;
    const denied = createPermissionPolicy({
      getServerOrigin: () => "https://bot.example.com",
      askForMicrophone: async () => {
        asked += 1;
        return false;
      },
    });
    assert.equal(
      await denied.handleRequest({
        permission: "media",
        requestingUrl: "https://bot.example.com/chat",
        mediaTypes: ["audio"],
      }),
      false,
    );
    assert.equal(asked, 1);
  });

  test("origin and media helpers reject malformed input", () => {
    assert.equal(originOf("not a url"), "");
    assert.equal(originOf("file:///tmp/index.html"), "");
    assert.equal(originOf("https://bot.example.com/a?b=1"), "https://bot.example.com");
    assert.equal(isAudioOnly(["audio"]), true);
    assert.equal(isAudioOnly(["video"]), false);
    assert.equal(isAudioOnly(null), false);
  });
});

describe("PLAT-03 macOS Info.plist usage descriptions and hardened runtime", () => {
  test("package.json declares TCC usage strings, hardened runtime and entitlements", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PC_ROOT, "package.json"), "utf8"));
    const mac = pkg.build.mac;
    for (const key of [
      "NSMicrophoneUsageDescription",
      "NSAppleEventsUsageDescription",
      "NSScreenCaptureUsageDescription",
      "NSCameraUsageDescription",
    ]) {
      assert.equal(typeof mac.extendInfo?.[key], "string", key);
      assert.ok(mac.extendInfo[key].length > 8, key);
    }
    assert.equal(mac.hardenedRuntime, true);
    assert.equal(mac.notarize, true);
    assert.equal(mac.minimumSystemVersion, "12.0");
    assert.equal(fs.existsSync(path.join(PC_ROOT, mac.entitlements)), true);
    assert.equal(fs.existsSync(path.join(PC_ROOT, mac.entitlementsInherit)), true);
    const entitlements = fs.readFileSync(path.join(PC_ROOT, mac.entitlements), "utf8");
    assert.match(entitlements, /com\.apple\.security\.automation\.apple-events/);
    assert.match(entitlements, /com\.apple\.security\.device\.audio-input/);
  });
});

describe("PLAT-23 local server Node runtime guard", () => {
  test("requires Node >= 24.9.0", () => {
    assert.equal(isSupportedNodeVersion("24.9.0"), true);
    assert.equal(isSupportedNodeVersion("v24.22.0"), true);
    assert.equal(isSupportedNodeVersion("25.0.0"), true);
    assert.equal(isSupportedNodeVersion("24.8.9"), false);
    assert.equal(isSupportedNodeVersion("22.19.0"), false);
    assert.equal(isSupportedNodeVersion("garbage"), false);
    assert.throws(() => assertSupportedNodeVersion("22.19.0"), /Node >= 24\.9\.0/);
    assert.doesNotThrow(() => assertSupportedNodeVersion("24.22.0"));
  });
});

describe("PLAT-01 Windows/macOS signing configuration", () => {
  test("package.json enables Authenticode and Developer ID signing instead of disabling it", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PC_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.build.win.signExecutable, undefined);
    assert.equal(pkg.build.win.verifyUpdateCodeSignature, true);
    assert.deepEqual(pkg.build.win.signtoolOptions.signingHashAlgorithms, ["sha256"]);
    assert.equal(pkg.build.mac.identity, undefined);
    assert.equal(pkg.build.dmg, undefined);
    assert.equal(pkg.build.mac.notarize, true);
    assert.equal(pkg.build.mac.hardenedRuntime, true);
    assert.equal(pkg.devDependencies.electron, "45.8.2");
  });
});
