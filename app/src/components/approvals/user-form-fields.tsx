import { useState } from "react";
import { DecisionOptionGroup } from "@/components/chat/decision-card";
import { Button } from "@/components/ui/button";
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
import { toast } from "@/components/ui/toast";
import type { UserFormField } from "../../../../shared/user-form";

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
  onSubmit: (answers: Record<string, unknown>) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const field of fields) {
      if (field.defaultValue !== undefined) {
        initial[field.id] = field.defaultValue;
      }
    }
    return initial;
  });

  const set = (id: string, value: unknown) =>
    setAnswers((prev) => ({ ...prev, [id]: value }));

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

  const submit = () => {
    for (const field of fields) {
      if (field.required === false) continue;
      const value = answers[field.id];
      const empty =
        value === undefined ||
        value === "" ||
        (Array.isArray(value) && value.length === 0);
      if (empty && field.defaultValue === undefined) {
        toast.error(`「${field.label}」还没填。`);
        return;
      }
    }
    onSubmit(answers);
  };

  return (
    <div className="space-y-3" data-testid="user-form-fields">
      {fields.map((field) => (
        <div className="space-y-1.5" key={field.id}>
          <label
            className="font-medium text-sm text-[var(--ink-1)]"
            htmlFor={`form-field-${field.id}`}
          >
            {field.label}
            {field.required !== false ? (
              <span className="text-[var(--sem-danger)]">{" *"}</span>
            ) : null}
          </label>
          {field.hint ? (
            <p className="text-xs text-[var(--ink-4)]">{field.hint}</p>
          ) : null}

          {field.type === "text" ? (
            <Input
              aria-label={field.label}
              disabled={busy || expired}
              id={`form-field-${field.id}`}
              onChange={(event) => set(field.id, event.target.value)}
              placeholder={field.placeholder ?? ""}
              value={
                typeof answers[field.id] === "string"
                  ? (answers[field.id] as string)
                  : ""
              }
            />
          ) : null}

          {field.type === "textarea" ? (
            <Textarea
              aria-label={field.label}
              disabled={busy || expired}
              id={`form-field-${field.id}`}
              onChange={(event) => set(field.id, event.target.value)}
              placeholder={field.placeholder ?? ""}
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
                aria-label={field.label}
                id={`form-field-${field.id}`}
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
              ariaLabel={field.label}
              className="chat-question-opts"
              disabled={busy || expired}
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
            />
          ) : null}

          {field.type === "confirm" ? (
            <div className="flex items-center gap-2">
              <Switch
                aria-label={field.label}
                checked={answers[field.id] === true}
                disabled={busy || expired}
                id={`form-field-${field.id}`}
                onCheckedChange={(checked) => set(field.id, checked)}
              />
              <span className="text-sm text-[var(--ink-3)]">
                {answers[field.id] === true ? "是" : "否"}
              </span>
            </div>
          ) : null}
        </div>
      ))}

      <div className="flex justify-end pt-1">
        <Button disabled={busy || expired} onClick={submit} size="sm">
          {busy ? "提交中…" : "提交"}
        </Button>
      </div>
    </div>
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
  onSubmitText: (response: string) => void;
  onSubmitFields: (answers: Record<string, unknown>) => void;
}) {
  const [text, setText] = useState("");
  const [selectedOption, setSelectedOption] = useState<string | null>(null);
  const options = extractQuestionOptions(questionText);
  const hasFields = Boolean(fields && fields.length > 0);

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

  const submit = (value: string, option?: string) => {
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    if (option) setSelectedOption(option);
    setText("");
    onSubmitText(trimmed);
  };

  return (
    <div className="flex flex-col gap-2.5">
      {options.length > 0 ? (
        <DecisionOptionGroup
          ariaLabel="快捷选项"
          className="chat-question-opts"
          disabled={busy}
          onSelect={(opt) => submit(opt, opt)}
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
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              submit(text);
            }
          }}
          placeholder={placeholder}
          rows={1}
          value={text}
        />
        <div className="decision-actions shrink-0">
          <Button
            disabled={busy || !text.trim()}
            onClick={() => submit(text)}
            size="sm"
            type="button"
          >
            {sending ? "发送中…" : submitLabel}
          </Button>
          {extraActions}
        </div>
      </div>
    </div>
  );
}
