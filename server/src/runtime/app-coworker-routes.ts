import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { MAX_IMAGE_BYTES } from "../../../shared/attachments";
import { computerAccessCheck } from "../agents/computer-access";
import {
  type BotLifecycleServices,
  createBotLifecycleRoutes,
} from "../agents/lifecycle-routes";
import type { BotAccessCheck } from "../agents/profile-policy";
import type { AgentProfileStore } from "../agents/profile-store";
import { createApprovalRoutes } from "../approvals/routes";
import type { ApprovalService } from "../approvals/service";
import type { AppVariables } from "../auth/guards";
import {
  createAttachmentRoutes,
  createChannelAttachmentRoutes,
} from "../channels/attachments";
import { createGroupRoutes, type GroupConversations } from "../channels/group";
import type { Database } from "../db/client";
import { createPasswordRoutes, createSignInRoutes } from "../passwords/routes";
import type { SignInService } from "../passwords/service";
import type { ResponsibilityBindingStore } from "../responsibilities/bindings";
import type { ResponsibilityEngine } from "../responsibilities/engine";
import { createGithubResponsibilityRoutes } from "../responsibilities/github";
import { createResponsibilityRoutes } from "../responsibilities/routes";
import type { TriggerStore } from "../responsibilities/triggers";
import type { ResponsibilityStore } from "../responsibilities/types";

export type CoworkerRouteDeps = {
  approvals?: ApprovalService;
  passwords?: SignInService;
  responsibilities?: {
    store: ResponsibilityStore;
    engine: ResponsibilityEngine;
    bindings: ResponsibilityBindingStore;
    triggers?: {
      store: TriggerStore;
      emailDomain: string | null;
      ingressRoutes: Hono;
      emailRoutes: Hono | null;
    };
  };
  lifecycle?: BotLifecycleServices;
  groups?: GroupConversations;
};

/** Mounts attachment upload/download routes and coworker domain route groups onto the Hono app. */
export function mountAttachmentAndCoworkerRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: {
    requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
    canUseBot: BotAccessCheck;
    agentProfileStore?: AgentProfileStore;
    attachmentDatabase?: Database;
    uploadBodyLimitBytes: number;
    attachmentsUserQuotaBytes?: number;
    coworker?: CoworkerRouteDeps;
  },
) {
  const {
    requireUser,
    canUseBot,
    agentProfileStore,
    attachmentDatabase,
    uploadBodyLimitBytes,
    attachmentsUserQuotaBytes,
    coworker,
  } = deps;

  if (attachmentDatabase) {
    const channelAttachments = new Hono<{ Variables: AppVariables }>();
    channelAttachments.post(
      "/:channelId/attachments",
      bodyLimit({
        maxSize: uploadBodyLimitBytes,
        onError: (context) =>
          context.json(
            {
              error: `上传的文件太大（上限 ${(MAX_IMAGE_BYTES / (1024 * 1024)).toFixed(0)}MB）。请压缩或截一部分再发。`,
            },
            413,
          ),
      }),
    );
    channelAttachments.route(
      "/",
      createChannelAttachmentRoutes(attachmentDatabase, requireUser, {
        ...(attachmentsUserQuotaBytes !== undefined
          ? { userQuotaBytes: attachmentsUserQuotaBytes }
          : {}),
      }),
    );
    app.route("/api/channels", channelAttachments);
    app.route(
      "/api/attachments",
      createAttachmentRoutes(attachmentDatabase, requireUser),
    );
  }

  if (coworker?.lifecycle)
    app.route(
      "/api/bots",
      createBotLifecycleRoutes(coworker.lifecycle, requireUser),
    );
  if (coworker?.groups)
    app.route(
      "/api/groups",
      createGroupRoutes(coworker.groups, requireUser, { requireAdmin: false }),
    );
  if (coworker?.approvals)
    app.route(
      "/api/approvals",
      createApprovalRoutes(coworker.approvals, requireUser),
    );
  if (coworker?.passwords) {
    app.route(
      "/api/sign-in-requests",
      createSignInRoutes(
        coworker.passwords,
        requireUser,
        agentProfileStore ? computerAccessCheck(agentProfileStore) : canUseBot,
      ),
    );
    app.route(
      "/api/passwords",
      createPasswordRoutes(coworker.passwords, requireUser),
    );
  }
  if (coworker?.responsibilities) {
    const { store, engine, bindings } = coworker.responsibilities;
    app.route(
      "/api/responsibilities",
      createResponsibilityRoutes(
        store,
        engine,
        requireUser,
        bindings,
        coworker.responsibilities.triggers,
      ),
    );
    if (coworker.responsibilities.triggers) {
      app.route(
        "/api/events/triggers",
        coworker.responsibilities.triggers.ingressRoutes,
      );
      if (coworker.responsibilities.triggers.emailRoutes)
        app.route(
          "/api/events/email",
          coworker.responsibilities.triggers.emailRoutes,
        );
    }
    app.route(
      "/api/events/github",
      createGithubResponsibilityRoutes({
        bindingFor: bindings.githubBindingFor,
        ingest: (event) => engine.ingest(event),
      }),
    );
  }
}
