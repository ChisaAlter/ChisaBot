import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { motionValue } from "motion/react";
import { createElement as h } from "react";
import type { VoiceCallState } from "../../shared/voice-call";

type PodModule = typeof import("../src/components/voice/voice-call-pod");
type SheetModule = typeof import("../src/components/voice/voice-call-sheet");
type I18nModule = typeof import("../src/lib/i18n");

let podMod: PodModule;
let sheetMod: SheetModule;
let i18n: I18nModule;
let realUseVoiceCallMod: Record<string, unknown> | null = null;
let realAgentOrbMod: Record<string, unknown> | null = null;
let registeredHere = false;

const callMock = {
  state: "listening" as VoiceCallState,
  muted: false,
  durationSeconds: 75,
  error: null as string | null,
  statusDetail: null as string | null,
  activeToolName: null as string | null,
  startCalls: 0,
  hangUpCalls: 0,
  interruptCalls: 0,
  toggleMuteCalls: 0,
};

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  const [originalUseVoiceCall, originalAgentOrb] = await Promise.all([
    import("../src/hooks/use-voice-call"),
    import("../src/components/agents/orb/agent-orb"),
  ]);
  realUseVoiceCallMod = { ...originalUseVoiceCall };
  realAgentOrbMod = { ...originalAgentOrb };

  mock.module("@/hooks/use-voice-call", () => ({
    useVoiceCall: () => ({
      state: callMock.state,
      statusDetail: callMock.statusDetail,
      activeToolName: callMock.activeToolName,
      audioProcessing: "web-aec-v1",
      muted: callMock.muted,
      error: callMock.error,
      durationSeconds: callMock.durationSeconds,
      subtitles: [],
      amplitude: motionValue(0),
      start: async () => {
        callMock.startCalls += 1;
      },
      hangUp: () => {
        callMock.hangUpCalls += 1;
      },
      toggleMute: () => {
        callMock.toggleMuteCalls += 1;
        callMock.muted = !callMock.muted;
      },
      interrupt: () => {
        callMock.interruptCalls += 1;
      },
      commitSpeech: () => {},
    }),
  }));

  mock.module("@/components/agents/orb/agent-orb", () => ({
    default: () => h("div", { "data-testid": "mock-agent-orb" }),
  }));

  [podMod, sheetMod, i18n] = await Promise.all([
    import("../src/components/voice/voice-call-pod"),
    import("../src/components/voice/voice-call-sheet"),
    import("../src/lib/i18n"),
  ]);
}, 20_000);

beforeEach(() => {
  callMock.state = "listening";
  callMock.muted = false;
  callMock.durationSeconds = 75;
  callMock.error = null;
  callMock.statusDetail = null;
  callMock.activeToolName = null;
  callMock.startCalls = 0;
  callMock.hangUpCalls = 0;
  callMock.interruptCalls = 0;
  callMock.toggleMuteCalls = 0;
});

afterEach(() => {
  cleanup();
  i18n?.resetLocaleForTests("zh-CN");
});

afterAll(async () => {
  await act(async () => {});
  if (realUseVoiceCallMod) {
    const restore = realUseVoiceCallMod;
    mock.module("@/hooks/use-voice-call", () => restore);
    realUseVoiceCallMod = null;
  }
  if (realAgentOrbMod) {
    const restore = realAgentOrbMod;
    mock.module("@/components/agents/orb/agent-orb", () => restore);
    realAgentOrbMod = null;
  }
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("VoiceCallPod", () => {
  test("renders status, duration, and accessible controls that call their handlers", () => {
    const calls = {
      toggleMute: 0,
      interrupt: 0,
      expand: 0,
      hangUp: 0,
      reconnect: 0,
    };
    const view = render(
      h(podMod.VoiceCallPod, {
        state: "speaking",
        muted: false,
        durationSeconds: 75,
        botName: "Chisa",
        canInterrupt: true,
        isLive: true,
        onToggleMute: () => {
          calls.toggleMute += 1;
        },
        onInterrupt: () => {
          calls.interrupt += 1;
        },
        onExpand: () => {
          calls.expand += 1;
        },
        onHangUp: () => {
          calls.hangUp += 1;
        },
        onReconnect: () => {
          calls.reconnect += 1;
        },
      }),
    );

    const pod = view.getByTestId("voice-call-pod");
    expect(pod.tagName.toLowerCase()).toBe("section");
    expect(pod.getAttribute("aria-label")).toBe("语音通话控制");
    const status = pod.querySelector('[role="status"]');
    expect(status?.getAttribute("aria-live")).toBe("polite");
    expect(status?.textContent).toContain("正在播报");
    expect(status?.textContent).not.toContain("01:15");
    expect(pod.textContent).toContain("01:15");

    fireEvent.click(view.getByRole("button", { name: "静音麦克风" }));
    fireEvent.click(view.getByRole("button", { name: "打断当前回复" }));
    fireEvent.click(view.getByRole("button", { name: "展开语音通话" }));
    fireEvent.click(view.getByRole("button", { name: "挂断语音通话" }));
    expect(calls).toEqual({
      toggleMute: 1,
      interrupt: 1,
      expand: 1,
      hangUp: 1,
      reconnect: 0,
    });
  });

  test("shows reconnect when the call is not live and follows the English locale", () => {
    act(() => {
      i18n.setLocale("en");
    });
    let reconnects = 0;
    const view = render(
      h(podMod.VoiceCallPod, {
        state: "error",
        muted: true,
        durationSeconds: 0,
        canInterrupt: false,
        isLive: false,
        onToggleMute: () => {},
        onInterrupt: () => {},
        onExpand: () => {},
        onHangUp: () => {},
        onReconnect: () => {
          reconnects += 1;
        },
      }),
    );
    const pod = view.getByTestId("voice-call-pod");
    expect(pod.getAttribute("aria-label")).toBe("Voice call controls");
    expect(pod.querySelector('[role="status"]')?.textContent).toContain(
      "Connection error",
    );
    const mute = view.getByRole("button", { name: "Muted, click to unmute" });
    expect(mute.getAttribute("aria-pressed")).toBe("true");
    expect(mute.hasAttribute("disabled")).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Reconnect voice call" }));
    expect(reconnects).toBe(1);
  });
});

describe("computePodLift", () => {
  const pod = { width: 258, height: 44 };

  test("keeps the pod at bottom-right when it does not overlap the composer", () => {
    expect(
      podMod.computePodLift({
        pod,
        composer: {
          left: 335,
          right: 1079,
          top: 732,
          bottom: 882,
          width: 744,
          height: 150,
        },
        viewport: { width: 1440, height: 900 },
      }),
    ).toBe(0);
  });

  test("lifts the pod above the composer on narrow windows", () => {
    const lift = podMod.computePodLift({
      pod,
      composer: {
        left: 26,
        right: 694,
        top: 634,
        bottom: 784,
        width: 668,
        height: 150,
      },
      viewport: { width: 720, height: 800 },
    });
    expect(lift).toBe(800 - 634 + 12);
    expect(800 - lift - pod.height).toBeLessThan(634);
  });

  test("lifts on phone width and ignores hidden composers", () => {
    expect(
      podMod.computePodLift({
        pod,
        composer: {
          left: 22,
          right: 368,
          top: 668,
          bottom: 828,
          width: 346,
          height: 160,
        },
        viewport: { width: 390, height: 844 },
      }),
    ).toBe(844 - 668 + 12);
    expect(
      podMod.computePodLift({
        pod,
        composer: {
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          width: 0,
          height: 0,
        },
        viewport: { width: 390, height: 844 },
      }),
    ).toBe(0);
  });
});

describe("VoiceCallSheet non-blocking minimize", () => {
  test("minimizes to a non-modal pod without hanging up, expands back, and hangs up from the pod", async () => {
    const openChanges: boolean[] = [];
    const view = render(
      h(sheetMod.VoiceCallSheet, {
        botId: "bot-1",
        botName: "Chisa",
        onOpenChange: (next: boolean) => {
          openChanges.push(next);
        },
        open: true,
      }),
    );

    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="voice-call-sheet"]'),
      ).not.toBeNull();
    });
    expect(callMock.startCalls).toBe(1);

    fireEvent.click(
      view.getByRole("button", { name: "最小化为悬浮窗，继续聊天" }),
    );
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="voice-call-pod"]'),
      ).not.toBeNull();
    });
    expect(
      document.querySelector('[data-testid="voice-call-sheet"]'),
    ).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(callMock.hangUpCalls).toBe(0);
    expect(openChanges).toEqual([]);

    fireEvent.click(
      document.querySelector<HTMLElement>(
        '[data-testid="voice-call-pod"] button[aria-label="展开语音通话"]',
      ) as HTMLElement,
    );
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="voice-call-sheet"]'),
      ).not.toBeNull();
    });
    expect(
      document.querySelector('[data-testid="voice-call-pod"]'),
    ).toBeNull();
    expect(callMock.startCalls).toBe(1);
    expect(callMock.hangUpCalls).toBe(0);

    fireEvent.click(
      view.getByRole("button", { name: "最小化为悬浮窗，继续聊天" }),
    );
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="voice-call-pod"]'),
      ).not.toBeNull();
    });
    fireEvent.click(
      document.querySelector<HTMLElement>(
        '[data-testid="voice-call-pod"] button[aria-label="挂断语音通话"]',
      ) as HTMLElement,
    );
    await waitFor(() => {
      expect(openChanges).toEqual([false]);
    });
    expect(callMock.hangUpCalls).toBe(1);
  });

  test("portals the minimized pod to document.body so it escapes the chat stacking context", async () => {
    const view = render(
      h(sheetMod.VoiceCallSheet, {
        botId: "bot-1",
        botName: "Chisa",
        onOpenChange: () => {},
        open: true,
      }),
    );

    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="voice-call-sheet"]'),
      ).not.toBeNull();
    });

    fireEvent.click(
      view.getByRole("button", { name: "最小化为悬浮窗，继续聊天" }),
    );
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="voice-call-pod"]'),
      ).not.toBeNull();
    });

    const pod = document.querySelector('[data-testid="voice-call-pod"]');
    expect(pod?.parentElement).toBe(document.body);
    expect(view.container.contains(pod)).toBe(false);
  });
});
