import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { ChatTranscript } from "@/components/channels/chat-transcript";
import {
  MessageRichPreviews,
  useDisplayText,
} from "@/components/rich-previews/rich-previews";
import {
  ActiveBotProvider,
  useActiveBot,
} from "@/lib/conversations/active-bot";
import { settleReactWork } from "./settle-react-work";

let realFetch: typeof fetch;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  realFetch = globalThis.fetch;
  // ChatTranscript 的确认/状态查询与文件卡渲染无关；这里不让测试机真实出网。
  globalThis.fetch = ((_input: RequestInfo | URL, _init?: RequestInit) =>
    Promise.resolve(new Response(null, { status: 200 }))) as typeof fetch;
});
afterEach(cleanup);
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = realFetch;
  GlobalRegistrator.unregister();
});

const workspacePath =
  "/workspace/projects/ChisaBot/design-output/left-rail-glass-redesign.md";
const workspaceName = "left-rail-glass-redesign.md";
const downloadHref = `/api/computers/agent_1/files/download?path=${encodeURIComponent(
  "projects/ChisaBot/design-output/left-rail-glass-redesign.md",
)}`;

function BotSurface({ children }: { children: ReactNode }) {
  useActiveBot("agent_1");
  return children;
}

function renderInBotSurface(children: ReactNode) {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <ActiveBotProvider>
        <BotSurface>{children}</BotSurface>
      </ActiveBotProvider>
    </QueryClientProvider>,
  );
}

test("a bot reply mentioning a workspace file renders a clickable file card", async () => {
  const { getByLabelText, queryByLabelText } = renderInBotSurface(
    <MessageRichPreviews
      align="start"
      text={`设计文档已经写好了：\n${workspacePath}`}
    />,
  );

  await waitFor(() => {
    expect(getByLabelText(`下载 ${workspaceName}`)).toBeTruthy();
  });
  expect(getByLabelText(`下载 ${workspaceName}`).getAttribute("href")).toBe(
    downloadHref,
  );
  expect(queryByLabelText(`预览 ${workspaceName}`)).toBeTruthy();
});

test("the chat transcript renders the same reply as a file card", async () => {
  const messages: Message[] = [
    {
      id: "workspace-file-reply",
      role: "assistant",
      content: `设计文档已经写好了：\n${workspacePath}`,
    },
  ];
  const { getByLabelText } = renderInBotSurface(
    <ChatTranscript messages={messages} />,
  );

  await waitFor(() => {
    expect(getByLabelText(`下载 ${workspaceName}`)).toBeTruthy();
  });
  expect(getByLabelText(`下载 ${workspaceName}`).getAttribute("href")).toBe(
    downloadHref,
  );
});

test("standalone workspace file lines leave the markdown body to the card", async () => {
  function DisplayProbe() {
    const display = useDisplayText(
      `设计文档已经写好了：\n${workspacePath}`,
      false,
    );
    return <div data-testid="display">{display}</div>;
  }
  const { getByTestId } = renderInBotSurface(<DisplayProbe />);

  await waitFor(() => {
    expect(getByTestId("display").textContent).not.toContain(workspacePath);
  });
  expect(getByTestId("display").textContent).toContain("设计文档已经写好了");
});

test("an inline-code workspace file line also renders as a file card", async () => {
  const { getByLabelText } = renderInBotSurface(
    <MessageRichPreviews
      align="start"
      text={`设计文档已经写好了：\n\`${workspacePath}\``}
    />,
  );

  await waitFor(() => {
    expect(getByLabelText(`下载 ${workspaceName}`)).toBeTruthy();
  });
  expect(getByLabelText(`下载 ${workspaceName}`).getAttribute("href")).toBe(
    downloadHref,
  );
});

test("commands, fenced code, and ordinary non-workspace paths do not become file cards", async () => {
  const text = [
    `命令示例：\`cat ${workspacePath}\``,
    "```sh",
    `cat ${workspacePath}`,
    "```",
    "普通本机路径 /tmp/report.md 只是文字。",
  ].join("\n");
  const { queryByLabelText } = renderInBotSurface(
    <MessageRichPreviews align="start" text={text} />,
  );

  await waitFor(() => {
    expect(queryByLabelText(`下载 ${workspaceName}`)).toBeNull();
  });
  expect(queryByLabelText("下载 report.md")).toBeNull();
});
