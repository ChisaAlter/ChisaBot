import { describe, expect, test } from "bun:test";
import ts from "typescript";
import {
  findBuiltInThemeAccentContrastViolations,
  findCssNoFocusBorderViolations,
  findCssSingleOwnerViolations,
  findInlineDdlViolations,
  findLegacyDialectViolations,
  findTsxNoFocusBorderViolations,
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

describe("Rule 21: project-wide prohibition on focus borders, outlines, and rings", () => {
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
    expect(bad.every((v) => v.rule === "Rule 21 (no-focus-border)")).toBe(true);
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
    expect(nested.every((v) => v.rule === "Rule 21 (no-focus-border)")).toBe(true);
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
    expect(bad.every((v) => v.rule === "Rule 21 (no-focus-border)")).toBe(true);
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
