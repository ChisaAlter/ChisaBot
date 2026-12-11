import { IconPlus, IconX } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AvatarField } from "@/components/agents/avatar-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { type AvatarDraft, colorFor, saveAvatarDraft } from "@/lib/agents/avatars";
import {
  agentInputFrom,
  DEFAULT_BOT_TITLE,
  DEFAULT_PURPOSE,
  normalizeStarterPrompts,
  profileFormSchema,
  titleFromPurpose,
  withProfileDefaults,
} from "@/lib/agents/form";
import { createAgentMutationOptions, updateAgentMutationOptions } from "@/lib/agents/mutations";
import type { AgentProfile } from "@/lib/agents/queries";
import { isComposing } from "@/lib/composing";
import { cn } from "@/lib/utils";
import type { BotPersonaConfig } from "../../../../shared/bot-persona";
import {
  MAX_STARTER_PROMPT_TAG_LENGTH,
  MAX_STARTER_PROMPT_TEXT_LENGTH,
  MAX_STARTER_PROMPTS,
  type StarterPrompt,
  type StarterTemplate,
} from "../../../../shared/starter-templates";

type Fields = { name: string; title: string; roleDescription: string };
type StarterPromptRow = { id: string; tag: string; text: string };
type FieldErrors = Partial<Record<keyof Fields | "starterPrompts", string>>;

export type TemplatePresetSelection = {
  /** 每次点击模板或「空白自定义」递增，确保重复点击同模板也能重新填充，且不覆盖用户后续手动编辑。 */
  version: number;
  template: StarterTemplate | null;
};

let nextPromptRowId = 1;
function toPromptRows(prompts?: readonly StarterPrompt[]): StarterPromptRow[] {
  if (!prompts || prompts.length === 0) return [];
  return prompts.slice(0, MAX_STARTER_PROMPTS).map((prompt) => ({
    id: `sp-${nextPromptRowId++}`,
    tag: prompt.tag ?? "",
    text: prompt.text,
  }));
}

function sameStarterPrompts(
  left: readonly StarterPrompt[],
  right: readonly StarterPrompt[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (item, index) =>
      (item.tag ?? "") === (right[index]?.tag ?? "") &&
      item.text === right[index]?.text,
  );
}

/**
 * 机器人资料表单——新建和编辑是同一张（DESIGN.md §81，2026-10-16 用户：「创建的时候没有职责，修改信息里就有了。
 * 而且任何地方都没有创建头像和上传头像的地方。」）。
 *
 * 字段和顺序固定：头像 · 名称（必填）· 职责（可不填，按「它做什么」自动写，看得见、能改）· 它做什么（就是提示词）· 开场提问（可选，最多 4 条）。
 * 编辑不比新建多任何一格；模型、暂停、通知这些不属于「它是谁」，在资料页的「运行」里。
 * 「创建 / 保存」一次写完：先存名称这几格，再存头像（头像改动只是草稿，取消就丢）。
 */
export function BotProfileForm({
  agent,
  onSaved,
  onCancel,
  autoFocus = false,
  variant = "dialog",
  firstFieldRef,
  templatePreset,
}: {
  /** 有 = 编辑这个机器人；没有 = 新建。 */
  agent?: AgentProfile;
  onSaved: (agentId: string) => void;
  onCancel: () => void;
  autoFocus?: boolean;
  /** dialog：新建弹窗（底部按钮在弹窗页脚样式）；card：资料卡里原地编辑。 */
  variant?: "dialog" | "card";
  firstFieldRef?: React.RefObject<HTMLInputElement | null>;
  /** 可选模板预填信号（仅在新建模式且 version 变化时应用一次，不覆盖用户后续编辑）。 */
  templatePreset?: TemplatePresetSelection;
}) {
  const client = useQueryClient();
  const create = useMutation(createAgentMutationOptions(client));
  const update = useMutation(updateAgentMutationOptions(client));
  const editing = Boolean(agent);
  const [fields, setFields] = useState<Fields>({
    name: agent?.name ?? "",
    title: agent?.title ?? "",
    roleDescription: agent?.roleDescription ?? "",
  });
  const [starterPrompts, setStarterPrompts] = useState<StarterPromptRow[]>(() =>
    toPromptRows(agent?.starterPrompts),
  );
  const [selectedPersona, setSelectedPersona] = useState<
    BotPersonaConfig | undefined
  >(undefined);
  /** 职责跟着「它做什么」自动写：新建且没手动改过，或者被清空了。 */
  const [titleAuto, setTitleAuto] = useState(!editing);
  /** 新建默认是名字首字 + 底色（一打开就看得到，建好后一样）；编辑默认不动。 */
  const [avatar, setAvatar] = useState<AvatarDraft>(
    editing ? { kind: "keep" } : { kind: "monogram", color: "sky" },
  );
  const [avatarTouched, setAvatarTouched] = useState(false);
  const [tried, setTried] = useState(false);
  const [appliedPresetVersion, setAppliedPresetVersion] = useState(
    templatePreset?.version ?? 0,
  );

  if (
    !editing &&
    templatePreset &&
    templatePreset.version !== appliedPresetVersion
  ) {
    setAppliedPresetVersion(templatePreset.version);
    const tpl = templatePreset.template;
    if (tpl) {
      setFields({
        name: tpl.name,
        title: tpl.title,
        roleDescription: tpl.roleDescription,
      });
      setTitleAuto(false);
      setStarterPrompts(toPromptRows(tpl.starterPrompts));
      setSelectedPersona(tpl.persona);
      setAvatar({ kind: "monogram", color: tpl.avatarColor });
      setAvatarTouched(true);
    } else {
      setFields({ name: "", title: "", roleDescription: "" });
      setTitleAuto(true);
      setStarterPrompts([]);
      setSelectedPersona(undefined);
      setAvatar({ kind: "monogram", color: "sky" });
      setAvatarTouched(false);
    }
    setTried(false);
  }

  // 新建：首字头像的底色按名字挑（改名就换色，直到用户自己选了头像）。
  const resolvedAvatar: AvatarDraft =
    !editing && !avatarTouched
      ? { kind: "monogram", color: colorFor(fields.name.trim() || "新") }
      : avatar;
  // 本地预览图用完就释放。
  useExternalConnection(
    resolvedAvatar.kind === "image" ? resolvedAvatar.previewUrl || null : null,
    (previewUrl) => () => {
      URL.revokeObjectURL(previewUrl);
    },
  );

  const suggestion = fields.roleDescription.trim() ? titleFromPurpose(fields.roleDescription) : "";
  const shownTitle = titleAuto ? suggestion : fields.title;
  const starterPromptValues: StarterPrompt[] = starterPrompts.map((row) => ({
    ...(row.tag.trim() ? { tag: row.tag.trim() } : {}),
    text: row.text,
  }));

  const issues = (): FieldErrors => {
    const parsed = profileFormSchema.safeParse({
      ...fields,
      title: shownTitle,
      starterPrompts: starterPromptValues,
    });
    if (parsed.success) return {};
    const out: FieldErrors = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path[0] as keyof FieldErrors;
      if (!out[key]) out[key] = issue.message;
    }
    return out;
  };
  const errors = tried ? issues() : {};

  const save = useMutation({
    mutationFn: async (): Promise<string> => {
      const values = withProfileDefaults({
        ...fields,
        title: shownTitle,
        visibility: "private",
        // 一律私有、内置机器人不发端点（存着的那个不是用户填的，DESIGN.md §46）。
        endpoint: agent && !agent.builtIn ? (agent.endpoint ?? "") : "",
        authValue: "",
        starterPrompts: starterPromptValues,
      });
      const nextStarterPrompts = values.starterPrompts ?? [];
      const existingStarterPrompts = normalizeStarterPrompts(
        agent?.starterPrompts,
      );
      const unchanged =
        agent &&
        values.name === agent.name &&
        values.title === agent.title &&
        values.roleDescription === agent.roleDescription &&
        sameStarterPrompts(nextStarterPrompts, existingStarterPrompts);
      const saved = agent
        ? unchanged
          ? agent
          : await update.mutateAsync({
              agentId: agent.id,
              input: agentInputFrom(values),
            })
        : await create.mutateAsync({
            ...agentInputFrom(values),
            ...(selectedPersona ? { persona: selectedPersona } : {}),
          });
      try {
        await saveAvatarDraft(client, saved.id, resolvedAvatar);
      } catch (failure) {
        // 机器人已经建好 / 改好了：只是头像没存上。新建时照样进去，提示在资料里再换。
        const reason = failure instanceof Error ? failure.message : "头像没能保存";
        if (!agent) {
          toast.error(`机器人建好了，但${reason.replace(/。$/, "")}——可以在机器人资料里再换。`);
          return saved.id;
        }
        // 编辑：名称这几格可能已经存上了，只差头像。抛给表单显示，并留着草稿让用户「重试」（审查 10-1）。
        throw new AvatarSaveError(reason);
      }
      return saved.id;
    },
    onSuccess: (agentId) => onSaved(agentId),
  });

  const submit = () => {
    if (save.isPending) return;
    if (Object.keys(issues()).length > 0) {
      setTried(true);
      return;
    }
    save.mutate();
  };
  const set = (key: keyof Fields, value: string) => setFields((current) => ({ ...current, [key]: value }));
  const updatePromptRow = (
    rowId: string,
    patch: Partial<Pick<StarterPromptRow, "tag" | "text">>,
  ) => {
    setStarterPrompts((current) =>
      current.map((row) => (row.id === rowId ? { ...row, ...patch } : row)),
    );
  };
  const removePromptRow = (rowId: string) => {
    setStarterPrompts((current) => current.filter((row) => row.id !== rowId));
  };
  const addPromptRow = () => {
    if (starterPrompts.length >= MAX_STARTER_PROMPTS) return;
    setStarterPrompts((current) => [
      ...current,
      { id: `sp-${nextPromptRowId++}`, tag: "自定义", text: "" },
    ]);
  };
  const ids = editing ? `bp-${agent?.id}` : "create-agent";
  const failure = save.error ? save.error.message : null;
  const avatarFailed = save.error instanceof AvatarSaveError;
  const noteId = (key: keyof FieldErrors) => `${ids}-${key}-note`;
  const statusText = save.isPending ? "保存中…" : save.isError ? "保存失败" : "";

  return (
    <form
      className={cn("bot-form", variant === "card" && "is-card")}
      data-testid="bot-profile-form"
      noValidate
      onKeyDown={(event) => {
        if (event.key === "Escape" && variant === "card") {
          event.preventDefault();
          onCancel();
        }
        // 输入框里按 Enter = 提交；「它做什么」（多行）里 Enter 换行；输入法确认字的 Enter 不算。
        if (event.key === "Enter" && !event.shiftKey && !isComposing(event) && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          submit();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="bot-form-fields">
        <div className="bot-form-field">
          <span className="bot-form-label">{"头像"}</span>
          <AvatarField
            agentId={agent?.id}
            allowPattern={editing}
            autoPicked={!editing && !avatarTouched}
            draft={resolvedAvatar}
            name={fields.name}
            onChange={(next) => {
              setAvatarTouched(true);
              setAvatar(next);
            }}
            seed={agent?.avatarSeed}
          />
        </div>
        <label className="bot-form-field" htmlFor={`${ids}-name`}>
          <span className="bot-form-label">{"名称"}</span>
          <Input
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={noteId("name")}
            autoComplete="off"
            autoFocus={autoFocus}
            id={`${ids}-name`}
            onChange={(event) => set("name", event.target.value)}
            placeholder={"给它起个名字"}
            ref={firstFieldRef}
            value={fields.name}
          />
          <FieldNote error={errors.name} id={noteId("name")} />
        </label>
        <label className="bot-form-field" htmlFor={`${ids}-title`}>
          <span className="bot-form-label">
            {"职责"}
            <span className="field-optional">{"显示在名字下面的一句话"}</span>
          </span>
          <Input
            aria-invalid={errors.title ? true : undefined}
            aria-describedby={noteId("title")}
            autoComplete="off"
            id={`${ids}-title`}
            onChange={(event) => {
              const next = event.target.value;
              setTitleAuto(next === "");
              set("title", next);
            }}
            placeholder={DEFAULT_BOT_TITLE}
            value={shownTitle}
          />
          <FieldNote
            error={errors.title}
            id={noteId("title")}
            hint={titleAuto ? (suggestion ? "按「它做什么」自动写的，可以改" : "不填就是「私人助手」") : undefined}
          />
        </label>
        <label className="bot-form-field" htmlFor={`${ids}-purpose`}>
          <span className="bot-form-label">
            {"它做什么"}
            <span className="field-optional">{"这就是它的提示词"}</span>
          </span>
          <Textarea
            aria-invalid={errors.roleDescription ? true : undefined}
            aria-describedby={noteId("roleDescription")}
            className={variant === "card" ? "min-h-36" : "min-h-24"}
            id={`${ids}-purpose`}
            onChange={(event) => set("roleDescription", event.target.value)}
            placeholder={`一两句话说清它负责什么、怎么回答。不写就是：${DEFAULT_PURPOSE}`}
            rows={variant === "card" ? 6 : 3}
            value={fields.roleDescription}
          />
          <FieldNote error={errors.roleDescription} id={noteId("roleDescription")} />
        </label>
        <div className="bot-form-field" data-testid="starter-prompts-section">
          <span className="bot-form-label">
            {"开场提问"}
            <span className="field-optional">{`（可选，最多 ${MAX_STARTER_PROMPTS} 条）`}</span>
          </span>
          <div className="bot-starter-prompts">
            {starterPrompts.map((row, index) => (
              <div
                className="bot-starter-prompt-row"
                data-testid={`starter-prompt-row-${index}`}
                key={row.id}
              >
                <input
                  aria-label={`第 ${index + 1} 条开场提问标签`}
                  className="bot-starter-prompt-tag"
                  maxLength={MAX_STARTER_PROMPT_TAG_LENGTH}
                  onChange={(event) =>
                    updatePromptRow(row.id, { tag: event.target.value })
                  }
                  placeholder="标签"
                  type="text"
                  value={row.tag}
                />
                <input
                  aria-describedby={noteId("starterPrompts")}
                  aria-invalid={
                    errors.starterPrompts && !row.text.trim() ? true : undefined
                  }
                  aria-label={`第 ${index + 1} 条开场提问内容`}
                  className="bot-starter-prompt-input"
                  maxLength={MAX_STARTER_PROMPT_TEXT_LENGTH}
                  onChange={(event) =>
                    updatePromptRow(row.id, { text: event.target.value })
                  }
                  placeholder="输入开场提问内容..."
                  type="text"
                  value={row.text}
                />
                <button
                  aria-label="删除提问"
                  className="bot-starter-prompt-remove"
                  onClick={() => removePromptRow(row.id)}
                  type="button"
                >
                  <IconX className="size-3.5" />
                </button>
              </div>
            ))}
            {starterPrompts.length < MAX_STARTER_PROMPTS ? (
              <button
                className="bot-starter-prompt-add"
                data-testid="add-starter-prompt-btn"
                onClick={addPromptRow}
                type="button"
              >
                <IconPlus className="size-3.5" />
                <span>{"添加开场提问"}</span>
              </button>
            ) : null}
          </div>
          <FieldNote
            error={errors.starterPrompts}
            hint={
              starterPrompts.length === 0
                ? "空聊天时会展示这些推荐提问；不填则使用默认推荐。"
                : undefined
            }
            id={noteId("starterPrompts")}
          />
        </div>
      </div>
      {failure ? (
        <div className="bot-form-error flex-wrap" data-testid="bot-profile-error" role="alert">
          <span className="min-w-0 flex-[1_1_14rem] break-words [overflow-wrap:anywhere]">
            {avatarFailed ? `资料已保存，但${failure.replace(/。$/, "")}。` : failure}
          </span>
          {avatarFailed ? (
            <Button
              data-testid="bot-profile-retry-avatar"
              onClick={() => submit()}
              size="sm"
              type="button"
              variant="outline"
            >
              {"重试保存头像"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {/* 审查 10-15：按钮里三段状态字只靠样式切换；给读屏一个只念当前状态的 live 区。 */}
      <span aria-live="polite" className="sr-only" data-testid="bot-profile-status">
        {statusText}
      </span>
      <div className={variant === "card" ? "bot-form-actions" : "bot-form-actions is-dialog"}>
        <Button onClick={onCancel} size={variant === "card" ? "sm" : "default"} type="button" variant="outline">
          {"取消"}
        </Button>
        <Button
          data-testid="bot-profile-submit"
          feedback={editing ? "save" : "create"}
          mutation={save}
          size={variant === "card" ? "sm" : "default"}
          type="submit"
        >
          {editing ? "保存" : "创建机器人"}
        </Button>
      </div>
    </form>
  );
}

/** 字段下面一行：错误（红）或提示（灰）。总占一行高，出错不顶动下面的格子。 */
function FieldNote({ error, hint, id }: { error?: string; hint?: string; id: string }) {
  // 审查 10-13：字段用 aria-describedby 指到这里，读屏能念出错误或说明。
  return (
    <span className={cn("bot-form-note", error && "is-error")} id={id} role={error ? "alert" : undefined}>
      {error ?? hint ?? "\u00a0"}
    </span>
  );
}

/** 名称这几格已存上、只有头像没存上：表单据此显示「重试保存头像」。 */
export class AvatarSaveError extends Error {
  override name = "AvatarSaveError";
}
