import type { Spec } from "@json-render/react";
import { createStateStore, JSONUIProvider, Renderer } from "@json-render/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import {
  ToolRendererProvider,
  useRegisteredToolRenderers,
} from "../../src/lib/chat/renderers";
import {
  ActiveBotProvider,
  useActiveBot,
} from "../../src/lib/conversations/active-bot";
import { ConversationProvider } from "../../src/lib/conversations/conversation";
import { jsonRenderRegistry } from "../../src/lib/conversations/json-render/registry";
import { JsonRenderSurface } from "../../src/lib/conversations/json-render-surface";
import {
  SecretFieldRegistry,
  SecretFieldRegistryContext,
} from "../../src/lib/generative-ui/secret-field-registry";
import { executeUpdateSetting } from "../../src/lib/generative-ui/setting-actions";
import { executeSaveSecret } from "../../src/lib/generative-ui/vault-actions";
import { VaultRequestSecretTool } from "../../src/lib/generative-ui/vault-request-tool";

declare global {
  interface Window {
    __G0: {
      mountSurface: (
        spec: Spec,
        allowSystemSecretTemplate?: boolean,
        botId?: string,
      ) => void;
      mountVaultTool: (callKey: string, toolComplete: boolean) => void;
      mountStoreProbe: (
        spec: Spec,
        allowSystemSecretTemplate?: boolean,
      ) => void;
      getStoreSnapshot: () => unknown;
      getAskCalls: () => string[];
      getRegistryKeys: () => string[];
    };
  }
}

let root: Root | null = null;
let storeSnapshotGetter: (() => unknown) | null = null;
let mountSeq = 0;
const askCalls: string[] = [];
const client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 0 } },
});

function BotDeclare({ botId }: { botId: string | undefined }) {
  useActiveBot(botId);
  return null;
}

function mountNode(node: React.ReactNode) {
  flushSync(() => {
    if (!root) {
      const el = document.getElementById("root");
      if (!el) throw new Error("missing #root");
      root = createRoot(el);
    }
    root.render(node);
  });
}

function VaultToolHost({
  callKey,
  toolComplete,
}: {
  callKey: string;
  toolComplete: boolean;
}) {
  const renderers = useRegisteredToolRenderers();
  const renderer = renderers.find((r) => r.name === "vault_request_secret");
  if (!renderer) return <p className="jr-text is-muted">等待渲染器注册…</p>;
  return (
    <>
      {renderer.render({
        parameters: {},
        args: {},
        result: toolComplete ? "ok" : undefined,
        toolCallId: "model_raw_tool_call_id_repeatable",
        callKey,
        status: toolComplete ? "complete" : "executing",
      })}
    </>
  );
}

window.__G0 = {
  mountSurface(spec, allowSystemSecretTemplate = false, botId) {
    mountSeq += 1;
    const seq = mountSeq;
    storeSnapshotGetter = null;
    mountNode(
      <QueryClientProvider client={client}>
        <ActiveBotProvider>
          <BotDeclare botId={botId} />
          <ConversationProvider
            ask={(text) => {
              askCalls.push(text);
            }}
          >
            <div
              className="jr-surface-host"
              style={{ maxWidth: 760, margin: "0 auto", padding: 16 }}
            >
              <JsonRenderSurface
                key={seq}
                spec={spec}
                streaming={false}
                allowSystemSecretTemplate={allowSystemSecretTemplate}
              />
            </div>
          </ConversationProvider>
        </ActiveBotProvider>
      </QueryClientProvider>,
    );
  },
  mountVaultTool(callKey, toolComplete) {
    mountSeq += 1;
    const seq = mountSeq;
    storeSnapshotGetter = null;
    mountNode(
      <QueryClientProvider client={client}>
        <ToolRendererProvider key={seq}>
          <VaultRequestSecretTool />
          <div
            className="jr-surface-host"
            style={{ maxWidth: 760, margin: "0 auto", padding: 16 }}
          >
            <VaultToolHost callKey={callKey} toolComplete={toolComplete} />
          </div>
        </ToolRendererProvider>
      </QueryClientProvider>,
    );
  },
  mountStoreProbe(spec, allowSystemSecretTemplate = false) {
    const reg = new SecretFieldRegistry();
    const store = createStateStore(spec.state ?? {});
    storeSnapshotGetter = () => store.getSnapshot();
    const qc = client;
    mountNode(
      <QueryClientProvider client={qc}>
        <SecretFieldRegistryContext.Provider value={reg}>
          <JSONUIProvider
            store={store}
            registry={jsonRenderRegistry}
            handlers={{
              send_message: (params: Record<string, unknown>) => {
                askCalls.push(String(params.text ?? ""));
              },
              update_setting: (params: Record<string, unknown>) =>
                executeUpdateSetting(params, { queryClient: qc }),
              ...(allowSystemSecretTemplate
                ? {
                    save_secret: (params: Record<string, unknown>) =>
                      executeSaveSecret(params, {
                        secretFields: reg,
                        queryClient: qc,
                      }),
                  }
                : {}),
            }}
          >
            <div
              className="jr-surface-host"
              style={{ maxWidth: 760, margin: "0 auto", padding: 16 }}
            >
              <Renderer spec={spec} registry={jsonRenderRegistry} />
            </div>
          </JSONUIProvider>
        </SecretFieldRegistryContext.Provider>
      </QueryClientProvider>,
    );
  },
  getStoreSnapshot() {
    return storeSnapshotGetter ? storeSnapshotGetter() : null;
  },
  getAskCalls() {
    return [...askCalls];
  },
  getRegistryKeys() {
    return [...Object.keys(jsonRenderRegistry)];
  },
};
