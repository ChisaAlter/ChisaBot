import {
  createStateStore,
  JSONUIProvider,
  Renderer,
  type Spec,
} from "@json-render/react";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { LinkCardStack } from "@/components/rich-previews/link-card";
import { ImagePile } from "@/components/rich-previews/rich-previews";
import { useExternalConnection } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import "@/components/chat/turn-timeline.css";
import { useDeclaredBotId } from "@/lib/conversations/active-bot";
import { useConversation } from "@/lib/conversations/conversation";
import {
  extractStandaloneMediaDeck,
  upgradeNestedMediaDecks,
} from "@/lib/conversations/json-render/media-deck";
import { jsonRenderRegistry } from "@/lib/conversations/json-render/registry";
import {
  ChoiceProvider,
  choiceOptionsOf,
  copyText,
  openInNewTab,
  RichUiProvider,
} from "@/lib/conversations/json-render/rich-context";
import {
  SecretFieldRegistry,
  SecretFieldRegistryContext,
} from "@/lib/generative-ui/secret-field-registry";
import { executeUpdateSetting } from "@/lib/generative-ui/setting-actions";
import { executeSaveSecret } from "@/lib/generative-ui/vault-actions";
import { needsShell } from "../../../../shared/json-render/shell";
import { looksLikePlaintextSecret } from "../../../../shared/secret-detect";

/*
 * 对话里 render_ui 界面的真正渲染（json-render 注册表、图表、表单……）。从 render-ui-tool.tsx 拆出来按需加载：
 * 工具注册（useRenderTool）要在聊天首屏就挂上，但只有机器人真的画了界面才需要这一整套组件（DESIGN.md §41.5）。
 */

/** 把规范里的 /state 顶层键同步进这张界面的状态（只在生成过程中；生成完毕后状态归用户的输入所有）。 */
function topLevelPointers(state: Record<string, unknown> | undefined) {
  const updates: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state ?? {})) {
    updates[`/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`] = value;
  }
  return updates;
}

export function JsonRenderSurface({
  spec,
  streaming,
  title,
  toolCallId,
  callKey,
  allowSystemSecretTemplate = false,
}: {
  spec: Spec;
  streaming: boolean;
  title?: string;
  toolCallId?: string;
  callKey?: string;
  /** 内部 React prop：仅系统凭据模板挂载传 true，绝不从 spec JSON 读取。 */
  allowSystemSecretTemplate?: boolean;
}) {
  const conversation = useConversation();
  const queryClient = useQueryClient();
  const currentAgentId = useDeclaredBotId();
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  // 互斥选项（CB-090）：这张界面里的 choice 按钮，和对话记录里这张界面之后用户说的第一句话。
  const choiceOptions = useMemo(
    () =>
      choiceOptionsOf(
        spec.elements as
          | Record<string, { type?: string; props?: unknown }>
          | undefined,
      ),
    [spec.elements],
  );
  const answered =
    !streaming && toolCallId && choiceOptions.length > 0
      ? (conversation?.replyAfter?.(toolCallId, callKey) ?? null)
      : null;
  // 最外层不是 Card、又有字直接落在背景上：整张界面自己当外壳（DESIGN.md §29，shared/json-render/shell.ts）。
  const shell = useMemo(() => needsShell(spec), [spec]);
  const mediaDeck = useMemo(
    () => (streaming ? null : extractStandaloneMediaDeck(spec)),
    [spec, streaming],
  );
  const chatSpec = useMemo(
    () => (streaming ? spec : upgradeNestedMediaDecks(spec)),
    [spec, streaming],
  );

  // 每张界面一个状态仓库；表单输入写在这里，不会影响别的消息里的界面。
  // biome-ignore lint/correctness/useExhaustiveDependencies: created once per surface on purpose.
  const store = useMemo(() => createStateStore({ ...(spec.state ?? {}) }), []);
  const settled = useRef(!streaming);
  useExternalConnection(
    settled.current
      ? false
      : `${objectConnectionKey(spec.state)}:${streaming ? 1 : 0}:${objectConnectionKey(store)}`,
    () => {
      if (settled.current) return;
      store.update(
        topLevelPointers(spec.state as Record<string, unknown> | undefined),
      );
      if (!streaming) settled.current = true;
    },
  );

  // 每张界面一个独立的密钥句柄注册表；密码输入是非受控 DOM ref，绝不写进上面的 store。
  const secretFields = useMemo(() => new SecretFieldRegistry(), []);

  const handlers = useMemo(
    () => ({
      send_message: (params: Record<string, unknown>) => {
        const ask = conversationRef.current?.ask;
        const said = [params.text, params.message, params.content].find(
          (value): value is string =>
            typeof value === "string" && value.trim() !== "",
        );
        const base = said?.trim() ?? "";
        if (!base) {
          throw new Error("发送内容不能为空。");
        }
        if (looksLikePlaintextSecret(base)) {
          console.warn(
            "[json-render] blocked send_message with secret-like text",
          );
          throw new Error("消息包含疑似密钥，为保护安全已拦截，未发送。");
        }
        if (!ask) return;
        ask(base);
        return { sent: true };
      },
      update_setting: (params: Record<string, unknown>) =>
        executeUpdateSetting(params, { queryClient, currentAgentId }),
      ...(allowSystemSecretTemplate
        ? {
            save_secret: (params: Record<string, unknown>) =>
              executeSaveSecret(params, {
                secretFields,
                queryClient,
              }),
          }
        : {}),
      open_link: (params: Record<string, unknown>) => {
        const url = typeof params.url === "string" ? params.url : "";
        if (!/^https?:\/\//i.test(url)) return;
        window.open(url, "_blank", "noopener,noreferrer");
      },
      copy_text: (params: Record<string, unknown>) => {
        if (typeof params.text === "string" && params.text)
          void copyText(params.text);
      },
      // 对话里的界面没有「刷新」：只有右栏面板会重新取数。
      refresh_panel: () => {},
    }),
    [queryClient, currentAgentId, allowSystemSecretTemplate, secretFields],
  );
  // 列表行 / 磁贴上的 ask（替用户发一句话）走同一个对话。
  const rich = useMemo(
    () => ({
      surface: "chat" as const,
      openLink: openInNewTab,
      copy: copyText,
      ask: conversation?.ask
        ? (text: string) => conversationRef.current?.ask(text)
        : undefined,
    }),
    [conversation?.ask],
  );

  if (mediaDeck) {
    return (
      <section
        aria-label={title || "机器人生成的界面"}
        className="jr-surface jr-surface-full"
        data-media-deck={mediaDeck.kind}
        data-width-tier="full"
      >
        {mediaDeck.kind === "images" ? (
          <ImagePile align="start" images={mediaDeck.items} />
        ) : (
          <LinkCardStack items={mediaDeck.items} />
        )}
      </section>
    );
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了
    <div
      aria-busy={streaming || undefined}
      aria-label={title || "机器人生成的界面"}
      className={
        shell
          ? "jr-surface jr-surface-full jr-card"
          : "jr-surface jr-surface-full"
      }
      data-streaming={streaming || undefined}
      data-surface={shell ? "bubble" : undefined}
      data-width-tier="full"
      role="region"
    >
      <SecretFieldRegistryContext.Provider value={secretFields}>
        <RichUiProvider value={rich}>
          <ChoiceProvider
            ask={rich.ask}
            initial={answered}
            options={choiceOptions}
          >
            <JSONUIProvider
              handlers={handlers}
              registry={jsonRenderRegistry}
              store={store}
            >
              <Renderer
                loading={streaming}
                registry={jsonRenderRegistry}
                spec={chatSpec}
              />
            </JSONUIProvider>
          </ChoiceProvider>
        </RichUiProvider>
      </SecretFieldRegistryContext.Provider>
    </div>
  );
}
