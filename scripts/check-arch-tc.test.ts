import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import {
  collectComposerSlotCounts,
  collectStyleDebt,
  extractMarkdownLinks,
  FOCUS_VISIBLE_MATCHES_ALLOWLIST,
  findBareConsoleViolations,
  findBuiltInThemeAccentContrastViolations,
  findCanonicalTokenRedefinitionViolations,
  findChatDirAutoViolations,
  findClipboardBypassViolations,
  findComposerSlotViolations,
  findControlScaleViolations,
  findCssNoFocusBorderViolations,
  findCssSingleOwnerViolations,
  findCssZIndexViolations,
  findFloatingRawAlertBannerViolations,
  findFullMatrixContrastViolations,
  findHoverRevealViolations,
  findImportCycleViolations,
  findInlineDdlViolations,
  findJsxCjkSingleEmDashViolations,
  findLegacyDialectViolations,
  findNativeSelectViolations,
  findPureKernelZeroIoViolations,
  findRawFocusVisibleMatchesViolations,
  findRouteModuleImportViolations,
  findRuntimeCapabilityDuckTypingViolations,
  findSilentEmptyCatchViolations,
  findSourceScanningTestViolations,
  findStyleDebtViolations,
  findTsxNoFocusBorderViolations,
  findZIndexLadderViolations,
  findZIndexTokenViolations,
  guideHeadings,
  LEGACY_INLINE_DDL_ALLOWLIST,
  projectDocsInLine,
  staticCycles,
} from "./check-arch";

describe("Architecture and guide references", () => {
  test("reports closed paths and allows shared leaves", () => {
    const graph = new Map([
      ["header", ["toggle", "tip"]],
      ["toggle", ["tip"]],
      ["tip", []],
    ]);
    expect(staticCycles(graph)).toEqual([]);
    graph.set("toggle", ["header"]);
    expect(staticCycles(graph)).toEqual([["header", "toggle", "header"]]);
  });

  test("distinguishes product help from third-party documentation", () => {
    expect(projectDocsInLine("详见 docs/ops/guide.md。")).toEqual(["docs/ops/guide.md"]);
    expect(projectDocsInLine("https://github.com/ChisaAlter/ChisaBot/blob/main/docs/im.md#slack"))
      .toEqual(["docs/im.md#slack"]);
    expect(projectDocsInLine("https://example.org/docs/installation.md")).toEqual([]);
    expect(guideHeadings("## QQ 个人号（OneBot 11）\n### 事件触发器\n正文")).toEqual(
      new Set(["qq-个人号onebot-11", "事件触发器"]),
    );
  });
});

const taskCenter = "app/src/components/task-center/task-center.tsx";
const stylesheet = "app/src/components/task-center/task-center.css";

function jsx(source: string, owner = taskCenter) {
  return findLegacyDialectViolations(
    ts.createSourceFile(
      owner,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    ),
    owner,
  );
}

describe("Rule 11: task-center legacy class budget", () => {
  test("allows existing owner/class pairs, not a new class or a new owner", () => {
    const source = '<div className="tc-page normal" />';
    expect(jsx(source)).toEqual([]);
    expect(jsx(source, "app/src/components/task-center/new.tsx")).toHaveLength(
      1,
    );
    expect(
      jsx('<div className={cn("tc-page", active && "tc-new")} />'),
    ).toMatchObject([
      { file: taskCenter, line: 1, message: expect.stringContaining("tc-new") },
    ]);
    expect(
      jsx(
        '<div id="tc-detail-title" data-testid="tc-id" className="not-tc-old"/>',
      ),
    ).toEqual([]);
  });

  test("existing tokens cannot multiply or turn into computed class families", () => {
    expect(
      jsx(
        '<main className="tc-page">\n  <span className="tc-page" />\n</main>',
      ),
    ).toMatchObject([{ file: taskCenter, line: 2 }]);
    expect(jsx(`<div className={\`tc-\${suffix}\`} />`)).toHaveLength(1);
    expect(jsx(`<div className={\`tc-page\${state}\`} />`)).toHaveLength(1);
    const editor = "app/src/components/task-center/markdown-overlay-editor.tsx";
    expect(
      jsx(`<span className={\`tc-md-tok-\${token.kind}\`} />`, editor),
    ).toEqual([]);
    expect(
      jsx(`<span className={\`tc-md-tok-\${other}\`} />`, editor),
    ).toHaveLength(1);
  });

  test("covers CSS selectors, including nested, reduced-motion and override styles", () => {
    expect(
      findCssSingleOwnerViolations(".tc-page { display: flex }", stylesheet),
    ).toEqual([]);
    expect(
      findCssSingleOwnerViolations(".tc-page {}", "app/src/styles.css"),
    ).toHaveLength(1);
    expect(
      findCssSingleOwnerViolations(".tc-page:is(.tc-new) {}", stylesheet),
    ).toMatchObject([
      { file: stylesheet, line: 1, message: expect.stringContaining("tc-new") },
    ]);
    expect(
      findCssSingleOwnerViolations(
        "@media (prefers-reduced-motion: reduce) { .tc-new {} }",
        "app/src/a11y-modes.css",
      ),
    ).toHaveLength(1);
    expect(
      findCssSingleOwnerViolations(".t\\63-new {}", stylesheet),
    ).toHaveLength(1);
    expect(
      findCssSingleOwnerViolations(
        '/* .tc-new */ .normal { content:".tc-new" }',
        stylesheet,
      ),
    ).toEqual([]);
  });
});

describe("Rule 19: built-in theme accent WCAG AA contrast", () => {
  test("flags light theme accents below 4.5:1 on white or inset surfaces", () => {
    const failingTokens = `
      :root {
        --ink-on-accent: #ffffff;
        --accent: #2563eb;
        --accent-ink: #103486;
        --stage-bg: #ffffff;
        --card-bg: #f8f9fb;
        --chrome-bg: #f3f5f8;
        --control-bg: #f5f6f7;
        --inset: #ececef;
      }
      html.dark {
        --ink-on-accent: #0b1220;
        --accent: #74aeff;
      }
      html[data-theme="aurora"] {
        --ink-on-accent: #ffffff;
        --accent: #0d9488;
        --accent-ink: #06504b;
        --stage-bg: #ffffff;
        --inset: #e0f0ed;
      }
    `;
    const violations = findBuiltInThemeAccentContrastViolations(failingTokens);
    expect(
      violations.some(
        (v) =>
          v.message.includes('light theme "aurora"') &&
          v.message.includes("#0d9488"),
      ),
    ).toBe(true);
  });
});

describe("Rule 20: inline DDL ratchet", () => {
  function ddlCheck(
    source: string,
    file: string,
    allowlist: ReadonlySet<string> = LEGACY_INLINE_DDL_ALLOWLIST,
  ) {
    return findInlineDdlViolations(
      ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      ),
      file,
      allowlist,
    );
  }

  test("rejects synthetic CREATE/ALTER TABLE literals outside runtime-tables and allowlist", () => {
    const violations = ddlCheck(
      'await db.unsafe("CREATE TABLE IF NOT EXISTS rogue_tbl (id text)");',
      "server/src/features/new-store.ts",
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe("Rule 20 (inline-ddl-ratchet)");

    const alterViolations = ddlCheck(
      "const q = `ALTER TABLE foo ADD COLUMN bar text`;",
      "server/src/features/new-store.ts",
    );
    expect(alterViolations).toHaveLength(1);

    // Comments mentioning DDL do not trigger false positives.
    expect(
      ddlCheck(
        "// CREATE TABLE foo is handled in runtime-tables\nexport const ok = 1;",
        "server/src/features/clean-store.ts",
      ),
    ).toEqual([]);
  });

  test("permits server/src/db/runtime-tables/**, pglite-client.ts, and enforces shrinking allowlist", () => {
    expect(
      ddlCheck(
        'export const SQL = "CREATE TABLE IF NOT EXISTS ok_tbl (id text)";',
        "server/src/db/runtime-tables/custom.ts",
      ),
    ).toEqual([]);
    expect(
      ddlCheck(
        'await pg.exec("CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL)");',
        "server/src/db/pglite-client.ts",
      ),
    ).toEqual([]);

    const customAllowlist = new Set(["server/src/legacy/example.ts"]);
    expect(
      ddlCheck(
        'await sql.unsafe("CREATE TABLE IF NOT EXISTS legacy_tbl (id text)");',
        "server/src/legacy/example.ts",
        customAllowlist,
      ),
    ).toEqual([]);
    // Ratchet fails when an allowlisted file no longer contains inline DDL.
    const stale = ddlCheck(
      "export const migrated = true;",
      "server/src/legacy/example.ts",
      customAllowlist,
    );
    expect(stale).toHaveLength(1);
    expect(stale[0]?.message).toContain("remove it from LEGACY_INLINE_DDL_ALLOWLIST");

    // search-index.ts was deduplicated and must stay out of the legacy allowlist.
    expect(
      LEGACY_INLINE_DDL_ALLOWLIST.has("server/src/channels/search-index.ts"),
    ).toBe(false);
  });
});

function parseTsx(source: string, file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

describe("Rule 21: JSX Chinese copy forbids isolated single English em-dash", () => {
  const sampleFile = "app/src/routes/_authed/settings/example.tsx";

  test("flags isolated single em-dash mixed with Chinese in JsxText, props, and JSX expressions", () => {
    expect(
      findJsxCjkSingleEmDashViolations(
        parseTsx(
          "export const View = () => <p>读取失败 — 请重试</p>;",
          sampleFile,
        ),
        sampleFile,
      ),
    ).toMatchObject([
      {
        rule: "Rule 21 (jsx-cjk-no-single-em-dash)",
        file: sampleFile,
        line: 1,
      },
    ]);

    expect(
      findJsxCjkSingleEmDashViolations(
        parseTsx(
          'export const View = () => <PageShell description="尚未发布 — 机器人不可见" />;',
          sampleFile,
        ),
        sampleFile,
      ),
    ).toHaveLength(1);

    expect(
      findJsxCjkSingleEmDashViolations(
        parseTsx(
          `export const View = ({ code }: { code: number }) => <span>{\`状态 \${code} — 请检查配置\`}</span>;`,
          sampleFile,
        ),
        sampleFile,
      ),
    ).toHaveLength(1);

    // Still catches an isolated single em-dash even when the same text also contains a valid double em-dash.
    expect(
      findJsxCjkSingleEmDashViolations(
        parseTsx(
          "export const View = () => <p>前置说明——补充内容 — 孤立破折号</p>;",
          sampleFile,
        ),
        sampleFile,
      ),
    ).toHaveLength(1);

    // Nested JSX inside a non-rendered prop like `render={...}` is still checked.
    expect(
      findJsxCjkSingleEmDashViolations(
        parseTsx(
          'export const View = () => <Item render={<Button title="保存失败 — 重试" />} />;',
          sampleFile,
        ),
        sampleFile,
      ),
    ).toHaveLength(1);
  });

  test("allows standard Chinese double em-dash (——), comments, standalone fallback placeholders, and non-rendered props", () => {
    expect(
      findJsxCjkSingleEmDashViolations(
        parseTsx(
          [
            "// 注释里的单破折号 — 不应报错",
            "export function View({ tokens, hint }: { tokens?: number; hint: string }) {",
            "  return (",
            "    <div",
            '      className="card"',
            '      data-debug="调试 — 内部属性"',
            '      id="section—中文"',
            '      href="/docs#章节—1"',
            "    >",
            "      {/* JSX 注释里的单破折号 — 不应报错 */}",
            "      <p>已过期——这个问题不再接受回答。</p>",
            `      <PageShell description={\`机器人建好了——\${hint}\`} />`,
            `      <span>{\`输入 \${tokens ?? "—"} / 输出 \${tokens ?? "—"}\`}</span>`,
            '      <svg viewBox="0 0 16 16"><path d="M0 0 L16 16" /></svg>',
            "    </div>",
            "  );",
            "}",
          ].join("\n"),
          sampleFile,
        ),
        sampleFile,
      ),
    ).toEqual([]);
  });
});

describe('Rule 22: disallow raw .matches(":focus-visible") outside focus/lazy-trigger primitives', () => {
  test("flags direct and indirect .matches(':focus-visible') in business components and routes", () => {
    const routeFile = "app/src/routes/_authed/settings/custom.tsx";
    expect(
      findRawFocusVisibleMatchesViolations(
        parseTsx(
          'export const check = (el: Element) => el.matches(":focus-visible");',
          routeFile,
        ),
        routeFile,
      ),
    ).toMatchObject([
      {
        rule: "Rule 22 (ui-no-raw-focus-visible-matches)",
        file: routeFile,
        line: 1,
      },
    ]);

    const bizComp = "app/src/components/settings/custom-row.tsx";
    expect(
      findRawFocusVisibleMatchesViolations(
        parseTsx(
          'const SEL = ":focus-visible";\nexport const check = (el?: Element) => el?.matches(SEL);',
          bizComp,
        ),
        bizComp,
      ),
    ).toHaveLength(1);
  });

  test("permits allowlisted focus/lazy-trigger primitives and unrelated .matches() selectors", () => {
    for (const allowedFile of FOCUS_VISIBLE_MATCHES_ALLOWLIST) {
      expect(
        findRawFocusVisibleMatchesViolations(
          parseTsx(
            'export const isKeyboardFocused = (el: Element) => el.matches(":focus-visible");',
            allowedFile,
          ),
          allowedFile,
        ),
      ).toEqual([]);
    }

    const otherFile = "app/src/lib/sidebar-search-nav.ts";
    expect(
      findRawFocusVisibleMatchesViolations(
        parseTsx(
          '// el.matches(":focus-visible") in comment is ignored\nexport const isAnchor = (el: Element) => el.matches("a[href]");',
          otherFile,
        ),
        otherFile,
      ),
    ).toEqual([]);
  });
});

describe("Rule 23: forbid raw floating fixed role='alert' banners in route files", () => {
  const routeFile = "app/src/routes/_authed/settings/connection.tsx";

  test("flags raw intrinsic elements combining role='alert' with fixed positioning in routes", () => {
    expect(
      findFloatingRawAlertBannerViolations(
        parseTsx(
          'export const Banner = () => <div role="alert" className="fixed right-4 bottom-4 rounded-lg bg-destructive p-3">连接已断开</div>;',
          routeFile,
        ),
        routeFile,
      ),
    ).toMatchObject([
      {
        rule: "Rule 23 (ui-no-floating-raw-alert-banner)",
        file: routeFile,
        line: 1,
      },
    ]);

    expect(
      findFloatingRawAlertBannerViolations(
        parseTsx(
          'export const Banner = ({ open }: { open: boolean }) => <div role="alert" className={cn("sm:fixed inset-x-4 top-4", open && "flex")}>更新提示</div>;',
          routeFile,
        ),
        routeFile,
      ),
    ).toHaveLength(1);

    expect(
      findFloatingRawAlertBannerViolations(
        parseTsx(
          'export const Banner = ({ err }: { err: boolean }) => <aside role={err ? "alert" : "status"} style={{ position: "fixed", bottom: 16 }}>异常</aside>;',
          routeFile,
        ),
        routeFile,
      ),
    ).toHaveLength(1);
  });

  test("allows inline route validation alerts, table-fixed utility, canonical ErrorCard, and UI primitive files", () => {
    expect(
      findFloatingRawAlertBannerViolations(
        parseTsx(
          [
            "export function FormSection({ err }: { err?: string }) {",
            "  return (",
            "    <div>",
            '      {err ? <p role="alert" className="mt-1 text-xs text-destructive">{err}</p> : null}',
            '      <div role="alert" className="rounded-md border p-3 table-fixed">行内错误摘要</div>',
            '      <ErrorCard title="加载失败" description="请检查网络后重试。" />',
            "    </div>",
            "  );",
            "}",
          ].join("\n"),
          routeFile,
        ),
        routeFile,
      ),
    ).toEqual([]);

    const uiToastFile = "app/src/components/ui/toast.tsx";
    expect(
      findFloatingRawAlertBannerViolations(
        parseTsx(
          'export const ToastViewport = () => <div role="alert" className="fixed right-4 bottom-4">Toast</div>;',
          uiToastFile,
        ),
        uiToastFile,
      ),
    ).toEqual([]);
  });
});

describe("Rule 24: project-wide prohibition on focus borders, outlines, and rings", () => {
  function tsxFocusCheck(source: string, file = "app/src/components/sample.tsx") {
    return findTsxNoFocusBorderViolations(
      ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      ),
      file,
    );
  }

  test("CSS: rejects outlines, outline sub-properties, box-shadow rings, and border highlights on :focus, :focus-visible, :focus-within, and :has(:focus*)", () => {
    const bad = findCssNoFocusBorderViolations(
      `
        .btn:focus-visible {
          outline: 2px solid var(--focus-line);
          outline-offset: 2px;
        }
        .field input:focus {
          border-color: var(--accent);
          box-shadow: 0 0 0 3px var(--focus);
        }
        .card:focus-within {
          border: 1px solid #2563eb;
          box-shadow: var(--glass-shadow-sm), 0 0 0 2px var(--focus);
        }
        .search-wrap:has(:focus-visible) {
          outline-style: solid;
          outline-width: 2px;
          outline-color: Highlight;
        }
        .row:hover,
        .row:focus-visible {
          border-bottom-color: var(--focus-line);
        }
        @media (forced-colors: active) {
          html:not(#chisabot-no-blur) :focus-visible {
            outline: 2px solid Highlight;
          }
        }
      `,
      "app/src/styles.css",
    );
    expect(bad).toHaveLength(11);
    expect(bad.every((v) => v.rule === "Rule 24 (no-focus-border)")).toBe(true);
    expect(bad.some((v) => v.message.includes("outline: 2px solid"))).toBe(true);
    expect(bad.some((v) => v.message.includes("outline-offset: 2px"))).toBe(true);
    expect(bad.some((v) => v.message.includes("border-color: var(--accent)"))).toBe(true);
    expect(bad.some((v) => v.message.includes("box-shadow: 0 0 0 3px"))).toBe(true);
    expect(bad.some((v) => v.message.includes("border-bottom-color"))).toBe(true);
    expect(bad.some((v) => v.message.includes("Highlight"))).toBe(true);
  });

  test("CSS: allows outline/shadow/border suppression, non-focus resting/hover borders, :not(:focus*), and non-border focus styles", () => {
    const good = findCssNoFocusBorderViolations(
      `
        input, textarea, select, button {
          border: 1px solid var(--input);
        }
        input:hover {
          border-color: var(--line-strong);
          box-shadow: 0 2px 6px rgba(0, 0, 0, 0.08);
        }
        input:focus,
        input:focus-visible,
        .wrap:focus-within {
          outline: none;
          outline-style: none;
          outline-width: 0;
          outline-color: transparent;
          outline-offset: 0;
          box-shadow: none;
          border-color: transparent;
          border-radius: 8px;
          background: var(--glass-3);
        }
        .alt-reset:focus {
          outline: 0;
          box-shadow: 0 0 #0000;
          border: none;
        }
        .grid-cell:not(:focus-visible) {
          border-color: var(--line);
          outline: 1px solid var(--a11y-edge);
        }
        .selected[aria-selected="true"] {
          border-color: var(--accent);
        }
      `,
      "pc/src/ui/ui.css",
    );
    expect(good).toEqual([]);
  });

  test("CSS: glass-composer focus elevation shadow exemption is narrow and verifiable", () => {
    // (a) .glass-composer 的上浮投影（非零 Y 偏移 drop shadow）放行
    const composerElevation = findCssNoFocusBorderViolations(
      `
        html .a-monolith .glass-composer:focus-within:not([data-drag-over="true"]) {
          background: var(--surface-solid-elevated);
          box-shadow: var(--shadow-2);
        }
        .glass-composer:focus-within {
          box-shadow: 0 18px 44px -8px rgba(15, 23, 42, 0.18), 0 4px 12px rgba(15, 23, 42, 0.07);
        }
      `,
      "app/src/styles/composer-rail-v93.css",
    );
    expect(composerElevation).toEqual([]);

    const blocked = findCssNoFocusBorderViolations(
      `
        /* (b) 其他选择器的 focus 阴影仍被拦（即便同样是上浮投影形态） */
        .other-input:focus-within {
          box-shadow: 0 18px 44px -8px rgba(15, 23, 42, 0.18);
        }
        /* (c) composer 上的光晕 ring 模式仍被拦 */
        .glass-composer:focus-within {
          box-shadow: 0 0 0 3px var(--focus);
        }
        .glass-composer:focus-visible {
          box-shadow: 0 0 0 2px var(--accent), 0 8px 20px rgba(0, 0, 0, 0.1);
        }
        /* (d) composer 上的 focus border-color 仍被拦 */
        .glass-composer:focus-within {
          border-color: var(--accent);
        }
      `,
      "app/src/styles/composer-rail-v93.css",
    );
    expect(blocked).toHaveLength(4);
    expect(blocked.every((v) => v.rule === "Rule 24 (no-focus-border)")).toBe(true);
    expect(blocked.filter((v) => v.message.includes("box-shadow"))).toHaveLength(3);
    expect(blocked.some((v) => v.message.includes("border-color: var(--accent)"))).toBe(true);
  });

  test("CSS: handles nested focus rules", () => {
    const nested = findCssNoFocusBorderViolations(
      `
        .composer:focus-within {
          .inner {
            outline: 2px solid var(--focus-line);
          }
        }
        .card {
          &:focus-visible {
            box-shadow: 0 0 0 2px var(--focus);
          }
        }
      `,
      "deploy/public/auth-web/login.css",
    );
    expect(nested).toHaveLength(2);
    expect(nested.every((v) => v.rule === "Rule 24 (no-focus-border)")).toBe(true);
  });

  test("TSX: rejects Tailwind focus/focus-visible/focus-within/has-[:focus*] outline, ring, and border utilities", () => {
    const bad = tsxFocusCheck(`
      const variants = cva("outline-none focus-visible:outline-2 focus-visible:outline-[var(--focus-line)] focus-visible:outline-offset-2");
      export function Sample() {
        return (
          <div className="focus-within:border-ring has-[[data-slot=input-group-control]:focus-visible]:ring-2 peer-focus-visible:ring-ring">
            <input className="focus:border-primary focus:ring-2 focus:ring-primary/20 focus-visible:shadow-[0_0_0_2px_var(--focus)]" />
          </div>
        );
      }
    `);
    expect(bad).toHaveLength(10);
    expect(bad.every((v) => v.rule === "Rule 24 (no-focus-border)")).toBe(true);
    expect(bad.some((v) => v.message.includes("focus-visible:outline-2"))).toBe(true);
    expect(bad.some((v) => v.message.includes("focus-within:border-ring"))).toBe(true);
    expect(bad.some((v) => v.message.includes("has-[[data-slot=input-group-control]:focus-visible]:ring-2"))).toBe(true);
    expect(bad.some((v) => v.message.includes("focus:border-primary"))).toBe(true);
    expect(bad.some((v) => v.message.includes("focus-visible:shadow-[0_0_0_2px_var(--focus)]"))).toBe(true);
  });

  test("TSX: allows focus suppression utilities, non-border focus styles, and non-focus borders", () => {
    const good = tsxFocusCheck(`
      export function Clean() {
        return (
          <div className="border border-input hover:border-ring focus-within:ring-0 focus:outline-none focus-visible:outline-0 focus-visible:border-transparent focus-visible:bg-muted focus:shadow-md aria-invalid:border-destructive aria-invalid:ring-3">
            <input className="outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 focus-visible:border-none" />
          </div>
        );
      }
    `);
    expect(good).toEqual([]);
  });
});

function sourceFile(source: string, file: string) {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function matrixTokens(overrides: Record<string, string> = {}): string {
  const base: Record<string, string> = {
    "--ink-1": "#0b1220",
    "--ink-2": "#172234",
    "--ink-3": "#253348",
    "--ink-4": "#3a4a62",
    "--stage-bg": "#ffffff",
    "--chrome-bg": "#f2f2f2",
    "--card-bg": "#f7f7f7",
    "--card-bg-elevated": "#efefef",
    "--inset": "#e0e0e0",
    "--control-bg": "#d8d8d8",
    "--surface-solid-panel": "#f0f0f0",
    "--surface-solid-elevated": "#fafafa",
    "--surface-solid-bubble": "#f4f4f4",
    "--surface-solid-inset": "#e4e4e4",
    "--surface-solid-control": "#ececec",
    "--sem-success": "#116631",
    "--sem-warn": "#8a3c00",
    "--sem-danger": "#a81c20",
    "--accent": "#000000",
    "--accent-ink": "#000000",
    "--accent-ring": "#000000",
    "--focus": "var(--accent-ring)",
    ...overrides,
  };
  return `:root { ${Object.entries(base)
    .map(([key, value]) => `${key}: ${value};`)
    .join(" ")} }`;
}

describe("Rule 25: full-matrix skin contrast", () => {
  test("accepts a complete passing matrix and rejects low ink contrast", () => {
    expect(findFullMatrixContrastViolations(matrixTokens())).toEqual([]);
    const failing = findFullMatrixContrastViolations(
      matrixTokens({ "--ink-3": "#cccccc" }),
    );
    expect(failing.length).toBeGreaterThan(0);
    expect(
      failing.every((v) => v.rule === "Rule 25 (css-full-matrix-contrast)"),
    ).toBe(true);
  });

  test("checks phone overrides and focus token parity", () => {
    const phone = `${matrixTokens()}\n@media (max-width: 767.98px) { html[data-theme="sky"] { --ink-1: #cccccc; } }`;
    const phoneViolations = findFullMatrixContrastViolations(phone);
    expect(
      phoneViolations.some((v) => v.message.includes("(phone)")),
    ).toBe(true);
    const focus = findFullMatrixContrastViolations(
      matrixTokens({ "--focus": "#ff0000" }),
    );
    expect(
      focus.some((v) => v.message.includes("--focus must resolve to --accent-ring")),
    ).toBe(true);
  });

  test("discovers new themes dynamically and ignores non-phone media blocks", () => {
    const newTheme = `${matrixTokens()}\nhtml[data-theme="newtheme"] { --ink-1: #cccccc; }`;
    const newThemeViolations = findFullMatrixContrastViolations(newTheme);
    expect(
      newThemeViolations.some((v) => v.message.includes("newtheme")),
    ).toBe(true);

    const nonPhone = `${matrixTokens()}\n@media (max-width: 640px) { html[data-theme="sky"] { --ink-1: #cccccc; } }`;
    expect(findFullMatrixContrastViolations(nonPhone)).toEqual([]);

    const rangePhone = `${matrixTokens()}\n@media (width <= 768px) { html[data-theme="sky"] { --ink-1: #cccccc; } }`;
    expect(
      findFullMatrixContrastViolations(rangePhone).some((v) =>
        v.message.includes("(phone)"),
      ),
    ).toBe(true);
  });

  test("ratchets surface distinguishability floors instead of hardcoding them", () => {
    const lowSurface = `${matrixTokens({ "--card-bg-elevated": "#f6f6f6" })}\nhtml.dark[data-theme="sky"] { --card-bg-elevated: #efefef; }`;
    const key = "light:sky:--card-bg/--card-bg-elevated";
    expect(
      findFullMatrixContrastViolations(lowSurface).some((v) =>
        v.message.includes("no baseline floor"),
      ),
    ).toBe(true);
    expect(
      findFullMatrixContrastViolations(lowSurface, "tokens.css", { [key]: 1.008 }),
    ).toEqual([]);
    expect(
      findFullMatrixContrastViolations(lowSurface, "tokens.css", { [key]: 1.02 }).some(
        (v) => v.message.includes("below baseline floor"),
      ),
    ).toBe(true);
    expect(
      findFullMatrixContrastViolations(lowSurface, "tokens.css", { [key]: 1.04 }).some(
        (v) => v.message.includes("above the 1.03:1 minimum"),
      ),
    ).toBe(true);
    expect(
      findFullMatrixContrastViolations(matrixTokens(), "tokens.css", { [key]: 1.02 }).some(
        (v) => v.message.includes("remove stale baseline floor"),
      ),
    ).toBe(true);
    expect(
      findFullMatrixContrastViolations(lowSurface, "tokens.css", { [key]: 1.001 }).some(
        (v) => v.message.includes("lower baseline floor"),
      ),
    ).toBe(true);
  });
});

describe("Rule 35: canonical design tokens single source", () => {
  test("flags redefinition outside tokens.css and allows tokens.css itself", () => {
    const bad = findCanonicalTokenRedefinitionViolations(
      "app/src/styles.css",
      ":root { --ease-spring: cubic-bezier(0.34, 1.4, 0.64, 1); --chat-content-w: 744px; }",
    );
    expect(bad).toHaveLength(2);
    expect(bad[0]?.rule).toBe("Rule 35 (canonical-design-tokens)");

    const good = findCanonicalTokenRedefinitionViolations(
      "app/src/styles/tokens.css",
      ":root { --ease-spring: cubic-bezier(0.32, 1.16, 0.44, 1); }",
    );
    expect(good).toEqual([]);

    const unrelated = findCanonicalTokenRedefinitionViolations(
      "app/src/styles.css",
      ":root { --glass-collapse-ms: var(--dur-collapse); }",
    );
    expect(unrelated).toEqual([]);
  });

  test("honours the scoped workbench composer gap allowlist", () => {
    const allowed = findCanonicalTokenRedefinitionViolations(
      "app/src/styles/composer-rail-v93.css",
      ".x { --chat-composer-bottom-gap: 10px; }",
    );
    expect(allowed).toEqual([]);
    const forked = findCanonicalTokenRedefinitionViolations(
      "app/src/styles/composer-rail-v93.css",
      ".x { --chat-content-w: 700px; }",
    );
    expect(forked).toHaveLength(1);
  });
});


describe("Rule 35: canonical design tokens single source", () => {
  test("flags redefinition outside tokens.css and allows tokens.css itself", () => {
    const bad = findCanonicalTokenRedefinitionViolations(
      "app/src/styles.css",
      ":root { --ease-spring: cubic-bezier(0.34, 1.4, 0.64, 1); --chat-content-w: 744px; }",
    );
    expect(bad).toHaveLength(2);
    expect(bad[0]?.rule).toBe("Rule 35 (canonical-design-tokens)");

    const good = findCanonicalTokenRedefinitionViolations(
      "app/src/styles/tokens.css",
      ":root { --ease-spring: cubic-bezier(0.32, 1.16, 0.44, 1); }",
    );
    expect(good).toEqual([]);

    const unrelated = findCanonicalTokenRedefinitionViolations(
      "app/src/styles.css",
      ":root { --glass-collapse-ms: var(--dur-collapse); }",
    );
    expect(unrelated).toEqual([]);
  });

  test("honours the scoped workbench composer gap allowlist", () => {
    const allowed = findCanonicalTokenRedefinitionViolations(
      "app/src/styles/composer-rail-v93.css",
      ".x { --chat-composer-bottom-gap: 10px; }",
    );
    expect(allowed).toEqual([]);
    const forked = findCanonicalTokenRedefinitionViolations(
      "app/src/styles/composer-rail-v93.css",
      ".x { --chat-content-w: 700px; }",
    );
    expect(forked).toHaveLength(1);
  });
});

describe("Rule 26: style-debt ratchet", () => {
  test("counts TSX arbitrary z-index, zIndex style, and !important", () => {
    const dir = mkdtempSync(join(tmpdir(), "chisabot-style-debt-"));
    try {
      writeFileSync(
        join(dir, "probe.tsx"),
        'export const X = () => <div className="z-[50] !important bg-[#fff] rounded-[7px]" style={{ zIndex: 60, color: "#abc" }} />;\n',
      );
      const counts = collectStyleDebt(dir);
      const entry = Object.entries(counts).find(([file]) =>
        file.endsWith("probe.tsx"),
      )?.[1];
      expect(entry).toMatchObject({
        colors: 2,
        radii: 1,
        importants: 1,
        layerSpecks: 2,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("passes at baseline and fails on increase or unrecorded decrease", () => {
    const baseline = {
      "app/src/a.tsx": { colors: 2, radii: 1 },
    };
    expect(findStyleDebtViolations(baseline, baseline)).toEqual([]);
    const increased = findStyleDebtViolations(
      { "app/src/a.tsx": { colors: 3, radii: 1 } },
      baseline,
    );
    expect(increased).toMatchObject([
      { rule: "Rule 26 (style-debt-ratchet)", file: "app/src/a.tsx" },
    ]);
    const decreased = findStyleDebtViolations(
      { "app/src/a.tsx": { colors: 1, radii: 1 } },
      baseline,
    );
    expect(decreased[0]?.message).toContain("--write-style-debt");
  });
});

describe("Rule 27: hover reveal touch/focus counterparts", () => {
  test("requires touch and focus variants in the same class string", () => {
    const bad = sourceFile(
      '<div className="group-hover:opacity-100" />',
      "app/src/x.tsx",
    );
    expect(findHoverRevealViolations(bad, "app/src/x.tsx")).toHaveLength(1);
    const good = sourceFile(
      '<div className="group-hover:opacity-100 touch:opacity-100 group-focus-within:opacity-100" />',
      "app/src/x.tsx",
    );
    expect(findHoverRevealViolations(good, "app/src/x.tsx")).toEqual([]);
  });

  test("merges cn() arguments and template strings, ignores non-reveal colors, and checks hover:", () => {
    const cnGood = sourceFile(
      '<div className={cn("group-hover:opacity-100", "touch:opacity-100 group-focus-within:opacity-100")} />',
      "app/src/x.tsx",
    );
    expect(findHoverRevealViolations(cnGood, "app/src/x.tsx")).toEqual([]);
    const templateGood = sourceFile(
      '<div className={`group-hover:opacity-100 $' +
        '{active ? "x" : ""} touch:opacity-100 focus-visible:opacity-100`} />',
      "app/src/x.tsx",
    );
    expect(findHoverRevealViolations(templateGood, "app/src/x.tsx")).toEqual([]);
    const colorOnly = sourceFile(
      '<div className="group-hover:text-primary" />',
      "app/src/x.tsx",
    );
    expect(findHoverRevealViolations(colorOnly, "app/src/x.tsx")).toEqual([]);
    const plainHover = sourceFile(
      '<div className="opacity-0 hover:opacity-100" />',
      "app/src/x.tsx",
    );
    expect(findHoverRevealViolations(plainHover, "app/src/x.tsx")).toHaveLength(1);
    const plainHoverFeedback = sourceFile(
      '<div className="hover:opacity-95" />',
      "app/src/x.tsx",
    );
    expect(findHoverRevealViolations(plainHoverFeedback, "app/src/x.tsx")).toEqual([]);
    const plainHoverColor = sourceFile(
      '<div className="hover:text-primary" />',
      "app/src/x.tsx",
    );
    expect(findHoverRevealViolations(plainHoverColor, "app/src/x.tsx")).toEqual([]);
  });
});

describe("Rule 28: no native select", () => {
  test("rejects native select and allows the Select primitive", () => {
    const bad = sourceFile("<select />", "app/src/x.tsx");
    expect(findNativeSelectViolations(bad, "app/src/x.tsx")).toHaveLength(1);
    const good = sourceFile("<Select />", "app/src/x.tsx");
    expect(findNativeSelectViolations(good, "app/src/x.tsx")).toEqual([]);
  });
});

describe("Rule 29: chat inputs dir=auto", () => {
  test("requires dir=auto on chat inputs and skips non-text inputs", () => {
    const file = "app/src/components/chat/x.tsx";
    expect(
      findChatDirAutoViolations(sourceFile("<input />", file), file),
    ).toHaveLength(1);
    expect(
      findChatDirAutoViolations(
        sourceFile('<input dir="auto" />', file),
        file,
      ),
    ).toEqual([]);
    expect(
      findChatDirAutoViolations(
        sourceFile('<input type="file" />', file),
        file,
      ),
    ).toEqual([]);
    expect(
      findChatDirAutoViolations(
        sourceFile('<div role="textbox" />', file),
        file,
      ),
    ).toHaveLength(1);
    expect(
      findChatDirAutoViolations(
        sourceFile('<div contentEditable={false} />', file),
        file,
      ),
    ).toEqual([]);
    expect(
      findChatDirAutoViolations(
        sourceFile('<div contentEditable />', file),
        file,
      ),
    ).toHaveLength(1);
  });
});

describe("Rule 30: clipboard helper", () => {
  test("rejects direct navigator.clipboard access outside the helper", () => {
    const source = 'navigator.clipboard.writeText("x");';
    expect(
      findClipboardBypassViolations(
        sourceFile(source, "app/src/x.ts"),
        "app/src/x.ts",
      ),
    ).toHaveLength(1);
    expect(
      findClipboardBypassViolations(
        sourceFile(source, "app/src/lib/clipboard.ts"),
        "app/src/lib/clipboard.ts",
      ),
    ).toEqual([]);
  });

  test("catches destructuring and navigator aliases", () => {
    const cases = [
      "const { clipboard } = navigator;",
      "const { clipboard: cb } = window.navigator;",
      'const nav = navigator; nav.clipboard.writeText("x");',
      'const nav = window.navigator; nav["clipboard"].readText();',
    ];
    for (const source of cases) {
      expect(
        findClipboardBypassViolations(
          sourceFile(source, "app/src/x.ts"),
          "app/src/x.ts",
        ),
      ).toHaveLength(1);
    }
  });
});

describe("Rule 31: control scale tokens", () => {
  const tokens =
    ":root { --ctl-2xs: 24px; --ctl-xs: 28px; --ctl-sm: 32px; --ctl-md: 40px; --ctl-lg: 48px; }";
  const goodButton = `const v = cva("base", { variants: { size: { default: "h-10", xs: "h-6", sm: "h-8", lg: "h-12", icon: "size-8", "icon-xs": "size-6", "icon-sm": "size-7", "icon-lg": "size-10" } } });`;

  test("accepts the canonical control scale and rejects drift", () => {
    expect(findControlScaleViolations(goodButton, tokens)).toEqual([]);
    const bad = goodButton.replace('sm: "h-8"', 'sm: "h-9"');
    expect(findControlScaleViolations(bad, tokens)).toMatchObject([
      { rule: "Rule 31 (ui-control-scale-tokens)" },
    ]);
    const badTokens = tokens.replace("--ctl-sm: 32px", "--ctl-sm: 30px");
    expect(findControlScaleViolations(goodButton, badTokens)).toMatchObject([
      { rule: "Rule 31 (ui-control-scale-tokens)" },
    ]);
    const swapped = tokens.replace("--ctl-2xs: 24px", "--ctl-2xs: 28px");
    expect(findControlScaleViolations(goodButton, swapped)).toMatchObject([
      { rule: "Rule 31 (ui-control-scale-tokens)" },
    ]);
  });

  test("scans other control primitives for raw hex and requires --ctl-2xs consumption", () => {
    const extra = [
      {
        rel: "app/src/components/ui/input.tsx",
        source: 'export const X = () => <input className="bg-[#fff]" />;',
      },
    ];
    expect(
      findControlScaleViolations(goodButton, tokens, undefined, undefined, extra),
    ).toMatchObject([
      { rule: "Rule 31 (ui-control-scale-tokens)", file: "app/src/components/ui/input.tsx" },
    ]);
    expect(
      findControlScaleViolations(goodButton, tokens, undefined, undefined, [], "button { min-height: 24px; }"),
    ).toMatchObject([
      { rule: "Rule 31 (ui-control-scale-tokens)", file: "app/src/styles.css" },
    ]);
    expect(
      findControlScaleViolations(goodButton, tokens, undefined, undefined, [], "button { min-height: var(--ctl-2xs); }"),
    ).toEqual([]);
  });
});

describe("Rule 32: composer-above closed allowlist", () => {
  const file = "app/src/components/channels/conversation-view.tsx";
  const slotKey = `${file}#ComposerDock`;

  test("accepts exact allowlist counts and rejects new or stale slots", () => {
    const sf = sourceFile(
      "<ComposerDock><Composer /><div /></ComposerDock>",
      file,
    );
    const allowlist = {
      [slotKey]: { "component:Composer": 1, "tag:div": 1 },
    };
    expect(findComposerSlotViolations(sf, file, allowlist)).toEqual([]);
    const newSlot = sourceFile(
      "<ComposerDock><Composer /><div /><p /></ComposerDock>",
      file,
    );
    expect(findComposerSlotViolations(newSlot, file, allowlist)).toMatchObject([
      { rule: "Rule 32 (ui-composer-slot-allowlist)" },
    ]);
    const stale = sourceFile("<ComposerDock><Composer /></ComposerDock>", file);
    expect(findComposerSlotViolations(stale, file, allowlist)).toMatchObject([
      { rule: "Rule 32 (ui-composer-slot-allowlist)" },
    ]);
  });

  test("rejects nested children inside allowed components and expands notice identifiers", () => {
    const nested = sourceFile(
      "<ComposerDock><Composer><NewStatusBar /></Composer></ComposerDock>",
      file,
    );
    expect(
      findComposerSlotViolations(nested, file, {
        [slotKey]: { "component:Composer": 1 },
      }),
    ).toMatchObject([
      {
        rule: "Rule 32 (ui-composer-slot-allowlist)",
        message: expect.stringContaining("component:Composer>component:NewStatusBar"),
      },
    ]);
    const expanded = sourceFile(
      "const notice = <NewStatusBar />; export const X = () => <ComposerDock>{notice}</ComposerDock>;",
      file,
    );
    expect(
      findComposerSlotViolations(expanded, file, {
        [slotKey]: { "ident:notice": 1 },
      }),
    ).toMatchObject([
      {
        rule: "Rule 32 (ui-composer-slot-allowlist)",
        message: expect.stringContaining("ident:notice>component:NewStatusBar"),
      },
    ]);
  });

  test("covers notice and starters props passed to ConversationView", () => {
    const chatFile = "app/src/components/channels/channel-chat.tsx";
    const sf = sourceFile(
      "<ConversationView notice={<NewNotice />} starters={<ChatStarters />} />",
      chatFile,
    );
    const counts = collectComposerSlotCounts(sf, chatFile);
    expect(counts[`${chatFile}#notice`]).toEqual({ "component:NewNotice": 1 });
    expect(counts[`${chatFile}#starters`]).toEqual({ "component:ChatStarters": 1 });
  });
});


describe("Rule 1: import cycles across app, server and shared", () => {
  test("detects static and dynamic cycles and ignores type-only edges", () => {
    const ref = (specifier: string, resolved: string, extra = {}) => ({
      specifier,
      resolved,
      line: 1,
      isTypeOnly: false,
      dynamic: false,
      ...extra,
    });
    const appEntries = [
      {
        rel: "app/src/a.ts",
        refs: [ref("./b", "app/src/b.ts", { dynamic: true })],
      },
      {
        rel: "app/src/b.ts",
        refs: [ref("./a", "app/src/a.ts")],
      },
    ];
    expect(findImportCycleViolations("app/src", appEntries)).toMatchObject([
      {
        rule: "Rule 1 (import-cycle)",
        file: "app/src/a.ts",
        message: "app/src/a.ts → app/src/b.ts → app/src/a.ts",
      },
    ]);

    const typeOnly = [
      {
        rel: "app/src/a.ts",
        refs: [ref("./b", "app/src/b.ts", { isTypeOnly: true })],
      },
      {
        rel: "app/src/b.ts",
        refs: [ref("./a", "app/src/a.ts")],
      },
    ];
    expect(findImportCycleViolations("app/src", typeOnly)).toEqual([]);
  });

  test("detects server cycles and resolves index files", () => {
    const entries = [
      {
        rel: "server/src/service.ts",
        refs: [
          {
            specifier: "./routes",
            resolved: "server/src/routes",
            line: 2,
            isTypeOnly: false,
            dynamic: false,
          },
        ],
      },
      {
        rel: "server/src/routes/index.ts",
        refs: [
          {
            specifier: "../service",
            resolved: "server/src/service.ts",
            line: 3,
            isTypeOnly: false,
            dynamic: false,
          },
        ],
      },
    ];
    expect(findImportCycleViolations("server/src", entries)).toMatchObject([
      {
        rule: "Rule 1 (import-cycle)",
        file: "server/src/service.ts",
        message:
          "server/src/service.ts → server/src/routes/index.ts → server/src/service.ts",
      },
    ]);
  });
});

describe("Rule 3: no source-scanning patch guard tests", () => {
  test("flags readFileSync over src/css paths and allows data fixtures", () => {
    expect(
      findSourceScanningTestViolations(
        "app/tests/guard.test.ts",
        `import { readFileSync } from "node:fs";
const p = "src/app.tsx";
readFileSync(p, "utf8");`,
      ),
    ).toMatchObject([
      { rule: "Rule 3 (no-patch-guard-tests)", file: "app/tests/guard.test.ts" },
    ]);
    expect(
      findSourceScanningTestViolations(
        "app/tests/guard.test.ts",
        'readFileSync("fixtures/data.json", "utf8");',
      ),
    ).toEqual([]);
  });
});

describe("Rule 4: markdown link extraction", () => {
  test("extracts inline links while skipping code fences and inline code", () => {
    const links = extractMarkdownLinks(
      [
        "[ok](docs/guide.md#section)",
        "`[ignored](docs/nope.md)`",
        "```",
        "[fenced](docs/fenced.md)",
        "```",
        "[external](https://example.com)",
      ].join("\n"),
    );
    expect(links.map((link) => link.target)).toEqual([
      "docs/guide.md#section",
      "https://example.com",
    ]);
  });
});

describe("Rule 5: runtime capability duck typing", () => {
  test("flags banned capability probes and allows ordinary property checks", () => {
    expect(
      findRuntimeCapabilityDuckTypingViolations(
        "server/src/x.ts",
        'if ("executionSettled" in runtime) {}',
      ),
    ).toMatchObject([
      { rule: "Rule 5 (no-runtime-capability-duck-typing)" },
    ]);
    expect(
      findRuntimeCapabilityDuckTypingViolations(
        "server/src/x.ts",
        'if ("somethingElse" in runtime) {}',
      ),
    ).toEqual([]);
  });
});

describe("Rule 6: pure kernel zero IO", () => {
  test("flags ambient globals and IO imports, allows shadowing and shared leaves", () => {
    expect(
      findPureKernelZeroIoViolations(
        "server/src/foo-kernel.ts",
        "export const x = process.env.HOME;",
      ),
    ).toMatchObject([{ rule: "Rule 6 (pure-kernel-zero-io)" }]);
    expect(
      findPureKernelZeroIoViolations(
        "server/src/foo-kernel.ts",
        `import { readFileSync } from "node:fs";
export const x = readFileSync;`,
      ),
    ).toMatchObject([{ rule: "Rule 6 (pure-kernel-zero-io)" }]);
    expect(
      findPureKernelZeroIoViolations(
        "server/src/foo-kernel.ts",
        `import { isPlainRecord } from "../../shared/record-guards";
export function f(process: { x: number }) { return process.x + Number(isPlainRecord({})); }`,
      ),
    ).toEqual([]);
  });
});

describe("Rule 7: route code splitting", () => {
  test("flags runtime imports from route modules and allows type-only imports", () => {
    const routes = new Set(["app/src/routes/settings"]);
    const nonRoutes = new Set<string>();
    expect(
      findRouteModuleImportViolations(
        "app/src/components/x.ts",
        'import { Route } from "@/routes/settings";',
        routes,
        nonRoutes,
      ),
    ).toMatchObject([{ rule: "Rule 7 (route-code-splitting)" }]);
    expect(
      findRouteModuleImportViolations(
        "app/src/components/x.ts",
        'import type { Route } from "@/routes/settings";',
        routes,
        nonRoutes,
      ),
    ).toEqual([]);
  });
});

describe("Rule 8: canonical z-index tokens", () => {
  test("flags raw global z-index values in CSS and TSX, allows tokens and local bounds", () => {
    expect(
      findCssZIndexViolations("app/src/x.css", ".a { z-index: 9999; }"),
    ).toMatchObject([{ rule: "Rule 8 (canonical-z-index-tokens)" }]);
    expect(
      findCssZIndexViolations("app/src/x.css", ".a { z-index: var(--z-modal); }"),
    ).toEqual([]);
    expect(
      findZIndexTokenViolations(
        "app/src/x.tsx",
        'export const x = <div className="z-[9999]" />;',
      ),
    ).toMatchObject([{ rule: "Rule 8 (canonical-z-index-tokens)" }]);
    expect(
      findZIndexTokenViolations(
        "app/src/x.tsx",
        'export const x = <div className="z-modal" style={{ zIndex: 5 }} />;',
      ),
    ).toEqual([]);
  });

  test("flags z-index ladder tokens that are not strictly increasing", () => {
    expect(
      findZIndexLadderViolations(
        "app/src/styles/tokens.css",
        ":root { --z-sheet: 60; --z-desk-strip: 65; --z-modal: 70; }",
      ),
    ).toEqual([]);
    expect(
      findZIndexLadderViolations(
        "app/src/styles/tokens.css",
        ":root { --z-sheet: 60; --z-desk-strip: 35; --z-modal: 70; }",
      ),
    ).toMatchObject([
      {
        rule: "Rule 8 (canonical-z-index-tokens)",
        file: "app/src/styles/tokens.css",
      },
    ]);
  });
});

describe("Rule 33: no silent empty catch blocks", () => {
  const parse = (source: string) =>
    ts.createSourceFile(
      "app/src/example.ts",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

  test("flags empty catches and void-only catches without an explanation", () => {
    expect(
      findSilentEmptyCatchViolations(
        parse("try { run(); } catch {}"),
        "app/src/example.ts",
      ),
    ).toMatchObject([
      {
        rule: "Rule 33 (no-silent-empty-catch)",
        file: "app/src/example.ts",
        line: 1,
      },
    ]);
    expect(
      findSilentEmptyCatchViolations(
        parse("try { run(); } catch (error) { void error; }"),
        "app/src/example.ts",
      ),
    ).toHaveLength(1);
    expect(
      findSilentEmptyCatchViolations(
        parse("try { run(); } catch (error) { /* */ }"),
        "app/src/example.ts",
      ),
    ).toHaveLength(1);
  });

  test("allows logging, control flow, and documented ignores", () => {
    expect(
      findSilentEmptyCatchViolations(
        parse("try { run(); } catch (error) { console.warn(error); }"),
        "app/src/example.ts",
      ),
    ).toEqual([]);
    expect(
      findSilentEmptyCatchViolations(
        parse("try { run(); } catch { /* ignore: best-effort cleanup */ }"),
        "app/src/example.ts",
      ),
    ).toEqual([]);
    expect(
      findSilentEmptyCatchViolations(
        parse("try { run(); } catch {\n  // ignore: malformed input\n}"),
        "app/src/example.ts",
      ),
    ).toEqual([]);
    expect(
      findSilentEmptyCatchViolations(
        parse("try { run(); } catch { return; }"),
        "app/src/example.ts",
      ),
    ).toEqual([]);
  });
});

describe("Rule 34: server logging uses the shared logger", () => {
  const parse = (source: string) =>
    ts.createSourceFile(
      "server/src/example.ts",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

  test("flags bare console calls and references in server code", () => {
    expect(
      findBareConsoleViolations(
        parse("console.warn(\"failed\", error);"),
        "server/src/example.ts",
      ),
    ).toHaveLength(1);
    expect(
      findBareConsoleViolations(
        parse("const sink = options.log ?? console;"),
        "server/src/example.ts",
      ),
    ).toHaveLength(1);
  });

  test("allows the logger module, structured logger calls, and console in strings or comments", () => {
    expect(
      findBareConsoleViolations(
        parse("console.error(line);"),
        "server/src/lib/logger.ts",
      ),
    ).toEqual([]);
    expect(
      findBareConsoleViolations(
        parse("logger.warn(\"failed\", error);"),
        "server/src/example.ts",
      ),
    ).toEqual([]);
    expect(
      findBareConsoleViolations(
        parse("const text = \"console.log(x)\"; // console.warn(y)"),
        "server/src/example.ts",
      ),
    ).toEqual([]);
  });
});
