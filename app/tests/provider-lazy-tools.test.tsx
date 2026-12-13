import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { markBotDeleted } from "../src/lib/agents/deleted-guard";
import {
  ActiveBotProvider,
  useActiveBot,
} from "../src/lib/conversations/active-bot";
import {
  DeclaredBotDynamicToolsGate,
  LAZY_TOOL_STUBS,
} from "../src/lib/conversations/provider";

afterEach(() => {
  cleanup();
});

function BotSurface({ botId }: { botId: string | undefined }) {
  useActiveBot(botId);
  return null;
}

describe("ConversationToolsProvider lazy tool stubs and dynamic-tool latch", () => {
  test("LAZY_TOOL_STUBS.computer registers all 17 computer tools including report_refusal as lineOnly", () => {
    const stubs = LAZY_TOOL_STUBS.computer;
    expect(stubs).toHaveLength(17);

    const refusal = stubs.find((stub) => stub.name === "report_refusal");
    expect(refusal).toBeDefined();
    expect(refusal?.lineOnly).toBe(true);

    const screenshot = stubs.find(
      (stub) => stub.name === "computer_screenshot",
    );
    expect(screenshot).toBeDefined();
    expect(screenshot?.lineOnly).toBeUndefined();
  });

  test("DeclaredBotDynamicToolsGate stays unmounted on cold start, mounts once a real bot is declared, and stays latched when leaving or deleting the bot", () => {
    let mountCount = 0;
    let unmountCount = 0;

    function Probe() {
      useEffect(() => {
        mountCount += 1;
        return () => {
          unmountCount += 1;
        };
      }, []);
      return <div data-testid="dynamic-tools-probe" />;
    }

    function Harness({ botId }: { botId?: string }) {
      return (
        <ActiveBotProvider>
          <DeclaredBotDynamicToolsGate>
            <Probe />
          </DeclaredBotDynamicToolsGate>
          {botId ? <BotSurface botId={botId} /> : null}
        </ActiveBotProvider>
      );
    }

    const { queryByTestId, rerender } = render(<Harness />);

    // 冷启动（/ 或 /channel/new，未声明真实 Bot）：不得挂载动态工具。
    expect(queryByTestId("dynamic-tools-probe")).toBeNull();
    expect(mountCount).toBe(0);
    expect(unmountCount).toBe(0);

    // 进入真实 Bot 对话表面：单向解锁并挂载。
    rerender(<Harness botId="bot-latch-alpha" />);
    expect(queryByTestId("dynamic-tools-probe")).not.toBeNull();
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);

    // 切回 /channel/new（表面卸载，activeBotId 回到 "default"）：保持挂载，不注销已注册渲染器。
    rerender(<Harness />);
    expect(queryByTestId("dynamic-tools-probe")).not.toBeNull();
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);

    // Bot 被删除后 useDeclaredBotId 返回 undefined：同样保持挂载不卸载。
    rerender(<Harness botId="bot-latch-deleted" />);
    act(() => {
      markBotDeleted("bot-latch-deleted");
    });
    expect(queryByTestId("dynamic-tools-probe")).not.toBeNull();
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
  });
});
