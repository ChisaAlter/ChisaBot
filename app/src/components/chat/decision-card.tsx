import type { KeyboardEvent, ReactNode } from "react";
import {
  jumpToQuotedMessage,
  QuoteElbowIcon,
} from "@/components/chat/reply-quote";
import { t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import "./turn-timeline.css";

export type DecisionTone = "default" | "accent" | "success" | "warn" | "danger";

export type DecisionOriginProps = {
  /** 后台并行任务标题（如「检查服务器监控」）。 */
  originTaskTitle?: string | null;
  /** 触发该后台任务的用户原话摘要。 */
  replyToExcerpt?: string | null;
  /** 若传入目标消息 ID，点击来源归属标头可平滑滚回并 1.2s 高亮原消息。 */
  replyToMessageId?: string | null;
  onJumpOrigin?: (messageId: string) => void;
};

/** 多后台并行时 DecisionCard 顶部的轻量无彩条来源归属标头（`.decision-origin-row`）。 */
export function DecisionOriginRow({
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
  onJumpOrigin,
}: DecisionOriginProps) {
  useT();
  const cleanTask = originTaskTitle?.trim();
  const cleanExcerpt = replyToExcerpt?.replace(/\s+/g, " ").trim();
  if (!cleanTask && !cleanExcerpt) return null;

  const content = (
    <>
      <QuoteElbowIcon />
      <span className="decision-origin-excerpt">
        {cleanTask ? (
          <>
            {t("decision.fromBackgroundTask")}
            <strong>{`「${cleanTask}」`}</strong>
          </>
        ) : null}
        {cleanTask && cleanExcerpt ? " · " : null}
        {cleanExcerpt
          ? t("decision.corresponding", { text: cleanExcerpt })
          : null}
      </span>
    </>
  );

  return (
    <div
      className="decision-origin-row"
      data-slot="decision-origin"
      data-testid="decision-origin-row"
    >
      {replyToMessageId ? (
        <button
          className="decision-origin-jump"
          onClick={() => {
            if (onJumpOrigin) {
              onJumpOrigin(replyToMessageId);
              return;
            }
            jumpToQuotedMessage(replyToMessageId);
          }}
          title={t("decision.jumpTitle")}
          type="button"
        >
          {content}
        </button>
      ) : (
        content
      )}
    </div>
  );
}

export type DecisionCardProps = DecisionOriginProps & {
  /** 无障碍区域标签。 */
  ariaLabel?: string;
  /** 头部最左侧辅助槽（如批量选择复选框）。 */
  leading?: ReactNode;
  /** 左上角图标（28x28px inset 槽）。 */
  icon?: ReactNode;
  /** 图标与状态语义色。 */
  tone?: DecisionTone;
  /** 顶行小字（如「需要你确认 · 设备操作」）。 */
  eyebrow?: ReactNode;
  /** 主标题。 */
  title: ReactNode;
  /** 副标题或对象说明。 */
  subtitle?: ReactNode;
  /** 头部右侧辅助操作/徽标/状态。 */
  trailing?: ReactNode;
  /** 卡片主体（通常放 `DecisionInsetSlot` 参数/Diff/表单槽）。 */
  children?: ReactNode;
  /** 底部统一操作栏（放 `<Button size="sm">`）。 */
  actions?: ReactNode;
  /** 底部附加说明（如作用域提示、错误说明）。 */
  footerNote?: ReactNode;
  /**
   * 已决定态：原地收起为显著更轻的单行 `data-surface="inset"`（12px）摘要；
   * **待决定态永不自动折叠**。
   */
  settled?: boolean;
  /** 已决定态单行副文（未传时回落至 `subtitle`）。 */
  settledSummary?: ReactNode;
  /** 输入槽 / 待处理页全宽模式（`100%`）；默认对话流内为 `min(100%, 560px)`。 */
  fullWidth?: boolean;
  /** 状态属性透传（便于测试与外部样式区分）。 */
  state?: string;
  category?: string;
  role?: "region" | "alert" | "status" | "group";
  className?: string;
  testId?: string;
  extraData?: Record<`data-${string}`, string | undefined>;
};

/**
 * 全站唯一交互决策卡原语（`DecisionCard`，visual_spec.md §七 家族 ③）：
 * - 单层 `16px` 圆角、`data-surface="bubble"`、`min(100%, 560px)`（输入槽内 `100%`），**永不自动折叠**；
 * - 支持多后台并行场景的顶部无彩条来源归属标头 `.decision-origin-row`；
 * - 已决定态原地收起为更轻的单行 `data-surface="inset"` 摘要（`12px`）。
 */
export function DecisionCard({
  ariaLabel,
  leading,
  icon,
  tone = "default",
  eyebrow,
  title,
  subtitle,
  trailing,
  children,
  actions,
  footerNote,
  settled = false,
  settledSummary,
  fullWidth = false,
  state,
  category,
  originTaskTitle,
  replyToExcerpt,
  replyToMessageId,
  onJumpOrigin,
  role,
  className,
  testId = "decision-card",
  extraData,
}: DecisionCardProps) {
  if (settled) {
    return (
      <section
        {...extraData}
        aria-label={ariaLabel}
        className={cn("decision-settled-row", className)}
        data-category={category}
        data-full-width={fullWidth ? "true" : undefined}
        data-settled="true"
        data-state={state ?? "settled"}
        data-surface="inset"
        data-testid={testId}
        role={role}
      >
        <div className="decision-settled-main">
          {icon ? (
            <span
              aria-hidden="true"
              className="decision-settled-ico"
              data-tone={tone}
            >
              {icon}
            </span>
          ) : null}
          <span className="decision-settled-text">{title}</span>
          {(settledSummary ?? subtitle) ? (
            <span className="decision-settled-sub">
              {settledSummary ?? subtitle}
            </span>
          ) : null}
        </div>
        {trailing ? <div className="decision-trailing">{trailing}</div> : null}
      </section>
    );
  }

  return (
    <section
      {...extraData}
      aria-label={ariaLabel}
      className={cn("decision-card", className)}
      data-category={category}
      data-full-width={fullWidth ? "true" : undefined}
      data-settled="false"
      data-state={state ?? "pending"}
      data-surface="bubble"
      data-testid={testId}
      role={role}
    >
      <DecisionOriginRow
        onJumpOrigin={onJumpOrigin}
        originTaskTitle={originTaskTitle}
        replyToExcerpt={replyToExcerpt}
        replyToMessageId={replyToMessageId}
      />
      <div className="decision-head">
        <div className="decision-title-row">
          {leading ? (
            <div className="flex shrink-0 items-start pt-0.5">{leading}</div>
          ) : null}
          {icon ? (
            <span aria-hidden="true" className="decision-icon" data-tone={tone}>
              {icon}
            </span>
          ) : null}
          <div className="decision-head-copy">
            {eyebrow ? <div className="decision-eyebrow">{eyebrow}</div> : null}
            <div className="decision-title">{title}</div>
            {subtitle ? <div className="decision-sub">{subtitle}</div> : null}
          </div>
        </div>
        {trailing ? <div className="decision-trailing">{trailing}</div> : null}
      </div>
      {children}
      {actions ? <div className="decision-actions">{actions}</div> : null}
      {footerNote}
    </section>
  );
}

/** 决策卡内嵌单层 `12px` `data-surface="inset"` 参数 / Diff / 表单槽。 */
export function DecisionInsetSlot({
  children,
  className,
  testId,
}: {
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      className={cn("decision-inset-slot", className)}
      data-surface="inset"
      data-testid={testId}
    >
      {children}
    </div>
  );
}

export type DecisionOptionItem = {
  value: string;
  label: string;
  description?: string;
};

/**
 * 方向键可导航的决策选项胶囊组（供 `PendingQuestion`、`UserFormFields`、`LocalAgentCard` 共享）：
 * 全部选项具备强语义 `[data-selected="true"]`、`[aria-pressed]` 与 `--focus-line` 焦点环，
 * 支持 `ArrowRight`/`ArrowDown`/`ArrowLeft`/`ArrowUp`/`Home`/`End` 键盘导航。
 */
export function DecisionOptionGroup({
  id,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  ariaInvalid,
  ariaRequired,
  options,
  selectedValues,
  disabled = false,
  onSelect,
  selectionMode = "single",
  className,
  optionClassName,
}: {
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  ariaInvalid?: boolean;
  ariaRequired?: boolean;
  options: readonly DecisionOptionItem[];
  selectedValues: ReadonlySet<string>;
  disabled?: boolean;
  onSelect: (value: string) => void;
  selectionMode?: "single" | "multiple";
  className?: string;
  optionClassName?: string;
}) {
  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const group = event.currentTarget.parentElement;
    if (!group) return;
    const buttons = Array.from(
      group.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    );
    if (buttons.length <= 1) return;
    const currentPos = buttons.indexOf(event.currentTarget);
    const baseIndex = currentPos >= 0 ? currentPos : index;
    let nextPos = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextPos = (baseIndex + 1) % buttons.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextPos = (baseIndex - 1 + buttons.length) % buttons.length;
    } else if (event.key === "Home") {
      nextPos = 0;
    } else if (event.key === "End") {
      nextPos = buttons.length - 1;
    }
    if (nextPos >= 0) {
      event.preventDefault();
      buttons[nextPos]?.focus();
    }
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 选项胶囊组，配合方向键循环导航约定
    <div
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid ? true : undefined}
      aria-label={ariaLabelledBy ? undefined : ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={cn("pq-options", className)}
      data-required={ariaRequired ? "true" : undefined}
      id={id}
      role="group"
    >
      {options.map((option, index) => {
        const selected = selectedValues.has(option.value);
        return (
          <button
            aria-pressed={selected}
            className={cn("pq-pill", optionClassName)}
            data-selected={selected ? "true" : undefined}
            data-selection-mode={selectionMode}
            disabled={disabled}
            key={option.value}
            onClick={() => onSelect(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            type="button"
          >
            <span aria-hidden="true" className="pq-radio" />
            <span>{option.label}</span>
            {option.description ? (
              <span className="text-[11px] opacity-75">
                {option.description}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
