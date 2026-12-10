import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import {
  ActionRefusedError,
  type ComputerGateway,
  ComputerUnavailableError,
} from "../src/computer/gateway";
import type { PolicyStore } from "../src/computer/policy-store";
import {
  createComputerRoutes,
  resolveWorkspaceUploadPath,
  WORKSPACE_UPLOAD_MAX_BYTES,
} from "../src/computer/routes";

function createStubApp(options: {
  canUse?: boolean;
  writeBytes?: ComputerGateway["writeBytes"];
}) {
  const actor: AppVariables["actor"] = {
    id: "user-1",
    email: "alice@example.com",
    name: "Alice",
    role: "user",
  };
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", actor);
    await next();
  };
  const policyStore = {
    get: () => ({ rules: [] }),
    set: async () => ({ rules: [] }),
  } as unknown as PolicyStore;

  const gateway = {
    provider: { isolation: "per-bot" },
    ...(options.writeBytes ? { writeBytes: options.writeBytes } : {}),
  } as unknown as ComputerGateway;

  return createComputerRoutes(
    gateway,
    policyStore,
    requireUser,
    async () => options.canUse ?? true,
  );
}

describe("resolveWorkspaceUploadPath", () => {
  test("resolves root and nested relative directories", () => {
    expect(resolveWorkspaceUploadPath("", "report.csv")).toEqual({
      ok: true,
      path: "report.csv",
    });
    expect(resolveWorkspaceUploadPath(".", "report.csv")).toEqual({
      ok: true,
      path: "report.csv",
    });
    expect(resolveWorkspaceUploadPath("/workspace", "report.csv")).toEqual({
      ok: true,
      path: "report.csv",
    });
    expect(resolveWorkspaceUploadPath("reports/q3/", "季度汇总.csv")).toEqual({
      ok: true,
      path: "reports/q3/季度汇总.csv",
    });
  });

  test("rejects traversal, absolute paths, and invalid filenames", () => {
    expect(resolveWorkspaceUploadPath("../etc", "passwd").ok).toBe(false);
    expect(resolveWorkspaceUploadPath("/etc", "passwd").ok).toBe(false);
    expect(resolveWorkspaceUploadPath("reports/../../tmp", "a.txt").ok).toBe(
      false,
    );
    expect(resolveWorkspaceUploadPath("", "../escape.txt").ok).toBe(false);
    expect(resolveWorkspaceUploadPath("", "sub/file.txt").ok).toBe(false);
    expect(resolveWorkspaceUploadPath("", "   ").ok).toBe(false);
  });
});

describe("POST /:botId/files/upload", () => {
  test("delegates binary upload to gateway.writeBytes with target directory", async () => {
    const calls: Array<{
      botId: string;
      actorId: string;
      path: string;
      base64: string;
    }> = [];
    const app = createStubApp({
      writeBytes: async (botId, actor, input) => {
        calls.push({
          botId,
          actorId: actor.id,
          path: input.path,
          base64: input.base64,
        });
        return {
          path: input.path,
          bytes: Buffer.from(input.base64, "base64").byteLength,
        };
      },
    });

    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const form = new FormData();
    form.set("directory", "uploads/images");
    form.set("file", new File([payload], "chart.png", { type: "image/png" }));

    const response = await app.request("/bot-1/files/upload", {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(200);
    const json = (await response.json()) as { path: string; bytes: number };
    expect(json).toEqual({
      path: "uploads/images/chart.png",
      bytes: payload.byteLength,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      botId: "bot-1",
      actorId: "user-1",
      path: "uploads/images/chart.png",
      base64: Buffer.from(payload).toString("base64"),
    });
  });

  test("enforces canUseBot access check", async () => {
    const app = createStubApp({
      canUse: false,
      writeBytes: async (_botId, _actor, input) => ({
        path: input.path,
        bytes: 0,
      }),
    });
    const form = new FormData();
    form.set("file", new File(["hello"], "note.txt"));
    const response = await app.request("/bot-other/files/upload", {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(404);
  });

  test("rejects missing file or path traversal with 400", async () => {
    const app = createStubApp({
      writeBytes: async (_botId, _actor, input) => ({
        path: input.path,
        bytes: 0,
      }),
    });

    const missing = new FormData();
    const resMissing = await app.request("/bot-1/files/upload", {
      method: "POST",
      body: missing,
    });
    expect(resMissing.status).toBe(400);

    const traversal = new FormData();
    traversal.set("directory", "../../etc");
    traversal.set("file", new File(["x"], "a.txt"));
    const resTraversal = await app.request("/bot-1/files/upload", {
      method: "POST",
      body: traversal,
    });
    expect(resTraversal.status).toBe(400);
  });

  test("rejects files over 25 MB with 413", async () => {
    const app = createStubApp({
      writeBytes: async (_botId, _actor, input) => ({
        path: input.path,
        bytes: 0,
      }),
    });
    const huge = new Uint8Array(WORKSPACE_UPLOAD_MAX_BYTES + 1);
    const form = new FormData();
    form.set("file", new File([huge], "too-big.bin"));
    const response = await app.request("/bot-1/files/upload", {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(413);
    const json = (await response.json()) as { error: string };
    expect(json.error).toContain("25 MB");
  });

  test("propagates gateway policy denial as 403 and computer unavailable as 503", async () => {
    const refusedApp = createStubApp({
      writeBytes: async () => {
        throw new ActionRefusedError(
          "Blocked by workspace policy",
          "deny-secrets",
        );
      },
    });
    const form1 = new FormData();
    form1.set("file", new File(["SECRET=1"], ".env"));
    const res403 = await refusedApp.request("/bot-1/files/upload", {
      method: "POST",
      body: form1,
    });
    expect(res403.status).toBe(403);
    expect(await res403.json()).toEqual({
      error: "Blocked by workspace policy",
      rule: "deny-secrets",
    });

    const unavailableApp = createStubApp({
      writeBytes: async () => {
        throw new ComputerUnavailableError("Computer is not running");
      },
    });
    const form2 = new FormData();
    form2.set("file", new File(["hello"], "hello.txt"));
    const res503 = await unavailableApp.request("/bot-1/files/upload", {
      method: "POST",
      body: form2,
    });
    expect(res503.status).toBe(503);
  });
});
