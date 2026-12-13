import { describe, expect, test } from "bun:test";
import { deriveCustomAccentVars, THEMES } from "../src/lib/theme-family";

type Rgb = [number, number, number];

function parseColor(input: string): { rgb: Rgb; alpha: number } {
  const trimmed = input.trim();
  if (trimmed.startsWith("#")) {
    const clean = trimmed.slice(1);
    const full =
      clean.length === 3
        ? clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
        : clean;
    return {
      rgb: [
        Number.parseInt(full.slice(0, 2), 16),
        Number.parseInt(full.slice(2, 4), 16),
        Number.parseInt(full.slice(4, 6), 16),
      ],
      alpha: 1,
    };
  }
  const match =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(
      trimmed,
    );
  if (!match) {
    throw new Error(`Unsupported color format: ${input}`);
  }
  return {
    rgb: [Number(match[1]), Number(match[2]), Number(match[3])],
    alpha: match[4] !== undefined ? Number(match[4]) : 1,
  };
}

function blendOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const [rl, gl, bl] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
}

function contrastRatio(fgColor: string, bgHex: string): number {
  const fg = parseColor(fgColor);
  const bg = parseColor(bgHex).rgb;
  const composited = blendOver(fg.rgb, fg.alpha, bg);
  const l1 = relativeLuminance(composited);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("deriveCustomAccentVars WCAG non-text and focus contrast", () => {
  const sampleHexes = [
    "#ffffff",
    "#000000",
    "#ffff00",
    "#00ff00",
    "#2563eb",
    "#0d9488",
    "#1d4ed8",
    "#4176e6",
    "#c6613f",
    "#18181b",
    "#f43f5e",
    "#888888",
  ];

  test("guarantees >= 3.1:1 contrast for --accent and --accent-ring and >= 4.5:1 for --accent-ink across light surfaces", () => {
    const lightSurfaces = ["#ffffff", "#f5f5f7", "#eef2f7"];
    for (const hex of sampleHexes) {
      const vars = deriveCustomAccentVars(hex, false);
      for (const surface of lightSurfaces) {
        expect(contrastRatio(vars["--accent"], surface)).toBeGreaterThanOrEqual(
          3.1,
        );
        expect(
          contrastRatio(vars["--accent-ring"], surface),
        ).toBeGreaterThanOrEqual(3.1);
        expect(
          contrastRatio(vars["--accent-ink"], surface),
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("guarantees >= 3.1:1 contrast for --accent and --accent-ring and >= 4.5:1 for --accent-ink across dark surfaces", () => {
    const darkSurfaces = ["#111a2e", "#1c222e"];
    for (const hex of sampleHexes) {
      const vars = deriveCustomAccentVars(hex, true);
      for (const surface of darkSurfaces) {
        expect(contrastRatio(vars["--accent"], surface)).toBeGreaterThanOrEqual(
          3.1,
        );
        expect(
          contrastRatio(vars["--accent-ring"], surface),
        ).toBeGreaterThanOrEqual(3.1);
        expect(
          contrastRatio(vars["--accent-ink"], surface),
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("remains self-contained when serialized with .toString() for startup script inlining", () => {
    const fn = new Function(`return (${deriveCustomAccentVars.toString()})`)();
    const lightResult = fn("#2563eb", false);
    const darkResult = fn("#2563eb", true);
    expect(lightResult).toEqual(deriveCustomAccentVars("#2563eb", false));
    expect(darkResult).toEqual(deriveCustomAccentVars("#2563eb", true));
  });
});

describe("THEMES built-in light and dark accent WCAG AA contrast", () => {
  test("darkens aurora, deepseek, and claude light accent swatches to compliant values", () => {
    const byId = new Map(THEMES.map((theme) => [theme.id, theme]));
    expect(byId.get("aurora")?.light.accent).toBe("#09786e");
    expect(byId.get("deepseek")?.light.accent).toBe("#2260e4");
    expect(byId.get("claude")?.light.accent).toBe("#a14b2e");
  });

  test("guarantees >= 4.5:1 contrast for onAccent on accent and light accent on light surfaces across all 6 built-in themes", () => {
    expect(THEMES.length).toBe(6);
    for (const theme of THEMES) {
      expect(
        contrastRatio(theme.light.onAccent, theme.light.accent),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(theme.light.accent, theme.light.bg),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(theme.light.accent, theme.light.surface),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(theme.dark.onAccent, theme.dark.accent),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
