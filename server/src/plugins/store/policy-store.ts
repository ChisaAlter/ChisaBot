import {
  type ApprovalGate,
  currentApprovalContext,
} from "../../approvals/types";
import type { AuditInitiator } from "../../audit";
import {
  type ActionPolicy,
  evaluateActionPolicy,
  type PolicyContext,
  policyInitiator,
} from "../../computer/policy";
import type { CheckPrivateShare } from "../../proactive/private-share";
import { accessFor, type ServerAccess } from "../access";
import { type CatalogueEntry, classifyTool } from "../catalogue";
import { VERSION_ARG } from "../composio";
import { inspectToolArguments } from "../content-governance";
import { shareTargetOf } from "../share-target";
import type { PluginAuditStore } from "./audit-store";
import {
  CustomServerRefusedError,
  PluginRefusedError,
  reachedAsFor,
  toolNameFor,
  withoutEmptyOptionals,
} from "./types";

export type PluginPolicyStoreDeps = {
  policy: () => ActionPolicy;
  audit: PluginAuditStore;
  privateShareCheck?: CheckPrivateShare;
  approvalGate?: ApprovalGate;
};

export type EvaluatedToolCall =
  | { replay: { text: string; isError: boolean } }
  | {
      effect: "read" | "write";
      vendorArgs: Record<string, unknown>;
      decided: Record<string, unknown>;
      approval: Awaited<ReturnType<ApprovalGate>> | undefined;
    };

/**
 * Policy layer (Layer 2): evaluates structural action policy, argument content governance,
 * private-share consent, approval gates, and server admission invariants.
 * Physically separated from grant persistence (`grant-store.ts`) and vendor execution.
 */
export function createPluginPolicyStore(deps: PluginPolicyStoreDeps) {
  const { policy, audit, privateShareCheck, approvalGate } = deps;

  return {
    /** Refuses overwriting a brokered server row, whose URL is the sole record of its app slug. */
    requireNotBrokered(
      serverId: string,
      existing:
        | { provenance: string; url: string; authScheme: string | null }
        | undefined,
    ): void {
      if (!existing) return;
      if (accessFor(existing, null).credential !== "brokered") return;
      throw new CustomServerRefusedError(
        `${serverId} is a Composio app this deployment has enabled, and people may have connected their accounts to it. Remove the app first — which ends those accounts at Composio — and the name is then free.`,
      );
    },

    /**
     * Evaluates a granted tool call through policy, content governance, private-share check,
     * and approval gate. Always audits refusals before throwing.
     */
    async evaluateToolCall(input: {
      ref: string;
      serverId: string;
      toolName: string;
      args: Record<string, unknown>;
      botId: string;
      actorId: string;
      auditActor: string;
      credentialActorId?: string;
      initiator?: AuditInitiator;
      row: { url: string };
      entry: CatalogueEntry | null;
      access: ServerAccess;
      advertised: {
        name: string;
        inputSchema: unknown;
        effect: string | null;
        destructive: boolean;
        version: string | null;
      }[];
    }): Promise<EvaluatedToolCall> {
      const {
        ref,
        serverId,
        toolName,
        botId,
        actorId,
        auditActor,
        credentialActorId,
        initiator,
        row,
        entry,
        access,
        advertised,
      } = input;

      const effect = classifyTool(
        entry,
        toolName,
        advertised.length > 0,
        advertised[0]?.effect,
      );

      const args = withoutEmptyOptionals(
        input.args,
        advertised[0]?.inputSchema as Record<string, unknown> | undefined,
      );

      // Unconditionally strip model-supplied reserved `__version` before merging recorded version.
      const { [VERSION_ARG]: _dropped, ...modelArgs } = args;
      const vendorArgs = advertised[0]?.version
        ? { ...modelArgs, [VERSION_ARG]: advertised[0].version }
        : modelArgs;

      // Neutral non-MCP fields prevent browser/shell rules from failing closed on unbound vars.
      const context: PolicyContext = {
        tool: { name: toolNameFor(ref) },
        bot: { id: botId },
        actor: { id: actorId },
        page: { url: "", host: "" },
        element: { ref: "", role: "", name: "", type: "" },
        key: "",
        file: { path: "", name: "", extension: "" },
        command: "",
        intent: effect === "write" ? "write_tool" : "read_tool",
        mcp: { server: serverId, tool: toolName, effect },
        initiator: policyInitiator(initiator),
      };

      const verdict = evaluateActionPolicy(policy(), context);

      const decided = {
        actor: auditActor,
        bot: botId,
        server: serverId,
        tool: toolName,
        effect,
        reachedAs: reachedAsFor(access, credentialActorId ?? actorId),
        decision: {
          allowed: verdict.allowed,
          mode: verdict.mode,
          rule: verdict.matched,
          source: verdict.source,
          carriedOut: verdict.forward,
        },
      };

      // Audit on policy refusal (including dry-run where forward=true).
      if (!verdict.allowed) {
        await audit.recordCallRejected({
          ref,
          initiator,
          payload: decided,
        });
      }
      if (!verdict.forward) {
        throw new PluginRefusedError(verdict.reason, verdict.matched);
      }

      // Inspect the exact `vendorArgs` object that will leave this deployment.
      const contentDecision = inspectToolArguments(vendorArgs);
      if (!contentDecision.safe) {
        await audit.recordCallRejected({
          ref,
          initiator,
          payload: {
            ...decided,
            decision: { ...decided.decision, carriedOut: false },
            refusal: "sensitive_tool_arguments",
            contentInspection: {
              reason: contentDecision.reason,
              findings: contentDecision.findings,
            },
          },
        });
        throw new PluginRefusedError(
          contentDecision.reason === "sensitive_content"
            ? "The tool call was refused because its arguments contain credential material."
            : "The tool call was refused because its arguments could not be inspected safely.",
          null,
        );
      }

      // Owner permission check before writes that share content to other people.
      const share =
        effect === "write" && privateShareCheck
          ? shareTargetOf(serverId, toolName, vendorArgs)
          : null;
      if (share && privateShareCheck) {
        const shareVerdict = await privateShareCheck({
          ownerUserId: actorId,
          botId,
          audience: share.audience,
          content: share.content,
          origin: { kind: "unknown" },
        });
        if (shareVerdict.status !== "allowed") {
          await audit.recordCallRejected({
            ref,
            initiator,
            payload: {
              ...decided,
              decision: { ...decided.decision, carriedOut: false },
              refusal:
                shareVerdict.status === "pending"
                  ? "private_share_pending"
                  : "private_share_denied",
            },
          });
          if (shareVerdict.status === "pending" && currentApprovalContext()) {
            throw shareVerdict.suspension;
          }
          throw new PluginRefusedError(shareVerdict.message, null);
        }
      }

      const approval = await approvalGate?.({
        actorId,
        botId,
        toolRef: ref,
        effect,
        scope: serverId,
        args: vendorArgs,
        target: { serverId, toolName, url: row.url, effect },
        continuation: currentApprovalContext(),
        externalMcp: true,
      });
      if (approval && "replay" in approval) {
        return {
          replay: approval.replay as { text: string; isError: boolean },
        };
      }

      return { effect, vendorArgs, decided, approval };
    },
  };
}

export type PluginPolicyStore = ReturnType<typeof createPluginPolicyStore>;
