import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { observeCompactionSummaryError } from "../src/compaction.mjs";

/**
 * R4-2.4（OpenBot #41970 同类）行为回归：
 * - 压缩摘要失败必须留下结构化的失败原因记录（不能一行 warn 拼接了事、大多不写日志）；
 * - 观测器 `return next()` 原样放行恢复链——恢复结果完全由下游恢复器决定，
 *   失败后压缩不永久禁用，pre-step 钩子下一步照常重试。
 *
 * cordis waterfall 语义：返回值是最外层 listener 的返回值；观测器返回 next()
 * 即把下游（恢复器或默认 `() => false`）的结果原样透传。
 */

function makeCtx() {
  const warnings = [];
  return {
    ctx: {
      logger: {
        warn: (msg) => warnings.push(msg),
        info: () => {},
        error: () => {},
      },
    },
    warnings,
  };
}

describe("runtime/dsh compaction failure logging (R4-2.4)", () => {
  it("records a structured failure reason and passes the default no-recovery result through", () => {
    const { ctx, warnings } = makeCtx();
    const payload = {
      session: { id: "sess-1" },
      sourceEventSeqs: [12, 13, 14, 15],
      error: new Error("upstream provider timed out"),
    };

    // inner 返回 false = 上游默认（无人恢复，错误冒出继续走 pre-step warn + 下步重试）
    const recovered = observeCompactionSummaryError(ctx, payload, () => false);

    assert.equal(recovered, false);
    assert.equal(warnings.length, 1);
    const line = warnings[0];
    assert.match(line, /compaction summary failed \(unknown\)/);
    assert.match(line, /upstream provider timed out/);
    assert.match(line, /12-15/);
    assert.match(line, /next step boundary retries/);
  });

  it("classifies known failure kinds (llm error code, surface changed, no bound model, invalid output)", () => {
    const cases = [
      {
        error: Object.assign(new Error("request too large"), {
          code: "CONTEXT_WINDOW_EXCEEDED",
        }),
        kind: "context-window-exceeded",
      },
      {
        error: Object.assign(new Error("rate limited"), { code: "RATE_LIMIT" }),
        kind: "llm-error",
      },
      {
        error: new Error(
          "compaction: session surface changed during summarization",
        ),
        kind: "surface-changed",
      },
      {
        error: new Error("No bound model is available for context compaction."),
        kind: "no-bound-model",
      },
      {
        error: new Error("Context summary returned no text."),
        kind: "summary-output-invalid",
      },
      {
        error: new Error(
          "summary is not smaller than the shadowed content (900 estimated framed tokens >= 800)",
        ),
        kind: "summary-not-smaller",
      },
    ];
    for (const { error, kind } of cases) {
      const { ctx, warnings } = makeCtx();
      observeCompactionSummaryError(
        ctx,
        { session: { id: "s" }, sourceEventSeqs: [1], error },
        () => false,
      );
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], new RegExp(`\\(${kind}\\)`), warnings[0]);
    }
  });

  it("a truthy recovery result from the downstream chain is preserved (observer never vetoes)", () => {
    const { ctx } = makeCtx();
    // 下游恢复器返回 true（dsh-compaction-image-offload 的恢复先例）：
    // 观测器 return next() 必须原样透传，不能截断成 false。
    const recovered = observeCompactionSummaryError(
      ctx,
      { session: { id: "s" }, sourceEventSeqs: [1], error: new Error("boom") },
      () => true,
    );
    assert.equal(recovered, true);
  });

  it("tolerates missing/empty payload fields without throwing (observer must never break recovery)", () => {
    const { ctx, warnings } = makeCtx();
    const recovered = observeCompactionSummaryError(
      ctx,
      { error: "string error, not an Error instance" },
      () => false,
    );
    assert.equal(recovered, false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /shadowed seqs unknown/);
  });
});
