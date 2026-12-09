import { describe, expect, test } from "bun:test";
import ts from "typescript";
import { findDeprecatedZodV3Violations } from "../../scripts/check-arch";
import { sourceInputSchema } from "../../shared/task-center";
import {
  createGroupConversations,
  type GroupStore,
} from "../src/channels/group";
import { httpUrl } from "../src/chat-files/media-models";

describe("Zod v4 migration runtime parity", () => {
  test("sourceInputSchema.partial() accepts partial fields and rejects unknown keys", () => {
    const partialSchema = sourceInputSchema.partial();

    const ok = partialSchema.safeParse({
      label: "  Daily Inbox  ",
      intervalMinutes: 30,
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.label).toBe("Daily Inbox");
      expect(ok.data.intervalMinutes).toBe(30);
    }

    const unknownKey = partialSchema.safeParse({
      label: "Daily Inbox",
      unexpectedField: true,
    });
    expect(unknownKey.success).toBe(false);
  });

  test("group addMember trims padded emails before validation and rejects invalid emails", async () => {
    const added: Array<{ channelId: string; email: string }> = [];
    const store = {
      order: async () => [],
      addMember: async (channelId: string, email: string) => {
        added.push({ channelId, email });
        return { userId: "user-2" };
      },
    } as unknown as GroupStore;

    const groups = createGroupConversations({
      store,
      queue: {} as never,
      owner: "owner-1",
      roster: async () => [{ id: "bot-1", name: "Bot" }],
      runTurn: async () => {
        throw new Error("not used");
      },
      caps: {} as never,
      mayAddress: async () => true,
      auditStore: {} as never,
    });

    const result = await groups.addMember("owner-1", "chan-1", {
      email: "  alice@example.com  ",
    });
    expect(result).toEqual({ userId: "user-2" });
    expect(added).toEqual([
      { channelId: "chan-1", email: "alice@example.com" },
    ]);

    await expect(
      groups.addMember("owner-1", "chan-1", { email: "  not-an-email  " }),
    ).rejects.toThrow();
  });

  test("httpUrl trims padded URLs and preserves both custom Chinese error messages", () => {
    const ok = httpUrl.safeParse("  https://api.example.com/v1  ");
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data).toBe("https://api.example.com/v1");
    }

    const notUrl = httpUrl.safeParse("  not-a-valid-url  ");
    expect(notUrl.success).toBe(false);
    if (!notUrl.success) {
      expect(notUrl.error.issues[0]?.message).toBe(
        "接口地址要写成 https://… 这样的网址",
      );
    }

    const nonHttp = httpUrl.safeParse("  ftp://files.example.com/model  ");
    expect(nonHttp.success).toBe(false);
    if (!nonHttp.success) {
      expect(nonHttp.error.issues[0]?.message).toBe(
        "接口地址要以 http:// 或 https:// 开头",
      );
    }
  });
});

describe("check-arch Rule 9 (no-deprecated-zod-v3)", () => {
  const checkSnippet = (code: string, filename = "server/src/sample.ts") => {
    const sf = ts.createSourceFile(
      filename,
      code,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    return findDeprecatedZodV3Violations(sf, filename);
  };

  test("flags deprecated Zod v3 method calls", () => {
    const violations = checkSnippet(`
      import { z } from "zod";
      const a = z.object({ x: z.string() }).strict();
      const b = z.object({ x: z.string() }).passthrough();
      const c = z.string().uuid();
      const d = z.string().url();
      const e = z.string().trim().email();
      const f = z.string().datetime({ offset: true });
    `);
    expect(violations.map((v) => v.message)).toEqual([
      'Deprecated Zod v3 method ".strict()" is forbidden; use z.strictObject(...)',
      'Deprecated Zod v3 method ".passthrough()" is forbidden; use z.looseObject(...)',
      'Deprecated Zod v3 method ".uuid()" is forbidden; use z.uuid(...)',
      'Deprecated Zod v3 method ".url()" is forbidden; use z.url(...)',
      'Deprecated Zod v3 method ".email()" is forbidden; use z.email(...)',
      'Deprecated Zod v3 method ".datetime()" is forbidden; use z.iso.datetime(...)',
    ]);
  });

  test("flags derived .strict() even without a direct zod import", () => {
    const violations = checkSnippet(`
      import { sourceInputSchema } from "./shared";
      const patch = sourceInputSchema.partial().strict();
    `);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain(".strict()");
  });

  test("allows native Zod v4 APIs and non-Zod .url() calls such as Playwright page.url()", () => {
    const violations = checkSnippet(`
      import { z } from "zod";
      const ok = z.strictObject({
        id: z.uuid(),
        email: z.string().trim().pipe(z.email().max(320)),
        endpoint: z.url().max(500),
        at: z.iso.datetime({ offset: true }),
      });
      const loose = z.looseObject({ extra: z.string().optional() });
      function readPage(page: { url(): string }) {
        return page.url();
      }
    `);
    expect(violations).toEqual([]);
  });
});
