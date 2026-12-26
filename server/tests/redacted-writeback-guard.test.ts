import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createSpeechSettingsStore } from "../src/audio/speech-settings";
import { createMediaModels } from "../src/chat-files/media-models";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  assertNotRedactedWriteback,
  MIN_SECRET_WRITEBACK_LENGTH,
  RedactedWritebackError,
} from "../src/lib/redacted-writeback-guard";
import { createVault } from "../src/vault/service";
import { createWebSearchSettingsStore } from "../src/web/search-settings";

/**
 * OpenBot #41957 借鉴（只借思路）：脱敏读取路径的派生值不能写回覆盖真值。
 * 覆盖：guard 单元行为（hint 碰撞/过短/正常值/例外）、以及端到端写路径
 * （联网搜索/语音/媒体模型/保险箱）在把视图 hint 回填时拒绝保存、真密钥不受影响。
 */

const ENCRYPTION_KEY = "test-encryption-key-32-bytes-long!!";

/** 假密钥一律运行时拼接：源码里不出现连续字面量，避开 leak 扫描静态命中（#980 惯例）。 */
const fakeKey = (...segments: string[]) => segments.join("-");

describe("redacted-writeback guard unit", () => {
  test("rejects exact hint writeback and too-short values, accepts real keys", () => {
    expect(() =>
      assertNotRedactedWriteback("x9yz", "x9yz", "测试密钥"),
    ).toThrow(RedactedWritebackError);
    expect(() => assertNotRedactedWriteback("abc", "", "测试密钥")).toThrow(
      /太短/,
    );
    expect(() =>
      assertNotRedactedWriteback(
        fakeKey("sk", "real", "key", "abcdef123456"),
        "3456",
        "测试密钥",
      ),
    ).not.toThrow();
    // vault 例外：跳过最小长度但保留 hint 碰撞
    expect(() =>
      assertNotRedactedWriteback("short", "", "保险箱值", { minLength: false }),
    ).not.toThrow();
    expect(() =>
      assertNotRedactedWriteback("x9yz", "x9yz", "保险箱值", {
        minLength: false,
      }),
    ).toThrow(RedactedWritebackError);
  });

  test("hint equality only triggers for non-empty hints", () => {
    // 没有已存 hint 时 4 字符值只按长度拒绝，不是 hint 碰撞
    expect(() => assertNotRedactedWriteback("abcd", "", "k")).toThrow(/太短/);
    expect(
      MIN_SECRET_WRITEBACK_LENGTH,
      "min length is the floor below which no real key can exist",
    ).toBe(8);
  });
});

describe("redacted-writeback end-to-end write paths", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    // chisabot_image_settings 由 chat-files/service.ts 在真实启动时建表，不归迁移管——测试里补上。
    await handle.db.$client.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_image_settings (
        id text PRIMARY KEY DEFAULT 'default',
        enabled boolean NOT NULL DEFAULT false,
        provider text NOT NULL DEFAULT 'minimax',
        base_url text NOT NULL DEFAULT '',
        model text NOT NULL DEFAULT '',
        edit_model text NOT NULL DEFAULT '',
        api_key text,
        key_hint text NOT NULL DEFAULT '',
        updated_at timestamptz,
        updated_by text
      );
    `);
  });

  test("web search settings: writing back the stored hint is refused, real key kept", async () => {
    const store = createWebSearchSettingsStore(handle.db, {
      encryptionKey: ENCRYPTION_KEY,
    });
    await store.ensure();
    const realKey = fakeKey("brave", "real", "key", "abcdef1234567890");
    const saved = await store.save("owner", {
      defaultProvider: "builtin",
      fallbackToBuiltin: false,
      providers: {
        brave: {
          baseUrl: "https://api.search.brave.com/res/v1/web/search",
          apiKey: realKey,
        },
      },
    });
    const hint = saved.providers.brave?.keyHint ?? "";
    expect(hint).toBe(realKey.slice(-4));
    expect(hint.length).toBe(4);

    // 脚本把视图里的 hint 原样回填：必须拒绝，真密钥不受影响
    await expect(
      store.save("owner", {
        defaultProvider: "builtin",
        fallbackToBuiltin: false,
        providers: {
          brave: {
            baseUrl: "https://api.search.brave.com/res/v1/web/search",
            apiKey: hint,
          },
        },
      }),
    ).rejects.toThrow(/脱敏摘要/);

    const after = await store.save("owner", {
      defaultProvider: "builtin",
      fallbackToBuiltin: false,
    });
    expect(after.providers.brave?.keySource).toBe("saved");
    expect(after.providers.brave?.keyHint).toBe(hint);
  });

  test("speech settings: writing back the stored ASR hint is refused", async () => {
    const store = createSpeechSettingsStore(handle.db, {
      encryptionKey: ENCRYPTION_KEY,
    });
    await store.ensure();
    const realKey = fakeKey("asr", "real", "key", "abcdef1234567890");
    const ttsSlot = {
      enabled: false,
      provider: "openai" as const,
      baseUrl: "",
      model: "",
      voice: "",
    };
    const saved = await store.save("owner", {
      asr: {
        enabled: true,
        baseUrl: "https://api.example.com/asr",
        model: "paraformer",
        apiKey: realKey,
      },
      tts: ttsSlot,
    });
    const hint = saved.asrKeyHint ?? "";
    expect(hint).toBe(realKey.slice(-4));

    await expect(
      store.save("owner", {
        asr: {
          enabled: true,
          baseUrl: "https://api.example.com/asr",
          model: "paraformer",
          apiKey: hint,
        },
        tts: ttsSlot,
      }),
    ).rejects.toThrow(/脱敏摘要/);
  });

  test("media models image default: writing back the stored hint is refused", async () => {
    const media = createMediaModels(handle.db, {
      encryptionKey: ENCRYPTION_KEY,
    });
    await media.ensure();
    const realKey = fakeKey("img", "real", "key", "abcdef1234567890");
    const view = await media.saveImageDefault("owner", {
      enabled: true,
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-image-1",
      editModel: "",
      apiKey: realKey,
    });
    const hint = view.keyHint ?? "";
    expect(hint).toBe(realKey.slice(-4));

    await expect(
      media.saveImageDefault("owner", {
        enabled: true,
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-image-1",
        editModel: "",
        apiKey: hint,
      }),
    ).rejects.toThrow(/脱敏摘要|太短/);
  });

  test("vault: writing back the stored hint is refused, short real secrets still accepted", async () => {
    const vault = createVault(handle.db, {
      encryptionKey: ENCRYPTION_KEY,
    });
    await vault.ensure();
    const realSecret = fakeKey("vault", "real", "secret", "abcdef123456");
    const saved = await vault.save("owner", {
      name: "my-api-token",
      label: "我的令牌",
      domains: ["example.com"],
      value: realSecret,
    });
    expect(saved.hint).toBe(realSecret.slice(-4));

    // hint 回填被拒
    await expect(
      vault.save("owner", {
        name: "my-api-token",
        label: "我的令牌",
        domains: ["example.com"],
        value: realSecret.slice(-4),
      }),
    ).rejects.toThrow(/脱敏摘要/);

    // 保险箱可存任意长度密码：短于 8 字符但不是 hint 碰撞的值依然接受
    const short = await vault.save("owner", {
      name: "pin-code",
      label: "四位 PIN",
      domains: ["example.com"],
      value: "1357",
    });
    expect(short.hint).toBe("");
  });

  test("a fresh full-length key always saves and rotates the hint", async () => {
    const store = createWebSearchSettingsStore(handle.db, {
      encryptionKey: ENCRYPTION_KEY,
    });
    await store.ensure();
    const first = fakeKey("bocha", "key", "aaaaaaaabbbb1111");
    await store.save("owner", {
      defaultProvider: "builtin",
      providers: {
        bocha: {
          baseUrl: "https://api.bocha.example.com/v1/search",
          apiKey: first,
        },
      },
    });
    const second = fakeKey("bocha", "key", "ccccccccdddd2222");
    const rotated = await store.save("owner", {
      defaultProvider: "builtin",
      providers: {
        bocha: {
          baseUrl: "https://api.bocha.example.com/v1/search",
          apiKey: second,
        },
      },
    });
    expect(rotated.providers.bocha?.keyHint).toBe(second.slice(-4));
  });
});
