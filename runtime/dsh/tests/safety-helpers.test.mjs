import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { actionPromise } from "../src/action-promise.mjs";
import { verifySafeSessionDir } from "../src/disposable-sessions.mjs";
import { detectLeakedToolCall } from "../src/leaked-tool-call.mjs";
import { FAILURE_TEXT_MAX, redactFailureText } from "../src/redact.mjs";

describe("runtime/dsh pure safety helpers", () => {
  it("redactFailureText masks credentials, tokens, private addresses, enforces cap, and is idempotent", () => {
    const raw =
      "POST https://user:secretpass@api.example.com failed with Authorization: Bearer supersecrettoken123, api_key=mykey999, sk-proj1234567890, 10.0.0.5:8080, localhost:3000, db.internal";
    const masked = redactFailureText(raw);

    for (const secret of [
      "secretpass",
      "supersecrettoken123",
      "mykey999",
      "sk-proj1234567890",
      "10.0.0.5",
      "localhost",
      "db.internal",
    ]) {
      assert.equal(masked.includes(secret), false, `must not contain ${secret}`);
    }
    assert.ok(masked.includes("••••"));
    assert.ok(masked.includes("[内网地址]"));
    // Idempotent
    assert.equal(redactFailureText(masked), masked);

    // Caps length at FAILURE_TEXT_MAX + ellipsis
    const capped = redactFailureText("x".repeat(FAILURE_TEXT_MAX + 50));
    assert.equal(capped.length, FAILURE_TEXT_MAX + 1);
    assert.ok(capped.endsWith("…"));
  });

  it("detectLeakedToolCall catches leaked markers for registered tools without false positives", () => {
    const tools = [{ name: "web_search" }, "read_file"];

    const hit1 = detectLeakedToolCall(
      'I will run <tool_call>{"name": "web_search", "arguments": {}}</tool_call>',
      tools,
    );
    assert.deepEqual(hit1, {
      marker: "<tool_call>",
      toolName: "web_search",
      index: 11,
    });

    const hit2 = detectLeakedToolCall("<invoke name=\"read_file\">", tools);
    assert.equal(hit2?.toolName, "read_file");

    // Unregistered tool name or explanatory prose between marker and tool name must not trigger
    assert.equal(
      detectLeakedToolCall('<tool_call>{"name": "unregistered_tool"}', tools),
      null,
    );
    assert.equal(
      detectLeakedToolCall(
        "The tag <tool_call> is an XML example; later we discuss web_search in prose.",
        tools,
      ),
      null,
    );
    assert.equal(detectLeakedToolCall("Normal helpful answer.", tools), null);
    assert.equal(detectLeakedToolCall("<tool_call>web_search", []), null);
  });

  it("actionPromise detects future-tense promises without triggering on reports, questions, conditionals, or refusals", () => {
    // True promises
    assert.equal(actionPromise("我先去查一下日志。"), true);
    assert.equal(actionPromise("I'll check the deployment status now."), true);
    assert.equal(
      actionPromise("第一部分已经查完了，第二部分我马上去查，查完告诉你。"),
      true,
    );

    // Reports (past/completed)
    assert.equal(actionPromise("我已经查到了，结果是正常的。"), false);
    assert.equal(actionPromise("I've checked the logs and found no errors."), false);

    // Questions asking permission
    assert.equal(actionPromise("要我先去查一下吗？"), false);
    assert.equal(actionPromise("Should I check the logs first?"), false);

    // Conditional future offers
    assert.equal(actionPromise("如果你需要，我再去帮你查。"), false);
    assert.equal(actionPromise("If you want, I'll check it later."), false);

    // Negations / refusals
    assert.equal(actionPromise("我不会去查这个文件。"), false);
    assert.equal(actionPromise("I won't search external sites."), false);
  });

  describe("verifySafeSessionDir path traversal and symlink guards", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "chisabot-dsh-safe-dir-"));
    const sessionsRoot = join(tempRoot, "sessions");
    const validChild = join(sessionsRoot, "sess-1");
    const outsideDir = join(tempRoot, "outside");
    mkdirSync(validChild, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    after(() => {
      rmSync(tempRoot, { recursive: true, force: true });
    });

    it("accepts real child directories and returns absent on ENOENT", async () => {
      const ok = await verifySafeSessionDir(validChild, sessionsRoot);
      assert.equal(ok.status, "present");
      assert.ok(ok.realDir.endsWith("sess-1"));

      const missing = await verifySafeSessionDir(
        join(sessionsRoot, "does-not-exist"),
        sessionsRoot,
      );
      assert.deepEqual(missing, { status: "absent" });
    });

    it("rejects sessionsRoot itself, parent escape paths, and symlinks/junctions", async () => {
      await assert.rejects(
        () => verifySafeSessionDir(sessionsRoot, sessionsRoot),
        /outside the sessions root/,
      );
      await assert.rejects(
        () => verifySafeSessionDir(outsideDir, sessionsRoot),
        /outside the sessions root/,
      );

      const linkPath = join(sessionsRoot, "escape-link");
      symlinkSync(
        outsideDir,
        linkPath,
        process.platform === "win32" ? "junction" : "dir",
      );
      await assert.rejects(
        () => verifySafeSessionDir(linkPath, sessionsRoot),
        /symlink|non-directory/,
      );
    });
  });
});


describe("runtime/dsh redaction contract", () => {
  it("masks every credential, token, private address and internal host shape", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijklmnop"].join(".");
    const skKey = ["sk-", "proj1234567890"].join("");
    const ghp = ["ghp_", "abcdefgh12345678"].join("");
    const gho = ["gho_", "abcdefgh12345678"].join("");
    const githubPat = ["github_pat_", "abcdefgh12345678"].join("");
    const slackToken = ["xoxb-", "1234567890-abcdefgh"].join("");
    const awsKey = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const googleKey = ["AIza", "SyA1234567890abcdefghijklmnop"].join("");
    const raw = [
      "socks5://worker:hunter2@proxy.example.com:1080",
      "Authorization: Bearer supersecrettoken123",
      "token abcdef123456",
      "Basic dXNlcjpwYXNz",
      "api_key=mykey999",
      '"secret": "mysecret123"',
      skKey,
      ghp,
      gho,
      githubPat,
      slackToken,
      awsKey,
      googleKey,
      jwt,
      "10.0.0.5:8080",
      "192.168.1.20",
      "172.16.0.9",
      "169.254.1.1",
      "100.64.0.1",
      "127.0.0.1",
      "[::1]:3000",
      "[fd00::1]",
      "localhost:3000",
      "db.internal",
      "api.corp",
    ].join(" ");
    const masked = redactFailureText(raw);
    for (const secret of [
      "hunter2",
      "supersecrettoken123",
      "abcdef123456",
      "dXNlcjpwYXNz",
      "mykey999",
      "mysecret123",
      skKey,
      ghp,
      gho,
      githubPat,
      slackToken,
      awsKey,
      googleKey,
      jwt,
      "10.0.0.5",
      "192.168.1.20",
      "172.16.0.9",
      "169.254.1.1",
      "100.64.0.1",
      "127.0.0.1",
      "::1",
      "fd00::1",
      "localhost",
      "db.internal",
      "api.corp",
    ]) {
      assert.equal(masked.includes(secret), false, `${secret} must not leak`);
    }
    assert.ok(masked.includes("••••"));
    assert.ok(masked.includes("[内网地址]"));
    assert.equal(redactFailureText(masked), masked);
  });

  it("handles empty and non-string input and caps long text", () => {
    assert.equal(redactFailureText(null), "");
    assert.equal(redactFailureText(undefined), "");
    assert.equal(redactFailureText(42), "42");
    const capped = redactFailureText("x".repeat(FAILURE_TEXT_MAX + 50));
    assert.equal(capped.length, FAILURE_TEXT_MAX + 1);
    assert.ok(capped.endsWith("…"));
  });
});
