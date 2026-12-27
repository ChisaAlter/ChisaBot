import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import {
  BlockAssembler,
  createUserMessage,
  LlmError,
} from "@deepseek-ai/dsh-llm";

const instruction = `You are now acting as a compaction engine. Summarize the conversation above so the next model can continue the unfinished work.
Preserve exact user requests, corrections, constraints, identifiers, numbers, file paths, attachment references, source references, decisions, completed effects and their receipts, unresolved errors and unknown outcomes.
Keep pending work separate from completed work. Never invent a success or repeat an already completed external action. Merge prior checkpoints with newer facts; retain their still-relevant details.
Use short sections: Request, Decisions, Files and Sources, Completed Work, Pending Work, Unknown Outcomes, Next Step. Output only the checkpoint text; do not call tools.`;

/**
 * `compaction/summary-error` waterfall 的观测监听器（导出以便行为测试直接驱动）：
 * 记录失败分类、受影响的 surface 序列范围与「下一回合会重试」的事实，
 * 然后 `return next()` 原样放行——恢复结果（truthy/falsy）完全由下游恢复器决定，
 * 观测器永不截断、永不否决。
 */
export function observeCompactionSummaryError(ctx, payload, next) {
  const failure = classifyCompactionFailure(payload?.error);
  ctx.logger.warn(
    `compaction summary failed (${failure.kind})` +
      `${failure.code ? ` code=${failure.code}` : ""}: ${failure.message}; ` +
      `shadowed seqs ${Array.isArray(payload?.sourceEventSeqs) ? `${payload.sourceEventSeqs[0]}-${payload.sourceEventSeqs.at(-1)}` : "unknown"}; ` +
      "compaction stays enabled and the next step boundary retries it",
  );
  return next();
}

/**
 * 压缩失败原因分类（借鉴 OpenBot `#41970` 的思路，只借思路不借代码）：失败必须留下
 * 为什么这次压缩不可用的结构化记录，不能只是一行拼进 warn 的消息文本。
 */
function classifyCompactionFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : null;
  if (code === "CONTEXT_WINDOW_EXCEEDED")
    return { kind: "context-window-exceeded", code, message };
  if (code) return { kind: "llm-error", code, message };
  if (/surface changed|SurfaceChanged/i.test(message))
    return { kind: "surface-changed", code, message };
  if (/no bound model/i.test(message))
    return { kind: "no-bound-model", code, message };
  if (/did not finish|non-text content|no text/i.test(message))
    return { kind: "summary-output-invalid", code, message };
  if (/not smaller than the shadowed content/i.test(message))
    return { kind: "summary-not-smaller", code, message };
  return { kind: "unknown", code, message };
}

/** Keep upstream surface selection, shrink validation and persistence; summarize on the bound model. */
export default class ChisaCompaction extends BasicCompactionEngine {
  constructor(ctx, config) {
    super(ctx, config);
    // 摘要失败的结构化观测（OpenBot #41970 同类）：上游 pre-step 钩子失败后下一步会
    // 自动重试（不永久禁用），但失败原因原本只拼进一行 warn 文本。这里在
    // `compaction/summary-error` waterfall 上挂观测监听器：记录失败分类、受影响
    // 的 surface 序列范围与「下一回合会重试」的事实，然后原样放行（不改变恢复结果——
    // 返回 next() 的值，truthy 仍是上游自己的恢复器说了算）。
    ctx.on("compaction/summary-error", (payload, next) =>
      observeCompactionSummaryError(ctx, payload, next),
    );
  }

  async summarize(input, agent, signal) {
    // The previous header may name a retired run credential/provider. A newly selected model
    // is the currently authorized route, including while DSH checks its smaller context window.
    const target = agent.model.current();
    if (!target)
      throw new Error("No bound model is available for context compaction.");
    const maxTokens = this.config.maxTokens;
    const assembler = new BlockAssembler();
    for await (const chunk of this.ctx.llm.stream({
      ...target,
      maxTokens,
      purpose: "compaction",
      signal,
      sessionId: agent.session.id,
      messages: [
        ...input.messages,
        createUserMessage({
          content: [{ type: "text", text: instruction }],
          source: { kind: "user" },
        }),
      ],
      toolHistory: agent.session.toolHistory(),
      ...(input.tools ? { tools: [...input.tools] } : {}),
    }))
      assembler.push(chunk);
    if (
      assembler.finish.kind === "error" ||
      assembler.finish.kind === "aborted"
    ) {
      const { failure } = assembler.finish;
      throw new LlmError(failure.message, failure.code, failure);
    }
    if (assembler.finish.kind !== "stop")
      throw new Error(
        "Context summary did not finish with a complete text response.",
      );
    const rawOutput = assembler.blocks();
    if (
      rawOutput.some(
        (block) => block.type !== "text" && block.type !== "reasoning",
      )
    )
      throw new Error("Context summary returned non-text content.");
    const summary = rawOutput.filter((block) => block.type === "text");
    if (!summary.some((block) => block.text.trim()))
      throw new Error("Context summary returned no text.");
    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: target.provider,
      model: target.model,
      maxTokens,
      ...(assembler.usage ? { usage: assembler.usage } : {}),
    };
  }
}
