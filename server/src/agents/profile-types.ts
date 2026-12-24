import type { BotPersonaConfig } from "../../../shared/bot-persona";
import type { StarterPrompt } from "../../../shared/starter-templates";
import type { ApprovalLevel } from "../approvals/level";
import type { OrgRole, Permission } from "../auth/permissions";

export type AgentVisibility = "public" | "private";

export type AgentActor = {
  id: string;
  role: "admin" | "user";
  organizationId?: string;
  orgRole?: OrgRole;
  permissions?: readonly Permission[];
};

export type AgentProfile = {
  id: string;
  name: string;
  title: string;
  roleDescription: string;
  avatarSeed: string;
  visibility: AgentVisibility;
  ownerUserId: string | null;
  systemOwned: boolean;
  hidden: boolean;
  pinned: boolean;
  pinnedAt?: string | null;
  /** An administrator assigned this Team Bot to this person; it stays in their sidebar. */
  assignedToMe?: boolean;
  deletedAt: Date | null;
  /** Where this coworker runs. Null for the Bot in the box. */
  endpoint: string | null;
  /** Whether a key is set for it. Never the key. */
  hasAuth: boolean;
  /**
   * Whether this agent holds a credential for calling tools back.
   *
   * A boolean, never the token: the token exists in a readable form once, in the response that issued
   * it. A surface only needs to know whether to offer "generate" or "rotate".
   */
  hasCallbackToken: boolean;
  /**
   * Which Bot created this one, or null when a person did.
   *
   * Plain text rather than a foreign key, so the fact survives the creating Bot being deleted.
   */
  createdByAgentId: string | null;
  /**
   * How deep in the creation chain this Bot sits: a person-made Bot is 0, a Bot-made Bot is its
   * creator's depth plus one. The bot-factory depth cap reads this.
   */
  createdDepth: number;
  /** 可选结构化人设配置（存于 `agents.configuration.persona`，旧数据缺省为未设置）。 */
  persona?: BotPersonaConfig | null;
  /** 可选开场提问卡片（最多 4 条，存于 `agents.configuration.starterPrompts`）。 */
  starterPrompts?: StarterPrompt[];
  /** 审批级别（存于 `agents.configuration.approvalLevel`，缺省为 ask）。 */
  approvalLevel?: ApprovalLevel;
};

export type CreateAgentInput = Pick<
  AgentProfile,
  "name" | "title" | "roleDescription" | "visibility"
> & {
  /**
   * The AG-UI endpoint this Bot runs on, or undefined for the one in the box.
   *
   * This field is the AG-UI endpoint for a customer-provided agent. Without it the Bot runs on the
   * built-in endpoint.
   */
  endpoint?: string;
  /**
   * A key this agent sits behind, if any.
   *
   * Write-only. It goes to the vault and is never read back to a person: the edit form shows that a
   * key is set, not what it is. Absent on an update means "leave whatever is there alone", which is
   * why it is optional rather than defaulting to empty; a blank field must not drop a key.
   */
  auth?: { header: string; value: string };
  /** 可选结构化人设配置（更新时传入 `null` 表示清空，省略表示保持不变）。 */
  persona?: BotPersonaConfig | null;
  /** 可选开场提问（更新时传入 `null` 或 `[]` 表示清空，省略表示保持不变）。 */
  starterPrompts?: StarterPrompt[] | null;
  /** 审批级别（更新时传入 `null` 表示清空回默认 ask，省略表示保持不变）。 */
  approvalLevel?: ApprovalLevel | null;
};
