import { type KeyboardEvent, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAutoFocus } from "@/hooks";
import {
  parseTemplateVariables,
  renderPromptTemplate,
} from "@/lib/composer/prompt-templates";
import { isComposing } from "@/lib/composing";
import { useT } from "@/lib/i18n";
import type { PromptTemplatePayload } from "./draft";

export type PromptTemplatePopoverProps = {
  template: PromptTemplatePayload;
  onInsert: (resolvedText: string) => void;
  onCancel: () => void;
};

/**
 * Floating variable-fill popover anchored above the chat composer when a personal prompt
 * template containing `{{variable}}` / `{{variable|default}}` placeholders is selected.
 */
export function PromptTemplatePopover({
  template,
  onInsert,
  onCancel,
}: PromptTemplatePopoverProps) {
  const t = useT();
  const idPrefix = useId();
  const variables = useMemo(
    () => parseTemplateVariables(template.content),
    [template.content],
  );
  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const variable of variables) {
      initial[variable.name] = variable.defaultValue;
    }
    return initial;
  });
  const firstInputRef = useRef<HTMLInputElement | null>(null);
  useAutoFocus(firstInputRef, true);

  const previewText = useMemo(
    () => renderPromptTemplate(template.content, values),
    [template.content, values],
  );

  const handleConfirm = () => {
    onInsert(previewText);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !isComposing(event) &&
      event.target instanceof HTMLInputElement
    ) {
      event.preventDefault();
      event.stopPropagation();
      handleConfirm();
    }
  };

  return (
    <div
      aria-label={t("chat.composer.templateVariables", { slug: template.slug })}
      className="portal-menu mb-2.5 flex w-full max-w-[460px] flex-col gap-3.5 rounded-xl border border-[var(--line-strong)] p-4 text-[var(--ink-1)] shadow-[var(--elevated-shadow)]"
      data-surface="elevated"
      data-testid="prompt-template-popover"
      onKeyDown={handleKeyDown}
      role="dialog"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <h2 className="break-words [overflow-wrap:anywhere] text-sm font-semibold text-[var(--ink-1)]">
          {t("chat.composer.templateVariables", { slug: template.slug })}
        </h2>
        <p className="break-words [overflow-wrap:anywhere] text-xs text-[var(--ink-2)]">
          {template.title}
        </p>
      </div>

      <div className="flex flex-col gap-2.5">
        {variables.map((variable, index) => {
          const fieldId = `${idPrefix}-${variable.name}`;
          return (
            <div className="flex flex-col gap-1" key={variable.name}>
              <label
                className="text-xs font-medium text-[var(--ink-2)]"
                htmlFor={fieldId}
              >
                {variable.name}
              </label>
              <Input
                className="h-9 text-sm"
                data-testid={`prompt-template-var-${variable.name}`}
                dir="auto"
                id={fieldId}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  setValues((current) => ({
                    ...current,
                    [variable.name]: nextValue,
                  }));
                }}
                placeholder={
                  variable.defaultValue ||
                  t("chat.composer.templateVariablePlaceholder", {
                    name: variable.name,
                  })
                }
                ref={index === 0 ? firstInputRef : undefined}
                type="text"
                value={values[variable.name] ?? ""}
              />
            </div>
          );
        })}
      </div>

      <div className="rounded-lg border border-[var(--line)] bg-[var(--control-bg)] px-3 py-2">
        <p
          className="line-clamp-2 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-[var(--ink-2)]"
          data-testid="prompt-template-preview"
        >
          {previewText}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
        <Button
          data-testid="prompt-template-cancel"
          onClick={onCancel}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("chat.composer.cancel")}
        </Button>
        <Button
          data-testid="prompt-template-insert"
          onClick={handleConfirm}
          size="sm"
          type="button"
        >
          {t("chat.composer.insert")}
        </Button>
      </div>
    </div>
  );
}
