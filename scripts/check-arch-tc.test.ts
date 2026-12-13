import { describe, expect, test } from "bun:test";
import ts from "typescript";
import {
  findBuiltInThemeAccentContrastViolations,
  findCssSingleOwnerViolations,
  findLegacyDialectViolations,
} from "./check-arch";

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
