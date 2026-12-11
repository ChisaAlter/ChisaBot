import path from "node:path";
import type { NativeCoreKind } from "../../../shared/agent-core";
import type { ContextPolicyStore } from "../agents/context-policy-store";
import { createAgentCoreEngineService } from "../agents/core-engine-service";
import { createCoreSessionLedger } from "../agents/core-session-ledger";
import { createAgentCoreStore } from "../agents/core-store";
import { createDshHealthMonitor } from "../agents/dsh-health";
import type {
  DshRuntimeBinding,
  RuntimeToolBinding,
} from "../agents/dsh-runtime";
import { createDshChildDisposalStore } from "../agents/dsh-session-executor";
import { createDshSubagentRunner } from "../agents/dsh-subagent-runner";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import type { AuditInitiator, AuditStore } from "../audit";
import type { DeploymentConfig } from "../config";
import {
  currentAgentCoreRuntime,
  type RuntimeModelConnection,
  setAgentCoreRuntime,
} from "../conversation-runtime";
import { createConversationBindings } from "../conversations/bindings";
import {
  currentExecutionCapacityCorePinner,
  setExecutionCapacityCorePinner,
} from "../conversations/capacity";
import type { ManagedDshRuntimes } from "../conversations/managed-runtime";
import { createDshRunJournal } from "../conversations/run-journal";
import { loadDshTargets } from "../conversations/runtime-targets";
import { createDshToolGateway } from "../conversations/tool-gateway";
import { createToolOperationStore } from "../conversations/tool-operations";
import type { Database } from "../db/client";
import { isPgliteUrl, parsePgliteDataDir } from "../db/pglite-client";
import type { DeviceHub } from "../devices/hub";
import type { DeviceStore } from "../devices/store";
import {
  createLocalAgentRuntimeRegistry,
  createLocalAgentService,
  type LocalAgentRuntimeRegistry,
  type LocalAgentService,
} from "../local-agents/service";
import type { LocalConversationBackend } from "../local-conversations";
import type { ModelCatalogService } from "../model-catalog";
import type { GrantedTool } from "../plugins/tools";
import { restrictToolsForWorkflow } from "../workflows/policy";
import type {
  DesktopBrowserBridgeService,
  TurnRunnerFn,
} from "./service-types";

/**
 * Resolves the managed DSH runtime root directory:
 * - Explicit `dshKernel.root` / `CHISABOT_DSH_ROOT` wins when provided;
 * - When `desktopLocal` is true and no explicit root is set, anchors to `<dirname(pgdataDir)>/dsh`
 *   for file-backed PGlite databases and never falls back to relative `process.cwd()/.data/dsh`;
 * - Standard server mode keeps `.data/dsh` when neither `targetsFile` nor test runtime is active.
 */
export function resolveDshRoot(
  config: Pick<
    DeploymentConfig,
    "desktopLocal" | "databaseUrl" | "dshKernel" | "isTestRuntime" | "environment"
  >,
  dshTargetsFile?: string,
): string | undefined {
  const explicit =
    config.dshKernel?.root?.trim() ||
    config.environment.CHISABOT_DSH_ROOT?.trim();
  if (explicit) return explicit;
  if (dshTargetsFile || config.isTestRuntime) return undefined;
  if (config.desktopLocal) {
    if (!isPgliteUrl(config.databaseUrl)) return undefined;
    const dataDir = parsePgliteDataDir(config.databaseUrl);
    if (dataDir === "memory://") return undefined;
    return path.join(path.dirname(path.resolve(dataDir)), "dsh");
  }
  return ".data/dsh";
}

/**
 * Initializes the DSH runtime infrastructure (lazy managed or static targets), core engine store,
 * session ledger, and DSH passive/active health monitor.
 */
export async function createDshCoreInfrastructure(deps: {
  config: DeploymentConfig;
  database: Database;
  runtimeToolBinding: RuntimeToolBinding;
}) {
  const { config, database, runtimeToolBinding } = deps;
  const bootDefaultCore: NativeCoreKind = config.dshKernel ? "dsh" : "builtin";
  const dshTargetsFile =
    config.dshKernel?.targetsFile ??
    (config.environment.CHISABOT_DSH_TARGETS_FILE?.trim() || undefined);
  const dshRoot = resolveDshRoot(config, dshTargetsFile);
  const dshGatewayUrl = runtimeToolBinding.toolGatewayUrl;

  let dshToolGateway: ReturnType<typeof createDshToolGateway> | undefined;
  let dshBinding: DshRuntimeBinding | undefined;
  let managedDsh: ManagedDshRuntimes | undefined;
  let staticDshTargetFor: DshRuntimeBinding["targetFor"] | undefined;

  const agentCoreStore = createAgentCoreStore({
    database,
    bootDefaultCore,
  });
  await agentCoreStore.ensure();
  const coreSessionLedger = createCoreSessionLedger({
    database,
    store: agentCoreStore,
  });

  if (dshTargetsFile || dshRoot) {
    const bindings = createConversationBindings(database);
    const operations = createToolOperationStore(database);
    const journal = createDshRunJournal(database);
    await Promise.all([
      journal.ensure(),
      bindings.ensure(),
      operations.ensure(),
    ]);
    dshToolGateway = createDshToolGateway(operations, journal);
    let dshTargetFor: DshRuntimeBinding["targetFor"];
    if (dshTargetsFile) {
      staticDshTargetFor = await loadDshTargets(dshTargetsFile);
      dshTargetFor = staticDshTargetFor;
    } else {
      if (!dshRoot) {
        throw new Error(
          "DSH kernel root is required when targetsFile is not configured.",
        );
      }
      managedDsh = (
        await import("../conversations/managed-runtime")
      ).createManagedDshRuntimes({
        root: dshRoot,
        gatewayUrl: dshGatewayUrl,
        environment: config.environment,
      });
      dshTargetFor = managedDsh.targetFor;
    }
    dshBinding = {
      ...runtimeToolBinding,
      bindings,
      journal,
      gateway: dshToolGateway,
      toolGatewayUrl: dshGatewayUrl,
      coreSessionLedger,
      coreStore: agentCoreStore,
      revisionFor: async (threadId) => {
        const [row] = await database.$client.unsafe<{ revision: number }[]>(
          "SELECT (count(*)+1)::integer AS revision FROM chisabot_thread_truncations WHERE thread_id=$1",
          [threadId],
        );
        return row?.revision ?? 1;
      },
      targetFor: dshTargetFor,
    };
  }

  const dshHealthMonitor = createDshHealthMonitor({
    managed: managedDsh,
    staticTargetFor: staticDshTargetFor,
    recentSessionFor: async (actorId) => {
      const [row] = await database.$client.unsafe<{ session_id: string }[]>(
        "SELECT session_id FROM chisabot_runtime_bindings WHERE owner_user_id=$1 AND active=true ORDER BY created_at DESC LIMIT 1",
        [actorId],
      );
      return row?.session_id ?? null;
    },
  });

  const probeConfiguredDsh =
    managedDsh || staticDshTargetFor
      ? (actorId: string) => dshHealthMonitor.opsHealthCheck(actorId)
      : undefined;

  return {
    bootDefaultCore,
    dshRoot,
    dshToolGateway,
    dshBinding,
    managedDsh,
    agentCoreStore,
    coreSessionLedger,
    dshHealthMonitor,
    probeConfiguredDsh,
  };
}

/**
 * Initializes LocalAgentService, DshSubagentRunner, and AgentCoreEngineService, and registers
 * the process-level capacity pinner and per-turn agent-core runtime binding.
 */
export async function createAgentCoreWiring(deps: {
  config: DeploymentConfig;
  database: Database;
  dshRoot: string | undefined;
  bootDefaultCore: NativeCoreKind;
  dshBinding: DshRuntimeBinding | undefined;
  runtimeToolBinding: RuntimeToolBinding;
  agentCoreStore: ReturnType<typeof createAgentCoreStore>;
  coreSessionLedger: ReturnType<typeof createCoreSessionLedger>;
  dshHealthMonitor: ReturnType<typeof createDshHealthMonitor>;
  deviceHub: DeviceHub;
  deviceStore: DeviceStore;
  desktopBrowserBridge: DesktopBrowserBridgeService;
  localBackend: LocalConversationBackend;
  actorFor: (userId: string) => Promise<AgentActor>;
  agentProfileStore: AgentProfileStore;
  governedTurnRunner: TurnRunnerFn;
  resolveRuntimeConnectionForAgent: (
    agentId: string,
    modelOverride?: string | null,
  ) => Promise<RuntimeModelConnection>;
  contextPolicyStore: ContextPolicyStore;
  modelCatalog: ModelCatalogService;
  loadToolsForActor: (
    actorId: string,
    initiator?: AuditInitiator,
  ) => (botId: string) => Promise<GrantedTool[]>;
  auditStore: AuditStore;
}) {
  const {
    config,
    database,
    dshRoot,
    bootDefaultCore,
    dshBinding,
    runtimeToolBinding,
    agentCoreStore,
    coreSessionLedger,
    dshHealthMonitor,
    deviceHub,
    deviceStore,
    desktopBrowserBridge,
    localBackend,
    actorFor,
    agentProfileStore,
    governedTurnRunner,
    resolveRuntimeConnectionForAgent,
    contextPolicyStore,
    modelCatalog,
    loadToolsForActor,
    auditStore,
  } = deps;

  const defaultWorkspaceBaseDir = isPgliteUrl(config.databaseUrl)
    ? path.dirname(parsePgliteDataDir(config.databaseUrl))
    : dshRoot
      ? path.dirname(path.resolve(dshRoot))
      : undefined;

  let runtimeRegistry: LocalAgentRuntimeRegistry | undefined;
  try {
    runtimeRegistry = createLocalAgentRuntimeRegistry({
      database,
      hub: deviceHub,
      deviceStore,
      encryptionKey: config.keyEncryptionKey,
      enableServerHost: !config.isTestRuntime && !config.desktopLocal,
      roleForUser: async (userId) => (await actorFor(userId)).role,
    });
    await runtimeRegistry.ensureSchema();
  } catch (error) {
    console.warn("local agents runtime registry unavailable", error);
    runtimeRegistry = undefined;
  }

  const agentCoreService = createAgentCoreEngineService({
    database,
    store: agentCoreStore,
    ledger: coreSessionLedger,
    profiles: agentProfileStore,
    bootDefaultCore,
    desktopLocal: Boolean(config.desktopLocal),
    dshHealth: dshHealthMonitor,
    ...(runtimeRegistry
      ? { localAgents: runtimeRegistry.createCoreAgentsBridge() }
      : {}),
    auditStore,
  });

  const dshChildDisposalStore = dshBinding
    ? createDshChildDisposalStore(database)
    : undefined;
  if (dshChildDisposalStore) {
    await dshChildDisposalStore.ensure().catch(() => {});
    void dshChildDisposalStore.retryPending().catch(() => {});
  }

  let localAgents: LocalAgentService | undefined;
  const dshSubagentRunner = dshBinding
    ? createDshSubagentRunner({
        targetFor: dshBinding.targetFor,
        gateway: dshBinding.gateway,
        toolGatewayUrl: dshBinding.toolGatewayUrl,
        ...(dshChildDisposalStore
          ? { disposalStore: dshChildDisposalStore }
          : {}),
        resolveConnectionForAgent: resolveRuntimeConnectionForAgent,
        modelInfo: async (modelId) => {
          const [override, catalog] = await Promise.all([
            contextPolicyStore.get(modelId).catch(() => null),
            modelCatalog.list().catch(() => ({ models: [] })),
          ]);
          const entry = catalog.models.find((m) => m.id === modelId);
          return {
            ...(override?.contextWindowTokens
              ? { contextWindow: override.contextWindowTokens }
              : entry?.contextWindow
                ? { contextWindow: entry.contextWindow }
                : {}),
            ...(entry?.supportsImages !== undefined
              ? { supportsImages: entry.supportsImages }
              : {}),
          };
        },
        resolveChildTools: async ({
          ownerUserId,
          botId,
          taskId,
          parentRunId,
          childDepth,
          childAncestors,
          effectiveMaxDepth,
          allowNestedSubagents,
          parentInitiator,
          parentAllowedToolNames,
        }) => {
          const effectiveInitiator: AuditInitiator = parentInitiator ?? {
            kind: "routine",
            id: `dsh-sub:${taskId}`,
          };
          let baseTools: readonly GrantedTool[] = [];
          if (
            parentAllowedToolNames === null ||
            parentAllowedToolNames.length > 0
          ) {
            const loaded = await restrictToolsForWorkflow(
              effectiveInitiator,
              loadToolsForActor(ownerUserId, effectiveInitiator),
            )(botId).catch(() => []);
            if (parentAllowedToolNames !== null) {
              const allowedSet = new Set(parentAllowedToolNames);
              baseTools = loaded.filter((tool) => allowedSet.has(tool.name));
            } else {
              baseTools = loaded;
            }
          }
          const inheritedBaseNames = baseTools.map((tool) => tool.name);
          if (
            !localAgents ||
            !allowNestedSubagents ||
            childDepth >= effectiveMaxDepth
          ) {
            return baseTools;
          }
          const actor = await actorFor(ownerUserId);
          const profile = await agentProfileStore
            .get(actor, botId)
            .catch(() => null);
          const nestedTools = await localAgents
            .tools({
              ownerUserId,
              botId,
              botName: profile?.name ?? null,
              threadId: `dsh-subagent-nested:${botId}`,
              parentTaskId: taskId,
              parentRunId,
              parentDepth: childDepth,
              parentAncestors: childAncestors,
              effectiveMaxDepth,
              parentInitiator: effectiveInitiator,
              parentAllowedToolNames: inheritedBaseNames,
            })
            .catch(() => []);
          return [...baseTools, ...nestedTools];
        },
      })
    : undefined;

  if (runtimeRegistry) {
    try {
      localAgents = createLocalAgentService({
        database,
        hub: deviceHub,
        deviceStore,
        encryptionKey: config.keyEncryptionKey,
        registry: runtimeRegistry,
        coreContext: {
          ...(dshSubagentRunner ? { dshSubagentRunner } : {}),
          getDshSubagentConfig: () => agentCoreService.getDshSubagentConfig(),
          getDshHealthPassive: (actorId) =>
            dshHealthMonitor.inspectPassive(actorId),
          getEffectiveBotCanonicalTarget: async (actor, botId) => {
            const view = await agentCoreService.getBotCore(actor, botId);
            return agentCoreService.toCanonicalTargetId(view.effectiveTarget);
          },
          listSubagentTargetsForBot: async (actor, botId, opts) =>
            agentCoreService.listSubagentTargetsForBot(actor, botId, opts),
          getPinnedRunTarget: async (runId) => {
            const pin = await agentCoreService.getPinnedRun(runId);
            return pin?.canonicalTarget ?? null;
          },
        },
        enableServerHost: !config.isTestRuntime && !config.desktopLocal,
        ...(defaultWorkspaceBaseDir ? { defaultWorkspaceBaseDir } : {}),
        roleForUser: async (userId) => (await actorFor(userId)).role,
        botAccessible: async (actorId, botId) =>
          agentProfileStore
            .get(await actorFor(actorId), botId)
            .then((p) => p !== null)
            .catch(() => false),
        inbox: localBackend.inbox,
        control: localBackend.control,
        deliverTurn: governedTurnRunner,
        agentOfThread: async (threadId) => {
          const rows = await database.$client.unsafe<{ agent_id: string }[]>(
            "SELECT agent_id FROM chisabot_local_threads WHERE id = $1",
            [threadId],
          );
          return rows[0]?.agent_id ?? null;
        },
        resolveConnectionForAgent: resolveRuntimeConnectionForAgent,
      });
      await localAgents.ensure();
      const interrupted = await localAgents.recover();
      if (interrupted)
        console.log(
          JSON.stringify({
            type: "local-agent-tasks-interrupted-by-restart",
            count: interrupted,
          }),
        );
      deviceHub.setExtension({
        onMessage: async (record, message) => {
          if (await desktopBrowserBridge.handleDeviceMessage(record, message)) {
            return;
          }
          await localAgents?.extension.onMessage?.(record, message);
        },
        onHello: (record) => localAgents?.extension.onHello?.(record),
        gate: (record, operation, args) =>
          localAgents?.extension.gate?.(record, operation, args) ?? null,
      });
    } catch (error) {
      console.warn("local agents unavailable", error);
      localAgents = undefined;
      deviceHub.setExtension({
        onMessage: async (record, message) => {
          await desktopBrowserBridge.handleDeviceMessage(record, message);
        },
      });
    }
  } else {
    deviceHub.setExtension({
      onMessage: async (record, message) => {
        await desktopBrowserBridge.handleDeviceMessage(record, message);
      },
    });
  }

  if (dshBinding && localAgents) {
    const activeLocalAgents = localAgents;
    dshBinding.onParentStop = async (runId) => {
      await activeLocalAgents.stopChildrenForParentRun(runId);
    };
  }

  const capacityCorePinner: NonNullable<
    Parameters<typeof setExecutionCapacityCorePinner>[0]
  > = {
    prepareForThread: async ({ threadId, runId, ownerUserId, botId }) => {
      const actor = await actorFor(ownerUserId);
      return agentCoreService.prepareAdmissionPin({
        actor,
        botId,
        threadId,
        runId,
      });
    },
    commitInTx: (prepared, tx) =>
      agentCoreService.commitAdmissionPin(prepared, tx),
    cancelRunPin: async (runId, tx) => {
      await tx.unsafe(
        `UPDATE chisabot_run_core_bindings
         SET state = 'cancelled', failure_code = 'core_cancelled', updated_at = now()
         WHERE run_id = $1 AND state = 'admitted'`,
        [runId],
      );
    },
  };
  setExecutionCapacityCorePinner(capacityCorePinner);

  const agentCoreRuntimeBinding: NonNullable<
    Parameters<typeof setAgentCoreRuntime>[0]
  > = {
    coreEngineService: agentCoreService,
    ...(dshBinding ? { dshBinding } : {}),
    toolBinding: runtimeToolBinding,
    ...(localAgents
      ? {
          localAgents: {
            dispatchCoreAttempt: (input) =>
              localAgents.dispatchCoreAttempt(input),
            stopAttempt: (input) => localAgents.stopAttempt(input),
            stopChildrenForParentRun: (parentRunId) =>
              localAgents.stopChildrenForParentRun(parentRunId),
            subscribeTaskEvents: (taskId, opts) =>
              localAgents.subscribeTaskEvents(taskId, opts),
          },
        }
      : {}),
    actorFor,
  };
  setAgentCoreRuntime(agentCoreRuntimeBinding);
  localBackend.setRunCommittedListener((event) => {
    coreSessionLedger.notifyRunCanonicallyCommitted(event);
  });

  function cleanupGlobalBindings() {
    localBackend.setRunCommittedListener(undefined);
    dshChildDisposalStore?.stop();
    if (currentExecutionCapacityCorePinner() === capacityCorePinner) {
      setExecutionCapacityCorePinner(null);
    }
    if (currentAgentCoreRuntime() === agentCoreRuntimeBinding) {
      setAgentCoreRuntime(undefined);
    }
  }

  return {
    localAgents,
    agentCoreService,
    cleanupGlobalBindings,
  };
}
