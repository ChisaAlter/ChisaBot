import type { DragEvent, KeyboardEvent, ReactNode, SubmitEvent } from "react";
import { GlassSweepOverlay } from "@/components/ui/liquid-glass";
import { markComposerInput } from "@/lib/perf/metrics";
import { cn } from "@/lib/utils";
import { Collapse } from "./collapse";
import { DictationSurface } from "./dictation-controls";
import type { ComposerShape } from "./dock-geometry";
import type { useDictation } from "./use-dictation";

export type ComposerShellProps = {
  shape: ComposerShape;
  compact: boolean;
  className?: string;
  containerRef: React.RefObject<HTMLDivElement | null>;
  formRef: React.Ref<HTMLFormElement>;
  dropZone: {
    onDragLeave?: (event: DragEvent<HTMLDivElement>) => void;
    onDragOver: (event: DragEvent<HTMLDivElement>) => void;
    onDrop: (event: DragEvent<HTMLDivElement>) => void;
  };
  isBusy: boolean;
  dragOver: boolean;
  morphing: boolean;
  sweeping: boolean;
  dictation: ReturnType<typeof useDictation>;
  canSendRecording: boolean;
  onFormSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  onFormKeyDown: (event: KeyboardEvent<HTMLFormElement>) => void;
  templatePopover?: ReactNode;
  rejectedNotice: ReactNode;
  filePicker: ReactNode;
  replyQuoteBar: ReactNode;
  attachmentsNode: ReactNode;
  candidateStrip: ReactNode;
  inlineCompletion: ReactNode;
  editorNode: ReactNode;
  editorTitle?: string;
  pillLeading: ReactNode;
  pillTrailing: ReactNode;
  extraTools?: ReactNode;
  toolbarStart: ReactNode;
  toolbarEnd: ReactNode;
};

/**
 * 唯一统一输入骨架（Compact 与 Hero 100% 共用，彻底消除双分支漂移）：
 * - `shape="pill"`：单行 48px / r24 同心圆角横条（`+` · 编辑器 · 语音 · 展开 · 发送/停止）；
 * - `shape="card"`：20px 圆角卡片（无彩条引用条与附件内嵌顶部，工具栏沉底左右分区对齐）。
 */
export function ComposerShell({
  shape,
  compact,
  className,
  containerRef,
  formRef,
  dropZone,
  isBusy,
  dragOver,
  morphing,
  sweeping,
  dictation,
  canSendRecording,
  onFormSubmit,
  onFormKeyDown,
  templatePopover,
  rejectedNotice,
  filePicker,
  replyQuoteBar,
  attachmentsNode,
  candidateStrip,
  inlineCompletion,
  editorNode,
  editorTitle,
  pillLeading,
  pillTrailing,
  extraTools,
  toolbarStart,
  toolbarEnd,
}: ComposerShellProps) {
  const isPill = shape === "pill";
  return (
    <div
      className={cn(
        "composer-frame flex flex-col",
        !compact && "w-full max-w-[var(--chat-composer-w,744px)]",
        !compact && className,
      )}
      data-shape={shape}
      ref={containerRef}
      {...dropZone}
    >
      {templatePopover}
      {rejectedNotice}
      <form
        aria-busy={isBusy}
        className={cn(
          "glass-composer composer-shell lg-surface flex flex-col",
          isPill && "glass-composer-pill",
          !compact && "glass-composer-hero",
          sweeping && "is-sweeping",
          compact && className,
        )}
        data-backdrop-isolated={isPill ? "" : undefined}
        data-drag-over={dragOver ? "true" : undefined}
        data-morphing={morphing ? "" : undefined}
        data-shape={shape}
        data-surface="panel"
        onInputCapture={() => markComposerInput()}
        onKeyDown={onFormKeyDown}
        onSubmit={onFormSubmit}
        ref={formRef}
      >
        {isPill ? (
          <span aria-hidden="true" className="glass-backdrop" />
        ) : null}
        <GlassSweepOverlay />
        {filePicker}
        <DictationSurface canSend={canSendRecording} dictation={dictation}>
          {replyQuoteBar}
          {attachmentsNode}
          {candidateStrip}
          {inlineCompletion}
          <div
            className={cn(
              "composer-editor-slot min-w-0",
              isPill ? "glass-composer-bar" : "flex min-h-0 flex-1 flex-col",
            )}
            title={editorTitle}
          >
            {isPill ? pillLeading : null}
            {editorNode}
            {isPill ? pillTrailing : null}
          </div>
          {extraTools}
          <Collapse open={!isPill}>
            {!isPill ? (
              <div className="glass-composer-toolbar">
                <div className="glass-composer-toolbar-start flex items-center gap-1">
                  {toolbarStart}
                </div>
                <div className="glass-composer-toolbar-end flex items-center gap-1">
                  {toolbarEnd}
                </div>
              </div>
            ) : null}
          </Collapse>
        </DictationSurface>
      </form>
    </div>
  );
}
