import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { PersonalPanels } from "@/components/panels/personal-panels";
import { resetToastsForTest } from "@/components/ui/toast";
import { resetUiMemory } from "@/lib/chat/ui-memory";
import { usePersonalPanels } from "@/lib/panels/personal-panels";
import { usePinnedPanel } from "@/lib/panels/rail-open";

const keys = new Set<string>();

function Panels({ account, botId }: { account: string; botId: string }) {
  const store = usePersonalPanels(account, botId);
  const pinned = usePinnedPanel(botId);
  const [creating, setCreating] = useState(false);
  if (store.key) keys.add(store.key);
  return (
    <>
      <button type="button" onClick={() => setCreating(true)}>
        添加清单
      </button>
      <PersonalPanels
        key={store.key}
        botId={botId}
        store={store}
        channelId={undefined}
        pinned={pinned}
        pinnedOnly={false}
        creating={creating}
        onClose={() => setCreating(false)}
      />
    </>
  );
}

afterEach(() => {
  cleanup();
  resetToastsForTest();
  resetUiMemory();
  for (const key of keys) window.localStorage.removeItem(key);
  keys.clear();
});

test("手动添加的清单按账号和 Bot 隔离，切换回来恢复勾选项", async () => {
  const first = <Panels account="one" botId="panel-test-a" />;
  const view = render(first);
  await act(async () => {
    fireEvent.click(view.getByText("添加清单"));
  });
  fireEvent.input(await view.findByLabelText("待办事项，每行一项"), {
    target: { value: "核对资料\n整理更新说明" },
  });
  const submit = view.getByRole("button", {
    name: "保存",
  }) as HTMLButtonElement;
  expect(submit.disabled).toBe(false);
  await act(async () => {
    fireEvent.click(submit);
  });
  await waitFor(() => expect(view.getAllByRole("checkbox")).toHaveLength(2));
  await act(async () => {
    fireEvent.click(view.getByRole("checkbox", { name: "核对资料" }));
  });
  expect(view.container.querySelector("small")?.textContent).toBe("1 / 2");
  view.rerender(<Panels account="two" botId="panel-test-a" />);
  expect(view.queryByText("核对资料")).toBeNull();
  view.rerender(<Panels account="one" botId="panel-test-b" />);
  expect(view.queryByText("核对资料")).toBeNull();
  view.rerender(first);
  expect(
    (view.getByRole("checkbox", { name: "核对资料" }) as HTMLInputElement)
      .checked,
  ).toBe(true);
  expect(
    (view.getByRole("checkbox", { name: "整理更新说明" }) as HTMLInputElement)
      .checked,
  ).toBe(false);
});

test("编辑已有个人面板保持原排序不置顶，且损坏的 localStorage 记录可自动恢复保存", async () => {
  const storageKey = `chisabot-personal-panels:v1:${JSON.stringify(["acct-corrupt", "bot-corrupt"])}`;
  keys.add(storageKey);
  window.localStorage.setItem(storageKey, "{bad-json");

  const view = render(<Panels account="acct-corrupt" botId="bot-corrupt" />);
  // 1. Corrupted localStorage must not permanently block creating a panel.
  await act(async () => {
    fireEvent.click(view.getByText("添加清单"));
  });
  fireEvent.input(await view.findByLabelText("名称"), {
    target: { value: "第一张" },
  });
  fireEvent.input(view.getByLabelText("待办事项，每行一项"), {
    target: { value: "任务 A" },
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "保存" }));
  });
  await waitFor(() => expect(view.getByText("第一张")).toBeTruthy());

  // 2. Add a second panel (prepended to index 0).
  await act(async () => {
    fireEvent.click(view.getByText("添加清单"));
  });
  fireEvent.input(await view.findByLabelText("名称"), {
    target: { value: "第二张" },
  });
  fireEvent.input(view.getByLabelText("待办事项，每行一项"), {
    target: { value: "任务 B" },
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "保存" }));
  });
  await waitFor(() => {
    const titles = Array.from(view.container.querySelectorAll("h3")).map(
      (el) => el.textContent,
    );
    expect(titles).toEqual(["第二张", "第一张"]);
  });

  // 3. Edit the second item ("第一张") and verify it stays at index 1 (in-place update).
  const editButtons = view.getAllByRole("button", { name: "编辑面板" });
  await act(async () => {
    fireEvent.click(editButtons[1] as HTMLElement);
  });
  fireEvent.input(await view.findByLabelText("名称"), {
    target: { value: "第一张（已改）" },
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "保存" }));
  });
  await waitFor(() => {
    const titles = Array.from(view.container.querySelectorAll("h3")).map(
      (el) => el.textContent,
    );
    expect(titles).toEqual(["第二张", "第一张（已改）"]);
  });
});
