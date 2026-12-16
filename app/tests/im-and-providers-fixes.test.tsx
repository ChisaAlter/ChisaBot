import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { AddProviderDialog } from "@/components/agent-providers/add-provider-dialog";
import { EnvironmentBoundaryPanel } from "@/components/agent-providers/environment-boundary-panel";
import { InstanceDetailPane } from "@/components/agent-providers/instance-detail-pane";
import { NativeEngineDetailPane } from "@/components/agent-providers/native-engine-detail-pane";
import { ConnectionDialog, PlatformQrLogin } from "@/components/im/im";
import {
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  type GlobalAgentCoreSettingsView,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import { resolveGlobalCoreCatalogView } from "@/lib/agent-core/selectors";
import {
  type AgentEnvironmentSummary,
  type AgentInstanceView,
  useThreadLocalTasks,
} from "@/lib/local-agents";

const realFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function renderWithQuery(node: ReactNode, queryClient?: QueryClient) {
  const qc =
    queryClient ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  activeClients.push(qc);
  return {
    qc,
    ...render(<QueryClientProvider client={qc}>{node}</QueryClientProvider>),
  };
}

beforeEach(() => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
  for (const qc of activeClients.splice(0)) {
    qc.clear();
  }
  globalThis.fetch = realFetch;
});

function makeInstance(over: Partial<AgentInstanceView> = {}): AgentInstanceView {
  return {
    id: "inst-1",
    environmentId: "env-1",
    environmentName: "Dev Mac",
    environmentOnline: false,
    driver: "codex",
    name: "Codex Personal",
    slug: "codex-personal",
    toolName: "agent_codex_personal",
    description: "coding",
    enabled: true,
    allowAsCore: true,
    allowAsSubagent: true,
    exposeAsTool: false,
    isDefaultSeed: false,
    sortOrder: 0,
    config: {},
    envVars: [
      {
        name: "OPENAI_API_KEY",
        value: "",
        sensitive: true,
        hasValue: true,
      },
    ],
    probe: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function makeEnv(
  over: Partial<AgentEnvironmentSummary> = {},
): AgentEnvironmentSummary {
  return {
    id: "env-1",
    kind: "server",
    name: "Server Host",
    platform: "linux",
    online: true,
    profile: "workspace",
    isolation: "none",
    network: true,
    workspaceRoots: [],
    instanceCount: 1,
    enabledCount: 1,
    detectedAt: null,
    ...over,
  };
}

describe("IM QR login fixes (P0 #2 & P1 #23)", () => {
  test("PlatformQrLogin uses next.session, forwards AbortSignal, and delays non-Weixin polls", async () => {
    const pollUrls: string[] = [];
    const pollSignals: AbortSignal[] = [];
    const pollTimestamps: number[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/im/qr/start")) {
        return new Response(
          JSON.stringify({
            session: "sess-qq-99",
            qrcode: "legacy-qr-id",
            url: "https://example.com/qr",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/im/qr/status")) {
        pollUrls.push(url);
        if (init?.signal) pollSignals.push(init.signal);
        pollTimestamps.push(Date.now());
        if (pollUrls.length >= 2) {
          return new Response(
            JSON.stringify({
              status: "confirmed",
              loginKey: "lk-123",
              account: "bot-acct",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "wait" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const doneCalls: Array<{ key: string; account: string | null }> = [];
    const { getByRole } = renderWithQuery(
      <PlatformQrLogin
        done={false}
        onDone={(key, account) => doneCalls.push({ key, account })}
        platform="qq_official"
        pollIntervalMs={40}
      />,
    );

    fireEvent.click(getByRole("button", { name: /扫码绑定/ }));

    await waitFor(() => {
      expect(doneCalls).toEqual([{ key: "lk-123", account: "bot-acct" }]);
    });
    expect(pollUrls).toHaveLength(2);
    expect(pollUrls[0]).toContain("session=sess-qq-99");
    expect(pollSignals.length).toBe(2);
    expect(pollTimestamps[1] - pollTimestamps[0]).toBeGreaterThanOrEqual(25);
  });

  test("ConnectionDialog preserves form edits made while QR scan is in flight", async () => {
    let resolvePoll!: (res: Response) => void;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/im/qr/start")) {
        return new Response(
          JSON.stringify({
            session: "sess-1",
            qrcode: "qr-1",
            url: "https://example.com/qr",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/im/qr/status")) {
        return await new Promise<Response>((resolve) => {
          resolvePoll = resolve;
        });
      }
      if (url.includes("/api/agents")) {
        return new Response(JSON.stringify({ agents: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { getByLabelText, getByRole } = renderWithQuery(
      <ConnectionDialog
        initialPlatform="qq_official"
        onOpenChange={() => {}}
        open
      />,
    );

    fireEvent.click(getByRole("button", { name: /扫码绑定/ }));
    await waitFor(() => {
      expect(resolvePoll).toBeDefined();
    });

    const nameInput = getByLabelText("名称") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "我自定义的名称" } });
    expect(nameInput.value).toBe("我自定义的名称");

    await act(async () => {
      resolvePoll(
        new Response(
          JSON.stringify({
            status: "confirmed",
            loginKey: "lk-preserved",
            account: "AppID 12345",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await new Promise<void>((r) => setTimeout(r, 0));
    });

    await waitFor(() => {
      expect((getByLabelText("名称") as HTMLInputElement).value).toBe(
        "我自定义的名称",
      );
    });
  });
});

describe("InstanceDetailPane secret & validation fixes (P0 #4, P2 #70, #71)", () => {
  test("toggling lock icon preserves keepExisting: true without wiping secret, and renaming clears hasExistingSecret", async () => {
    const putBodies: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url.includes("/api/local-agents/instances/inst-1") &&
        init?.method === "PUT"
      ) {
        const body = JSON.parse(String(init.body ?? "{}"));
        putBodies.push(body);
        return new Response(
          JSON.stringify({
            instance: makeInstance({
              envVars: [
                {
                  name: "OPENAI_API_KEY",
                  value: "",
                  sensitive: false,
                  hasValue: true,
                },
              ],
            }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { getByLabelText, getByRole } = renderWithQuery(
      <InstanceDetailPane
        instance={makeInstance()}
        onClone={() => {}}
        onDeleted={() => {}}
        onUpdated={() => {}}
        readOnly={false}
      />,
    );

    // Toggle lock off on an existing encrypted secret
    fireEvent.click(getByLabelText("切换敏感加密存储"));
    const valInput = getByLabelText("环境变量值") as HTMLInputElement;
    expect(valInput.placeholder).toContain("留空保持不变");

    fireEvent.click(getByRole("button", { name: /保存配置/ }));
    await waitFor(() => {
      expect(putBodies).toHaveLength(1);
    });
    expect(putBodies[0]).toEqual({
      envVars: [
        {
          name: "OPENAI_API_KEY",
          sensitive: false,
          keepExisting: true,
        },
      ],
    });

    // Rename away from originName clears hasExistingSecret placeholder
    const nameInput = getByLabelText("环境变量名") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "RENAMED_KEY" } });
    expect((getByLabelText("环境变量值") as HTMLInputElement).placeholder).toBe(
      "变量值",
    );
  });

  test("blocks saving invalid env var names instead of silently dropping them", async () => {
    let putCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") putCalls += 1;
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { getByLabelText, getByRole } = renderWithQuery(
      <InstanceDetailPane
        instance={makeInstance({ envVars: [] })}
        onClone={() => {}}
        onDeleted={() => {}}
        onUpdated={() => {}}
        readOnly={false}
      />,
    );

    fireEvent.click(getByRole("button", { name: /添加变量/ }));
    fireEvent.change(getByLabelText("环境变量名"), {
      target: { value: "INVALID-NAME" },
    });
    fireEvent.change(getByLabelText("环境变量值"), {
      target: { value: "secret" },
    });
    fireEvent.click(getByRole("button", { name: /保存配置/ }));

    await new Promise<void>((r) => setTimeout(r, 20));
    expect(putCalls).toBe(0);
  });
});

describe("EnvironmentBoundaryPanel fixes (P1 #46 & #47)", () => {
  test("coerces legacy full profile to workspace and keeps inherited envRoots separate from workspaceRoots", async () => {
    const putBodies: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url.includes("/api/local-agents/environments/env-1/settings") &&
        init?.method === "PUT"
      ) {
        const body = JSON.parse(String(init.body ?? "{}"));
        putBodies.push(body);
        return new Response(
          JSON.stringify({
            settings: {
              profile: "workspace",
              isolation: "none",
              network: false,
              workspaceRoots: [],
              memberAccess: false,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { getByRole, getByPlaceholderText, getByText } = renderWithQuery(
      <EnvironmentBoundaryPanel
        authorizingDefaultWorkspace={false}
        env={makeEnv()}
        envState={{
          settings: {
            profile: "full",
            isolation: "none",
            network: true,
            workspaceRoots: [],
            memberAccess: false,
          },
          effectiveRoots: ["/srv/from-env"],
          envRoots: ["/srv/from-env"],
        }}
        onAuthorizeDefaultWorkspace={() => {}}
        readOnly={false}
      />,
    );

    // Inherited envRoots shown read-only, textarea stays empty (not pinned)
    expect(getByText("/srv/from-env")).toBeTruthy();
    const textarea = getByPlaceholderText(
      "例如：/srv/workspaces/my-app",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");

    // Toggle network and save -> coerces legacy full to workspace, sends network, omits workspaceRoots
    const switches = document.querySelectorAll<HTMLElement>('[role="switch"]');
    expect(switches[0]).toBeDefined();
    if (switches[0]) fireEvent.click(switches[0]);

    fireEvent.click(getByRole("button", { name: /保存环境边界/ }));
    await waitFor(() => {
      expect(putBodies).toHaveLength(1);
    });
    expect(putBodies[0]).toEqual({
      profile: "workspace",
      network: false,
    });
  });
});

describe("useThreadLocalTasks fix (P1 #48)", () => {
  test("forwards signal and preserves cached tasks on transient poll errors", async () => {
    let callCount = 0;
    const signals: Array<AbortSignal | null | undefined> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      signals.push(init?.signal);
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            tasks: [
              {
                id: "t-1",
                status: "running",
                agentKind: "codex",
                title: "Running task",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "temporary outage" }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    function Probe() {
      const q = useThreadLocalTasks("thread-1");
      return (
        <div>
          <span data-testid="count">{(q.data ?? []).length}</span>
          <button
            onClick={() => void q.refetch()}
            type="button"
          >
            {"refetch"}
          </button>
        </div>
      );
    }

    const { getByTestId, getByRole } = renderWithQuery(<Probe />);
    await waitFor(() => {
      expect(getByTestId("count").textContent).toBe("1");
    });

    fireEvent.click(getByRole("button", { name: "refetch" }));
    await waitFor(() => {
      expect(callCount).toBeGreaterThanOrEqual(2);
    });
    // Task list is NOT wiped to []
    expect(getByTestId("count").textContent).toBe("1");
    expect(signals[0]).toBeDefined();
  });
});

describe("NativeEngineDetailPane & AddProviderDialog fixes (P1 #50, P2 #72, #74)", () => {
  test("NativeEngineDetailPane syncs empty DSH description to default on commit and separates probe vs write permissions", async () => {
    const dshEngine: UnifiedEngineCatalogItem = {
      target: "dsh",
      canonicalId: "native:dsh",
      kind: "native",
      driver: "dsh",
      name: "DSH 执行内核",
      description: "DSH",
      enabled: true,
      allowAsCore: true,
      allowAsSubagent: true,
      exposeAsTool: false,
      toolName: "agent_dsh",
      isDefaultCore: true,
      boundBotCount: 1,
      modelMode: "chisabot_catalog",
      readiness: { status: "ready", ready: true, message: "就绪" },
    };
    const globalView: GlobalAgentCoreSettingsView = {
      defaultCore: "dsh",
      personalDefaultCore: null,
      deploymentDefaultCore: "dsh",
      failurePolicy: "fail_closed",
      canManageDeployment: true,
      desktopLocal: true,
      dshHealth: {
        status: "ready",
        nodeVersion: "v24.9.0",
        nodeSupported: true,
        runtimeEntryFound: true,
        running: false,
        checkedAt: null,
      },
      dshSubagent: {
        enabled: true,
        exposeAsTool: false,
        description: DEFAULT_DSH_SUBAGENT_DESCRIPTION,
        maxDepth: 2,
      },
      engines: [dshEngine],
    };
    const catalog = resolveGlobalCoreCatalogView(globalView);

    const savedPatches: unknown[] = [];
    const { qc, getByPlaceholderText, getByRole, rerender } = renderWithQuery(
      <NativeEngineDetailPane
        autoOpenAdvanced
        canManageDshSubagent
        canProbeDsh
        coreCatalog={catalog}
        defaultCore="dsh"
        dshHealth={globalView.dshHealth}
        dshSubagent={globalView.dshSubagent}
        engine={dshEngine}
        isProbingDsh={false}
        isSavingCore={false}
        onProbeDsh={async () => {}}
        onSaveDshSubagent={async (patch) => {
          savedPatches.push(patch);
          return true;
        }}
        onSelectNativeDefault={() => {}}
      />,
    );

    const descInput = getByPlaceholderText(
      DEFAULT_DSH_SUBAGENT_DESCRIPTION,
    ) as HTMLInputElement;
    fireEvent.change(descInput, { target: { value: "   " } });
    expect(descInput.value).toBe("   ");

    fireEvent.click(getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(savedPatches).toEqual([
        { description: DEFAULT_DSH_SUBAGENT_DESCRIPTION },
      ]);
      expect(descInput.value).toBe(DEFAULT_DSH_SUBAGENT_DESCRIPTION);
    });

    // Non-admin desktopLocal: canProbeDsh=true, canManageDshSubagent=false
    rerender(
      <QueryClientProvider client={qc}>
        <NativeEngineDetailPane
          autoOpenAdvanced
          canManageDshSubagent={false}
          canProbeDsh
          coreCatalog={catalog}
          defaultCore="dsh"
          dshHealth={globalView.dshHealth}
          dshSubagent={globalView.dshSubagent}
          engine={dshEngine}
          isProbingDsh={false}
          isSavingCore={false}
          onProbeDsh={async () => {}}
          onSaveDshSubagent={async () => true}
          onSelectNativeDefault={() => {}}
        />
      </QueryClientProvider>,
    );
    const probeBtn = getByRole("button", {
      name: /重新检测/,
    }) as HTMLButtonElement;
    expect(probeBtn.disabled).toBe(false);
    expect(
      (
        getByPlaceholderText(
          DEFAULT_DSH_SUBAGENT_DESCRIPTION,
        ) as HTMLInputElement
      ).disabled,
    ).toBe(true);
  });

  test("AddProviderDialog shows error alert and retry button when ACP registry fetch fails", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "registry unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const { getByRole, findByRole } = renderWithQuery(
      <AddProviderDialog
        environmentId="env-1"
        existingSlugs={[]}
        onClaimFocusEpoch={() => 1}
        onCreated={() => {}}
        onOpenChange={() => {}}
        open
      />,
    );

    fireEvent.click(getByRole("tab", { name: "扩展智能体目录" }));
    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("registry unavailable");
    expect(getByRole("button", { name: "重试" })).toBeTruthy();
  });
});
