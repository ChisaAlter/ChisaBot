import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  browserStepDetails,
  isInternalPathLabel,
  projectBrowserGroup,
} from "@/components/channels/browser-activity";
import { ServerToolLine } from "@/components/channels/transcript/transcript-activity";
import { browseChipLabel } from "@/components/computer/browse-chip";
import {
  ActivityOutlet,
  ActivityOutletProvider,
} from "@/components/panels/activity-outlet";
import { ChatActivity } from "@/components/panels/chat-activity";
import { computerActionLabel } from "@/lib/audit/action-label";
import {
  type RegisteredToolRenderer,
  ToolRendererProvider,
  useRegisteredToolRenderers,
} from "@/lib/chat/renderers";
import { TOOL_ACTIVITY_KEY } from "@/lib/chat/tool-activity";
import { summarizeWork, workStepLines } from "@/lib/chat/work-steps";
import { ComputerTools } from "@/lib/conversations/computer-tools";
import { unfinishedTurnReason } from "@/lib/conversations/stopped-turn";
import { setLocale } from "@/lib/i18n";
import { readToolName } from "@/lib/plugins/tool-name";
import {
  BASE,
  describeToolAction,
  formatCommandGroupLabel,
  getToolActionLabel,
  groupActivityItems,
  toolActionDetailText,
} from "../../shared/tool-action-label";
import { describeWorkerStep } from "../../shared/work-step";

const SNAKE_CASE = /[a-zA-Z0-9]+_[a-zA-Z0-9]+/;
const CJK = /[\u3400-\u9fff]/;

/** 服务端 GrantedTool 注册表与前端注册渲染器盘点出的 179 个真实工具名 + 关键别名。 */
const REGISTERED_TOOL_NAMES = [
  "agent_dsh",
  "api_request",
  "application_development_guide",
  "approval_preference_save",
  "ask_person",
  "browser_click",
  "browser_hover",
  "browser_key",
  "browser_navigate",
  "browser_read",
  "browser_screenshot",
  "browser_scroll",
  "browser_snapshot",
  "browser_tabs",
  "browser_type",
  "calendar_connect",
  "calendar_list_events",
  "cancel_follow_up",
  "chat_file_search",
  "chat_files_recent",
  "computer_bookmarks",
  "computer_click",
  "computer_download_file",
  "computer_drag",
  "computer_fill",
  "computer_handoff",
  "computer_hover",
  "computer_key",
  "computer_list_files",
  "computer_navigate",
  "computer_press",
  "computer_read",
  "computer_read_file",
  "computer_request_help",
  "computer_request_secret",
  "computer_request_sign_in",
  "computer_run_command",
  "computer_screenshot",
  "computer_scroll",
  "computer_select",
  "computer_snapshot",
  "computer_tabs",
  "computer_type",
  "computer_upload_file",
  "computer_wait",
  "computer_write_file",
  "confirm_action",
  "connect_service",
  "control_workflow_run",
  "create_responsibility",
  "delegate_task",
  "desktop_browser_import_cookies",
  "desktop_browser_passkey_ceremony",
  "device_agent_list",
  "device_agent_run",
  "device_agent_status",
  "device_agent_stop",
  "device_apply_patch",
  "device_clipboard",
  "device_desktop_act",
  "device_desktop_context",
  "device_desktop_snapshot",
  "device_download",
  "device_edit_file",
  "device_git",
  "device_input",
  "device_list",
  "device_list_files",
  "device_mcp_call",
  "device_mcp_discover",
  "device_open",
  "device_processes",
  "device_read_file",
  "device_run_shell",
  "device_screenshot",
  "device_search",
  "device_shell_kill",
  "device_shell_output",
  "device_system_info",
  "device_upload",
  "device_window_screenshot",
  "device_windows",
  "device_write_file",
  "email_connect",
  "email_list_recent",
  "email_send",
  "export_bot_template",
  "file_share",
  "fleet_audit",
  "get_workflow_run",
  "github_comment",
  "github_connect",
  "github_create_issue",
  "github_create_pr",
  "github_get_issue",
  "github_list_issues",
  "github_list_pulls",
  "github_list_repos",
  "github_read_file",
  "image_edit",
  "image_generate",
  "image_generate_multi",
  "image_inspect",
  "inspect_tool_schema",
  "knowledge_save",
  "knowledge_search",
  "list_follow_ups",
  "list_managed_bots",
  "list_responsibilities",
  "list_workflows",
  "local_agent_continue",
  "mcp_add",
  "memory_dream",
  "memory_dream_undo",
  "memory_forget",
  "memory_forget_undo",
  "memory_log",
  "memory_pin",
  "memory_review_undo",
  "memory_save",
  "memory_search",
  "memory_update",
  "message_bot",
  "morning_brief_generate",
  "note",
  "notify_push",
  "notify_webhook_connect",
  "page_create",
  "page_delete",
  "page_get",
  "page_list",
  "page_publish",
  "page_update",
  "panel_create",
  "panel_fail",
  "panel_list",
  "panel_refresh",
  "panel_remove",
  "panel_update",
  "personal_check_updates",
  "read_mcp_resource",
  "render_ui",
  "report_refusal",
  "report_responsibility_progress",
  "run_responsibility",
  "run_workflow",
  "schedule_cancel",
  "schedule_create",
  "schedule_follow_up",
  "schedule_list",
  "schedule_run_now",
  "schedule_skip_next",
  "schedule_update",
  "session_search",
  "skill_edit",
  "skill_import_url",
  "skill_install_hub",
  "skill_list",
  "skill_load",
  "skill_read_file",
  "skill_save",
  "speech_synthesize",
  "subagent_list",
  "subagent_run",
  "subagent_status",
  "subagent_stop",
  "submit_application",
  "update_responsibility",
  "validate_application",
  "vault_list",
  "vault_request_secret",
  "video_generate",
  "web_fetch",
  "web_search",
  "webhook_trigger_info",
  "worker_cancel",
  "worker_message",
  "worker_plan",
  "worker_status",
] as const;

beforeEach(() => {
  window.localStorage.setItem(TOOL_ACTIVITY_KEY, "1");
});

afterEach(() => {
  setLocale("zh-CN");
  cleanup();
  window.localStorage.clear();
});

describe("唯一工具动作映射 getToolActionLabel", () => {
  test("全部已注册工具都有收录或别名映射且主标签不含机器码", () => {
    expect(REGISTERED_TOOL_NAMES).toHaveLength(179);
    for (const name of REGISTERED_TOOL_NAMES) {
      const doneZh = getToolActionLabel(name, { state: "done" });
      const runningZh = getToolActionLabel(name, { state: "running" });
      const doneEn = getToolActionLabel(name, { state: "done", locale: "en" });
      const runningEn = getToolActionLabel(name, {
        state: "running",
        locale: "en",
      });
      expect(doneZh.includes(name)).toBe(false);
      expect(runningZh.includes(name)).toBe(false);
      for (const label of [doneZh, runningZh, doneEn, runningEn]) {
        expect(label.length).toBeGreaterThan(0);
        expect(SNAKE_CASE.test(label)).toBe(false);
        expect(label).not.toBe(name);
      }
      expect(doneZh).not.toBe("执行任务步骤");
      expect(doneEn).not.toBe("Run task step");
      expect(runningEn).not.toBe("Running task step");
      expect(CJK.test(doneEn)).toBe(false);
      expect(CJK.test(runningEn)).toBe(false);
    }
  });

  test("核心被点名工具映射为指定中文人话", () => {
    expect(getToolActionLabel("vault_request_secret")).toBe("请求凭据授权");
    expect(getToolActionLabel("vault_list")).toBe("查看已存凭据列表");
    expect(getToolActionLabel("delegate_task")).toBe("派发子任务");
    expect(getToolActionLabel("api_request")).toBe("调用接口请求");
    expect(getToolActionLabel("computer_run_command")).toBe("运行命令");
    expect(
      getToolActionLabel("computer_run_command", { state: "running" }),
    ).toBe("正在运行命令");
  });

  test("未知 snake_case / mcp / agent_ 工具主标签绝不回显裸标识符", () => {
    for (const name of [
      "vault_unknown_secret_v2",
      "custom_internal_tool_xyz",
      "delegate_task_v3",
      "mcp__notion__search_pages",
      "agent_custom_subbot",
      "",
    ]) {
      for (const state of ["running", "done"] as const) {
        const label = getToolActionLabel(name, { state });
        expect(label).not.toContain("_");
        if (name) expect(label).not.toContain(name);
      }
    }
    expect(getToolActionLabel("custom_internal_tool_xyz")).toBe("执行任务步骤");
    expect(
      getToolActionLabel("custom_internal_tool_xyz", { state: "running" }),
    ).toBe("正在执行任务步骤");
  });

  test("4 处旧标签副本与 transcript readToolName 收敛同源一致", () => {
    expect(computerActionLabel("computer_run_command")).toBe(
      getToolActionLabel("computer_run_command"),
    );
    expect(computerActionLabel("run_command")).toBe("运行命令");
    expect(computerActionLabel("some_unknown_action")).not.toContain("_");

    const baseMsgs = (tool: string) => [
      {
        id: "a1",
        role: "assistant",
        toolCalls: [{ id: "tc1", function: { name: tool } }],
      },
      { id: "t1", role: "tool", toolCallId: "tc1", content: "Error: timeout" },
    ];
    const runReason = unfinishedTurnReason(
      baseMsgs("computer_run_command"),
      new Set(),
    );
    expect(runReason).toContain("「运行命令」");
    const vaultReason = unfinishedTurnReason(
      baseMsgs("vault_request_secret"),
      new Set(),
    );
    expect(vaultReason).toContain("「请求凭据授权」");
    expect(vaultReason).not.toContain("vault_request_secret");
    const unknownReason = unfinishedTurnReason(
      baseMsgs("weird_internal_fn"),
      new Set(),
    );
    expect(unknownReason).toContain("「执行任务步骤」");
    expect(unknownReason).not.toContain("weird_internal_fn");

    expect(describeWorkerStep("computer_run_command", {})).toBe(
      getToolActionLabel("computer_run_command", { state: "running" }),
    );
    expect(describeWorkerStep("weird_internal_fn", {})).toBeNull();

    expect(readToolName("vault_list").label).toBe("查看已存凭据列表");
    expect(readToolName("vault_request_secret").label).toBe("请求凭据授权");
    expect(readToolName("weird_internal_fn").label).not.toContain("_");
    expect(readToolName("mcp__notes__search_notes")).toEqual({
      label: "Search notes",
    });
  });
});

describe("groupActivityItems 连续命令折叠边界", () => {
  const cmd = (id: string, command = `echo ${id}`) => ({
    id,
    name: "computer_run_command",
    arguments: JSON.stringify({ command }),
  });
  const other = (id: string, name = "computer_read_file") => ({
    id,
    name,
    arguments: JSON.stringify({ path: "a.md" }),
  });

  test("空列表与单条不折叠、不显示 ×1", () => {
    expect(groupActivityItems([])).toEqual([]);
    const single = groupActivityItems([cmd("c1")]);
    expect(single).toHaveLength(1);
    expect(single[0]?.type).toBe("single");
    expect(formatCommandGroupLabel(1)).toBe("运行命令");
    expect(formatCommandGroupLabel(1)).not.toContain("1");
    expect(formatCommandGroupLabel(1)).not.toContain("×");
  });

  test("2 条与 3 条连续同类命令折叠且计数正确", () => {
    const two = groupActivityItems([cmd("c1"), cmd("c2")]);
    expect(two).toHaveLength(1);
    expect(two[0]).toMatchObject({ type: "commands", count: 2 });
    expect(formatCommandGroupLabel(2)).toBe("运行了 2 条命令");

    const three = groupActivityItems([cmd("c1"), cmd("c2"), cmd("c3")]);
    expect(three).toHaveLength(1);
    expect(three[0]).toMatchObject({ type: "commands", count: 3 });
    expect(formatCommandGroupLabel(3)).toBe("运行了 3 条命令");
    expect(formatCommandGroupLabel(3, true)).toContain("3");
  });

  test("不同类型或其它命令打断折叠，不跨段合并", () => {
    const interrupted = groupActivityItems([
      cmd("c1"),
      cmd("c2"),
      other("r1"),
      cmd("c3"),
      cmd("c4"),
    ]);
    expect(interrupted.map((g) => g.type)).toEqual([
      "commands",
      "single",
      "commands",
    ]);
    expect(interrupted[0]).toMatchObject({ count: 2 });
    expect(interrupted[2]).toMatchObject({ count: 2 });

    const diffShell = groupActivityItems([
      cmd("c1"),
      { id: "s1", name: "device_run_shell", arguments: "{}" },
      cmd("c2"),
    ]);
    expect(diffShell).toHaveLength(3);
    expect(diffShell.every((g) => g.type === "single")).toBe(true);
  });
});

describe("真实组件渲染标签与截断/详情", () => {
  test("chat-activity 折叠重复命令、主标签无裸工具名、长英文命令无 40 字硬切", () => {
    const longCommand =
      "python3 scripts/verify_artifacts.py --configuration production --manifest longenglishidentifierwithoutspaces1234567890 --output /tmp/results/final-report.json";
    const calls = [
      {
        id: "cmd-1",
        name: "computer_run_command",
        arguments: JSON.stringify({ command: longCommand }),
        done: true,
      },
      {
        id: "cmd-2",
        name: "computer_run_command",
        arguments: JSON.stringify({ command: "ls -la /workspace/reports" }),
        done: true,
      },
      {
        id: "cmd-3",
        name: "computer_run_command",
        arguments: JSON.stringify({ command: "git status --short" }),
        done: true,
      },
      { id: "v1", name: "vault_list", arguments: "{}", done: true },
      {
        id: "v2",
        name: "vault_request_secret",
        arguments: JSON.stringify({ label: "ima key" }),
        done: true,
      },
      {
        id: "d1",
        name: "delegate_task",
        arguments: JSON.stringify({
          task: "Check quarterly revenue numbers in the spreadsheet",
        }),
        done: true,
      },
      { id: "u1", name: "custom_unknown_fn", arguments: "{}", done: true },
    ];
    const view = render(
      <ActivityOutletProvider>
        <ActivityOutlet botId="bot-1" channelId="ch-1" drawer={false} />
        <ChatActivity
          awaitingPerson={false}
          botId="bot-1"
          channelId="ch-1"
          live={false}
          onJump={() => {}}
          turns={[
            {
              title: "测试轮",
              key: "turn-1",
              live: false,
              stopped: false,
              answered: true,
              calls,
            },
          ]}
          waitingCalls={new Set()}
        />
      </ActivityOutletProvider>,
    );

    const labels = [
      ...view.container.querySelectorAll(".rail-action-label"),
    ].map((el) => el.textContent ?? "");
    expect(labels.some((t) => t.startsWith("运行了 3 条命令"))).toBe(true);
    expect(labels).toContain("查看已存凭据列表");
    expect(labels).toContain("请求凭据授权");
    expect(labels).toContain("派发子任务");
    expect(labels).toContain("执行任务步骤");
    for (const label of labels) {
      for (const raw of [
        "delegate_task",
        "vault_list",
        "vault_request_secret",
        "computer_run_command",
        "custom_unknown_fn",
      ]) {
        expect(label.includes(raw)).toBe(false);
      }
    }
    for (const el of view.container.querySelectorAll(".rail-action-label")) {
      expect(el.className).toContain("truncate");
      expect(el.className).toContain("block");
    }

    const groupSummary = view.getByText(/运行了 3 条命令/).closest("summary");
    if (!(groupSummary instanceof HTMLElement))
      throw new Error("找不到折叠命令行的 summary");
    fireEvent.click(groupSummary);
    const detailCodes = [
      ...view.container.querySelectorAll(".rail-action-detail code"),
    ].map((el) => el.textContent);
    expect(detailCodes).toContain(longCommand);
    expect(longCommand.length).toBeGreaterThan(40);
    for (const code of view.container.querySelectorAll(
      ".rail-action-detail code",
    )) {
      expect(code.className).toContain("whitespace-pre-wrap");
      expect(code.className).toContain("break-words");
    }
    expect(view.getByText(/查看已存凭据列表（vault_list）/).textContent).toBe(
      "查看已存凭据列表（vault_list）",
    );
  });

  test("展开详情文本函数不截断长命令", () => {
    const longCommand = `${"x".repeat(500)}end-token`;
    expect(
      toolActionDetailText("computer_run_command", { command: longCommand }),
    ).toBe(longCommand);
  });

  test("ComputerTools 的 computer_run_command 与全站统一为「运行命令」口径", () => {
    let captured: readonly RegisteredToolRenderer[] = [];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false } },
    });
    function Capture() {
      captured = useRegisteredToolRenderers();
      return null;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <ToolRendererProvider>
          <ComputerTools />
          <Capture />
        </ToolRendererProvider>
      </QueryClientProvider>,
    );
    const renderer = captured.find((r) => r.name === "computer_run_command");
    if (!renderer) throw new Error("computer_run_command 渲染器未注册");
    const doneView = render(
      <QueryClientProvider client={queryClient}>
        {renderer.render({
          args: { command: "echo hi" },
          parameters: { command: "echo hi" },
          result: JSON.stringify({ ok: true, exitCode: 0, stdout: "hi" }),
          toolCallId: "tc1",
          status: "complete",
        })}
      </QueryClientProvider>,
    );
    expect(doneView.getByText("运行命令").textContent).toBe("运行命令");
    expect(doneView.queryByText("运行了命令")).toBeNull();

    const runningView = render(
      <QueryClientProvider client={queryClient}>
        {renderer.render({
          args: { command: "sleep 10" },
          parameters: { command: "sleep 10" },
          toolCallId: "tc2",
          status: "executing",
        })}
      </QueryClientProvider>,
    );
    expect(runningView.getByText("正在运行命令").textContent).toBe(
      "正在运行命令",
    );
  });

  test("ServerToolLine 兜底行对 vault_list / api_request 不再显示裸 snake_case", () => {
    const vault = render(
      <ServerToolLine name="vault_list" result="保险箱是空的。" />,
    );
    expect(vault.getByText("查看已存凭据列表").textContent).toBe(
      "查看已存凭据列表",
    );
    const api = render(
      <ServerToolLine name="api_request" result="状态：200" />,
    );
    expect(api.getByText("调用接口请求").textContent).toBe("调用接口请求");
  });
});

describe("browser-activity 网页标题收口", () => {
  const makeStep = (url: string, title: string, resultTitle = title) => ({
    id: "s-nav",
    toolCall: {
      id: "tc-nav",
      type: "function" as const,
      function: {
        name: "computer_navigate",
        arguments: JSON.stringify({ url }),
      },
    },
    result: JSON.stringify({ ok: true, url, title: resultTitle }),
  });

  test("ima.qq.com 用友好站点名，不再出现原始 ima claw配置 title，原标题保留在次要字段", () => {
    const step = makeStep("https://ima.qq.com/agent-interface", "ima claw配置");
    const details = browserStepDetails(step as never);
    expect(details.stepText).toBe("已打开 ima 配置页");
    expect(details.stepText).not.toContain("ima claw配置");
    expect(details.pageTitle).toBe("ima claw配置");

    const projected = projectBrowserGroup(
      { kind: "browser", id: "g1", steps: [step as never] },
      { active: false },
    );
    expect(projected.payload.stepLabel).toBe("已打开 ima 配置页");
    expect(projected.payload.stepLabel).not.toContain("claw配置");
  });

  test("普通第三方网页统一按域名显示，不用原始英文网页 title 当动作标题", () => {
    const step = makeStep(
      "https://example.com/foo/bar",
      "Some Weird Raw Title",
    );
    const details = browserStepDetails(step as never);
    expect(details.stepText).toBe("已打开 网页（example.com）");
    expect(details.stepText).not.toContain("Some Weird Raw Title");

    const pendingStep = {
      ...makeStep("https://example.com/foo", ""),
      result: undefined,
    };
    expect(browserStepDetails(pendingStep as never).stepText).toBe(
      "正在打开 网页（example.com）",
    );
  });
});

describe("英文 locale 回归（对照基线 f79926f5 英文能力不降级）", () => {
  const enCalls = [
    {
      name: "computer_run_command",
      arguments: JSON.stringify({ command: "npm test" }),
      done: true,
    },
    {
      name: "computer_write_file",
      arguments: JSON.stringify({ path: "src/a.ts" }),
      done: true,
    },
    {
      name: "web_search",
      arguments: JSON.stringify({ query: "release notes" }),
      done: true,
    },
    {
      name: "web_fetch",
      arguments: JSON.stringify({ url: "https://example.com/a/b" }),
      done: true,
    },
  ];

  test("setLocale('en') 下 workStepLines 英文过去时与参数摘要精确对齐基线", () => {
    setLocale("en");
    expect(workStepLines(enCalls, false)).toEqual([
      "Ran a command",
      "Wrote src/a.ts",
      "Searched for “release notes”",
      "Read example.com/a/b",
    ]);
    const runningCalls = enCalls.map((c) => ({ ...c, done: false }));
    expect(workStepLines(runningCalls, true)).toEqual([
      "Running a command",
      "Writing src/a.ts",
      "Searching for “release notes”",
      "Reading example.com/a/b",
    ]);
  });

  test("describeWorkerStep 英文参数摘要齐（含 host+短路径），未收录返回 null 且不污染当前步骤", () => {
    setLocale("en");
    expect(
      describeWorkerStep("web_fetch", { url: "https://example.com/a/b" }, "en"),
    ).toBe("Reading example.com/a/b");
    expect(
      describeWorkerStep("web_search", { query: "release notes" }, "en"),
    ).toBe("Searching for “release notes”");
    expect(
      describeWorkerStep("computer_write_file", { path: "src/a.ts" }, "en"),
    ).toBe("Writing src/a.ts");
    expect(describeWorkerStep("unknown_internal_xyz", {}, "en")).toBeNull();

    const specificThenUnknown = [
      {
        name: "computer_write_file",
        arguments: JSON.stringify({ path: "src/a.ts" }),
        done: true,
      },
      { name: "unknown_internal_xyz", arguments: "{}", done: false },
    ];
    const summary = summarizeWork(specificThenUnknown);
    expect(summary?.current).toBe("Writing src/a.ts");
    expect(summary?.current).not.toContain("Run task step");
    expect(summary?.current).not.toContain("Running task step");
    expect(workStepLines(specificThenUnknown, true)).toEqual([
      "Wrote src/a.ts",
    ]);
  });

  test("setLocale('en') 下 readToolName 与 ServerToolLine 输出英文且不泄裸 snake_case/中文", () => {
    setLocale("en");
    expect(readToolName("vault_list").label).toBe("List credentials");
    expect(readToolName("vault_request_secret").label).toBe(
      "Request credential",
    );
    expect(readToolName("api_request").label).toBe("Call API");
    expect(CJK.test(readToolName("vault_list").label)).toBe(false);
    expect(SNAKE_CASE.test(readToolName("custom_internal_xyz").label)).toBe(
      false,
    );

    const vault = render(
      <ServerToolLine name="vault_list" result="保险箱是空的。" />,
    );
    expect(vault.getByText("List credentials").textContent).toBe(
      "List credentials",
    );
    const req = render(
      <ServerToolLine name="vault_request_secret" result="saved" />,
    );
    expect(req.getByText("Request credential").textContent).toBe(
      "Request credential",
    );
  });

  test("setLocale('en') 下浏览器导航主标签为纯英文域名/英文站点名，无中英混排", () => {
    setLocale("en");
    const makeStep = (url: string, result?: string) => ({
      id: "s-en",
      toolCall: {
        id: "tc-en",
        type: "function" as const,
        function: {
          name: "computer_navigate",
          arguments: JSON.stringify({ url }),
        },
      },
      ...(result !== undefined ? { result } : {}),
    });
    const ima = makeStep(
      "https://ima.qq.com/agent-interface",
      JSON.stringify({
        ok: true,
        url: "https://ima.qq.com/agent-interface",
        title: "ima claw配置",
      }),
    );
    const generic = makeStep(
      "https://example.com/foo",
      JSON.stringify({
        ok: true,
        url: "https://example.com/foo",
        title: "Raw Title",
      }),
    );
    const imaDetails = browserStepDetails(ima as never);
    expect(imaDetails.stepText).toBe("Opened ima settings");
    expect(CJK.test(imaDetails.stepText)).toBe(false);
    expect(imaDetails.stepText).not.toContain("ima claw配置");
    expect(
      projectBrowserGroup(
        { kind: "browser", id: "g-en", steps: [ima as never] },
        { active: false },
      ).payload.stepLabel,
    ).toBe("Opened ima settings");

    const genericDetails = browserStepDetails(generic as never);
    expect(genericDetails.stepText).toBe("Opened example.com");
    expect(CJK.test(genericDetails.stepText)).toBe(false);
    const pending = makeStep("https://example.com/foo", undefined);
    expect(browserStepDetails(pending as never).stepText).toBe(
      "Opening example.com",
    );
  });
});

describe("内部路径前缀外露根修（单一 isInternalPathLabel 过滤函数）", () => {
  test("workspace.local 带 api/chat-files 内部路径在 browseChipLabel 与 browser-activity 不外露", () => {
    expect(isInternalPathLabel("api/chat-files/abc")).toBe(true);
    expect(isInternalPathLabel("/api/chat-files/abc")).toBe(true);
    expect(isInternalPathLabel("工作区 · api/chat-files/abc")).toBe(true);
    expect(
      isInternalPathLabel("https://workspace.local/api/chat-files/abc"),
    ).toBe(true);

    const chipDone = browseChipLabel({
      url: "https://workspace.local/api/chat-files/abc-123/report.md",
      title: "api/chat-files/abc-123",
      state: "done",
    });
    expect(chipDone).toBe("已打开网页");
    expect(chipDone).not.toContain("api/chat-files");
    const chipRun = browseChipLabel({
      url: "https://workspace.local/api/chat-files/abc",
      state: "running",
    });
    expect(chipRun).not.toContain("api/chat-files");

    const details = browserStepDetails({
      id: "s-int",
      toolCall: {
        id: "c-int",
        type: "function",
        function: {
          name: "computer_navigate",
          arguments: JSON.stringify({
            url: "https://workspace.local/api/chat-files/abc",
          }),
        },
      },
      result: JSON.stringify({
        ok: true,
        url: "https://workspace.local/api/chat-files/abc",
        title: "api/chat-files/abc",
      }),
    } as never);
    expect(details.stepText).not.toContain("api/chat-files");
    expect(details.stepText).toBe("已打开 页面");

    // stepLabel 显式参数携带内部路径也被同一函数拦截
    const explicitStep = browserStepDetails({
      id: "s-exp",
      toolCall: {
        id: "c-exp",
        type: "function",
        function: {
          name: "computer_navigate",
          arguments: JSON.stringify({
            url: "https://workspace.local/reports/a.md",
          }),
        },
      },
      result: JSON.stringify({
        ok: true,
        url: "https://workspace.local/reports/a.md",
        stepLabel: "工作区 · api/chat-files/secret.md",
      }),
    } as never);
    expect(explicitStep.stepText).not.toContain("api/chat-files");
  });

  test("正常用户工作区路径不被误吞", () => {
    expect(isInternalPathLabel("reports/q4.md")).toBe(false);
    expect(isInternalPathLabel("/workspace/notes/a.md")).toBe(false);
    expect(isInternalPathLabel("https://workspace.local/reports/q4.md")).toBe(
      false,
    );
    expect(isInternalPathLabel("api-notes/readme.md")).toBe(false);

    expect(
      browseChipLabel({
        url: "https://workspace.local/reports/q4.md",
        state: "done",
      }),
    ).toBe("工作区 · reports/q4.md");
    expect(
      browseChipLabel({
        url: "https://workspace.local/reports/q4.md",
        title: "季度报告",
        state: "done",
      }),
    ).toBe("季度报告");

    const normalNav = browserStepDetails({
      id: "s-ok",
      toolCall: {
        id: "c-ok",
        type: "function",
        function: {
          name: "computer_navigate",
          arguments: JSON.stringify({
            url: "https://workspace.local/reports/q4.md",
          }),
        },
      },
      result: JSON.stringify({
        ok: true,
        url: "https://workspace.local/reports/q4.md",
        title: "季度报告",
      }),
    } as never);
    expect(normalNav.stepText).toBe("已打开 工作区页面");
  });
});

describe("BASE 全表英文显式短语自检（零词法猜测）", () => {
  test("BASE 恰含 98 键且每行四段英文显式短语非空、无错词、入口逐字一致", () => {
    const entries = Object.entries(BASE);
    expect(entries).toHaveLength(98);
    const forbidden = [
      "Taked",
      "Controled",
      "Submited",
      "Seted",
      "Loging",
      "Loged",
    ];
    for (const [key, row] of entries) {
      const r = row ?? ["", "", "", ""];
      const [zh, enShort, enRun, enDone] = r;
      expect(zh.length).toBeGreaterThan(0);
      for (const text of [enShort, enRun, enDone]) {
        expect(text.length).toBeGreaterThan(0);
        expect(CJK.test(text)).toBe(false);
        expect(text.includes("_")).toBe(false);
        for (const bad of forbidden) expect(text.includes(bad)).toBe(false);
      }
      expect(enRun).not.toBe(enDone);
      expect(getToolActionLabel(key, { state: "done", locale: "en" })).toBe(
        enShort,
      );
      expect(getToolActionLabel(key, { state: "running", locale: "en" })).toBe(
        enRun,
      );
      const dRun = describeToolAction(key, { state: "running", locale: "en" });
      const dDone = describeToolAction(key, { state: "done", locale: "en" });
      for (const v of [dRun, dDone]) {
        if (key !== "worker_plan") {
          expect(v).not.toBeNull();
          expect(v ?? "").not.toContain("_");
          expect(CJK.test(v ?? "")).toBe(false);
          for (const bad of forbidden)
            expect((v ?? "").includes(bad)).toBe(false);
        }
      }
    }
    for (const k of [
      "memory_save",
      "memory_log",
      "memory_update",
      "memory_forget",
      "memory_forget_undo",
    ])
      expect(Object.hasOwn(BASE, k)).toBe(true);
  });

  test("点名 6 处修正工具与 5 个记忆工具精确字面量（含 workStepLines 链路）", () => {
    setLocale("en");
    const exact: Array<[string, string, string]> = [
      ["computer_screenshot", "Taking screenshot", "Took screenshot"],
      [
        "control_workflow_run",
        "Controlling workflow run",
        "Controlled workflow run",
      ],
      ["submit_application", "Submitting application", "Submitted application"],
      ["notify_webhook_connect", "Setting up webhook", "Set up webhook"],
      ["report_refusal", "Logging refusal", "Logged refusal"],
      ["memory_save", "Saving to memory", "Saved to memory"],
      ["memory_log", "Logging to memory", "Logged to memory"],
      ["memory_update", "Updating memory", "Updated memory"],
      ["memory_forget", "Deleting a memory", "Deleted a memory"],
      [
        "memory_forget_undo",
        "Restoring a forgotten memory",
        "Restored a forgotten memory",
      ],
    ];
    for (const [name, run, done] of exact) {
      expect(describeToolAction(name, { state: "running", locale: "en" })).toBe(
        run,
      );
      expect(describeToolAction(name, { state: "done", locale: "en" })).toBe(
        done,
      );
      expect(
        workStepLines([{ name, arguments: "{}", done: true }], false),
      ).toEqual([done]);
    }
  });
});
