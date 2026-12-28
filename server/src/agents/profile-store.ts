import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { approvalLevelWord } from "../../../shared/bot-permission";
import {
  type BotPersonaConfig,
  parseBotPersonaConfig,
} from "../../../shared/bot-persona";
import { parseStarterPrompts } from "../../../shared/starter-templates";
import { isApprovalLevel } from "../approvals/level";
import { hasPermission } from "../auth/permissions";
import type { CredentialStore } from "../credentials";
import type { Database } from "../db/client";
import {
  agentPreferences,
  agentProfiles,
  agents,
  deploymentPackages,
  users,
} from "../db/schema";
import { deleteGrantsForAgent } from "../package-orphans";
import {
  authFromConfiguration,
  retireReplacedKey,
  storeAgentAuth,
} from "./auth-header";
import {
  hashCallbackToken,
  mintCallbackToken,
  sameToken,
} from "./callback-token";
import { modelOverrideFromValue } from "./model-selection";
import { canDeleteAgent, canManageAgent } from "./profile-policy";
import type {
  AgentActor,
  AgentProfile,
  CreateAgentInput,
} from "./profile-types";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type DatabaseExecutor = Pick<Database, "select"> | Pick<Transaction, "select">;

/** Something that can read profiles: the pool, or a caller's open transaction. */
export type ProfileReadExecutor = DatabaseExecutor;

/**
 * A profile creation's own transaction, handed to a caller that has work which must commit or roll
 * back with the creation itself.
 */
export type ProfileWriteExecutor = Transaction;

export type AgentProfileStore = {
  list(actor: AgentActor, hidden?: boolean): Promise<AgentProfile[]>;
  get(actor: AgentActor, id: string): Promise<AgentProfile | null>;
  /**
   * The raw record behind a Bot id, ignoring who is asking: its name, and whether it was deleted
   * (profile stamped deleted, or no `agents` row at all → null). For deployment-wide housekeeping
   * that must not mistake a Bot it cannot see for a deleted one (云端浏览器列表，DESIGN.md §99).
   */
  record?(id: string): Promise<{ name: string; deleted: boolean } | null>;
  /**
   * `get`, but on the caller's own transaction and holding the profile against deletion until that
   * transaction ends.
   *
   * A caller that writes rows referencing an agent has to validate it here rather than through
   * `get`. `get` borrows a second pooled connection, which deadlocks the caller's transaction once
   * every connection is held by one, and reads an unlocked snapshot, so a deletion committing
   * between the check and the insert leaves rows pointing at an agent that no longer runs.
   */
  getWithin(
    executor: ProfileReadExecutor,
    actor: AgentActor,
    id: string,
  ): Promise<AgentProfile | null>;
  create(
    actor: AgentActor,
    input: CreateAgentInput & {
      /**
       * The standing instruction for a coworker with nowhere else to run.
       *
       * Only consulted when there is neither an endpoint nor a Bot in the box, and it is what makes
       * that a `built_in` coworker rather than a refusal. `POST /api/agents` never sends it — the
       * form has no such field — so a hand-made Bot on a deployment without a managed agent is
       * refused exactly as it is today.
       *
       * Not on `CreateAgentInput`, so `update` cannot take it: changing an existing Bot's type is a
       * different act with different consequences, and this is the creation path.
       */
      systemPrompt?: string;
      /**
       * The Bot that created this one, when the bot factory made it rather than a person.
       *
       * Carried through `create` rather than written by a second caller afterwards: the provenance
       * and the per-user cap check live in the same transaction as the row they describe.
       */
      createdByAgentId?: string;
      /** The creating Bot's own depth plus one, computed by the caller. */
      createdDepth?: number;
      /**
       * A catalog model the new `built_in` coworker should run on, already validated by the caller.
       * Written as `agents.override.model`; absent means the deployment default.
       */
      model?: string;
    },
    /**
     * Work that must commit or roll back with the creation: the factory's cap re-check and the
     * grants a Bot-made coworker is born holding. Runs inside the creation transaction, after the
     * `agents` row exists (the grants' foreign key needs it) and before the `agent_profiles` row
     * does (a per-person recount must not count the row being created), and is handed the new
     * agent's id. A throw rolls the whole creation back.
     */
    within?: (executor: ProfileWriteExecutor, agentId: string) => Promise<void>,
  ): Promise<AgentProfile>;
  update(
    actor: AgentActor,
    id: string,
    input: CreateAgentInput,
  ): Promise<AgentProfile>;
  duplicate(actor: AgentActor, id: string): Promise<AgentProfile>;
  /**
   * 首次使用的默认机器人：这个人一个机器人都看不到（含隐藏的、公开的、团队共享给他的；管理员看全部）时，
   * 给他建一个私有的「助手」，他还没有主机器人时设为主机器人。返回是否新建了。
   *
   * 先一次轻查询；为空才开事务、按用户加 `pg_advisory_xact_lock`、再查一遍，仍为空才创建，所以同时
   * 打开两个标签页也只会建一个。不指定模型 = 部署默认模型；有托管代理时和向导里选「内置」一样跑在托管代理上。
   * 可选：测试替身不用实现。
   */
  ensureDefaultBot?(actor: AgentActor): Promise<boolean>;
  setHidden(actor: AgentActor, id: string, hidden: boolean): Promise<void>;
  setPinned(actor: AgentActor, id: string, pinned: boolean): Promise<void>;
  softDelete(actor: AgentActor, id: string): Promise<void>;
  /**
   * Issue this agent a credential for calling tools back, and return it once.
   *
   * Returned rather than stored: only the hash is kept, so this is the one moment the token exists in
   * a readable form. Calling it again replaces the old one, which is how rotation works and how a
   * leaked token is retired.
   */
  issueCallbackToken(actor: AgentActor, id: string): Promise<string>;
  /** Take the credential away. The agent may talk, and may no longer call anything back. */
  revokeCallbackToken(actor: AgentActor, id: string): Promise<void>;
  /**
   * Which agent holds this token, if any.
   *
   * By hash, because that is all this side keeps. Not scoped to an actor: the caller is a machine
   * presenting a credential, and the credential is the whole of its claim.
   */
  agentForCallbackToken(hash: string): Promise<{ id: string } | null>;
};

export class AgentNotFoundError extends Error {
  constructor(id: string) {
    super(`Agent ${id} was not found.`);
    this.name = "AgentNotFoundError";
  }
}

export class AgentNotManageableError extends Error {
  constructor(id: string) {
    super(`Agent ${id} cannot be managed by this actor.`);
    this.name = "AgentNotManageableError";
  }
}

export class ProtectedAgentError extends Error {
  constructor(id: string) {
    super(`Agent ${id} is protected.`);
    this.name = "ProtectedAgentError";
  }
}

export class ManagedAgentUnavailableError extends Error {
  constructor() {
    super(
      "This deployment has no managed Bot. Give the coworker its own AG-UI endpoint.",
    );
    this.name = "ManagedAgentUnavailableError";
  }
}

export class AgentPersonaConflictError extends Error {
  readonly currentRevision: number;
  readonly receivedRevision: number;

  constructor(id: string, currentRevision: number, receivedRevision: number) {
    super(
      `Agent ${id} persona was modified concurrently (expected revision ${currentRevision}, got ${receivedRevision}).`,
    );
    this.name = "AgentPersonaConflictError";
    this.currentRevision = currentRevision;
    this.receivedRevision = receivedRevision;
  }
}

const joinedProjection = {
  id: agents.id,
  name: agents.name,
  title: agentProfiles.title,
  roleDescription: agentProfiles.roleDescription,
  avatarSeed: agentProfiles.avatarSeed,
  visibility: agentProfiles.visibility,
  ownerUserId: agentProfiles.ownerUserId,
  packageId: deploymentPackages.id,
  hiddenAt: agentPreferences.hiddenAt,
  pinnedAt: agentPreferences.pinnedAt,
  deletedAt: agentProfiles.deletedAt,
  createdByAgentId: agentProfiles.createdByAgentId,
  createdDepth: agentProfiles.createdDepth,
  /* The hash, only so a surface can say whether one exists. It never leaves this module. */
  callbackTokenHash: agentProfiles.callbackTokenHash,
  configuration: agents.configuration,
};

function joinedProfiles(executor: DatabaseExecutor, actor: AgentActor) {
  return executor
    .select(joinedProjection)
    .from(agents)
    .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
    .leftJoin(
      agentPreferences,
      and(
        eq(agentPreferences.agentId, agents.id),
        eq(agentPreferences.userId, actor.id),
      ),
    )
    .leftJoin(deploymentPackages, eq(deploymentPackages.id, agents.packageId));
}

function accessFilter(actor: AgentActor) {
  const org = actor.organizationId
    ? or(
        eq(agentProfiles.organizationId, actor.organizationId),
        isNull(agentProfiles.organizationId),
      )
    : undefined;
  if (hasPermission(actor, "admin.access")) return org;

  const visibility = or(
    eq(agentProfiles.visibility, "public"),
    eq(agentProfiles.ownerUserId, actor.id),
  );
  return org ? and(org, visibility) : visibility;
}

function mapProfile(
  row: Awaited<
    ReturnType<ReturnType<typeof joinedProfiles>["execute"]>
  >[number],
): AgentProfile {
  const persona = parseBotPersonaConfig(
    typeof row.configuration === "object" && row.configuration !== null
      ? (row.configuration as Record<string, unknown>).persona
      : undefined,
  );
  const starterPrompts = parseStarterPrompts(
    typeof row.configuration === "object" && row.configuration !== null
      ? (row.configuration as Record<string, unknown>).starterPrompts
      : undefined,
  );
  const approvalLevel =
    typeof row.configuration === "object" && row.configuration !== null
      ? (row.configuration as Record<string, unknown>).approvalLevel
      : undefined;
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    roleDescription: row.roleDescription,
    avatarSeed: row.avatarSeed,
    visibility: row.visibility,
    ownerUserId: row.ownerUserId,
    systemOwned: row.packageId !== null,
    hasCallbackToken: row.callbackTokenHash !== null,
    hidden: row.hiddenAt !== null,
    pinned: row.pinnedAt !== null,
    pinnedAt: row.pinnedAt ? row.pinnedAt.toISOString() : null,
    assignedToMe: false,
    deletedAt: row.deletedAt,
    createdByAgentId: row.createdByAgentId,
    createdDepth: row.createdDepth,
    endpoint: endpointOf(row.configuration),
    // Whether a key is set, never which. The form needs to show "a key is set" so a person does not
    // wipe one by saving an unrelated edit; showing the value would put a secret in a screenshot.
    hasAuth: authFromConfiguration(row.configuration) !== null,
    ...(persona ? { persona } : {}),
    ...(starterPrompts ? { starterPrompts } : {}),
    ...(isApprovalLevel(approvalLevel) ? { approvalLevel } : {}),
  };
}

/**
 * The AG-UI address this coworker runs on, read back out of its stored configuration.
 *
 * Needed so an edit does not destroy it. The edit form is the same form as create, so without the
 * current endpoint to fill it with, saving a change of title would submit an empty endpoint and
 * convert an external agent back into the built-in one. That failure is silent and total: the Bot
 * keeps working, so nothing looks broken, and it is simply no longer their agent.
 */
function endpointOf(configuration: unknown): string | null {
  if (!configuration || typeof configuration !== "object") return null;
  const endpoint = (configuration as { endpoint?: unknown }).endpoint;
  return typeof endpoint === "string" ? endpoint : null;
}

/**
 * The instruction a Bot in the box runs on, read back out of its stored configuration.
 *
 * The mirror of {@link endpointOf}, and needed for the same reason: a copy has to be made of what
 * the original actually was, and for a `built_in` coworker the prompt IS the coworker. Trimmed and
 * required to be non-empty, matching `registeredAgentFromRow`, which will not build a Bot from a
 * blank one either.
 */
function systemPromptOf(configuration: unknown): string | null {
  if (!configuration || typeof configuration !== "object") return null;
  const prompt = (configuration as { systemPrompt?: unknown }).systemPrompt;
  if (typeof prompt !== "string") return null;
  const trimmed = prompt.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** What a coworker is, and what it runs on: the two `agents` columns a copy has to reproduce. */
export type AgentRun = {
  type: "built_in" | "remote_ag_ui";
  configuration: Record<string, unknown>;
};

/**
 * What a duplicate runs on, decided from what the original ran on.
 *
 * WHY THIS IS NOT JUST THE ENDPOINT. Duplicate used to rebuild the copy from `source.endpoint` alone
 * and write `type: "remote_ag_ui"` flat. #328 fixed the half of that a coworker with its own endpoint
 * saw. The other half is a coworker that has no endpoint because it is not supposed to have one: a
 * `built_in` Bot's configuration is `{ systemPrompt }`, so the endpoint read came back null, the copy
 * fell through to the managed Bot, and the prompt was dropped on the floor.
 *
 * That copy is the failure this repository already has a paragraph about. It looks identical on every
 * screen and its whole instruction becomes `standingRoleMessage` — see the note above that function
 * in `conversation-runtime.ts`, which names the compliance Bot that answered a filing question with invented
 * thresholds because one sentence of role description was all that reached it. The default tenant
 * package ships two `built_in` coworkers, and one of them, `Knowledge`, is a careful
 * do-not-fabricate instruction. Copy it and you get a coworker with the name, the title, the avatar,
 * and none of that.
 *
 * The type is carried too, not only the configuration, so a copy runs the same way its original
 * does.
 *
 * `null` means there is nothing to run this copy on, which the caller turns into
 * {@link ManagedAgentUnavailableError}. That can now only happen for a source that had neither an
 * endpoint nor a prompt on a deployment with no managed Bot — never for a `built_in` source, which
 * brings its own instruction and needs no managed Bot to fall back to.
 *
 * `auth` is deliberately not carried: it is a reference into the vault, and two coworkers sharing one
 * credential would mean rotating either one's key silently changed the other's.
 */
export function runForDuplicate(
  source: {
    type: "built_in" | "remote_ag_ui" | "remote_mastra";
    configuration: unknown;
  },
  managed: Record<string, unknown> | undefined,
): AgentRun | null {
  const persona = parseBotPersonaConfig(
    typeof source.configuration === "object" && source.configuration !== null
      ? (source.configuration as Record<string, unknown>).persona
      : undefined,
  );
  const personaPart = persona
    ? { persona: { ...persona, revision: 1 } satisfies BotPersonaConfig }
    : {};
  const starterPrompts = parseStarterPrompts(
    typeof source.configuration === "object" && source.configuration !== null
      ? (source.configuration as Record<string, unknown>).starterPrompts
      : undefined,
  );
  const starterPromptsPart = starterPrompts ? { starterPrompts } : {};
  const approvalLevel =
    typeof source.configuration === "object" && source.configuration !== null
      ? (source.configuration as Record<string, unknown>).approvalLevel
      : undefined;
  const approvalLevelPart = isApprovalLevel(approvalLevel)
    ? { approvalLevel }
    : {};

  const systemPrompt = systemPromptOf(source.configuration);
  if (source.type === "built_in" && systemPrompt) {
    return {
      type: "built_in",
      configuration: {
        systemPrompt,
        ...personaPart,
        ...starterPromptsPart,
        ...approvalLevelPart,
      },
    };
  }

  if (source.type === "remote_mastra") {
    return null;
  }

  const endpoint = endpointOf(source.configuration);
  if (endpoint) {
    return {
      type: "remote_ag_ui",
      configuration: {
        endpoint,
        ...personaPart,
        ...starterPromptsPart,
        ...approvalLevelPart,
      },
    };
  }

  return managed
    ? {
        type: "remote_ag_ui",
        configuration: {
          ...managed,
          ...personaPart,
          ...starterPromptsPart,
          ...approvalLevelPart,
        },
      }
    : null;
}

async function findAccessibleProfile(
  executor: DatabaseExecutor,
  actor: AgentActor,
  id: string,
): Promise<AgentProfile | null> {
  const [row] = await joinedProfiles(executor, actor).where(
    and(
      eq(agents.id, id),
      isNull(agentProfiles.deletedAt),
      accessFilter(actor),
    ),
  );
  return row ? mapProfile(row) : null;
}

async function lockProfileMutationRows(executor: DatabaseExecutor, id: string) {
  await executor
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.id, id))
    .for("update");
  await executor
    .select({ agentId: agentProfiles.agentId })
    .from(agentProfiles)
    .where(eq(agentProfiles.agentId, id))
    .for("update");
}

/**
 * Share-lock a profile so it stays readable to concurrent callers but cannot be deleted or renamed
 * until this transaction ends. `lockProfileMutationRows` takes the exclusive counterpart, so a
 * deletion racing a reference blocks here instead of committing underneath it.
 */
async function lockProfileReadRow(executor: DatabaseExecutor, id: string) {
  await executor
    .select({ agentId: agentProfiles.agentId })
    .from(agentProfiles)
    .where(eq(agentProfiles.agentId, id))
    .for("share");
}

function requireManageable(actor: AgentActor, profile: AgentProfile) {
  if (profile.systemOwned) throw new ProtectedAgentError(profile.id);
  if (!canManageAgent(actor, profile)) {
    throw new AgentNotManageableError(profile.id);
  }
}

/** 首次使用的默认机器人（见 `ensureDefaultBot`）。私有、他自己的，可改名 / 改提示词 / 删除。 */
export const DEFAULT_BOT = {
  name: "助手",
  title: "通用助手",
  roleDescription:
    "协助处理日常工作，回答清晰、简洁且准确。默认使用简体中文；用户明确要求其他语言时按其要求回复。",
  visibility: "private",
  systemPrompt:
    "你是一个乐于助人的通用助手，回答清晰、简洁且准确。默认使用简体中文与用户交流；用户明确要求其他语言时按其要求回复。保留代码、命令、API 标识符和专有名称。",
  persona: {
    version: 1,
    revision: 1,
    identity:
      "一位自然克制、直奔重点的个人助手，协助处理日常查询、信息整理与协作推进。",
    toneTraits: ["自然", "克制", "简洁"],
    replyLength: "natural",
    proactivity: "restrained",
    avoidPhrases: ["好的，没问题", "作为一个AI", "非常乐意为您效劳"],
  } satisfies BotPersonaConfig,
  starterPrompts: [
    { tag: "整理待办", text: "帮我整理今天的待办" },
    { tag: "会议纪要", text: "帮我总结一份会议纪要" },
    { tag: "润色文字", text: "把这段文字改得更简洁" },
    { tag: "周计划", text: "列一个本周工作计划" },
  ],
} satisfies Parameters<AgentProfileStore["create"]>[1];

/** 这个人能看到至少一个机器人吗（含隐藏的）。一次很轻的查询。 */
async function seesAnyBot(executor: DatabaseExecutor, actor: AgentActor) {
  const rows = await executor
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
    .where(and(isNull(agentProfiles.deletedAt), accessFilter(actor)))
    .limit(1);
  return rows.length > 0;
}

function newAgentId() {
  return `agent_${crypto.randomUUID()}`;
}

/**
 * Which agent a token belongs to.
 *
 * Selected by hash and then compared in constant time. The lookup alone would be enough to identify
 * the row, and the comparison is what keeps a timing difference from confirming a partial guess
 * against an index.
 */
async function findByTokenHash(
  database: Database,
  hash: string,
): Promise<{ id: string } | null> {
  const rows = await database
    .select({
      agentId: agentProfiles.agentId,
      hash: agentProfiles.callbackTokenHash,
    })
    .from(agentProfiles)
    .where(
      and(
        eq(agentProfiles.callbackTokenHash, hash),
        isNull(agentProfiles.deletedAt),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row?.hash) return null;
  return sameToken(row.hash, hash) ? { id: row.agentId } : null;
}

export function createAgentProfileStore(
  database: Database,
  managedAgentAgUiUrl: URL | undefined,
  /**
   * Where a customer agent's key is kept. Optional so a deployment without a vault still runs; an
   * agent with a key then simply cannot be created, which is better than storing it in the clear.
   */
  vault?: { store: CredentialStore; encryptionKey: string },
): AgentProfileStore {
  const managedConfiguration = managedAgentAgUiUrl
    ? { endpoint: managedAgentAgUiUrl.toString() }
    : undefined;

  /** `create` on the caller's open transaction, so the first-run seed can lock, check and create in one. */
  async function createWithin(
    transaction: Transaction,
    actor: AgentActor,
    input: Parameters<AgentProfileStore["create"]>[1],
    within?: Parameters<AgentProfileStore["create"]>[2],
  ): Promise<AgentProfile> {
    const id = newAgentId();
    const endpoint = input.endpoint
      ? { endpoint: input.endpoint }
      : managedConfiguration;
    const systemPrompt = input.systemPrompt?.trim();
    const initialPersona = input.persona
      ? ({
          ...input.persona,
          revision: input.persona.revision ?? 1,
        } satisfies BotPersonaConfig)
      : undefined;
    const initialStarterPrompts =
      input.starterPrompts && input.starterPrompts.length > 0
        ? input.starterPrompts
        : undefined;
    const initialApprovalLevel =
      input.approvalLevel &&
      approvalLevelWord(input.approvalLevel) !== "level.ask"
        ? input.approvalLevel
        : undefined;
    if (endpoint) {
      await transaction.insert(agents).values({
        id,
        name: input.name,
        type: "remote_ag_ui",
        // Their endpoint if they gave one, ours if they did not. Validated before it reaches
        // here; see endpoint.ts for why a stored URL is a security decision and not a text
        // field.
        //
        // The key, if there is one, goes to the vault and only its reference is stored here. See
        // auth-header.ts for why a bearer token must not sit next to the endpoint.
        configuration: {
          ...endpoint,
          ...(initialPersona ? { persona: initialPersona } : {}),
          ...(initialStarterPrompts
            ? { starterPrompts: initialStarterPrompts }
            : {}),
          ...(initialApprovalLevel
            ? { approvalLevel: initialApprovalLevel }
            : {}),
          ...(input.auth && vault
            ? {
                auth: await storeAgentAuth({
                  store: vault.store,
                  encryptionKey: vault.encryptionKey,
                  agentId: id,
                  header: input.auth.header,
                  value: input.auth.value,
                  executor: transaction,
                }),
              }
            : {}),
        },
      });
    } else if (systemPrompt) {
      /*
       * Nowhere to send it, so it runs here.
       *
       * This is the shape General Assistant and Knowledge already have, and the shape
       * `registeredAgentFromRow` reads: `built_in` plus a non-empty `configuration.systemPrompt`.
       * A key is deliberately not written on this branch — a key authenticates to an address and
       * this coworker has none, so storing one would leave a live credential in the vault that
       * nothing can ever present.
       */
      await transaction.insert(agents).values({
        id,
        name: input.name,
        type: "built_in",
        configuration: {
          systemPrompt,
          ...(initialPersona ? { persona: initialPersona } : {}),
          ...(initialStarterPrompts
            ? { starterPrompts: initialStarterPrompts }
            : {}),
          ...(initialApprovalLevel
            ? { approvalLevel: initialApprovalLevel }
            : {}),
        },
        /*
         * A model the caller picked from the catalog goes on `override`, the same place the model
         * chooser writes it, so package synchronization never touches it. Only this branch: a remote
         * Bot's model is configured on its own server.
         */
        ...(input.model ? { override: { model: input.model } } : {}),
      });
    } else {
      /*
       * No address, no Bot in the box, and no instruction to run on. There is nothing to create:
       * a `built_in` row with an empty prompt is a coworker `registeredAgentFromRow` drops on
       * the floor, and the Bot would exist on every screen while answering nobody.
       */
      throw new ManagedAgentUnavailableError();
    }
    /*
     * The caller's same-transaction work — cap re-checks, the grants a Bot-made coworker is born
     * holding — runs between the two rows. The `agents` row must exist for the grants' foreign
     * key; the profile row must NOT, so a per-person recount under the advisory lock counts only
     * the coworkers already there — the same predicate the caller's pre-flight check evaluated,
     * rather than that count plus this row. A throw here rolls the `agents` row back with it.
     */
    await within?.(transaction, id);

    await transaction.insert(agentProfiles).values({
      agentId: id,
      ownerUserId: actor.id,
      organizationId: actor.organizationId ?? null,
      title: input.title,
      roleDescription: input.roleDescription,
      avatarSeed: id,
      visibility: input.visibility,
      ...(input.createdByAgentId
        ? {
            createdByAgentId: input.createdByAgentId,
            createdDepth: input.createdDepth ?? 0,
          }
        : {}),
    });

    const profile = await findAccessibleProfile(transaction, actor, id);
    if (!profile) throw new AgentNotFoundError(id);
    return profile;
  }

  return {
    async list(actor, hidden = false) {
      const rows = await joinedProfiles(database, actor)
        .where(
          and(
            isNull(agentProfiles.deletedAt),
            accessFilter(actor),
            hidden
              ? isNotNull(agentPreferences.hiddenAt)
              : isNull(agentPreferences.hiddenAt),
          ),
        )
        .orderBy(
          sql`${agentPreferences.pinnedAt} desc nulls last`,
          asc(agents.createdAt),
          asc(agents.id),
        );
      return rows.map(mapProfile);
    },

    get(actor, id) {
      return findAccessibleProfile(database, actor, id);
    },

    async record(id) {
      const [row] = await database
        .select({ name: agents.name, deletedAt: agentProfiles.deletedAt })
        .from(agents)
        .leftJoin(agentProfiles, eq(agentProfiles.agentId, agents.id))
        .where(eq(agents.id, id))
        .limit(1);
      return row ? { name: row.name, deleted: row.deletedAt !== null } : null;
    },

    async getWithin(executor, actor, id) {
      await lockProfileReadRow(executor, id);
      return findAccessibleProfile(executor, actor, id);
    },

    create(actor, input, within) {
      return database.transaction((transaction) =>
        createWithin(transaction, actor, input, within),
      );
    },

    async ensureDefaultBot(actor) {
      if (!actor.id) return false;
      if (await seesAnyBot(database, actor)) return false;
      return database.transaction(async (transaction) => {
        await transaction.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`chisabot:default-bot:${actor.id}`}, 0))`,
        );
        if (await seesAnyBot(transaction, actor)) return false;
        const profile = await createWithin(transaction, actor, DEFAULT_BOT);
        await transaction
          .update(users)
          .set({
            preferences: sql`coalesce(${users.preferences}, '{}'::jsonb) || jsonb_build_object('mainBotId', ${profile.id}::text)`,
          })
          .where(
            and(
              eq(users.id, actor.id),
              sql`coalesce(${users.preferences}->>'mainBotId', '') = ''`,
            ),
          );
        return true;
      });
    },

    update(actor, id, input) {
      return database.transaction(
        async (transaction) => {
          await lockProfileMutationRows(transaction, id);
          const profile = await findAccessibleProfile(transaction, actor, id);
          if (!profile) throw new AgentNotFoundError(id);
          requireManageable(actor, profile);

          const updatedAt = new Date();
          /**
           * The endpoint and the key change here too, not only at creation.
           *
           * The form sends both and the route validates both, so an edit that dropped them looked
           * like it had worked: the screen reported success and the Bot kept answering at the old
           * address, which is the worst way to move an endpoint. A key is replaced only when one is
           * supplied, because the form cannot show what is stored and sending nothing means "leave
           * it alone" rather than "remove it".
           */
          const [row] = await transaction
            .select({ configuration: agents.configuration, type: agents.type })
            .from(agents)
            .where(eq(agents.id, id))
            .limit(1);
          const previous = (row?.configuration ?? {}) as Record<
            string,
            unknown
          >;
          const {
            persona: rawPreviousPersona,
            starterPrompts: rawPreviousStarterPrompts,
            approvalLevel: rawPreviousApprovalLevel,
            ...previousWithoutOptionalConfig
          } = previous;
          const existingPersona = parseBotPersonaConfig(rawPreviousPersona);
          const currentRevision = existingPersona?.revision ?? 0;
          let personaPatch: { persona?: BotPersonaConfig | unknown } = {};
          if (input.persona === null) {
            personaPatch = {};
          } else if (input.persona !== undefined) {
            if (
              input.persona.revision !== undefined &&
              input.persona.revision !== currentRevision
            ) {
              throw new AgentPersonaConflictError(
                id,
                currentRevision,
                input.persona.revision,
              );
            }
            personaPatch = {
              persona: {
                ...input.persona,
                revision: currentRevision + 1,
              } satisfies BotPersonaConfig,
            };
          } else if (rawPreviousPersona !== undefined) {
            personaPatch = { persona: rawPreviousPersona };
          }
          let starterPromptsPatch: { starterPrompts?: unknown } = {};
          if (
            input.starterPrompts === null ||
            (Array.isArray(input.starterPrompts) &&
              input.starterPrompts.length === 0)
          ) {
            starterPromptsPatch = {};
          } else if (input.starterPrompts !== undefined) {
            starterPromptsPatch = { starterPrompts: input.starterPrompts };
          } else if (rawPreviousStarterPrompts !== undefined) {
            starterPromptsPatch = {
              starterPrompts: rawPreviousStarterPrompts,
            };
          }
          let approvalLevelPatch: { approvalLevel?: unknown } = {};
          if (input.approvalLevel === null) {
            approvalLevelPatch = {};
          } else if (input.approvalLevel !== undefined) {
            approvalLevelPatch =
              approvalLevelWord(input.approvalLevel) === "level.ask"
                ? {}
                : { approvalLevel: input.approvalLevel };
          } else if (rawPreviousApprovalLevel !== undefined) {
            approvalLevelPatch = { approvalLevel: rawPreviousApprovalLevel };
          }
          /**
           * A coworker that runs here runs on its role description, so editing one has to move both.
           *
           * `create` writes the role description into `configuration.systemPrompt` for a coworker
           * with no address, and that prompt is the ONLY instruction such a coworker ever gets:
           * `registeredAgentFromRow` gives a `built_in` agent its `systemPrompt` and no standing
           * role message, so `agentProfiles.roleDescription` never reaches it. Left out of this
           * merge, an edit wrote the new text to the profile every screen reads and left the Bot
           * running on the original — permanently, with nothing anywhere to say so. That is the
           * worst shape a failed edit can take, and it is the same one the endpoint comment above
           * describes.
           *
           * Only for `built_in`, and that matters. A remote Bot has no `systemPrompt` and must not
           * acquire one — its instruction travels as the standing role message instead — and the
           * tenant package's Bots, whose `system_prompt` is deliberately not their
           * `role_description`, cannot reach this code at all: `requireManageable` above throws
           * `ProtectedAgentError` for anything the package owns.
           */
          const configuration = {
            ...previousWithoutOptionalConfig,
            ...(row?.type === "built_in"
              ? { systemPrompt: input.roleDescription }
              : {}),
            ...(input.endpoint ? { endpoint: input.endpoint } : {}),
            ...personaPatch,
            ...starterPromptsPatch,
            ...approvalLevelPatch,
            ...(input.auth && vault
              ? {
                  auth: await storeAgentAuth({
                    store: vault.store,
                    encryptionKey: vault.encryptionKey,
                    agentId: id,
                    header: input.auth.header,
                    value: input.auth.value,
                    // An agent that already has a live key is being edited, not
                    // first-created, so the vault rotates rather than inserting
                    // a second live row for the same agent id.
                    previousCredentialId: authFromConfiguration(
                      row?.configuration,
                    )?.credentialId,
                    executor: transaction,
                  }),
                }
              : {}),
          };

          /*
           * The key this one replaces is already retired, by the rotation above.
           *
           * `storeAgentAuth` locks the previous credential, revokes it and inserts the replacement
           * inside this transaction, so there is nothing left here to retire. A second revoke from
           * outside the transaction would wait on the row lock this transaction is holding and never
           * be released, because the transaction cannot commit until the call it is awaiting
           * returns: editing a Bot's key would hang until the statement timed out, and the timeout
           * would then be reported as a key that is still live.
           */
          await transaction
            .update(agents)
            .set({ name: input.name, configuration, updatedAt })
            .where(eq(agents.id, id));
          await transaction
            .update(agentProfiles)
            .set({
              title: input.title,
              roleDescription: input.roleDescription,
              visibility: input.visibility,
              updatedAt,
            })
            .where(eq(agentProfiles.agentId, id));

          const updated = await findAccessibleProfile(transaction, actor, id);
          if (!updated) throw new AgentNotFoundError(id);
          return updated;
        },
        { isolationLevel: "read committed" },
      );
    },

    duplicate(actor, id) {
      return database.transaction(async (transaction) => {
        const source = await findAccessibleProfile(transaction, actor, id);
        if (!source) throw new AgentNotFoundError(id);

        /*
         * The stored row, because a profile does not carry what a copy has to reproduce.
         *
         * `AgentProfile` projects `endpoint` out of the configuration and nothing else, which is all
         * an edit form needs and half of what this needs: a `built_in` coworker has no endpoint and
         * a prompt instead. Read here rather than widened into the profile, so the DTO every surface
         * gets does not start carrying a Bot's instructions. Inside the transaction, and after the
         * access check, so this cannot read a row the caller may not see.
         */
        const [stored] = await transaction
          .select({
            type: agents.type,
            configuration: agents.configuration,
            override: agents.override,
          })
          .from(agents)
          .where(eq(agents.id, id))
          .limit(1);
        if (!stored) throw new AgentNotFoundError(id);

        // `auth` is a vault reference and is deliberately not carried: see `runForDuplicate`.
        const run = runForDuplicate(stored, managedConfiguration);
        // After the source read, so a source that brings its own endpoint or its own prompt needs no
        // managed Bot to fall back to.
        if (!run) {
          throw new ManagedAgentUnavailableError();
        }
        const duplicateId = newAgentId();
        const selectedModel = modelOverrideFromValue(stored.override);
        await transaction.insert(agents).values({
          id: duplicateId,
          name: source.name,
          type: run.type,
          configuration: run.configuration,
          ...(run.type === "built_in" && selectedModel
            ? { override: { model: selectedModel } }
            : {}),
        });
        await transaction.insert(agentProfiles).values({
          agentId: duplicateId,
          ownerUserId: actor.id,
          organizationId: actor.organizationId ?? null,
          title: source.title,
          roleDescription: source.roleDescription,
          avatarSeed: source.avatarSeed,
          visibility: "private",
        });

        const duplicate = await findAccessibleProfile(
          transaction,
          actor,
          duplicateId,
        );
        if (!duplicate) throw new AgentNotFoundError(duplicateId);
        return duplicate;
      });
    },

    setHidden(actor, id, hidden) {
      return database.transaction(async (transaction) => {
        const profile = await findAccessibleProfile(transaction, actor, id);
        if (!profile) throw new AgentNotFoundError(id);

        await transaction
          .insert(agentPreferences)
          .values({
            userId: actor.id,
            agentId: id,
            hiddenAt: hidden ? new Date() : null,
          })
          .onConflictDoUpdate({
            target: [agentPreferences.userId, agentPreferences.agentId],
            set: { hiddenAt: hidden ? new Date() : null },
          });
      });
    },

    /*
     * The same row as hiding, one column over, and the upsert sets only its own column: pinning a
     * hidden coworker keeps it hidden, and it comes back pinned when it is unhidden. Two people, or
     * two tabs, pinning at once meet on the (user, agent) primary key, so the second write updates
     * the row the first one made instead of failing.
     */
    setPinned(actor, id, pinned) {
      return database.transaction(async (transaction) => {
        const profile = await findAccessibleProfile(transaction, actor, id);
        if (!profile) throw new AgentNotFoundError(id);

        await transaction
          .insert(agentPreferences)
          .values({
            userId: actor.id,
            agentId: id,
            pinnedAt: pinned ? new Date() : null,
          })
          .onConflictDoUpdate({
            target: [agentPreferences.userId, agentPreferences.agentId],
            set: { pinnedAt: pinned ? new Date() : null },
          });
      });
    },

    softDelete(actor, id) {
      return database.transaction(
        async (transaction) => {
          await lockProfileMutationRows(transaction, id);
          const profile = await findAccessibleProfile(transaction, actor, id);
          if (!profile) throw new AgentNotFoundError(id);
          if (!canDeleteAgent(actor, profile))
            requireManageable(actor, profile);

          const deletedAt = new Date();
          await transaction
            .update(agentProfiles)
            .set({ deletedAt, updatedAt: deletedAt })
            .where(eq(agentProfiles.agentId, id));
          // 它的插件 / 技能授权一起收回，不留孤儿（瘦身 P2）。
          await deleteGrantsForAgent(transaction, id);
          // 同步置空指向该已删 Agent 的主 Agent 偏好，防止悬挂引用（与 purge.clearMainBot 幂等互补）。
          await transaction
            .update(users)
            .set({
              preferences: sql`${users.preferences} || '{"mainBotId": null}'::jsonb`,
              updatedAt: deletedAt,
            })
            .where(sql`${users.preferences}->>'mainBotId' = ${id}`);
          /*
           * 部署包自带的机器人：在 agents.override 里记一笔「已被删除」。部署包每次启动都会重新同步并清掉
           * deletedAt，tenant-package 看到这个标记会把它重新标成已删除，不会死而复生。
           */
          if (profile.systemOwned) {
            await transaction
              .update(agents)
              .set({
                override: sql`coalesce(${agents.override}, '{}'::jsonb) || jsonb_build_object('removedAt', ${deletedAt.toISOString()}::text)`,
                updatedAt: deletedAt,
              })
              .where(eq(agents.id, id));
          }

          /*
           * And its key stops working.
           *
           * A deleted Bot left its credential in the vault, decryptable and still valid, with
           * nothing listing it and no screen able to reach it: deleting the Bot was the last chance
           * anybody had to retire it. The profile is a soft delete, deliberately, but the key is not
           * something to keep pending an undelete that would ask for a new one anyway.
           */
          if (vault && !profile.systemOwned) {
            const [row] = await transaction
              .select({ configuration: agents.configuration })
              .from(agents)
              .where(eq(agents.id, id))
              .limit(1);
            await retireReplacedKey(
              vault.store,
              (row?.configuration ?? {}) as Record<string, unknown>,
              {},
              // In this transaction, so the key is retired exactly when the deletion is. On its own
              // connection the revoke would commit even where the delete rolled back, leaving a Bot
              // that still exists and can no longer reach its endpoint.
              transaction,
            );
          }
        },
        { isolationLevel: "read committed" },
      );
    },

    issueCallbackToken(actor, id) {
      return database.transaction(
        async (transaction) => {
          await lockProfileMutationRows(transaction, id);
          const profile = await findAccessibleProfile(transaction, actor, id);
          if (!profile) throw new AgentNotFoundError(id);
          /*
           * Whoever may change the agent may credential it.
           *
           * The same gate as renaming it or repointing its endpoint, and repointing the endpoint is
           * the more dangerous of the two: it decides which process the token is for.
           */
          requireManageable(actor, profile);

          const token = mintCallbackToken();
          const issuedAt = new Date();
          await transaction
            .update(agentProfiles)
            .set({
              callbackTokenHash: hashCallbackToken(token),
              callbackTokenIssuedAt: issuedAt,
              updatedAt: issuedAt,
            })
            .where(eq(agentProfiles.agentId, id));

          // The only time it is readable. Nothing here writes it to a log.
          return token;
        },
        { isolationLevel: "read committed" },
      );
    },

    revokeCallbackToken(actor, id) {
      return database.transaction(
        async (transaction) => {
          await lockProfileMutationRows(transaction, id);
          const profile = await findAccessibleProfile(transaction, actor, id);
          if (!profile) throw new AgentNotFoundError(id);
          requireManageable(actor, profile);

          const now = new Date();
          await transaction
            .update(agentProfiles)
            .set({
              callbackTokenHash: null,
              callbackTokenIssuedAt: null,
              updatedAt: now,
            })
            .where(eq(agentProfiles.agentId, id));
        },
        { isolationLevel: "read committed" },
      );
    },

    agentForCallbackToken(hash) {
      return findByTokenHash(database, hash);
    },
  };
}
