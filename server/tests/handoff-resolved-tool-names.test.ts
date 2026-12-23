import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import type { RunAgentInput } from "@ag-ui/client";
import { z } from "zod";
import { createActorAgentResolver } from "../src/agents/agent-resolver";
import { createTurnToolAndResolverAssembly } from "../src/agents/turn-tool-assembly";
import type { AuditInitiator } from "../src/audit";
import type {
  RegisteredAgent,
  RuntimeModel,
} from "../src/conversation-runtime";
import type { LocalAgentService } from "../src/local-agents/service";
import {
  createLocalAgentTools,
  type LocalAgentToolsDeps,
} from "../src/local-agents/tools";
import type { GrantedTool } from "../src/plugins/tools";

type AgentActor = Parameters<
  Parameters<typeof createActorAgentResolver>[0]["loadAgents"]
>[0];

const OWNER_ACTOR: AgentActor = {
  id: "user-owner-1",
  role: "admin",
};

const BUILTIN_BOT: RegisteredAgent = {
  id: "bot-alpha",
  name: "Alpha",
  type: "built_in",
  systemPrompt: "You are a helpful test assistant.",
};

const RUNTIME_MODEL: RuntimeModel = {
  provider: "openai",
  baseUrl: "https://api.example.invalid/v1",
  defaultModel: "gpt-4o-mini",
};

function makeTool(name: string, ref: string): GrantedTool {
  return {
    name,
    ref,
    description: `Tool ${name}`,
    parameters: z.object({}),
    execute: async () => "ok",
  };
}

function makeRunInput(
  overrides: Partial<RunAgentInput> = {},
): RunAgentInput {
  return {
    threadId: "thread-1",
    runId: "run-1",
    messages: [{ id: "m-1", role: "user", content: "hello" }],
    tools: [],
    context: [],
    forwardedProps: {},
    state: {},
    ...overrides,
  };
}

async function runAgentUntilAbort(
  agent: {
    run: (input: RunAgentInput) => {
      subscribe: (observer: {
        next?: (event: unknown) => void;
        error?: (err: unknown) => void;
        complete?: () => void;
      }) => { unsubscribe: () => void };
    };
  },
  input: RunAgentInput,
): Promise<void> {
  await new Promise<void>((resolve) => {
    const sub = agent.run(input).subscribe({
      next: () => {},
      error: () => {
        sub.unsubscribe();
        resolve();
      },
      complete: () => {
        sub.unsubscribe();
        resolve();
      },
    });
  });
}

describe("handoff resolved base tool names reuse", () => {
  test("createActorAgentResolver forwards exact tool.name values (without tool.ref) to handoffForActor while keeping turnToolsByBot intact", async () => {
    let loadToolsCalls = 0;
    const observedBaseNames: Array<readonly string[] | undefined> = [];
    let capturedGetAvailableToolNames:
      | ((botId: string) => ReadonlySet<string> | undefined)
      | undefined;
    let capturedGetBaseToolNames:
      | ((botId: string) => readonly string[] | undefined)
      | undefined;

    const resolver = createActorAgentResolver({
      loadAgents: async () => [BUILTIN_BOT],
      loadAgent: async (_actor, id) => (id === BUILTIN_BOT.id ? BUILTIN_BOT : null),
      model: RUNTIME_MODEL,
      resolveModelApiKey: async () => "sk-test-only",
      loadToolsForActor: () => async () => {
        loadToolsCalls += 1;
        return [
          makeTool("mcp_docs_search", "mcp:server-1/docs_search"),
          makeTool("web_search", "builtin/web_search"),
        ];
      },
      loadPersonalMemoryForActor: (_actorId, getAvailableToolNames) => {
        capturedGetAvailableToolNames = getAvailableToolNames;
        return async () => "";
      },
      handoffForActor: (_actorId, _initiator, _depth, getBaseToolNames) => {
        capturedGetBaseToolNames = getBaseToolNames;
        return async (botId) => {
          observedBaseNames.push(getBaseToolNames?.(botId));
          throw new Error("stop-after-handoff");
        };
      },
    });

    const agent = await resolver.resolveAgentForActor(
      OWNER_ACTOR,
      BUILTIN_BOT.id,
    );
    expect(agent).toBeDefined();
    expect(loadToolsCalls).toBe(1);
    expect(capturedGetBaseToolNames).toBeDefined();
    expect(capturedGetBaseToolNames?.("unknown-bot")).toBeUndefined();

    // loadPersonalMemoryForActor keeps both name and ref for requiresTools checks
    const observedMemoryToolSet = capturedGetAvailableToolNames?.(BUILTIN_BOT.id);
    expect(observedMemoryToolSet).toBeDefined();
    expect(observedMemoryToolSet?.has("mcp_docs_search")).toBe(true);
    expect(observedMemoryToolSet?.has("mcp:server-1/docs_search")).toBe(true);
    expect(observedMemoryToolSet?.has("web_search")).toBe(true);
    expect(observedMemoryToolSet?.has("builtin/web_search")).toBe(true);

    if (!agent) throw new Error("expected agent");
    await runAgentUntilAbort(agent, makeRunInput());

    // handoff received exact tool.name array only (zero tool.ref entries) and never reloaded tools
    expect(observedBaseNames).toEqual([["mcp_docs_search", "web_search"]]);
    expect(loadToolsCalls).toBe(1);

    // Fresh resolution does not share stale state from the previous turn
    let secondTurnGetBaseToolNames:
      | ((botId: string) => readonly string[] | undefined)
      | undefined;
    const isolatedResolver = createActorAgentResolver({
      loadAgents: async () => [BUILTIN_BOT],
      loadAgent: async (_actor, id) => (id === BUILTIN_BOT.id ? BUILTIN_BOT : null),
      model: RUNTIME_MODEL,
      resolveModelApiKey: async () => "sk-test-only",
      loadToolsForActor: () => async () => [makeTool("fresh_tool", "ref/fresh")],
      handoffForActor: (_actorId, _initiator, _depth, getBaseToolNames) => {
        secondTurnGetBaseToolNames = getBaseToolNames;
        return async () => [];
      },
    });
    await isolatedResolver.resolveAgentForActor(OWNER_ACTOR, BUILTIN_BOT.id);
    expect(secondTurnGetBaseToolNames?.(BUILTIN_BOT.id)).toEqual(["fresh_tool"]);
    expect(capturedGetBaseToolNames?.(BUILTIN_BOT.id)).toEqual([
      "mcp_docs_search",
      "web_search",
    ]);
  });

  test("createLocalAgentTools skips resolveParentAllowedToolNames when grant.mode is none", async () => {
    let resolverCalls = 0;
    let deriveCalls = 0;

    const deps = {
      registry: {
        sql: {} as LocalAgentToolsDeps["registry"]["sql"],
        hub: { isOnline: () => false },
        deviceStore: { forOwner: async () => [] },
        instancesStore: {
          listGrantedInstances: async () => ({
            grant: { mode: "none" as const },
            instances: [],
          }),
        },
        settingsFor: async () => {
          throw new Error("should not load settings");
        },
        visibleInstances: async () => [],
      },
      taskStore: {
        taskRow: async () => null,
        ownedByTaskOrSession: async () => {
          throw new Error("not used");
        },
        view: () => {
          throw new Error("not used");
        },
        waitForStatusChange: async () => {
          throw new Error("not used");
        },
        forThread: async () => [],
      },
      coreDispatch: {
        isDescendantOrSiblingSubtask: async () => false,
        resolveGrantedDshSubagent: async () => null,
        deriveParentExecutionContext: async () => {
          deriveCalls += 1;
          throw new Error("should not derive parent context");
        },
        start: async () => {
          throw new Error("not used");
        },
        runSubagent: async () => {
          throw new Error("not used");
        },
        continueTask: async () => {
          throw new Error("not used");
        },
        stop: async () => {
          throw new Error("not used");
        },
      },
    } as unknown as LocalAgentToolsDeps;

    const { tools } = createLocalAgentTools(deps);
    const returned = await tools({
      ownerUserId: OWNER_ACTOR.id,
      botId: BUILTIN_BOT.id,
      botName: BUILTIN_BOT.name,
      threadId: "thread-none",
      resolveParentAllowedToolNames: async () => {
        resolverCalls += 1;
        return ["should_not_run"];
      },
    });

    expect(returned).toEqual([]);
    expect(resolverCalls).toBe(0);
    expect(deriveCalls).toBe(0);
  });

  test("createLocalAgentTools invokes resolveParentAllowedToolNames once when grant.mode !== none and forwards names to deriveParentExecutionContext and continueTask", async () => {
    let resolverCalls = 0;
    const derivedAllowedLists: Array<readonly string[] | null | undefined> = [];
    const continuedAllowedLists: Array<readonly string[] | null | undefined> = [];

    const deps = {
      registry: {
        sql: {} as LocalAgentToolsDeps["registry"]["sql"],
        hub: { isOnline: () => false },
        deviceStore: { forOwner: async () => [] },
        instancesStore: {
          listGrantedInstances: async () => ({
            grant: { mode: "all" as const },
            instances: [],
          }),
        },
        settingsFor: async () => {
          throw new Error("not used");
        },
        visibleInstances: async () => [],
      },
      taskStore: {
        taskRow: async (id: string) => ({
          id,
          owner_user_id: OWNER_ACTOR.id,
          execution_role: "subagent",
        }),
        ownedByTaskOrSession: async () => ({
          id: "task-123",
          owner_user_id: OWNER_ACTOR.id,
          execution_role: "subagent",
        }),
        view: () => {
          throw new Error("not used");
        },
        waitForStatusChange: async () => {
          throw new Error("not used");
        },
        forThread: async () => [],
      },
      coreDispatch: {
        isDescendantOrSiblingSubtask: async () => true,
        resolveGrantedDshSubagent: async () => ({
          config: {
            enabled: true,
            exposeAsTool: false,
            description: "DSH subagent",
          },
        }),
        deriveParentExecutionContext: async (input: {
          parentAllowedToolNames?: readonly string[] | null;
        }) => {
          derivedAllowedLists.push(input.parentAllowedToolNames);
          return {
            parentDepth: 0,
            parentAncestors: [],
            parentMaxDepth: null,
            parentAllowedToolNames: input.parentAllowedToolNames ?? null,
          };
        },
        start: async () => {
          throw new Error("not used");
        },
        runSubagent: async () => {
          throw new Error("not used");
        },
        continueTask: async (input: {
          callerAllowedToolNames?: readonly string[] | null;
        }) => {
          continuedAllowedLists.push(input.callerAllowedToolNames);
          return {
            timedOut: false,
            task: {
              id: "task-123",
              sessionId: "sess-1",
              status: "done",
              continuable: true,
              turnCount: 2,
              instanceName: "DSH",
              instanceId: "dsh",
              agent: "builtin",
              deviceName: "server",
              cwd: "/tmp",
              summary: "continued ok",
              diff: null,
              error: null,
              profile: "workspace",
              isolation: "worktree",
            },
          };
        },
        stop: async () => {
          throw new Error("not used");
        },
      },
    } as unknown as LocalAgentToolsDeps;

    const { tools } = createLocalAgentTools(deps);
    const returned = await tools({
      ownerUserId: OWNER_ACTOR.id,
      botId: BUILTIN_BOT.id,
      botName: BUILTIN_BOT.name,
      threadId: "thread-granted",
      resolveParentAllowedToolNames: async () => {
        resolverCalls += 1;
        return ["web_search", "mcp_docs_search"];
      },
    });

    expect(resolverCalls).toBe(1);
    expect(derivedAllowedLists).toEqual([["web_search", "mcp_docs_search"]]);

    const continueTool = returned.find((t) => t.name === "local_agent_continue");
    expect(continueTool).toBeDefined();
    if (!continueTool) throw new Error("expected local_agent_continue");

    const output = await continueTool.execute({
      taskId: "task-123",
      prompt: "follow up",
      mode: "wait",
    });
    expect(output).toContain("task-123");
    expect(continuedAllowedLists).toEqual([["web_search", "mcp_docs_search"]]);
    // Must not re-invoke resolver when executing local_agent_continue
    expect(resolverCalls).toBe(1);

    // Explicit parentAllowedToolNames takes precedence and skips resolver
    let skippedResolverCalls = 0;
    await tools({
      ownerUserId: OWNER_ACTOR.id,
      botId: BUILTIN_BOT.id,
      botName: BUILTIN_BOT.name,
      threadId: "thread-explicit",
      parentAllowedToolNames: ["only_explicit"],
      resolveParentAllowedToolNames: async () => {
        skippedResolverCalls += 1;
        return ["should_not_be_used"];
      },
    });
    expect(skippedResolverCalls).toBe(0);
    expect(derivedAllowedLists).toEqual([
      ["web_search", "mcp_docs_search"],
      ["only_explicit"],
    ]);
  });

  test("turn-tool-assembly calls loadToolsForActor once (down from 2) on 1:1 and scheduled turns, and defers fallback when unprimed", async () => {
    let deviceToolsLoadCount = 0;
    let githubToolsLoadCount = 0;
    const localAgentsCalls: Array<{
      parentAllowedToolNames?: readonly string[] | null;
      hasResolver: boolean;
      resolveParentAllowedToolNames?: () => Promise<readonly string[] | null>;
    }> = [];

    let grantMode: "none" | "all" = "none";

    const fakeLocalAgents = {
      tools: async (input: {
        parentAllowedToolNames?: readonly string[] | null;
        resolveParentAllowedToolNames?: () => Promise<readonly string[] | null>;
      }) => {
        localAgentsCalls.push({
          parentAllowedToolNames: input.parentAllowedToolNames,
          hasResolver: typeof input.resolveParentAllowedToolNames === "function",
          resolveParentAllowedToolNames: input.resolveParentAllowedToolNames,
        });
        if (grantMode === "none") return [];
        if (
          input.parentAllowedToolNames === undefined &&
          input.resolveParentAllowedToolNames
        ) {
          await input.resolveParentAllowedToolNames();
        }
        return [];
      },
    } as unknown as LocalAgentService;

    const assembly = createTurnToolAndResolverAssembly({
      config: {
        keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
        computer: undefined,
      } as Parameters<typeof createTurnToolAndResolverAssembly>[0]["config"],
      database: {} as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["database"],
      imUntrustedScopeStore: new AsyncLocalStorage<boolean>(),
      actorFor: async () => OWNER_ACTOR,
      agentProfileStore: {
        get: async () => ({
          id: BUILTIN_BOT.id,
          name: BUILTIN_BOT.name,
        }),
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["agentProfileStore"],
      channelStore: {} as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["channelStore"],
      peopleStore: {
        find: async () => ({
          id: OWNER_ACTOR.id,
          email: "owner@example.com",
          revoked: false,
        }),
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["peopleStore"],
      pluginStore: {
        agentOwner: async () => OWNER_ACTOR.id,
        listForAgent: async () => ({
          tools: [],
          skills: [],
          customInstructions: [],
        }),
        skillsForAgent: async () => [],
        serverIds: async () => [],
        botsReachableFrom: async () => [],
        listSkillsForAgent: async () => [],
        listCatalog: async () => [],
        listConnectedVendors: async () => [],
        listGrants: async () => [],
        listToolsForAgent: async () => [],
        listServersForAgent: async () => [],
        getAgentGrants: async () => [],
        callTool: async () => "",
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["pluginStore"],
      auditStore: {
        record: async () => {},
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["auditStore"],
      approvalService: {} as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["approvalService"],
      approvalQuestions: {
        markAnsweredInPlace: async () => {},
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["approvalQuestions"],
      confirmations: {
        tools: () => [],
        wrap: (tools: readonly GrantedTool[]) => tools,
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["confirmations"],
      handoffDesk: {} as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["handoffDesk"],
      coworkerService: {
        tools: async () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["coworkerService"],
      botLifecycle: {} as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["botLifecycle"],
      agentPurge: {} as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["agentPurge"],
      modelCatalog: {} as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["modelCatalog"],
      modelSettings: {
        resolve: async () => ({ model: "gpt-4o-mini" }),
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["modelSettings"],
      agentModels: {
        resolveModel: async () => "gpt-4o-mini",
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["agentModels"],
      runtimeModel: RUNTIME_MODEL,
      resolveRuntimeModelApiKey: async () => "sk-test-only",
      resolveRuntimeConnection: async () => ({
        model: RUNTIME_MODEL,
        apiKey: "sk-test-only",
      }),
      resolveRuntimeConnectionForAgent: async () => ({
        model: RUNTIME_MODEL,
        apiKey: "sk-test-only",
      }),
      chooseSkills: async () => null,
      adaptiveRouter: undefined as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["adaptiveRouter"],
      scenarioRouting: {
        resolveRoute: async () => ({ kind: "none" }),
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["scenarioRouting"],
      logScenarioRouteEvent: async () => {},
      modelObservationService: undefined as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["modelObservationService"],
      usageBreakdownService: undefined as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["usageBreakdownService"],
      promptWorkbenchStore: undefined as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["promptWorkbenchStore"],
      stallGuard: undefined as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["stallGuard"],
      quotaService: {
        check: async () => ({ allowed: true }),
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["quotaService"],
      loadAgentsForActor: async () => [BUILTIN_BOT],
      loadAgentForActor: async (_actor, id) =>
        id === BUILTIN_BOT.id ? BUILTIN_BOT : null,
      userInstructionsStore: {
        read: async () => "",
        forActor: async () => "",
        listForActor: async () => [],
        get: async () => null,
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["userInstructionsStore"],
      memoryNotes: {
        tools: () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["memoryNotes"],
      chisaSkills: {
        tools: () => [],
        listActive: async () => [],
        listEnabledForAgent: async () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["chisaSkills"],
      vault: {
        tools: () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["vault"],
      github: {
        tools: async () => {
          githubToolsLoadCount += 1;
          return [makeTool("github_list_prs", "github/list_prs")];
        },
        status: async () => null,
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["github"],
      personalSources: {
        tools: () => [],
        status: async () => null,
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["personalSources"],
      pages: {
        tools: () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["pages"],
      chatFiles: {
        tools: async () => [],
        media: { describeTransient: async () => null },
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["chatFiles"],
      botLibrary: {
        tools: () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["botLibrary"],
      mediaPool: {
        tools: async () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["mediaPool"],
      speechService: {
        isTtsReady: async () => false,
        tools: () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["speechService"],
      webSearchSettings: {
        get: async () => ({ enabled: false }),
        resolveForModel: async () => ({
          mode: "provider" as const,
          provider: "builtin" as const,
        }),
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["webSearchSettings"],
      appPackageStore: {
        list: async () => [],
        listApprovedForAgent: async () => [],
        listForAgent: async () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["appPackageStore"],
      appSandboxRunner: {} as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["appSandboxRunner"],
      deviceHub: {
        advanceDirectionEpoch: () => {},
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["deviceHub"],
      browserCompanion: {
        bindThreadAttachment: () => {},
        toolsForThread: async () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["browserCompanion"],
      deviceToolsFor: async () => {
        deviceToolsLoadCount += 1;
        return [makeTool("device_screenshot", "device/screenshot")];
      },
      fleetAudit: {
        tools: () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["fleetAudit"],
      wakeUpStore: {
        tools: () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["wakeUpStore"],
      workflowStore: {
        tools: () => [],
      } as unknown as Parameters<
        typeof createTurnToolAndResolverAssembly
      >[0]["workflowStore"],
      workflowEngineRef: () =>
        ({
          tools: () => [],
        }) as unknown as ReturnType<
          Parameters<
            typeof createTurnToolAndResolverAssembly
          >[0]["workflowEngineRef"]
        >,
      channelSourceForRun: async () => null,
      sourceForCoordinationRun: async () => null,
      isGroupChannelThread: async () => false,
      getDeliveryNotifications: () =>
        ({
          send: async () => {},
        }) as unknown as ReturnType<
          Parameters<
            typeof createTurnToolAndResolverAssembly
          >[0]["getDeliveryNotifications"]
        >,
      getImService: () => undefined,
      getSharingService: () => undefined,
      getWorkerService: () =>
        ({
          delegationTools: async () => [],
        }) as unknown as ReturnType<
          Parameters<
            typeof createTurnToolAndResolverAssembly
          >[0]["getWorkerService"]
        >,
      getLocalAgents: () => fakeLocalAgents,
      getSchedules: () =>
        ({
          tools: async () => [],
        }) as unknown as ReturnType<
          Parameters<
            typeof createTurnToolAndResolverAssembly
          >[0]["getSchedules"]
        >,
      getLivePanelService: () =>
        ({
          tools: async () => [],
        }) as unknown as ReturnType<
          Parameters<
            typeof createTurnToolAndResolverAssembly
          >[0]["getLivePanelService"]
        >,
      getPanels: () =>
        ({
          authoringTools: async () => [],
        }) as unknown as ReturnType<
          Parameters<typeof createTurnToolAndResolverAssembly>[0]["getPanels"]
        >,
    });

    // 1. 1:1 person turn: loadToolsForActor runs once (not twice), handoff reuses exact tool names
    grantMode = "none";
    const personAgent = await assembly.actorAgentResolver.resolveAgentForActor(
      OWNER_ACTOR,
      BUILTIN_BOT.id,
    );
    expect(personAgent).toBeDefined();
    expect(deviceToolsLoadCount).toBe(1);
    expect(githubToolsLoadCount).toBe(1);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        [
          `data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      )) as unknown as typeof fetch;
    try {
      if (!personAgent) throw new Error("expected personAgent");
      await runAgentUntilAbort(
        personAgent,
        makeRunInput({ threadId: "dm-thread-1", runId: "run-dm-1" }),
      );

      expect(deviceToolsLoadCount).toBe(1);
      expect(githubToolsLoadCount).toBe(1);
      expect(localAgentsCalls).toHaveLength(1);
      expect(localAgentsCalls[0]?.hasResolver).toBe(false);
      expect(localAgentsCalls[0]?.parentAllowedToolNames).toContain(
        "github_list_prs",
      );
      expect(localAgentsCalls[0]?.parentAllowedToolNames).toContain(
        "device_screenshot",
      );
      expect(localAgentsCalls[0]?.parentAllowedToolNames).not.toContain(
        "github/list_prs",
      );
      expect(localAgentsCalls[0]?.parentAllowedToolNames).not.toContain(
        "device/screenshot",
      );

      // 2. Scheduled routine turn: also runs loadToolsForActor once (down from 2)
      deviceToolsLoadCount = 0;
      githubToolsLoadCount = 0;
      localAgentsCalls.length = 0;
      grantMode = "all";

      const scheduleInitiator: AuditInitiator = {
        kind: "routine",
        id: "schedule:daily-summary",
      };
      const scheduledAgent =
        await assembly.actorAgentResolver.resolveAgentForActor(
          OWNER_ACTOR,
          BUILTIN_BOT.id,
          { initiator: scheduleInitiator },
        );
      expect(scheduledAgent).toBeDefined();
      expect(deviceToolsLoadCount).toBe(1);
      expect(githubToolsLoadCount).toBe(1);

      if (!scheduledAgent) throw new Error("expected scheduledAgent");
      await runAgentUntilAbort(
        scheduledAgent,
        makeRunInput({
          threadId: "schedule-thread-1",
          runId: "run-sched-1",
          forwardedProps: { chisabotSchedule: { id: "daily-summary" } },
        }),
      );

      expect(deviceToolsLoadCount).toBe(1);
      expect(githubToolsLoadCount).toBe(1);
      expect(localAgentsCalls).toHaveLength(1);
      expect(localAgentsCalls[0]?.hasResolver).toBe(false);
      expect(localAgentsCalls[0]?.parentAllowedToolNames).toContain(
        "github_list_prs",
      );
      expect(localAgentsCalls[0]?.parentAllowedToolNames).toContain(
        "device_screenshot",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
