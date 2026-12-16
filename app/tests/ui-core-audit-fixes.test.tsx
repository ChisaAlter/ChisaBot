import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { ComposerDock } from "@/components/channels/composer/dock";
import { TaskDetail } from "@/components/task-center/task-detail";
import { taskCenterDetailOptions } from "@/lib/task-center-api";
import { durationText, tokensText } from "@/lib/workflows";
import type { TaskCenterTask } from "../../shared/task-center";

const originalMatchMedia = window.matchMedia;

function setMediaState({
  coarse = false,
  narrow = false,
}: {
  coarse?: boolean;
  narrow?: boolean;
}) {
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes("pointer: coarse")
        ? coarse
        : query.includes("max-width: 767px")
          ? narrow
          : false,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
}

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  window.matchMedia = originalMatchMedia;
});

describe("workflow usage formatters guard non-finite inputs", () => {
  test("tokensText never returns undefined or NaN for missing/invalid values", () => {
    expect(tokensText(undefined)).toBe("0");
    expect(tokensText(null)).toBe("0");
    expect(tokensText(Number.NaN)).toBe("0");
    expect(tokensText(-100)).toBe("0");
    expect(tokensText(1840)).toBe("1840");
    expect(tokensText(12_500)).toBe("12.5k");
    expect(tokensText(120_000)).toBe("120k");
  });

  test("durationText never returns NaN for missing/invalid values", () => {
    expect(durationText(undefined)).toBe("0 秒");
    expect(durationText(null)).toBe("0 秒");
    expect(durationText(Number.NaN)).toBe("0 秒");
    expect(durationText(-5_000)).toBe("0 秒");
    expect(durationText(45_000)).toBe("45 秒");
    expect(durationText(300_000)).toBe("5 分 0 秒");
  });
});

describe("TaskDetail relies on DetailPanel for single header/close chrome", () => {
  test("does not render a duplicate header heading or close button", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    const task: TaskCenterTask = {
      id: "task-1",
      ownerUserId: "user-1",
      agentId: null,
      title: "核对版本一致性",
      description: "校验五份发版清单版本号",
      category: "project",
      level: 3,
      assessment: "内部检查任务",
      risk: "internal",
      status: "inbox",
      executor: "bot",
      workspace: null,
      sourceId: null,
      sourceRef: null,
      sourceUrl: null,
      parentId: null,
      dependencies: [],
      planPrepared: false,
      priority: 50,
      attempts: 0,
      maxAttempts: 3,
      timeoutSeconds: 300,
      summary: null,
      artifacts: [],
      usage: {},
      error: null,
      createdAt: "2026-12-16T10:00:00.000Z",
      updatedAt: "2026-12-16T10:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      nextAttemptAt: "2026-12-16T10:00:00.000Z",
      leaseExpiresAt: null,
      version: 1,
    };
    client.setQueryData(taskCenterDetailOptions("task-1").queryKey, {
      task,
      events: [],
      children: [],
    });

    const view = render(
      <QueryClientProvider client={client}>
        <TaskDetail allTasks={[task]} id="task-1" onClose={() => undefined} onSelect={() => undefined} />
      </QueryClientProvider>,
    );

    expect(view.container.querySelector(".tc-detail-heading")).toBeNull();
    expect(view.queryByLabelText("关闭任务详情")).toBeNull();
    expect(view.getByText("核对版本一致性")).toBeTruthy();
    client.clear();
  });
});

describe("ComposerDock desktop gutter reservation", () => {
  test("reserves inline trigger gutter on desktop and leaves mobile gutter untouched", () => {
    setMediaState({ coarse: false, narrow: false });
    const desktop = render(
      <ComposerDock shape="pill">
        <div className="composer-frame">{"输入"}</div>
      </ComposerDock>,
    );
    const desktopBox =
      desktop.container.querySelector<HTMLElement>(".chat-composer-box");
    expect(desktopBox?.style.getPropertyValue("--chat-gutter")).toBe("48px");
    desktop.unmount();

    setMediaState({ coarse: false, narrow: true });
    const mobile = render(
      <ComposerDock shape="pill">
        <div className="composer-frame">{"输入"}</div>
      </ComposerDock>,
    );
    const mobileBox =
      mobile.container.querySelector<HTMLElement>(".chat-composer-box");
    expect(mobileBox?.style.getPropertyValue("--chat-gutter")).toBe("");
  });
});
