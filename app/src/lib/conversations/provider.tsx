import { useQuery } from "@tanstack/react-query";
import {
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useMemo,
  useState,
} from "react";
import { useExternalConnection, useIdleTask } from "@/hooks";
import { ToolRendererProvider, useRenderTool } from "@/lib/chat/renderers";
import { ConversationSessionProvider } from "@/lib/chat/session-client";
import { objectConnectionKey } from "@/lib/connection-key";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { ActiveBotProvider, useDeclaredBotId } from "./active-bot";
import { isSubagentRunToolName, lineOnlyRender } from "./tool-renderers";

/*
 * 重型 / 按需工具卡片渲染体统一 React.lazy：
 * 聊天与空白 compose 首屏仅同步注册轻量工具名占位元数据，避免把 vendor-markdown、
 * rich-previews、worker-card、local-agent-card、computer-tools、json-render/catalog 等代码拖入首屏预载。
 * 消息流实际出现对应工具调用时立即激活加载并由 RenderRegistry 无缝切到真实渲染器。
 */
const LazyChatFileTools = lazy(() =>
  import("./chat-file-tools").then((m) => ({ default: m.ChatFileTools })),
);
const LazyComputerTools = lazy(() =>
  import("./computer-tools").then((m) => ({ default: m.ComputerTools })),
);
const LazyWorkerTool = lazy(() =>
  import("./worker-tool").then((m) => ({ default: m.WorkerTool })),
);
const LazyLocalAgentTool = lazy(() =>
  import("./local-agent-tool").then((m) => ({ default: m.LocalAgentTool })),
);
const LazySkillTools = lazy(() =>
  import("./skill-tools").then((m) => ({ default: m.SkillTools })),
);
const LazyGalleryTools = lazy(() =>
  import("./gallery-tools").then((m) => ({ default: m.GalleryTools })),
);
const LazySandboxedTools = lazy(() =>
  import("./sandboxed-tools").then((m) => ({ default: m.SandboxedTools })),
);
const LazyRenderUiTool = lazy(() =>
  import("./render-ui-tool").then((m) => ({ default: m.RenderUiTool })),
);
const LazyPersonalSourcesTool = lazy(() =>
  import("./personal-sources-tool").then((m) => ({
    default: m.PersonalSourcesTool,
  })),
);
const LazyGithubTool = lazy(() =>
  import("./github-tool").then((m) => ({ default: m.GithubTool })),
);
const LazyVaultTool = lazy(() =>
  import("./vault-tool").then((m) => ({ default: m.VaultTool })),
);
const LazyPagesTool = lazy(() =>
  import("./pages-tool").then((m) => ({ default: m.PagesTool })),
);
const LazyScheduleTool = lazy(() =>
  import("./schedule-tool").then((m) => ({ default: m.ScheduleTool })),
);
const LazyBotFactoryTool = lazy(() =>
  import("./bot-factory-tool").then((m) => ({ default: m.BotFactoryTool })),
);
const LazyHandoffTool = lazy(() =>
  import("./handoff-tool").then((m) => ({ default: m.HandoffTool })),
);
const LazyEscalationTool = lazy(() =>
  import("./escalation-tool").then((m) => ({ default: m.EscalationTool })),
);
const LazySignInTool = lazy(() =>
  import("./sign-in-tool").then((m) => ({ default: m.SignInTool })),
);

type LazyToolGroupId =
  | "chat-files"
  | "computer"
  | "worker"
  | "local-agent"
  | "skill"
  | "render-ui"
  | "personal-sources"
  | "github"
  | "vault"
  | "pages"
  | "schedule"
  | "bot-factory"
  | "handoff"
  | "escalation"
  | "sign-in";

type LazyToolStubSpec = {
  name: string;
  match?: (toolName: string) => boolean;
  lineOnly?: boolean;
};

export const LAZY_TOOL_STUBS: Record<
  LazyToolGroupId,
  readonly LazyToolStubSpec[]
> = {
  "chat-files": [
    { name: "image_generate" },
    { name: "image_edit" },
    { name: "image_generate_multi" },
    { name: "file_share" },
    { name: "speech_synthesize" },
    { name: "video_generate" },
  ],
  computer: [
    { name: "computer_navigate", lineOnly: true },
    { name: "computer_read", lineOnly: true },
    { name: "computer_tabs", lineOnly: true },
    { name: "computer_bookmarks", lineOnly: true },
    { name: "computer_screenshot" },
    { name: "computer_snapshot", lineOnly: true },
    { name: "computer_type", lineOnly: true },
    { name: "computer_click", lineOnly: true },
    { name: "computer_key", lineOnly: true },
    { name: "computer_request_secret", lineOnly: true },
    { name: "report_refusal", lineOnly: true },
    { name: "computer_request_help", lineOnly: true },
    { name: "computer_list_files", lineOnly: true },
    { name: "computer_read_file", lineOnly: true },
    { name: "computer_run_command", lineOnly: true },
    { name: "computer_write_file", lineOnly: true },
    { name: "computer_scroll", lineOnly: true },
  ],
  worker: [{ name: "delegate_task" }],
  "local-agent": [{ name: "device_agent_run", match: isSubagentRunToolName }],
  skill: [{ name: "save_skill" }],
  "render-ui": [{ name: "render_ui" }],
  "personal-sources": [
    { name: "calendar_connect" },
    { name: "email_connect" },
    { name: "notify_webhook_connect" },
  ],
  github: [
    { name: "github_create_issue" },
    { name: "github_comment" },
    { name: "github_create_pr" },
    { name: "github_connect" },
  ],
  vault: [{ name: "vault_request_secret" }],
  pages: [
    { name: "page_create" },
    { name: "page_update" },
    { name: "page_publish" },
  ],
  schedule: [{ name: "schedule_create" }],
  "bot-factory": [
    { name: "create_bot" },
    { name: "list_managed_bots" },
    { name: "update_bot" },
    { name: "delete_bot" },
    { name: "disable_bot" },
  ],
  handoff: [{ name: "message_bot" }],
  escalation: [{ name: "ask_person" }],
  "sign-in": [{ name: "computer_request_sign_in" }],
};

function LazyToolTrigger({ onActivate }: { onActivate: () => void }) {
  useExternalConnection(objectConnectionKey(onActivate), () => {
    onActivate();
  });
  return null;
}

const LazyToolNameStub = memo(function LazyToolNameStub({
  name,
  match,
  lineOnly,
  onActivate,
}: {
  name: string;
  match?: (toolName: string) => boolean;
  lineOnly?: boolean;
  onActivate: () => void;
}) {
  const render = useMemo(() => {
    const fn = () => <LazyToolTrigger onActivate={onActivate} />;
    return lineOnly ? lineOnlyRender(fn) : fn;
  }, [lineOnly, onActivate]);
  useRenderTool({
    name,
    ...(match ? { match } : {}),
    placeholder: true,
    render,
  });
  return null;
});

function LazyToolGroupStubs({
  group,
  onActivate,
}: {
  group: LazyToolGroupId;
  onActivate: (group: LazyToolGroupId) => void;
}) {
  const activate = useCallback(() => onActivate(group), [group, onActivate]);
  return (
    <>
      {LAZY_TOOL_STUBS[group].map((stub) => (
        <LazyToolNameStub
          key={stub.name}
          name={stub.name}
          match={stub.match}
          lineOnly={stub.lineOnly}
          onActivate={activate}
        />
      ))}
    </>
  );
}

/** 仅在表面首次声明真实 Bot 后单向挂载动态工具，避免空白 compose 页首屏拉入动态组件代码，同时在切回空白页或 Bot 被删时保持已注册渲染器不卸载。 */
export function DeclaredBotDynamicToolsGate({
  children,
}: {
  children: ReactNode;
}) {
  const declared = useDeclaredBotId();
  const [mounted, setMounted] = useState(() => Boolean(declared));
  if (declared && !mounted) {
    setMounted(true);
  }
  if (!mounted) return null;
  return children;
}

function DeclaredBotDynamicTools() {
  return (
    <DeclaredBotDynamicToolsGate>
      <Suspense fallback={null}>
        {/* Gallery tools are registered once; their handlers re-read the active Bot to avoid shadowing renderers. */}
        <LazyGalleryTools />
        {/* Browser-authored components use the same component grants as the compiled gallery. */}
        <LazySandboxedTools />
      </Suspense>
    </DeclaredBotDynamicToolsGate>
  );
}

/** 首屏画完且浏览器空闲后汇报页面 origin（供服务器拼出页面完整链接），避免同步拉入 pages 模块。 */
function ReportPageOriginWhenIdle() {
  const [done, setDone] = useState(false);
  useIdleTask(
    () => {
      setDone(true);
      void import("@/lib/pages")
        .then((m) => m.reportPageOrigin())
        .catch(() => {});
    },
    !done,
    3000,
  );
  return null;
}

/** Registers conversation surfaces and tool result renderers around the authenticated chat. */
export const ConversationToolsProvider = memo(
  function ConversationToolsProvider({ children }: { children: ReactNode }) {
    const { data: capabilities } = useQuery(
      deploymentCapabilitiesQueryOptions(),
    );
    const [activated, setActivated] = useState<ReadonlySet<LazyToolGroupId>>(
      () => new Set(),
    );
    const activateGroup = useCallback((group: LazyToolGroupId) => {
      setActivated((current) => {
        if (current.has(group)) return current;
        const next = new Set(current);
        next.add(group);
        return next;
      });
    }, []);

    const activeGroups = useMemo(() => activated, [activated]);
    const generativeUi = Boolean(capabilities?.generativeUi);

    return (
      /* Computer tools target the Bot declared by the mounted surface. */
      <ConversationSessionProvider>
        <ToolRendererProvider>
          <ActiveBotProvider>
            <ReportPageOriginWhenIdle />
            {/* 轻量工具名注册占位：消息真正命中该工具时再加载对应重型渲染模块。 */}
            <LazyToolGroupStubs group="computer" onActivate={activateGroup} />
            {/* 后台任务卡片（DESIGN.md §38.2）：`delegate_task` 在服务器上执行，这里按需画。 */}
            <LazyToolGroupStubs group="worker" onActivate={activateGroup} />
            {/* 本地 agent 任务卡片（docs/local-agents.md）：`device_agent_run` 在服务器上执行，这里按需画。 */}
            <LazyToolGroupStubs
              group="local-agent"
              onActivate={activateGroup}
            />
            {/* 图片生成 / 修改的结果、机器人交给用户的文件卡（DESIGN.md §56）：按需画。 */}
            <LazyToolGroupStubs group="chat-files" onActivate={activateGroup} />
            {/* Offered only on a Bot holding the skill-creator skill; see skill-tools.tsx. */}
            <LazyToolGroupStubs group="skill" onActivate={activateGroup} />
            {generativeUi ? (
              <LazyToolGroupStubs
                group="render-ui"
                onActivate={activateGroup}
              />
            ) : null}
            <LazyToolGroupStubs group="sign-in" onActivate={activateGroup} />
            <LazyToolGroupStubs group="vault" onActivate={activateGroup} />
            <LazyToolGroupStubs group="github" onActivate={activateGroup} />
            <LazyToolGroupStubs
              group="personal-sources"
              onActivate={activateGroup}
            />
            <LazyToolGroupStubs group="pages" onActivate={activateGroup} />
            <LazyToolGroupStubs group="schedule" onActivate={activateGroup} />
            <LazyToolGroupStubs group="handoff" onActivate={activateGroup} />
            <LazyToolGroupStubs
              group="bot-factory"
              onActivate={activateGroup}
            />
            <LazyToolGroupStubs group="escalation" onActivate={activateGroup} />
            <Suspense fallback={null}>
              {activeGroups.has("computer") ? <LazyComputerTools /> : null}
              {activeGroups.has("worker") ? <LazyWorkerTool /> : null}
              {activeGroups.has("local-agent") ? <LazyLocalAgentTool /> : null}
              {activeGroups.has("chat-files") ? <LazyChatFileTools /> : null}
              {activeGroups.has("skill") ? <LazySkillTools /> : null}
              {generativeUi && activeGroups.has("render-ui") ? (
                <LazyRenderUiTool />
              ) : null}
              {activeGroups.has("sign-in") ? <LazySignInTool /> : null}
              {activeGroups.has("vault") ? <LazyVaultTool /> : null}
              {activeGroups.has("github") ? <LazyGithubTool /> : null}
              {activeGroups.has("personal-sources") ? (
                <LazyPersonalSourcesTool />
              ) : null}
              {activeGroups.has("pages") ? <LazyPagesTool /> : null}
              {activeGroups.has("schedule") ? <LazyScheduleTool /> : null}
              {activeGroups.has("handoff") ? <LazyHandoffTool /> : null}
              {activeGroups.has("bot-factory") ? <LazyBotFactoryTool /> : null}
              {activeGroups.has("escalation") ? <LazyEscalationTool /> : null}
            </Suspense>
            <DeclaredBotDynamicTools />
            {children}
          </ActiveBotProvider>
        </ToolRendererProvider>
      </ConversationSessionProvider>
    );
  },
);
