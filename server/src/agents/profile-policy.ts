import { hasPermission } from "../auth/permissions";
import type { AgentActor, AgentProfile } from "./profile-types";

export function canAccessAgent(
  actor: AgentActor,
  agent: AgentProfile,
): boolean {
  if (agent.deletedAt !== null) return false;
  if (!hasPermission(actor, "bots.read")) return false;

  return (
    agent.visibility === "public" ||
    agent.ownerUserId === actor.id ||
    hasPermission(actor, "admin.access")
  );
}

export function canManageAgent(
  actor: AgentActor,
  agent: AgentProfile,
): boolean {
  if (agent.systemOwned || agent.deletedAt !== null) return false;
  if (!hasPermission(actor, "bots.write")) return false;

  return agent.ownerUserId === actor.id || hasPermission(actor, "admin.access");
}

/**
 * 能不能删除这个机器人。和「能不能改它」分开：部署包自带的机器人（通用助手、知识助手…）不能改，
 * 但管理员可以把它删掉（删除会被记住，重启 / 重新同步部署包不会把它变回来，见 tenant-package）。
 */
export function canDeleteAgent(
  actor: AgentActor,
  agent: AgentProfile,
): boolean {
  if (agent.deletedAt !== null) return false;
  if (!hasPermission(actor, "bots.delete")) return false;
  if (agent.systemOwned) return hasPermission(actor, "admin.access");
  return canManageAgent(actor, agent);
}

export const canRunAgent = canAccessAgent;

/**
 * Whether this person may act as this Bot.
 *
 * Injected rather than imported, so a surface that acts as a Bot depends on the question and not on
 * the agents table. It also keeps the answer in one place: the store's read path already filters on
 * {@link canAccessAgent}, so asking it is the same rule the roster and the runtime already apply,
 * rather than a second copy that can drift from them.
 */
export type BotAccessCheck = (
  /** The whole actor, not just the id: an administrator reaches every Bot, and a role tells us. */
  actor: AgentActor,
  botId: string,
) => Promise<boolean>;
