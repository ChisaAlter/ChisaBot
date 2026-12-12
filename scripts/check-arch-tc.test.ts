import { describe, expect, test } from "bun:test";
import ts from "typescript";
import {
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
