import { type SubmitEvent, useId, useRef, useState } from "react";
import { DecisionOptionGroup } from "@/components/chat/decision-card";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { isComposing } from "@/lib/composing";
import {
  type UserFormField,
  validateFieldAnswer,
} from "../../../../shared/user-form";

/**
 * 提取问题文本里的 A/B/C/D 选项（如「A. 有氧 B. 力量训练 C. 球类」），生成一键点选的快捷胶囊。
 */
export function extractQuestionOptions(questionText: string): string[] {
  const matches = [
    ...questionText.matchAll(
      /(?<![A-Za-z0-9])([A-F])[.、:：)\]]\s*([^\n]+?)(?=(?:[\s；;，,、/]*[A-F][.、:：)\]])|\n|$)/g,
    ),
  ];
  const aIdx = matches.findIndex((m) => m[1] === "A");
  if (aIdx < 0) return [];
  const slice = matches.slice(aIdx);
  if (slice.length < 2 || slice[0]?.[1] !== "A" || slice[1]?.[1] !== "B") {
    return [];
  }
  return slice
    .map(
      (m) => `${m[1]}. ${(m[2] ?? "").trim().replace(/[；;，,。、/]+$/, "")}`,
    )
    .filter((item) => item.length > 3 && item.length <= 80);
}

/**
 * CB-147 结构化表单渲染：text/textarea/select/multiselect/confirm 五控件。
 * multiselect 统一走 `DecisionOptionGroup`（带 `[data-selected="true"]`、`[aria-pressed]` 与方向键循环导航）。
 */
export function UserFormFields({
  fields,
  busy,
  expired,
  onSubmit,
}: {
  fields: readonly UserFormField[];
  busy: boolean;
  expired: boolean;
  onSubmit: (answers: Record<string, unknown>) => unknown;
}) {
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const submittingRef = useRef(false);
  const [answers, setAnswers] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const field of fields) {
      if (field.defaultValue !== undefined) {
        initial[field.id] = field.defaultValue;
      }
    }
    return initial;
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const controlIdFor = (fieldId: string) => `${formId}-${fieldId}`;
  const labelIdFor = (fieldId: string) => `${formId}-${fieldId}-label`;
  const hintIdFor = (fieldId: string) => `${formId}-${fieldId}-hint`;
  const errorIdFor = (fieldId: string) => `${formId}-${fieldId}-error`;

  const set = (id: string, value: unknown) => {
    setAnswers((prev) => ({ ...prev, [id]: value }));
    setErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const toggleMulti = (
    field: UserFormField & { type: "multiselect" },
    option: string,
  ) => {
    const current = Array.isArray(answers[field.id])
      ? (answers[field.id] as string[])
      : [];
    set(
      field.id,
      current.includes(option)
        ? current.filter((item) => item !== option)
        : [...current, option],
    );
  };

  const focusControl = (field: UserFormField) => {
    const root = formRef.current;
    if (!root) return;
    const targetId = controlIdFor(field.id);
    const el = Array.from(root.querySelectorAll<HTMLElement>("[id]")).find(
      (node) => node.id === targetId,
    );
    if (!el) return;
    if (field.type === "multiselect") {
      const firstButton = el.querySelector<HTMLButtonElement>(
        "button:not(:disabled)",
      );
      firstButton?.focus();
      return;
    }
    el.focus();
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current || busy || expired) return;
    const nextErrors: Record<string, string> = {};
    const normalized: Record<string, unknown> = {};
    let firstInvalid: UserFormField | null = null;

    for (const field of fields) {
      const result = validateFieldAnswer(field, answers[field.id]);
      if (!result.ok) {
        nextErrors[field.id] = result.error;
        if (!firstInvalid) firstInvalid = field;
      } else {
        normalized[field.id] = result.value;
      }
    }

    if (firstInvalid) {
      setErrors(nextErrors);
      focusControl(firstInvalid);
      return;
    }

    submittingRef.current = true;
    setErrors({});
    try {
      void Promise.resolve(onSubmit(normalized))
        .catch(() => undefined)
        .finally(() => {
          submittingRef.current = false;
        });
    } catch {
      submittingRef.current = false;
    }
  };

  return (
    <form
      className="space-y-3"
      data-testid="user-form-fields"
      noValidate
      onSubmit={handleSubmit}
      ref={formRef}
    >
      {fields.map((field) => {
        const isRequired = field.required !== false;
        const error = errors[field.id];
        const hasError = Boolean(error);
        const controlId = controlIdFor(field.id);
        const labelId = labelIdFor(field.id);
        const hintId = hintIdFor(field.id);
        const errorId = errorIdFor(field.id);
        const describedBy =
          [field.hint ? hintId : null, hasError ? errorId : null]
            .filter(Boolean)
            .join(" ") || undefined;

        return (
          <Field className="gap-1.5" invalid={hasError} key={field.id}>
            {field.type === "multiselect" ? (
              <div
                className="font-medium text-sm text-[var(--ink-1)]"
                id={labelId}
              >
                {field.label}
                {isRequired ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="text-[var(--sem-danger)]"
                    >
                      {" *"}
                    </span>
                    <span className="sr-only">（必填）</span>
                  </>
                ) : null}
              </div>
            ) : (
              <FieldLabel
                className="font-medium text-sm text-[var(--ink-1)]"
                htmlFor={controlId}
                id={labelId}
              >
                {field.label}
                {isRequired ? (
                  <span aria-hidden="true" className="text-[var(--sem-danger)]">
                    {" *"}
                  </span>
                ) : null}
              </FieldLabel>
            )}

            {field.hint ? (
              <FieldDescription
                className="text-xs text-[var(--ink-4)]"
                id={hintId}
              >
                {field.hint}
              </FieldDescription>
            ) : null}

            {field.type === "text" ? (
              <Input
                aria-describedby={describedBy}
                aria-invalid={hasError ? true : undefined}
                aria-required={isRequired ? true : undefined}
                dir="auto"
                disabled={busy || expired}
                id={controlId}
                onChange={(event) => set(field.id, event.target.value)}
                placeholder={field.placeholder ?? ""}
                required={isRequired}
                value={
                  typeof answers[field.id] === "string"
                    ? (answers[field.id] as string)
                    : ""
                }
              />
            ) : null}

            {field.type === "textarea" ? (
              <Textarea
                aria-describedby={describedBy}
                aria-invalid={hasError ? true : undefined}
                aria-required={isRequired ? true : undefined}
                dir="auto"
                disabled={busy || expired}
                id={controlId}
                onChange={(event) => set(field.id, event.target.value)}
                placeholder={field.placeholder ?? ""}
                required={isRequired}
                rows={3}
                value={
                  typeof answers[field.id] === "string"
                    ? (answers[field.id] as string)
                    : ""
                }
              />
            ) : null}

            {field.type === "select" ? (
              <Select
                disabled={busy || expired}
                onValueChange={(value) => set(field.id, value)}
                value={
                  typeof answers[field.id] === "string"
                    ? (answers[field.id] as string)
                    : ""
                }
              >
                <SelectTrigger
                  aria-describedby={describedBy}
                  aria-invalid={hasError ? true : undefined}
                  aria-required={isRequired ? true : undefined}
                  id={controlId}
                >
                  <SelectValue placeholder="请选择…" />
                </SelectTrigger>
                <SelectContent>
                  {field.options.map((option) => (
                    <SelectItem key={option} value={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}

            {field.type === "multiselect" ? (
              <DecisionOptionGroup
                ariaDescribedBy={describedBy}
                ariaInvalid={hasError}
                ariaLabelledBy={labelId}
                ariaRequired={isRequired}
                className="chat-question-opts"
                disabled={busy || expired}
                id={controlId}
                onSelect={(option) => toggleMulti(field, option)}
                optionClassName="chat-question-opt"
                options={field.options.map((option) => ({
                  value: option,
                  label: option,
                }))}
                selectedValues={
                  new Set(
                    Array.isArray(answers[field.id])
                      ? (answers[field.id] as string[])
                      : [],
                  )
                }
                selectionMode="multiple"
              />
            ) : null}

            {field.type === "confirm" ? (
              <div className="flex flex-wrap items-center gap-2">
                <Switch
                  aria-describedby={describedBy}
                  aria-invalid={hasError ? true : undefined}
                  aria-required={isRequired ? true : undefined}
                  checked={answers[field.id] === true}
                  disabled={busy || expired}
                  id={controlId}
                  onCheckedChange={(checked) => set(field.id, checked)}
                />
                <div className="inline-flex items-center gap-1">
                  <Button
                    aria-pressed={answers[field.id] === true}
                    data-confirm-choice="yes"
                    disabled={busy || expired}
                    onClick={() => set(field.id, true)}
                    size="xs"
                    type="button"
                    variant={answers[field.id] === true ? "secondary" : "ghost"}
                  >
                    {"是"}
                  </Button>
                  <Button
                    aria-pressed={answers[field.id] === false}
                    data-confirm-choice="no"
                    disabled={busy || expired}
                    onClick={() => set(field.id, false)}
                    size="xs"
                    type="button"
                    variant={answers[field.id] === false ? "secondary" : "ghost"}
                  >
                    {"否"}
                  </Button>
                </div>
                {answers[field.id] === undefined ? (
                  <span className="text-xs text-[var(--ink-4)]">
                    {"未选择"}
                  </span>
                ) : null}
              </div>
            ) : null}

            {error ? <FieldError id={errorId}>{error}</FieldError> : null}
          </Field>
        );
      })}

      <div className="flex justify-end pt-1">
        <Button disabled={busy || expired} size="sm" type="submit">
          {busy ? "提交中…" : "提交"}
        </Button>
      </div>
    </form>
  );
}

/**
 * 唯一共享提问表单内核（供对话流内 `PendingQuestion` 与 `/approvals` `QuestionCard` 共同复用）：
 * - 已过期态展示明确终态提示；
 * - 存在结构化 `fields` 时渲染五控件表单；
 * - 无 `fields` 时自动提取 A/B/C 快捷选项胶囊（支持 `[data-selected="true"]`、`[aria-pressed]` 与方向键导航）+ 自由文本输入。
 */
export function StructuredQuestionBody({
  questionText,
  fields,
  expired = false,
  busy = false,
  sending = false,
  placeholder = "输入回答（也可直接在下方输入框回复）…",
  submitLabel = "发送",
  extraActions,
  onSubmitText,
  onSubmitFields,
}: {
  questionText: string;
  fields?: readonly UserFormField[] | null;
  expired?: boolean;
  busy?: boolean;
  sending?: boolean;
  placeholder?: string;
  submitLabel?: string;
  extraActions?: React.ReactNode;
  onSubmitText: (response: string) => unknown;
  onSubmitFields: (answers: Record<string, unknown>) => void;
}) {
  const [text, setText] = useState("");
  const [selectedOption, setSelectedOption] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const options = extractQuestionOptions(questionText);
  const hasFields = Boolean(fields && fields.length > 0);
  const isBusy = busy || submitting;

  if (expired) {
    return (
      <p
        className="text-sm text-[var(--ink-4)]"
        data-testid="question-expired"
      >
        {"已过期——这个问题不再接受回答。"}
      </p>
    );
  }

  if (hasFields && fields) {
    return (
      <div className="flex flex-col gap-2">
        <UserFormFields
          busy={busy}
          expired={false}
          fields={fields}
          onSubmit={(answers) => {
            if (!busy) onSubmitFields(answers);
          }}
        />
        {extraActions ? (
          <div className="decision-actions">{extraActions}</div>
        ) : null}
      </div>
    );
  }

  const submit = async (value: string, option?: string) => {
    const trimmed = value.trim();
    if (!trimmed || isBusy || submittingRef.current) return;
    submittingRef.current = true;
    if (option) setSelectedOption(option);
    setSubmitting(true);
    try {
      const outcome = await onSubmitText(trimmed);
      if (outcome === false) {
        if (option) setSelectedOption(null);
        return;
      }
      setText("");
    } catch {
      if (option) setSelectedOption(null);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      {options.length > 0 ? (
        <DecisionOptionGroup
          ariaLabel="快捷选项"
          className="chat-question-opts"
          disabled={isBusy}
          onSelect={(opt) => void submit(opt, opt)}
          optionClassName="chat-question-opt"
          options={options.map((opt) => ({ value: opt, label: opt }))}
          selectedValues={
            selectedOption ? new Set([selectedOption]) : new Set()
          }
        />
      ) : null}
      <div className="chat-question-row flex flex-col gap-2 sm:flex-row sm:items-end">
        <Textarea
          aria-label="你的回答"
          className="min-h-9 flex-1"
          data-unsent-watch
          dir="auto"
          disabled={isBusy}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !isComposing(event)
            ) {
              event.preventDefault();
              void submit(text);
            }
          }}
          placeholder={placeholder}
          rows={1}
          value={text}
        />
        <div className="decision-actions shrink-0">
          <Button
            disabled={isBusy || !text.trim()}
            onClick={() => void submit(text)}
            size="sm"
            type="button"
          >
            {sending || submitting ? "发送中…" : submitLabel}
          </Button>
          {extraActions}
        </div>
      </div>
    </div>
  );
}
