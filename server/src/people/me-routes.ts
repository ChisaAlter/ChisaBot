import { Hono, type MiddlewareHandler } from "hono";
import { type AuditStore, recordAuditEvent } from "../audit";
import type { AppVariables } from "../auth/guards";
import {
  INSTRUCTIONS_LIMIT,
  InstructionsTooLongError,
  type UserInstructionsStore,
} from "../user-instructions";
import {
  type OnboardingStore,
  parseProfileInput,
  profileNeedsSetup,
} from "./onboarding";

export function createMeRoutes(options: {
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  jsonWriteBodyLimit: MiddlewareHandler;
  onboardingStore?: OnboardingStore;
  userInstructions?: UserInstructionsStore;
  auditStore?: AuditStore;
}) {
  const {
    requireUser,
    jsonWriteBodyLimit,
    onboardingStore,
    userInstructions,
    auditStore,
  } = options;
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/api/me", requireUser, async (context) => {
    const actor = context.var.actor;
    let profile: { name: string | null; image: string | null } | null = null;
    try {
      profile = (await onboardingStore?.profile?.(actor.id)) ?? null;
    } catch {
      profile = null;
    }
    const name = profile?.name ?? actor.name ?? null;
    const image = profile?.image ?? actor.image ?? null;
    return context.json({
      user: {
        ...actor,
        name,
        image,
        profileNeedsSetup: profileNeedsSetup({ name, image }, actor.email),
        onboarding: onboardingStore
          ? await onboardingStore.status(context.var.actor.id)
          : null,
      },
    });
  });

  routes.patch(
    "/api/me/profile",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      if (!onboardingStore)
        return context.json({ error: "个人资料不可用。" }, 503);
      const parsed = parseProfileInput(
        await context.req.json().catch(() => undefined),
      );
      if (!parsed.ok) return context.json({ error: parsed.error }, 400);
      const current = await onboardingStore.profile(context.var.actor.id);
      const next = {
        name: parsed.value.name ?? current.name,
        image:
          parsed.value.image === undefined ? current.image : parsed.value.image,
      };
      await onboardingStore.setProfile(context.var.actor.id, next);
      return context.json({ profile: next });
    },
  );

  routes.post(
    "/api/me/onboarding",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      if (!onboardingStore) {
        return context.json({ error: "Onboarding is not available." }, 503);
      }

      const body = (await context.req.json().catch(() => undefined)) as
        | { step?: unknown; completed?: unknown }
        | undefined;

      if (body?.completed === true) {
        await onboardingStore.complete(context.var.actor.id);
      } else if (
        typeof body?.step === "number" &&
        Number.isInteger(body.step) &&
        body.step >= 0 &&
        body.step <= 2_147_483_647
      ) {
        await onboardingStore.setStep(context.var.actor.id, body.step);
      } else {
        return context.json(
          { error: "Send the step to move to, or completed: true." },
          400,
        );
      }

      return context.json({
        onboarding: await onboardingStore.status(context.var.actor.id),
      });
    },
  );

  routes.get("/api/settings/instructions", requireUser, async (context) => {
    if (!userInstructions) {
      return context.json(
        { error: "Standing instructions are not available." },
        503,
      );
    }

    return context.json({
      instructions: (await userInstructions.read(context.var.actor.id)) ?? "",
    });
  });

  routes.put(
    "/api/settings/instructions",
    requireUser,
    jsonWriteBodyLimit,
    async (context) => {
      if (!userInstructions) {
        return context.json(
          { error: "Standing instructions are not available." },
          503,
        );
      }

      const body = (await context.req.json().catch(() => undefined)) as
        | { instructions?: unknown }
        | undefined;

      if (typeof body?.instructions !== "string") {
        return context.json({ error: "Send the instructions to save." }, 400);
      }

      let saved: string;
      try {
        saved = await userInstructions.write(
          context.var.actor.id,
          body.instructions,
        );
      } catch (error) {
        if (error instanceof InstructionsTooLongError) {
          return context.json({ error: error.message }, 400);
        }
        throw error;
      }

      if (auditStore) {
        await recordAuditEvent(auditStore, {
          eventType: "configuration.changed",
          targetType: "user_instructions",
          targetId: context.var.actor.id,
          actorUserId: context.var.actor.id,
          payload: {
            change:
              saved === "" ? "instructions_cleared" : "instructions_saved",
            characters: saved.length,
            limit: INSTRUCTIONS_LIMIT,
          },
        });
      }

      return context.json({ instructions: saved });
    },
  );

  return routes;
}
