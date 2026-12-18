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
