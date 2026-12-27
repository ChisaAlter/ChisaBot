import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AgentActor } from "../src/agents/profile-types";
import type { AppVariables } from "../src/auth/guards";
import { createChatHistoryImportRoutes } from "../src/conversations/history-import-routes";
import type { ChatHistoryImportService } from "../src/conversations/history-import-service";
import { pickOwnedDefaultBot } from "../src/devices/companion-bridge";

describe("ownership routing: organization context and default bot", () => {
  test("history import routes keep the actor's organizationId for Bot access filtering", async () => {
    const seen: AgentActor[] = [];
    const app = new Hono<{ Variables: AppVariables }>();
    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", {
        id: "user-alice",
        role: "user",
        name: "Alice",
        email: "alice@example.com",
        organizationId: "org-a",
      });
      await next();
    };
    app.route(
      "/api/conversations/import",
      createChatHistoryImportRoutes({
        requireUser,
        service: {
          previewImport: async (actor: AgentActor) => {
            seen.push(actor);
            return {
              format: "claude",
              conversations: [],
              duplicates: [],
            };
          },
        } as unknown as ChatHistoryImportService,
      }),
    );
    const form = new FormData();
    form.append(
      "file",
      new File([JSON.stringify([])], "conversations.json", {
        type: "application/json",
      }),
    );
    const res = await app.request("/api/conversations/import/preview", {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    expect(seen[0]?.organizationId).toBe("org-a");
  });

  test("default bot fallback picks the user's own bot, not another user's public bot", () => {
    const profiles = [
      { id: "public-by-bob", ownerUserId: "user-bob" },
      { id: "team-shared", ownerUserId: null },
      { id: "alice-own", ownerUserId: "user-alice" },
    ];
    expect(pickOwnedDefaultBot(profiles, "user-alice")).toBe("alice-own");
    expect(
      pickOwnedDefaultBot(
        profiles.filter((p) => p.id !== "alice-own"),
        "user-alice",
      ),
    ).toBeUndefined();
  });
});
