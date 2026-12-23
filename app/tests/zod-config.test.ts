import { describe, expect, test } from "bun:test";
import { z } from "zod";
import * as z4 from "zod/v4";
import "../src/lib/zod-config";

describe("zod CSP-safe configuration", () => {
  test("disables JIT through the shared global config", () => {
    expect(z.config().jitless).toBe(true);
    expect(z4.config().jitless).toBe(true);
  });

  test("object parsing still works without JIT", () => {
    const schema = z.object({
      name: z.string(),
      count: z.number().int(),
    });
    expect(schema.parse({ name: "chisa", count: 2 })).toEqual({
      name: "chisa",
      count: 2,
    });
    expect(schema.safeParse({ name: "chisa", count: 1.5 }).success).toBe(false);
  });
});
