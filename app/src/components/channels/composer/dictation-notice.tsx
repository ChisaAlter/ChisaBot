import { IconX } from "@tabler/icons-react";
import { useT } from "@/lib/i18n";
import { Collapse } from "./collapse";
import type { useDictation } from "./use-dictation";

/**
 * 非用户主动停止听写的持久告知（OpenBot #41789 同族）。
 *
 * 与录音控件的错误态不同：错误态只在录音面板里活着，转写完成面板就消失了；而自动停止的
 * 事实必须停在用户能看到的地方直到他确认——他基于「还在录」的假设继续讲的内容已经丢了，
 * 唯一还能补的是让他知道这件事发生了。按「知道了」或开始下一次录音即消失。
 */
export function DictationNotice({
  dictation,
}: {
  dictation: ReturnType<typeof useDictation>;
}) {
  const t = useT();
  const notice = dictation.state.notice;
  return (
    <Collapse className="pb-2" open={notice !== undefined}>
      {notice !== undefined ? (
        <div
          className="flex min-w-0 items-center justify-between gap-2 rounded-xl border border-[color-mix(in_srgb,var(--sem-warn)_45%,transparent)] border-dashed bg-[color-mix(in_srgb,var(--sem-warn-soft)_82%,var(--surface-solid-elevated))] p-2.5 shadow-xs"
          data-surface="control"
          role="alert"
        >
          <span className="min-w-0 text-sm text-[var(--ink-1)]">
            {notice === "limit-reached"
              ? t("chat.composer.dictation.limitReachedNotice")
              : notice}
          </span>
          <button
            aria-label={t("chat.composer.dictation.dismissNotice")}
            className="touch-target relative -m-1 shrink-0 rounded-full p-1 text-[var(--ink-3)] opacity-75 transition-opacity hover:opacity-100 outline-none"
            onClick={dictation.session.dismissNotice}
            type="button"
          >
            <IconX className="size-4" />
          </button>
        </div>
      ) : null}
    </Collapse>
  );
}
