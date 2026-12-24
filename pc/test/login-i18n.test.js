"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const uiDir = path.join(__dirname, "../src/ui");
const html = fs.readFileSync(path.join(uiDir, "login.html"), "utf8");
const script = fs.readFileSync(path.join(uiDir, "login.js"), "utf8");

function readMessages() {
  const start = script.indexOf("const I18N_MESSAGES = {");
  assert.ok(start >= 0, "login.js should define I18N_MESSAGES");
  const end = script.indexOf("\n  };", start);
  assert.ok(end > start, "I18N_MESSAGES should be a closed object literal");
  const literal = script.slice(
    start + "const I18N_MESSAGES = ".length,
    end + 4,
  );
  return vm.runInNewContext(`(${literal})`);
}

function htmlKeys(attr) {
  const keys = new Set();
  const pattern = new RegExp(`${attr}="([^"]+)"`, "g");
  for (const match of html.matchAll(pattern)) keys.add(match[1]);
  return [...keys];
}

describe("PC login page i18n", () => {
  const messages = readMessages();

  it("defines zh-CN and en dictionaries with identical keys", () => {
    assert.deepEqual(
      Object.keys(messages["zh-CN"]).sort(),
      Object.keys(messages.en).sort(),
    );
    for (const locale of ["zh-CN", "en"]) {
      for (const [key, value] of Object.entries(messages[locale])) {
        assert.equal(typeof value, "string", `${locale}:${key}`);
        assert.ok(
          value.trim().length > 0,
          `${locale}:${key} should not be empty`,
        );
      }
    }
  });

  it("translates every data-i18n attribute used by login.html", () => {
    for (const attr of [
      "data-i18n",
      "data-i18n-placeholder",
      "data-i18n-aria-label",
      "data-i18n-title",
    ]) {
      const keys = htmlKeys(attr);
      if (attr === "data-i18n") {
        assert.ok(keys.length > 0, `${attr} should be present in login.html`);
      }
      for (const key of keys) {
        assert.ok(
          Object.hasOwn(messages["zh-CN"], key),
          `zh-CN missing ${key} (${attr})`,
        );
        assert.ok(
          Object.hasOwn(messages.en, key),
          `en missing ${key} (${attr})`,
        );
      }
    }
  });

  it("ships English copy for the launcher and cloud sign-in", () => {
    assert.equal(messages.en["launcher.title"], "Welcome to ChisaBot");
    assert.equal(messages.en["launcher.local.title"], "Use locally");
    assert.equal(
      messages.en["launcher.cloud.title"],
      "Connect to an existing cloud server",
    );
    assert.equal(messages.en["launcher.vps.title"], "Deploy to a new VPS");
    assert.equal(messages.en["window.group"], "Window");
    assert.equal(messages.en["window.minimize"], "Minimize");
    assert.equal(messages.en["window.close"], "Close");
    assert.equal(messages.en["cloud.submit"], "Sign in");
    assert.equal(messages["zh-CN"]["launcher.title"], "欢迎使用 ChisaBot");
    assert.equal(messages["zh-CN"]["cloud.submit"], "登录");
  });

  it("keeps Chinese as the static default and switches html lang from locale", () => {
    assert.match(html, /<html lang="zh-CN">/);
    assert.match(html, /data-i18n="launcher\.title">欢迎使用 ChisaBot</);
    assert.match(script, /document\.documentElement\.lang = locale;/);
    assert.match(script, /localStorage\.getItem\("chisabot\.locale"\)/);
    assert.match(script, /navigator\.languages/);
  });
});
