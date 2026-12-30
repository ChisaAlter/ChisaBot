import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  ActivityOutlet,
  ActivityOutletProvider,
} from "@/components/panels/activity-outlet";
import { ChatActivity } from "@/components/panels/chat-activity";

afterEach(cleanup);

test("本轮和此前可以同时查看工具详情，回放和定位只作用于选中的回合", async () => {
  const jumps: string[] = [];
  const turns = ["报名情况", "核对名单", "调整议程", "导出议程"].map(
    (title, index) => ({
      title,
      key: `turn-${index}`,
      live: false,
      stopped: false,
      answered: true,
      calls: [
        {
          id: `file-${index}`,
          name: index === 3 ? "computer_write_file" : "computer_read_file",
          arguments: JSON.stringify({ path: `/workspace/${title}.md` }),
          done: true,
          failed: false,
        },
        {
          id: `list-${index}`,
          name: "computer_list_files",
          arguments: "{}",
          done: true,
          failed: false,
        },
      ],
    }),
  );
  const view = render(
    <ActivityOutletProvider>
      <ActivityOutlet botId="bot" channelId="chat" drawer={false} />
      <ChatActivity
        awaitingPerson={false}
        botId="bot"
        channelId="chat"
        live={false}
        onJump={(id) => jumps.push(id)}
        turns={turns}
        waitingCalls={new Set()}
      />
    </ActivityOutletProvider>,
  );
  expect(view.getByRole("heading", { name: "本轮" })).toBeTruthy();
  expect(view.getByRole("heading", { name: "此前" })).toBeTruthy();
  expect(view.getAllByRole("button", { name: "回放" })).toHaveLength(1);
  const expand = (text: string) => {
    const summary = view.getByText(text).closest("summary");
    if (!summary) throw new Error(`找不到「${text}」的展开入口`);
    fireEvent.click(summary);
  };
  expand("写文件 导出议程.md");
  expand("调整议程");
  await view.findByText("读文件 调整议程.md");
  expand("读文件 调整议程.md");
  expect(view.container.querySelectorAll("details[open]")).toHaveLength(3);
  expect(view.getAllByRole("link", { name: "预览文件" })).toHaveLength(2);
  expect(view.getByText("/workspace/导出议程.md")).toBeTruthy();
  expect(view.getByText("/workspace/调整议程.md")).toBeTruthy();
  const [, replay] = view.getAllByRole("button", { name: "回放" });
  if (!replay) throw new Error("此前回合没有回放入口");
  fireEvent.click(replay);
  expect(view.getAllByText("查看工作区")).toHaveLength(1);
  fireEvent.click(view.getByRole("button", { name: "结束回放" }));
  const [current, previous] = view.getAllByRole("button", {
    name: "定位到对话",
  });
  if (!previous || !current) throw new Error("缺少回合定位入口");
  fireEvent.click(previous);
  fireEvent.click(current);
  expect(jumps).toEqual(["turn-2", "turn-3"]);
  expand("调整议程");
  await waitFor(() =>
    expect(view.queryByText("/workspace/调整议程.md")).toBeNull(),
  );
  expect(view.getByText("/workspace/导出议程.md")).toBeTruthy();
});
