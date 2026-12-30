/*
 * Adapted in part from DS-Bot (Apache-2.0), Copyright 2026 Fei2411 and the DS Bot contributors:
 * - app/ui/src/file-preview.js (CodeLines table + line-number column + data-wrap wordWrap toggle)
 * - app/ui/src/app.css (.dsb-pv-code-wrap / .dsb-pv-code / .dsb-pv-ln / .dsb-pv-line rules, in styles.css)
 * Source: https://github.com/Fei-Craft/DS-Bot/tree/c6720a193d72dcb337ec4756d743bedc050b4081
 * Tokenization reuses ChisaBot's existing @/lib/computers/text-highlight tokenizer (no new highlighter).
 */

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  HIGHLIGHT_MAX_CHARS,
  type HighlightKind,
  type HighlightToken,
  type HighlightTokenKind,
  tokenizePreviewText,
} from "@/lib/computers/text-highlight";
import { FILE_PREVIEW_TEXT_MAX_BYTES } from "@/lib/file-preview-store";

type CodeLineSegment = {
  kind: HighlightTokenKind;
  text: string;
  key: string;
};

type HighlightedCodeLine = {
  lineNumber: number;
  segments: CodeLineSegment[];
};

function tokenizeUpToPreviewLimit(
  text: string,
  kind: HighlightKind,
): readonly HighlightToken[] {
  if (!text || kind === "plain") {
    return [{ kind: "plain", text, offset: 0 }];
  }
  if (text.length <= HIGHLIGHT_MAX_CHARS) {
    return tokenizePreviewText(text, kind);
  }
  if (text.length > FILE_PREVIEW_TEXT_MAX_BYTES) {
    return [{ kind: "plain", text, offset: 0 }];
  }
  const splitNewline = text.lastIndexOf("\n", HIGHLIGHT_MAX_CHARS);
  const boundary = splitNewline > 0 ? splitNewline + 1 : HIGHLIGHT_MAX_CHARS;
  const firstPart = text.slice(0, boundary);
  const secondPart = text.slice(boundary);
  const firstTokens = tokenizePreviewText(firstPart, kind);
  const secondTokens = tokenizePreviewText(secondPart, kind).map((tok) => ({
    ...tok,
    offset: tok.offset + boundary,
  }));
  return [...firstTokens, ...secondTokens];
}

export function buildHighlightedLines(
  rawText: string,
  kind: HighlightKind,
): HighlightedCodeLine[] {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  const trimmedEof =
    normalized.length > 0 && normalized.endsWith("\n")
      ? normalized.slice(0, -1)
      : normalized;

  if (trimmedEof.length === 0) {
    return [{ lineNumber: 1, segments: [] }];
  }

  const tokens = tokenizeUpToPreviewLimit(trimmedEof, kind);
  const lines: HighlightedCodeLine[] = [{ lineNumber: 1, segments: [] }];

  for (const token of tokens) {
    const parts = token.text.split("\n");
    let partOffset = token.offset;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? "";
      if (i > 0) {
        lines.push({ lineNumber: lines.length + 1, segments: [] });
      }
      const currentLine = lines[lines.length - 1];
      if (currentLine && part.length > 0) {
        currentLine.segments.push({
          kind: token.kind,
          text: part,
          key: `${partOffset}:${token.kind}`,
        });
      }
      partOffset += part.length + 1;
    }
  }

  return lines;
}

export function CodePreviewBody({
  code,
  highlightKind,
}: {
  code: string;
  highlightKind: HighlightKind;
}) {
  const [wordWrap, setWordWrap] = useState(false);
  const lines = useMemo(
    () => buildHighlightedLines(code, highlightKind),
    [code, highlightKind],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
        <span className="tabular-nums">{`${lines.length} 行`}</span>
        <Button
          aria-pressed={wordWrap}
          data-testid="code-wrap-toggle"
          onClick={() => setWordWrap((prev) => !prev)}
          size="xs"
          type="button"
          variant="ghost"
        >
          {"自动换行"}
        </Button>
      </div>
      <div
        className="text-reader-code-wrap"
        data-highlight-kind={highlightKind}
        data-testid="file-preview-code-view"
        data-wrap={wordWrap ? "" : undefined}
      >
        <table className="text-reader-code">
          <tbody>
            {lines.map((line) => (
              <tr key={line.lineNumber}>
                <td
                  aria-hidden="true"
                  className="text-reader-ln"
                  data-line-number={line.lineNumber}
                >
                  {line.lineNumber}
                </td>
                <td className="text-reader-line">
                  {line.segments.length > 0 ? (
                    line.segments.map((seg) =>
                      seg.kind === "plain" ? (
                        seg.text
                      ) : (
                        <span
                          className={`cf-tok cf-tok-${seg.kind}`}
                          key={seg.key}
                        >
                          {seg.text}
                        </span>
                      ),
                    )
                  ) : (
                    "\u00a0"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
