import { describe, expect, test } from "bun:test";
import ts from "typescript";
import {
  findCanonicalPageShellViolations,
  findComponentCssAllowlistViolations,
  findCssFormControlContractViolations,
  findCssGpuBackdropBudgetViolations,
  findCssNoFocusBorderViolations,
  findCssNoLayoutAnimationViolations,
  findCssSingleOwnerViolations,
  findCssUniversalAncestorViolations,
  findGlobalMutationObserverViolations,
  findLegacyDialectViolations,
  findPcSyncIpcViolations,
  findPcUiTokenSyncViolations,
  findSemanticColorTokenViolations,
  findSemanticTokenContrastViolations,
  findStylesCssRatchetViolations,
  findTsxNoFocusBorderViolations,
  findTsxNoLayoutAnimationViolations,
  type ModuleLookup,
  STYLES_CSS_MAX_LINES,
  wcagContrastRatio,
} from "../../scripts/check-arch";

function parseTsx(code: string, filename = "app/src/sample.tsx"): ts.SourceFile {
  return ts.createSourceFile(
    filename,
    code,
    ts.ScriptTarget.Latest,
    true,
    filename.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : filename.endsWith(".js")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS,
  );
}

describe("check-arch Rule 10 (ui-canonical-page-shell)", () => {
  const emptyLookup: ModuleLookup = () => null;

  test("flags non-exempt _authed page routes missing PageShell", () => {
    const sf = parseTsx(
      `
        import { createFileRoute } from "@tanstack/react-router";
        function CustomPage() {
          return <div className="custom-frame"><h1>孤岛页</h1></div>;
        }
        export const Route = createFileRoute("/_authed/settings/custom")({
          component: CustomPage,
        });
      `,
      "app/src/routes/_authed/settings/custom.tsx",
    );
    const hits = findCanonicalPageShellViolations(
      "app/src/routes/_authed/settings/custom.tsx",
      sf,
      emptyLookup,
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]?.rule).toBe("Rule 10 (ui-canonical-page-shell)");
  });

  test("allows direct PageShell, delegated PageShell component, pure redirects, and exempt shells", () => {
    const direct = parseTsx(
      `
        import { createFileRoute } from "@tanstack/react-router";
        import { PageShell } from "@/components/layout/page-shell";
        function GoodPage() {
          return <PageShell title="良好页"><div /></PageShell>;
        }
        export const Route = createFileRoute("/_authed/settings/good")({
          component: GoodPage,
        });
      `,
      "app/src/routes/_authed/settings/good.tsx",
    );
    expect(
      findCanonicalPageShellViolations(
        "app/src/routes/_authed/settings/good.tsx",
        direct,
        emptyLookup,
      ),
    ).toEqual([]);

    const delegatedRoute = parseTsx(
      `
        import { createFileRoute } from "@tanstack/react-router";
        import { TasksView } from "@/components/tasks/tasks-view";
        export const Route = createFileRoute("/_authed/_app/tasks")({
          component: () => <TasksView />,
        });
      `,
      "app/src/routes/_authed/_app/tasks.tsx",
    );
    const delegatedTarget = parseTsx(
      `
        import { PageShell } from "@/components/layout/page-shell";
        export function TasksView() {
          return <PageShell title="任务"><div /></PageShell>;
        }
      `,
      "app/src/components/tasks/tasks-view.tsx",
    );
    const lookup: ModuleLookup = (_from, spec) =>
      spec === "@/components/tasks/tasks-view"
        ? { rel: "app/src/components/tasks/tasks-view.tsx", sf: delegatedTarget }
        : null;
    expect(
      findCanonicalPageShellViolations(
        "app/src/routes/_authed/_app/tasks.tsx",
        delegatedRoute,
        lookup,
      ),
    ).toEqual([]);

    const redirectOnly = parseTsx(
      `
        import { createFileRoute, redirect } from "@tanstack/react-router";
        export const Route = createFileRoute("/_authed/admin/legacy")({
          beforeLoad: () => { throw redirect({ to: "/admin" }); },
        });
      `,
      "app/src/routes/_authed/admin/legacy.tsx",
    );
    expect(
      findCanonicalPageShellViolations(
        "app/src/routes/_authed/admin/legacy.tsx",
        redirectOnly,
        emptyLookup,
      ),
    ).toEqual([]);

    const exemptChannel = parseTsx(
      `
        import { createFileRoute } from "@tanstack/react-router";
        function ChannelView() { return <div className="chat-stage" />; }
        export const Route = createFileRoute("/_authed/_app/channel/$channelId")({
          component: ChannelView,
        });
      `,
      "app/src/routes/_authed/_app/channel/$channelId.tsx",
    );
    expect(
      findCanonicalPageShellViolations(
        "app/src/routes/_authed/_app/channel/$channelId.tsx",
        exemptChannel,
        emptyLookup,
      ),
    ).toEqual([]);
  });
});

describe("check-arch Rule 11 (ui-no-legacy-dialect)", () => {
  test("flags banned imports and legacy classNames while preserving ui/segmented", () => {
    const bad = parseTsx(`
      import { SettingRow, ListRow, Card } from "@/components/ui/skyglass";
      import "@/components/layout/mini-rail.css";
      export function Demo() {
        return (
          <div className="sg-segmented tc-workspace glass-mini-island">
            <span className={\`tc-error \${"sg-srow"}\`} />
          </div>
        );
      }
    `);
    const hits = findLegacyDialectViolations(bad, "app/src/demo.tsx");
    expect(hits.length).toBe(8);
    expect(hits.some((h) => h.message.includes("SettingRow"))).toBe(true);
    expect(hits.some((h) => h.message.includes("ListRow"))).toBe(true);
    expect(hits.some((h) => h.message.includes("mini-rail.css"))).toBe(true);
    expect(hits.some((h) => h.message.includes("sg-segmented"))).toBe(true);
    expect(hits.some((h) => h.message.includes("tc-workspace"))).toBe(true);
    expect(hits.some((h) => h.message.includes("glass-mini-island"))).toBe(true);
    expect(hits.some((h) => h.message.includes("tc-error"))).toBe(true);
    expect(hits.some((h) => h.message.includes("sg-srow"))).toBe(true);

    const good = parseTsx(`
      import { useSegmentedKeys } from "@/components/ui/segmented";
      import { Card, ErrorCard } from "@/components/ui/skyglass";
      export function Good() {
        void useSegmentedKeys;
        return <Card variant="table" className="lg-tabs"><ErrorCard error="x" /></Card>;
      }
    `);
    expect(findLegacyDialectViolations(good, "app/src/good.tsx")).toEqual([]);
  });
});

describe("check-arch Rule 12 (css-single-owner-and-ratchet)", () => {
  test("enforces single CSS owner, component CSS allowlist, and styles.css line ratchet", () => {
    const dupLg = findCssSingleOwnerViolations(
      ".lg-btn { border-radius: 999px; }",
      "app/src/styles.css",
    );
    expect(dupLg).toHaveLength(1);

    const dupCard = findCssSingleOwnerViolations(
      ".sg-card { border-radius: 12px; }",
      "app/src/components/task-center/task-center.css",
    );
    expect(dupCard).toHaveLength(1);

    expect(
      findCssSingleOwnerViolations(
        ".lg-lens.mini-lens { height: 28px; } .perm-seg .lg-tab { min-width: 72px; }",
        "app/src/styles.css",
      ),
    ).toEqual([]);
    expect(
      findCssSingleOwnerViolations(
        ".lg-btn { backdrop-filter: none; }",
        "app/src/perf-noblur.css",
      ),
    ).toEqual([]);

    expect(
      findComponentCssAllowlistViolations([
        "app/src/components/task-center/task-center.css",
        "app/src/components/new-widget/widget.css",
      ]),
    ).toHaveLength(1);

    expect(
      findStylesCssRatchetViolations("a\n".repeat(STYLES_CSS_MAX_LINES)),
    ).toEqual([]);
    expect(
      findStylesCssRatchetViolations("a\n".repeat(STYLES_CSS_MAX_LINES + 1)),
    ).toHaveLength(1);
  });
});

describe("check-arch Rule 13 (pc-ui-token-sync)", () => {
  test("flags hardcoded rgba on qa-panel/auth-card/sg-card and allows CSS tokens", () => {
    const bad = findPcUiTokenSyncViolations(
      ".qa-panel { background: rgba(255, 255, 255, 0.9); border: 1px solid rgba(0, 0, 0, 0.1); }",
      "pc/src/ui/quick-ask.css",
    );
    expect(bad).toHaveLength(2);

    const good = findPcUiTokenSyncViolations(
      ".qa-panel { background: var(--surface-solid-elevated); border: 1px solid var(--line-strong); }",
      "pc/src/ui/quick-ask.css",
    );
    expect(good).toEqual([]);
  });
});

describe("check-arch Rule 14 (css-gpu-backdrop-budget)", () => {
  test("enforces backdrop-filter allowlist, zero prefix, <=16px blur, and opt-in optics url()", () => {
    expect(
      findCssGpuBackdropBudgetViolations(
        ".x { -webkit-backdrop-filter: blur(8px); }",
        "app/src/styles/materials.css",
      ),
    ).toHaveLength(1);

    expect(
      findCssGpuBackdropBudgetViolations(
        ".qa-panel { backdrop-filter: blur(12px); }",
        "pc/src/ui/quick-ask.css",
      ),
    ).toHaveLength(1);

    expect(
      findCssGpuBackdropBudgetViolations(
        ".panel { backdrop-filter: blur(20px); }",
        "app/src/styles/materials.css",
      ),
    ).toHaveLength(1);

    expect(
      findCssGpuBackdropBudgetViolations(
        ".panel { backdrop-filter: url(#vaso-glass) blur(12px); }",
        "app/src/styles/materials.css",
      ),
    ).toHaveLength(1);

    expect(
      findCssGpuBackdropBudgetViolations(
        `
          @supports not (backdrop-filter: blur(1px)) { .a { background: #fff; } }
          html[data-optics="crisp"] .panel { backdrop-filter: url(#vaso-glass) blur(16px); }
          .other { backdrop-filter: none; }
        `,
        "app/src/styles/materials.css",
      ),
    ).toEqual([]);
  });
});

describe("check-arch Rule 15 (css-no-layout-animation)", () => {
  test("flags layout will-change, transition: all, shell geometry transitions, and bad TSX utilities", () => {
    const cssBad = findCssNoLayoutAnimationViolations(
      `
        .card { will-change: width, transform; transition: all 200ms ease; }
        .a-top-brand-slot { transition: width 180ms ease; }
        .dyn-shell { transition-property: height, opacity; }
      `,
      "app/src/styles.css",
    );
    expect(cssBad).toHaveLength(4);

    const cssGood = findCssNoLayoutAnimationViolations(
      `
        .card { will-change: transform, opacity; transition: transform 200ms ease, opacity 150ms ease; }
        html .a-monolith .glass-composer { transition: padding 180ms ease; }
      `,
      "app/src/styles/composer-rail-v93.css",
    );
    expect(cssGood).toEqual([]);

    const tsxBad = findTsxNoLayoutAnimationViolations(
      parseTsx(`
        export function Bad() {
          return (
            <div className="a-monolith transition-all backdrop-blur-md" data-surface="panel" />
          );
        }
      `),
      "app/src/bad.tsx",
    );
    expect(tsxBad).toHaveLength(3);

    const tsxGood = findTsxNoLayoutAnimationViolations(
      parseTsx(`
        export function Good() {
          return (
            <div className="a-monolith transition-opacity backdrop-blur-none" data-surface="base" />
          );
        }
      `),
      "app/src/good.tsx",
    );
    expect(tsxGood).toEqual([]);
  });
});

describe("check-arch Rule 16 (css-no-universal-ancestor-selector)", () => {
  test("flags root-ancestor universal descendant selectors while allowing top-level reset and theme freeze", () => {
    const bad = findCssUniversalAncestorViolations(
      `
        html[data-perf="on"] * { transition: none; }
        body * { box-sizing: border-box; }
        :root *::before { animation: none; }
      `,
      "app/src/styles.css",
    );
    expect(bad).toHaveLength(3);

    const good = findCssUniversalAncestorViolations(
      `
        *, *::before, *::after { box-sizing: border-box; }
        .glass-topbar > * { min-width: 0; }
        html[data-theme-switching="1"] * { transition: none !important; }
      `,
      "app/src/styles.css",
    );
    expect(good).toEqual([]);
  });
});

describe("check-arch Rule 17 (runtime-no-global-mo-or-sync-ipc)", () => {
  test("flags global subtree/childList MutationObserver and pc sendSync while allowing attributes-only MO and async IPC", () => {
    const moBad = findGlobalMutationObserverViolations(
      parseTsx(
        `
          const mo = new MutationObserver(() => {});
          mo.observe(document.body, { childList: true, subtree: true });
          const root = document.documentElement;
          mo.observe(root, { subtree: true });
        `,
        "app/src/bad-mo.ts",
      ),
      "app/src/bad-mo.ts",
    );
    expect(moBad).toHaveLength(2);

    const moGood = findGlobalMutationObserverViolations(
      parseTsx(
        `
          const mo = new MutationObserver(() => {});
          mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
          mo.observe(containerEl, { childList: true, subtree: true });
        `,
        "app/src/good-mo.ts",
      ),
      "app/src/good-mo.ts",
    );
    expect(moGood).toEqual([]);

    const ipcBad = findPcSyncIpcViolations(
      parseTsx(
        `const origin = ipcRenderer.sendSync("pc:origin");`,
        "pc/src/web-preload.js",
      ),
      "pc/src/web-preload.js",
    );
    expect(ipcBad).toHaveLength(1);

    const ipcGood = findPcSyncIpcViolations(
      parseTsx(
        `const state = await ipcRenderer.invoke("pc:state");`,
        "pc/src/preload.js",
      ),
      "pc/src/preload.js",
    );
    expect(ipcGood).toEqual([]);
  });
});

describe("check-arch Rule 18 (css-form-control-border-and-focus-contracts)", () => {
  test("rejects unlayered faint border overrides on form slots", () => {
    const bad = findCssFormControlContractViolations(
      `
        [data-slot="input"],
        [data-slot="textarea"],
        [data-slot="select-trigger"] {
          border-color: var(--line-strong);
        }
        .dark [data-slot="input"] {
          border-color: rgba(255, 255, 255, 0.12);
        }
      `,
      "app/src/styles.css",
    );
    expect(bad).toHaveLength(2);
  });

  test("allows layered defaults and focus outline suppression", () => {
    const good = findCssFormControlContractViolations(
      `
        @layer components {
          [data-slot="input"] { border-color: var(--line-strong); }
        }
        .page .border-dashed:not([data-slot="input"]) {
          border-color: rgba(255, 255, 255, 0.16);
        }
        input:is(:focus, :focus-visible) {
          outline: none;
          box-shadow: none;
        }
        [data-slot="input-group"] input:is(:focus, :focus-visible) {
          outline: none;
          border-color: transparent;
        }
      `,
      "app/src/styles.css",
    );
    expect(good).toEqual([]);
  });
});

describe("check-arch Rule 21 (no-focus-border)", () => {
  test("forbids CSS focus outlines, box-shadow rings, and border highlights while allowing suppression", () => {
    const bad = findCssNoFocusBorderViolations(
      `
        .btn:focus-visible { outline: 2px solid var(--focus-line); outline-offset: 2px; }
        .input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--focus); }
        .box:focus-within { border: 1px solid var(--focus-line); }
      `,
      "app/src/styles.css",
    );
    expect(bad).toHaveLength(5);
    expect(bad.every((v) => v.rule === "Rule 21 (no-focus-border)")).toBe(true);

    const good = findCssNoFocusBorderViolations(
      `
        .input { border: 1px solid var(--input); }
        .input:is(:focus, :focus-visible) { outline: none; box-shadow: none; }
        .wrap:focus-within { background: var(--glass-3); }
      `,
      "app/src/styles.css",
    );
    expect(good).toEqual([]);
  });

  test("forbids TSX Tailwind focus outline/ring/border classes while allowing suppression", () => {
    const bad = findTsxNoFocusBorderViolations(
      parseTsx(
        `<input className="focus:border-primary focus-visible:ring-2 focus-visible:outline-2" />`,
      ),
      "app/src/components/sample.tsx",
    );
    expect(bad).toHaveLength(3);

    const good = findTsxNoFocusBorderViolations(
      parseTsx(
        `<input className="border border-input outline-none focus:outline-none focus-visible:ring-0 focus-visible:border-transparent" />`,
      ),
      "app/src/components/sample.tsx",
    );
    expect(good).toEqual([]);
  });
});

describe("check-arch Rule 19 (css-semantic-color-tokens-and-contrast)", () => {
  test("rejects raw hex regressions on migrated component selectors and allows semantic tokens", () => {
    const bad = findSemanticColorTokenViolations(
      `
        .computer-files-upload-btn { background: #0ea5e9; color: #ffffff; }
        .computer-files-upload-btn:hover:not(:disabled) { background: #0284c7; }
        .computer-files-banner-btn.is-primary { border-color: #0ea5e9; background: #0ea5e9; color: #ffffff; }
        .glass-bot-star { background: #f5b82e; color: #fff; }
        .glass-bot-badge { background: #2f7cf6; color: #fff; }
        [data-slot="button"][data-btn-state="success"][data-variant="default"] { background-color: #16a34a; color: #fff; }
        .async-raw[data-btn-state="success"] .btn-face[data-face="status"] { color: #16a34a; }
        .chat-msg-action[data-btn-state="success"] { color: #16a34a; }
        .page-loader-card[data-btn-state="success"] .page-loader-glyph { color: #16a34a; }
        .page-loader-steps li[data-step="done"] { color: #16a34a; }
      `,
      "app/src/styles.css",
    );
    expect(bad.length).toBe(16);
    expect(
      bad.every(
        (v) => v.rule === "Rule 19 (css-semantic-color-tokens-and-contrast)",
      ),
    ).toBe(true);

    const good = findSemanticColorTokenViolations(
      `
        .computer-files-upload-btn { background: var(--task-info); color: var(--task-info-ink); }
        .computer-files-upload-btn:hover:not(:disabled) { background: var(--task-info-hover); }
        .computer-files-banner-btn.is-primary { border-color: var(--task-info); background: var(--task-info); color: var(--task-info-ink); }
        .glass-bot-star { background: var(--sem-star-bg); color: var(--sem-star-ink); }
        .glass-bot-badge { background: var(--task-info); color: var(--task-info-ink); }
        [data-slot="button"][data-btn-state="success"][data-variant="default"] { background-color: var(--sem-success); color: var(--sem-success-ink); border-color: transparent; }
        .async-raw[data-btn-state="success"] .btn-face[data-face="status"] { color: var(--sem-success); }
        .chat-msg-action[data-btn-state="success"] { color: var(--sem-success); }
        .page-loader-card[data-btn-state="success"] .page-loader-glyph { color: var(--sem-success); }
        .page-loader-steps li[data-step="done"] { color: var(--sem-success); }
      `,
      "app/src/styles.css",
    );
    expect(good).toEqual([]);
  });

  test("enforces WCAG 2.2 AA contrast ratios for Layer 2b semantic token pairs and blocks [data-theme] overrides", () => {
    expect(wcagContrastRatio("#1f5fd6", "#ffffff")).toBeGreaterThan(5.7);
    expect(wcagContrastRatio("#f5b82e", "#140e04")).toBeGreaterThan(10.0);

    const passingTokens = `
      :root {
        --task-info: #1f5fd6;
        --task-info-hover: #174bb0;
        --task-info-ink: #ffffff;
        --sem-success: #116631;
        --sem-success-ink: #ffffff;
        --sem-warn: #8a3c00;
        --sem-warn-ink: #ffffff;
        --sem-star-bg: #f5b82e;
        --sem-star-ink: #140e04;
      }
      html.dark {
        --task-info: #8ab4ff;
        --task-info-hover: #a3c4ff;
        --task-info-ink: #0b1220;
        --sem-success: #3ccf8a;
        --sem-success-ink: #052e16;
        --sem-warn: #f0b04a;
        --sem-warn-ink: #140e04;
        --sem-star-bg: #f0b04a;
        --sem-star-ink: #140e04;
      }
    `;
    expect(findSemanticTokenContrastViolations(passingTokens)).toEqual([]);

    const failingTokens = `
      :root {
        --task-info: #0ea5e9;
        --task-info-hover: #0284c7;
        --task-info-ink: #ffffff;
        --sem-success: #16a34a;
        --sem-success-ink: #ffffff;
        --sem-warn: #8a3c00;
        --sem-warn-ink: #ffffff;
        --sem-star-bg: #f5b82e;
        --sem-star-ink: #ffffff;
      }
      html.dark {
        --task-info: #8ab4ff;
        --task-info-hover: #a3c4ff;
        --task-info-ink: #ffffff;
        --sem-success: #3ccf8a;
        --sem-success-ink: #052e16;
        --sem-warn: #f0b04a;
        --sem-warn-ink: #140e04;
        --sem-star-bg: #f0b04a;
        --sem-star-ink: #140e04;
      }
      html[data-theme="aurora"] {
        --task-info: #7c3aed;
      }
    `;
    const violations = findSemanticTokenContrastViolations(failingTokens);
    expect(violations.some((v) => v.message.includes("--task-info-ink"))).toBe(
      true,
    );
    expect(violations.some((v) => v.message.includes("--sem-star-ink"))).toBe(
      true,
    );
    expect(violations.some((v) => v.message.includes("--sem-success"))).toBe(
      true,
    );
    expect(violations.some((v) => v.message.includes("[data-theme]"))).toBe(
      true,
    );
  });
});
