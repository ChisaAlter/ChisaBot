"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  buildDeterministicImportId,
  fetchLocalMigrationSummary,
  runLocalToCloudMigration,
} = require("../src/vps/migrator");

function jsonResponse(body, status = 200, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  const headers = new Map(
    Object.entries({ "content-type": "application/json", ...extraHeaders }).map(
      ([k, v]) => [k.toLowerCase(), v],
    ),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers.get(String(name).toLowerCase()) || null;
      },
    },
    async json() {
      return body;
    },
    async text() {
      return payload;
    },
    async arrayBuffer() {
      return Buffer.from(payload, "utf8");
    },
  };
}

function binaryResponse(buf, status = 200, extraHeaders = {}) {
  const headers = new Map(
    Object.entries({ "content-type": "application/zip", ...extraHeaders }).map(
      ([k, v]) => [k.toLowerCase(), v],
    ),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers.get(String(name).toLowerCase()) || null;
      },
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      return buf.toString("utf8");
    },
  };
}

test("buildDeterministicImportId produces stable server-valid IDs", () => {
  const id1 = buildDeterministicImportId("bot-1", "a".repeat(64));
  const id2 = buildDeterministicImportId("bot-1", "a".repeat(64));
  const id3 = buildDeterministicImportId("bot-1", "b".repeat(64));
  const id4 = buildDeterministicImportId("bot-2", "a".repeat(64));

  assert.equal(id1, id2);
  assert.notEqual(id1, id3);
  assert.notEqual(id1, id4);
  assert.match(id1, /^[A-Za-z0-9_-]{8,128}$/);
});

test("fetchLocalMigrationSummary sends X-ChisaBot-Local-Token and returns summary", async () => {
  const calls = [];
  const summaryPayload = {
    bots: [
      {
        id: "bot-1",
        name: "千咲",
        skillCount: 2,
        memoryCount: 5,
        scheduleCount: 1,
      },
    ],
    modelConfigured: true,
    modelProvider: "openai",
    modelName: "gpt-4o",
    pooledKeyCount: 1,
    hasUserInstructions: true,
  };

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init.headers["X-ChisaBot-Local-Token"] !== "tok-local-abc") {
      return jsonResponse({ error: "本地会话未授权。" }, 401);
    }
    return jsonResponse(summaryPayload);
  };

  const res = await fetchLocalMigrationSummary({
    localOrigin: "http://127.0.0.1:18431/",
    localToken: "tok-local-abc",
    fetchImpl,
  });
  assert.deepEqual(res, summaryPayload);
  assert.equal(
    calls[0].url,
    "http://127.0.0.1:18431/api/local/migration/summary",
  );
  assert.equal(
    calls[0].init.headers["X-ChisaBot-Local-Token"],
    "tok-local-abc",
  );

  await assert.rejects(
    fetchLocalMigrationSummary({
      localOrigin: "http://127.0.0.1:18431",
      localToken: "wrong",
      fetchImpl,
    }),
    /本地会话未授权/,
  );
});

test("runLocalToCloudMigration migrates model, instructions, and bots idempotently with zero secret leaks", async () => {
  const calls = [];
  const progressEvents = [];
  const primaryApiKey = "sk-local-primary-secret-99999";
  const pooledApiKey = "sk-local-backup-secret-88888";

  const zipBot1 = Buffer.from("PK\x03\x04FAKE-ZIP-BOT-1");
  const digest1 = crypto.createHash("sha256").update(zipBot1).digest("hex");
  const zipBot2 = Buffer.from("PK\x03\x04FAKE-ZIP-BOT-2");
  const digest2 = crypto.createHash("sha256").update(zipBot2).digest("hex");

  const fetchImpl = async (url, init) => {
    const parsedBody =
      typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: parsedBody,
    });

    if (url === "http://127.0.0.1:18431/api/local/migration/export-model") {
      assert.equal(parsedBody.confirmTransferSecrets, true);
      assert.equal(init.headers["X-ChisaBot-Local-Token"], "local-tok-123");
      return jsonResponse({
        connection: {
          provider: "openai",
          model: "gpt-4o",
          baseUrl: "https://api.openai.com/v1",
          useApiKey: true,
          apiKey: primaryApiKey,
          pooledKeys: [{ id: "k1", label: "备用1", apiKey: pooledApiKey }],
        },
      });
    }
    if (url === "https://vps.example.test:8443/api/admin/model-settings") {
      assert.equal(init.headers.Cookie, "__Host-chisabot_session=sess123");
      assert.equal(init.headers.Origin, "https://vps.example.test:8443");
      assert.equal(parsedBody.apiKey, primaryApiKey);
      assert.equal(parsedBody.pooledKeys[0].apiKey, pooledApiKey);
      return jsonResponse({ config: { provider: "openai", model: "gpt-4o" } });
    }
    if (url === "http://127.0.0.1:18431/api/settings/instructions") {
      return jsonResponse({
        instructions: "Always reply concisely in Chinese.",
      });
    }
    if (url === "https://vps.example.test:8443/api/settings/instructions") {
      assert.equal(
        parsedBody.instructions,
        "Always reply concisely in Chinese.",
      );
      return jsonResponse({ instructions: parsedBody.instructions });
    }
    if (url === "http://127.0.0.1:18431/api/sharing/export/zip") {
      if (parsedBody.botId === "bot-1") {
        return binaryResponse(zipBot1, 200, {
          "x-share-package-digest": digest1,
        });
      }
      if (parsedBody.botId === "bot-2") {
        return binaryResponse(zipBot2, 200, {
          "x-share-package-digest": digest2,
        });
      }
    }
    if (url === "https://vps.example.test:8443/api/sharing/import/preview") {
      const raw = Buffer.from(parsedBody.zipBase64, "base64");
      const dig = crypto.createHash("sha256").update(raw).digest("hex");
      return jsonResponse({
        preview: {
          packageDigest: dig,
          blocked: false,
          candidateMemories:
            dig === digest1
              ? [
                  { index: 0, kind: "fact", content: "m0" },
                  { index: 1, kind: "fact", content: "m1" },
                ]
              : [],
        },
      });
    }
    if (url === "https://vps.example.test:8443/api/sharing/import/commit") {
      return jsonResponse({
        result: {
          importId: parsedBody.importId,
          bot: {
            id: `imported-${parsedBody.importId.slice(0, 10)}`,
            name: "Imported Bot",
          },
        },
      });
    }
    return jsonResponse({ error: `Unexpected route ${url}` }, 404);
  };

  const result = await runLocalToCloudMigration({
    localOrigin: "http://127.0.0.1:18431",
    localToken: "local-tok-123",
    targetOrigin: "https://vps.example.test:8443",
    targetCookieHeader: "__Host-chisabot_session=sess123",
    selection: {
      migrateModel: true,
      migrateInstructions: true,
      bots: [
        {
          botId: "bot-1",
          name: "助手一号",
          selectedSkillSlugs: ["skill-a"],
          selectedMemoryIndices: [2, 5],
        },
        {
          botId: "bot-2",
          name: "助手二号",
        },
      ],
    },
    onProgress: (ev) => progressEvents.push(ev),
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(result.migratedModel, true);
  assert.equal(result.migratedInstructions, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.bots.length, 2);
  assert.equal(result.bots[0].ok, true);
  assert.equal(result.bots[1].ok, true);

  // Verify deterministic importIds and memory opt-in handling
  const commitCalls = calls.filter((c) =>
    c.url.endsWith("/api/sharing/import/commit"),
  );
  assert.equal(commitCalls.length, 2);
  assert.equal(
    commitCalls[0].body.importId,
    buildDeterministicImportId("bot-1", digest1),
  );
  assert.deepEqual(commitCalls[0].body.selectedMemoryIndices, [0, 1]);
  assert.equal(
    commitCalls[1].body.importId,
    buildDeterministicImportId("bot-2", digest2),
  );
  assert.deepEqual(commitCalls[1].body.selectedMemoryIndices, []);

  // Verify zero secret leakage in progress events or return value
  const serialized = JSON.stringify({ result, progressEvents });
  assert.ok(!serialized.includes(primaryApiKey));
  assert.ok(!serialized.includes(pooledApiKey));

  const lastProgress = progressEvents[progressEvents.length - 1];
  assert.equal(lastProgress.completed, 4);
  assert.equal(lastProgress.total, 4);
});

test("runLocalToCloudMigration falls back to /api/user-instructions on 404 and continues on individual failures", async () => {
  const leakedKey = "sk-should-be-redacted-4242";
  const zipGood = Buffer.from("PK\x03\x04GOOD-BOT");
  const digestGood = crypto.createHash("sha256").update(zipGood).digest("hex");
  const zipBlocked = Buffer.from("PK\x03\x04BLOCKED-BOT");

  const fetchImpl = async (url, init) => {
    const parsedBody =
      typeof init.body === "string" ? JSON.parse(init.body) : undefined;

    if (url.endsWith("/api/local/migration/export-model")) {
      return jsonResponse({
        connection: {
          provider: "openai",
          model: "gpt-4o",
          baseUrl: "https://api.openai.com/v1",
          useApiKey: true,
          apiKey: leakedKey,
        },
      });
    }
    if (url.endsWith("/api/admin/model-settings")) {
      // Simulate a buggy error response echoing the key
      return jsonResponse({ error: `Rejected key ${leakedKey}` }, 400);
    }
    if (url.endsWith("/api/settings/instructions")) {
      return jsonResponse({ error: "Not Found" }, 404);
    }
    if (url.endsWith("/api/user-instructions")) {
      if (init.method === "GET") {
        return jsonResponse({ instructions: "Fallback route instructions" });
      }
      return jsonResponse({ instructions: parsedBody.instructions });
    }
    if (url.endsWith("/api/sharing/export/zip")) {
      if (parsedBody.botId === "bot-blocked") {
        return binaryResponse(zipBlocked);
      }
      return binaryResponse(zipGood, 200, {
        "x-share-package-digest": digestGood,
      });
    }
    if (url.endsWith("/api/sharing/import/preview")) {
      const raw = Buffer.from(parsedBody.zipBase64, "base64");
      if (raw.equals(zipBlocked)) {
        return jsonResponse({
          preview: {
            blocked: true,
            safetyFindings: [
              { severity: "block", message: "包含敏感凭据片段" },
            ],
          },
        });
      }
      return jsonResponse({
        preview: { packageDigest: digestGood, blocked: false },
      });
    }
    if (url.endsWith("/api/sharing/import/commit")) {
      return jsonResponse({
        result: { bot: { id: "new-good-bot", name: "Good Bot" } },
      });
    }
    return jsonResponse({ error: "unexpected" }, 404);
  };

  const result = await runLocalToCloudMigration({
    localOrigin: "http://127.0.0.1:18431",
    localToken: "tok",
    targetOrigin: "http://127.0.0.1:18501",
    selection: {
      migrateModel: true,
      migrateInstructions: true,
      bots: [
        { botId: "bot-blocked", name: "被拦截机器人" },
        { botId: "bot-good", name: "正常机器人" },
      ],
    },
    fetchImpl,
  });

  assert.equal(result.ok, false);
  assert.equal(result.migratedModel, false);
  assert.equal(result.migratedInstructions, true);
  assert.equal(result.bots.length, 2);
  assert.equal(result.bots[0].ok, false);
  assert.match(result.bots[0].error, /安全扫描拦截/);
  assert.equal(result.bots[1].ok, true);
  assert.equal(result.bots[1].importedBotId, "new-good-bot");
  assert.equal(result.errors.length, 2);
  assert.ok(!JSON.stringify(result).includes(leakedKey));
  assert.ok(result.errors[0].includes("[REDACTED]"));
});

test("runLocalToCloudMigration omits pooledKeys when useApiKey is false and redacts auth headers on error paths", async () => {
  const localTok = "local-secret-tok-xyz987";
  const cookieVal = "session-secret-cookie-6543";
  const bearerVal = "bearer-secret-token-3210";
  let savedModelBody = null;

  const fetchImpl = async (url, init) => {
    const body =
      typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.endsWith("/api/local/migration/summary")) {
      return jsonResponse({ error: `bad local token ${localTok}` }, 401);
    }
    if (url.endsWith("/api/local/migration/export-model")) {
      return jsonResponse({
        connection: {
          provider: "openai",
          model: "llama3.2",
          baseUrl: "http://127.0.0.1:11434/v1",
          useApiKey: false,
          apiKey: "",
          pooledKeys: [{ id: "k1", label: "stale", apiKey: "sk-stale-1234" }],
        },
      });
    }
    if (url.endsWith("/api/admin/model-settings")) {
      savedModelBody = body;
      return jsonResponse({ config: body });
    }
    if (url.endsWith("/api/settings/instructions")) {
      if (init.method === "GET") {
        return jsonResponse({ instructions: "hi" });
      }
      return jsonResponse(
        { error: `auth failed for ${cookieVal} and ${bearerVal}` },
        403,
      );
    }
    if (url.endsWith("/api/sharing/export/zip")) {
      return jsonResponse({ error: `export failed ${localTok}` }, 500);
    }
    return jsonResponse({ error: "not found" }, 404);
  };

  await assert.rejects(
    fetchLocalMigrationSummary({
      localOrigin: "http://127.0.0.1:18431",
      localToken: localTok,
      fetchImpl,
    }),
    (err) => {
      assert.ok(!err.message.includes(localTok));
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    },
  );

  const res = await runLocalToCloudMigration({
    localOrigin: "http://127.0.0.1:18431",
    localToken: localTok,
    targetOrigin: "https://vps.example.test:8443",
    targetCookieHeader: `__Host-chisabot_session=${cookieVal}`,
    targetAuthHeader: `Bearer ${bearerVal}`,
    selection: {
      migrateModel: true,
      migrateInstructions: true,
      bots: [{ botId: "bot-err", name: "错误机器人" }],
    },
    fetchImpl,
  });

  assert.equal(res.migratedModel, true);
  assert.equal(savedModelBody.useApiKey, false);
  assert.equal("pooledKeys" in savedModelBody, false);
  assert.equal("apiKey" in savedModelBody, false);

  const serialized = JSON.stringify(res);
  assert.ok(!serialized.includes(localTok));
  assert.ok(!serialized.includes(cookieVal));
  assert.ok(!serialized.includes(bearerVal));
  assert.ok(serialized.includes("[REDACTED]"));
});
