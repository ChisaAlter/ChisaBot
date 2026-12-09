import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, render } from "@testing-library/react";

type StatusBadgeModule = typeof import("../src/components/ui/status-badge");
type SettingsPrimitivesModule =
  typeof import("../src/components/settings/settings-primitives");

let statusBadgeMod: StatusBadgeModule;
let settingsPrimitivesMod: SettingsPrimitivesModule;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [statusBadgeMod, settingsPrimitivesMod] = await Promise.all([
    import("../src/components/ui/status-badge"),
    import("../src/components/settings/settings-primitives"),
  ]);
}, 20_000);

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

type RGB = [number, number, number];

function parseHex(hex: string): RGB {
  const clean = hex.replace("#", "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function compositeOver(fg: RGB, alpha: number, bg: RGB): RGB {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function relativeLuminance([r, g, b]: RGB): number {
  const linear = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(a: RGB, b: RGB): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("StatusBadge", () => {
  test("renders tones and sizes with calibrated semantic token classes", () => {
    const { StatusBadge } = statusBadgeMod;
    const { getByTestId } = render(
      <div>
        <StatusBadge data-testid="b-ok" tone="ok">
          {"已启用"}
        </StatusBadge>
        <StatusBadge data-testid="b-warn" size="xs" tone="warn">
          {"主机器人"}
        </StatusBadge>
        <StatusBadge data-testid="b-danger" tone="danger">
          {"执行失败"}
        </StatusBadge>
        <StatusBadge data-testid="b-accent" tone="accent">
          {"共用"}
        </StatusBadge>
        <StatusBadge data-testid="b-neutral">{"未配置"}</StatusBadge>
      </div>,
    );

    const warnEl = getByTestId("b-warn");
    expect(warnEl.textContent).toBe("主机器人");
    expect(warnEl.className).toContain("text-[color:var(--sem-warn)]");
    expect(warnEl.className).toContain("bg-[var(--sem-warn-soft)]");
    expect(warnEl.className).toContain("border-[var(--sem-warn-border)]");
    expect(warnEl.className).toContain("text-[11px]");

    const okEl = getByTestId("b-ok");
    expect(okEl.className).toContain("text-[color:var(--sem-success)]");
    expect(okEl.className).toContain("border-[var(--sem-success-border)]");

    const dangerEl = getByTestId("b-danger");
    expect(dangerEl.className).toContain("text-[color:var(--sem-danger)]");
    expect(dangerEl.className).toContain("border-[var(--sem-danger-border)]");

    const accentEl = getByTestId("b-accent");
    expect(accentEl.className).toContain("text-[color:var(--accent-blue-ink)]");

    const neutralEl = getByTestId("b-neutral");
    expect(neutralEl.className).toContain("text-[color:var(--ink-2)]");
  });

  test("marks decorative dot and leading icon as aria-hidden", () => {
    const { StatusBadge } = statusBadgeMod;
    const { getByTestId } = render(
      <StatusBadge
        data-testid="primary-agent-badge"
        dot
        icon={<svg aria-hidden="true" data-testid="star-svg" />}
        size="xs"
        tone="warn"
      >
        {"主机器人"}
      </StatusBadge>,
    );

    const badge = getByTestId("primary-agent-badge");
    const dot = badge.querySelector(".settings-status-dot");
    expect(dot?.getAttribute("aria-hidden")).toBe("true");

    const iconWrapper = getByTestId("star-svg").parentElement;
    expect(iconWrapper?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("StatusPill backward compatibility", () => {
  test("wraps StatusBadge while preserving .settings-status-pill classes and props", () => {
    const { StatusPill } = settingsPrimitivesMod;
    const { getByTestId } = render(
      <StatusPill data-testid="pill-warn" dot tone="warn">
        {"API Key 未配置"}
      </StatusPill>,
    );

    const pill = getByTestId("pill-warn");
    expect(pill.textContent).toBe("API Key 未配置");
    expect(pill.classList.contains("settings-status-pill")).toBe(true);
    expect(pill.classList.contains("is-warn")).toBe(true);
    expect(pill.querySelector(".settings-status-dot")).not.toBeNull();
  });
});

describe("WCAG 2.2 AA calibrated light-mode semantic token contrast", () => {
  const surfaces: Array<[string, RGB]> = [
    ["#ffffff", parseHex("#ffffff")],
    ["#f5f5f7", parseHex("#f5f5f7")],
    ["#ececef", parseHex("#ececef")],
  ];

  const pairs: Array<{
    name: string;
    fg: RGB;
    tint: RGB;
    alpha: number;
  }> = [
    {
      name: "--sem-success / --sem-success-soft",
      fg: parseHex("#116631"),
      tint: [21, 128, 61],
      alpha: 0.12,
    },
    {
      name: "--sem-warn / --sem-warn-soft",
      fg: parseHex("#8a3c00"),
      tint: [180, 83, 9],
      alpha: 0.12,
    },
    {
      name: "--sem-danger / --sem-danger-soft",
      fg: parseHex("#a81c20"),
      tint: [200, 40, 43],
      alpha: 0.11,
    },
  ];

  test("all calibrated semantic foreground/soft pairs exceed 4.5:1 on light surfaces", () => {
    for (const pair of pairs) {
      for (const [surfaceHex, surfaceRgb] of surfaces) {
        const bg = compositeOver(pair.tint, pair.alpha, surfaceRgb);
        const ratio = contrastRatio(pair.fg, bg);
        expect(ratio, `${pair.name} on ${surfaceHex}`).toBeGreaterThanOrEqual(
          4.5,
        );
      }
    }
  });

  test("brand-mark-accent #b82232 exceeds 4.5:1 on #f5f5f7", () => {
    const ratio = contrastRatio(parseHex("#b82232"), parseHex("#f5f5f7"));
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
});
