import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createElement } from "react";
import type * as TsNamespace from "typescript";
import { stripCommentsAndStrings } from "../../shared/guard-lexer";
import { Item } from "../src/components/ui/item";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof TsNamespace;

const APP_SRC = path.resolve(import.meta.dir, "../src");

function walkFiles(dir: string, pattern: RegExp): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full, pattern));
    else if (pattern.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function getJsxAttrText(
  sf: TsNamespace.SourceFile,
  attrs: TsNamespace.JsxAttributes,
  attrName: string,
): string {
  for (const prop of attrs.properties) {
    if (
      ts.isJsxAttribute(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === attrName &&
      prop.initializer
    ) {
      if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text;
      if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
        return prop.initializer.expression.getText(sf);
      }
    }
  }
  return "";
}

function hasDescendantTag(
  sf: TsNamespace.SourceFile,
  root: TsNamespace.Node,
  tagName: string,
): boolean {
  let found = false;
  const walk = (node: TsNamespace.Node): void => {
    if (found) return;
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText(sf) === tagName
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(root, walk);
  return found;
}

export function scanScreenLayoutAst(
  source: string,
  fileName = "sample.tsx",
): {
  itemRenderWithChildren: number[];
  mixedItemVariants: boolean;
  dialogBareBgCard: number[];
  dialogFormMissingMinH0: number[];
} {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const itemRenderWithChildren: number[] = [];
  const dialogBareBgCard: number[] = [];
  const dialogFormMissingMinH0: number[] = [];
  let hasOutlineItem = false;
  let hasMutedItem = false;

  const lineOf = (node: TsNamespace.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const checkItemAttrs = (
    attrs: TsNamespace.JsxAttributes,
    node: TsNamespace.Node,
  ): void => {
    for (const prop of attrs.properties) {
      if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;
      if (prop.name.text === "variant" && prop.initializer) {
        const val = ts.isStringLiteral(prop.initializer)
          ? prop.initializer.text
          : "";
        if (val === "outline") hasOutlineItem = true;
        if (val === "muted") hasMutedItem = true;
      }
      if (
        prop.name.text === "render" &&
        prop.initializer &&
        ts.isJsxExpression(prop.initializer) &&
        prop.initializer.expression
      ) {
        const expr = prop.initializer.expression;
        if (
          ts.isJsxElement(expr) &&
          expr.children.some(
            (ch) => !(ts.isJsxText(ch) && ch.getText(sf).trim() === ""),
          )
        ) {
          itemRenderWithChildren.push(lineOf(node));
        }
      }
    }
  };

  const hasBareBgCard = (cls: string): boolean =>
    /(?:^|[\s"'`])bg-card(?=[\s"'`]|$)/.test(cls);

  const visit = (node: TsNamespace.Node, inDialogContent: boolean): void => {
    let nextInDialog = inDialogContent;
    if (ts.isJsxElement(node)) {
      const tag = node.openingElement.tagName.getText(sf);
      if (tag === "DialogContent") nextInDialog = true;
      if (tag === "Item") checkItemAttrs(node.openingElement.attributes, node);
      if (tag === "form" && hasDescendantTag(sf, node, "DialogBody")) {
        const cls = getJsxAttrText(sf, node.openingElement.attributes, "className");
        if (!cls.includes("min-h-0")) {
          dialogFormMissingMinH0.push(lineOf(node));
        }
      }
      if (inDialogContent) {
        const cls = getJsxAttrText(sf, node.openingElement.attributes, "className");
        if (hasBareBgCard(cls)) {
          dialogBareBgCard.push(lineOf(node));
        }
      }
    } else if (ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      if (tag === "Item") checkItemAttrs(node.attributes, node);
      if (inDialogContent) {
        const cls = getJsxAttrText(sf, node.attributes, "className");
        if (hasBareBgCard(cls)) {
          dialogBareBgCard.push(lineOf(node));
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextInDialog));
  };

  visit(sf, false);

  return {
    itemRenderWithChildren,
    mixedItemVariants: hasOutlineItem && hasMutedItem,
    dialogBareBgCard,
    dialogFormMissingMinH0,
  };
}

export function findFlushSyncCalls(source: string): string[] {
  return [...stripCommentsAndStrings(source).matchAll(/\bflushSync\s*\(/g)].map(
    (m) => m[0],
  );
}

describe("frontend screen-layout and interaction mechanical guards", () => {
  const tsxFiles = walkFiles(APP_SRC, /\.tsx$/).map((full) => ({
    rel: path.relative(APP_SRC, full).replaceAll("\\", "/"),
    source: readFileSync(full, "utf8"),
  }));

  const allTsFiles = walkFiles(APP_SRC, /\.tsx?$/).map((full) => ({
    rel: path.relative(APP_SRC, full).replaceAll("\\", "/"),
    source: readFileSync(full, "utf8"),
  }));

  test("Item runtime guard rejects render elements that carry children", () => {
    expect(() =>
      Item({
        render: createElement("button", { type: "button" }, "Leaked child"),
        children: "Row body",
      }),
    ).toThrow(/must not have children/);
  });

  test("no <Item render={<tag>children</tag>}> in app/src", () => {
    const offenders = tsxFiles
      .filter(({ source }) => source.includes("<Item"))
      .flatMap(({ rel, source }) =>
        scanScreenLayoutAst(source, rel).itemRenderWithChildren.map(
          (line) => `${rel}:${line}`,
        ),
      );
    expect(offenders).toEqual([]);
  });

  test("no single screen mixes Item variant='outline' and variant='muted'", () => {
    const offenders = tsxFiles
      .filter(
        ({ rel, source }) =>
          (rel.startsWith("routes/") || rel.startsWith("components/")) &&
          source.includes("<Item") &&
          scanScreenLayoutAst(source, rel).mixedItemVariants,
      )
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  test("no bare bg-card inside DialogContent (invisible against --popover)", () => {
    const offenders = tsxFiles
      .filter(({ source }) => source.includes("DialogContent"))
      .flatMap(({ rel, source }) =>
        scanScreenLayoutAst(source, rel).dialogBareBgCard.map(
          (line) => `${rel}:${line}`,
        ),
      );
    expect(offenders).toEqual([]);
  });

  test("every <form> wrapping <DialogBody> carries min-h-0 so footer cannot overflow", () => {
    const offenders = tsxFiles
      .filter(({ source }) => source.includes("DialogBody"))
      .flatMap(({ rel, source }) =>
        scanScreenLayoutAst(source, rel).dialogFormMissingMinH0.map(
          (line) => `${rel}:${line}`,
        ),
      );
    expect(offenders).toEqual([]);
  });

  test("zero flushSync() calls in app/src (keeps hover/focus/keydown hot paths non-blocking)", () => {
    const offenders = allTsFiles
      .filter(({ source }) => findFlushSyncCalls(source).length > 0)
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  test("negative calibration: AST and regex guards catch every layout anti-pattern", () => {
    const bad = scanScreenLayoutAst(
      `
      export function Bad() {
        return (
          <div>
            <Item variant="outline" render={<button type="button">Oops</button>}>
              Row
            </Item>
            <Item variant="muted">Row 2</Item>
            <DialogContent>
              <form className="flex flex-1 flex-col">
                <DialogBody>
                  <div className="rounded-lg bg-card p-3" />
                </DialogBody>
              </form>
            </DialogContent>
          </div>
        );
      }
      `,
      "bad.tsx",
    );
    expect(bad.itemRenderWithChildren).toHaveLength(1);
    expect(bad.mixedItemVariants).toBe(true);
    expect(bad.dialogBareBgCard).toHaveLength(1);
    expect(bad.dialogFormMissingMinH0).toHaveLength(1);
    expect(findFlushSyncCalls("ReactDOM.flushSync(() => setOpen(true));")).toHaveLength(1);
    expect(findFlushSyncCalls("// no flushSync() here")).toEqual([]);
  });
});
