import { confirmDialog } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { t } from "@/lib/i18n";
import {
  applyMemoryTidy,
  previewMemoryTidy,
  undoMemoryTidy,
} from "@/lib/memory-notes";
import {
  MEMORY_LIMITS,
  type MemoryTidyPreview,
  tidyHasWork,
} from "../../../../shared/memory-notes";
import { MEMORY_UNDO_MS, memoryKindLabel } from "./memory-notes";

/**
 * 设置 → 记忆 →「更多」→「整理记忆…」（审计 12-settings 必修 1）。
 * 先拿预览、在确认弹窗里列出将合并的组（太长不合并的也列出来），确认后才整理；整理完 8 秒内可撤销，
 * 之后也能在「更多」→「撤销上次整理」放回原文（服务器留了原文，见 server/src/memory-notes/tidy.ts）。
 */

/** 弹窗里最多列几组，其余合成一行「还有 N 组」。 */
export const TIDY_ITEMS_LIMIT = 12;

/** 确认弹窗的条目：每组一行，写清种类、主题、是哪个机器人记的、几条并成一条（文案和审批卡片共用，见 shared）。 */
export function tidyConfirmItems(
  preview: MemoryTidyPreview,
  botName: (agentId: string) => string | null = () => null,
): string[] {
  const lines = preview.groups.map((group) =>
    t("memoryNotes.tidyGroupLine", {
      kind: memoryKindLabel(group.kind),
      title: group.title || t("memoryNotes.untitled"),
      who: group.agentId
        ? (botName(group.agentId) ?? t("memoryNotes.botFallback"))
        : t("memoryNotes.you"),
      context: group.context
        ? t("memoryNotes.tidyContextSuffix", { context: group.context })
        : "",
    }),
  );
  const out = lines.slice(0, TIDY_ITEMS_LIMIT);
  if (lines.length > TIDY_ITEMS_LIMIT) {
    out.push(
      t("memoryNotes.tidyMore", { count: lines.length - TIDY_ITEMS_LIMIT }),
    );
  }
  if (preview.deduplicatedCount) {
    out.push(
      t("memoryNotes.tidyDedup", { count: preview.deduplicatedCount }),
    );
  }
  return out;
}

/** 撤销一次整理，并刷新列表。 */
export async function undoTidy(
  batchId: string,
  refresh: () => Promise<unknown>,
) {
  try {
    const result = await undoMemoryTidy(batchId);
    await refresh().catch(() => undefined);
    if (!result.restored && !result.skipped)
      toast.info(t("memoryNotes.tidyUndoEmpty"));
    else
      toast.success(
        result.skipped
          ? t("memoryNotes.tidyUndoPartial", {
              restored: result.restored,
              skipped: result.skipped,
            })
          : t("memoryNotes.tidyUndoRestored", { restored: result.restored }),
      );
  } catch (error) {
    toast.error(
      error instanceof Error ? error.message : t("memoryNotes.tidyUndoFailed"),
    );
  }
}

/** 点「整理记忆…」：预览 → 确认 → 整理 → 8 秒撤销提示。返回是否真的整理了。 */
export async function runMemoryTidy(options: {
  refresh: () => Promise<unknown>;
  botName?: (agentId: string) => string | null;
}): Promise<boolean> {
  const { preview } = await previewMemoryTidy();
  const merging = preview.groups.filter((group) => !group.skipped);
  if (!tidyHasWork(preview)) {
    const skipped = preview.groups.length;
    toast.info(
      skipped
        ? t("memoryNotes.tidyNothingSkipped", {
            skipped,
            limit: MEMORY_LIMITS.content,
          })
        : t("memoryNotes.tidyNothing"),
    );
    return false;
  }
  const ok = await confirmDialog({
    title: merging.length
      ? t("memoryNotes.tidyConfirmTitle", { count: merging.length })
      : t("memoryNotes.tidyDedupTitle"),
    description: t("memoryNotes.tidyConfirmDesc"),
    items: tidyConfirmItems(preview, options.botName),
    confirmLabel: t("memoryNotes.tidyConfirm"),
    destructive: true,
  });
  if (!ok) return false;
  const result = await applyMemoryTidy(preview.token);
  await options.refresh().catch(() => undefined);
  const batchId = result.batchId;
  if (batchId)
    toast.undo(
      result.summary,
      () => void undoTidy(batchId, options.refresh),
      MEMORY_UNDO_MS,
    );
  else toast.info(result.summary);
  return true;
}

/** 聊天里的撤销链接（/settings/memory?undoTidy=…）：先确认，再撤销；取消就什么都不做。 */
export async function undoTidyFromLink(
  batchId: string,
  refresh: () => Promise<unknown>,
): Promise<boolean> {
  const ok = await confirmDialog({
    title: t("memoryNotes.tidyUndoLinkTitle"),
    description: t("memoryNotes.tidyUndoLinkDesc"),
    confirmLabel: t("memoryNotes.tidyUndoLinkConfirm"),
  });
  if (!ok) return false;
  await undoTidy(batchId, refresh);
  return true;
}
