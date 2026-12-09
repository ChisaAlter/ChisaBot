import {
  IconArrowBackUp,
  IconKey,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import {
  describePooledKeyHealth,
  type PooledApiKeyProjection,
  type PooledKeyDraft,
  type PooledKeyFieldErrors,
  pooledKeyDraftKey,
} from "@/lib/model-settings/form";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";
import { SecretInput, SettingsDialog, StatusPill } from "./settings-primitives";

export type PooledApiKeysSectionProps = {
  entries: PooledKeyDraft[];
  projections: readonly PooledApiKeyProjection[];
  errors?: Record<string, PooledKeyFieldErrors>;
  disabled: boolean;
  onAdd: () => void;
  onChangeLabel: (key: string, label: string) => void;
  onChangeSecret: (key: string, value: string) => void;
  onToggleRemove: (id: string, removed: boolean) => void;
  onRemoveNew: (clientKey: string) => void;
};

function PooledKeyHealthBadge({
  projection,
}: {
  projection: PooledApiKeyProjection;
}) {
  const cooldownTarget = !projection.healthy ? projection.cooldownUntil : null;
  const now = useNow(cooldownTarget !== null && cooldownTarget > Date.now());
  const health = describePooledKeyHealth(
    projection,
    cooldownTarget !== null ? now : Date.now(),
  );

  return (
    <span title={health.detail}>
      <StatusPill dot tone={health.tone}>
        {health.label}
      </StatusPill>
    </span>
  );
}

/** 模型主连接配置旁的备选 API Key 池（粘性故障转移）管理列表，所有密钥默认掩码保护。 */
export function PooledApiKeysSection({
  entries,
  projections,
  errors,
  disabled,
  onAdd,
  onChangeLabel,
  onChangeSecret,
  onToggleRemove,
  onRemoveNew,
}: PooledApiKeysSectionProps) {
  const projectionsById = new Map(
    projections.map((item) => [item.id, item] as const),
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted-foreground text-xs leading-relaxed">
          {
            "当前密钥触发限流（429）或鉴权/服务异常时自动切换至健康备选 Key，冷却期结束后恢复；不添加则仅使用主 API Key。"
          }
        </p>
        <Button
          disabled={disabled}
          onClick={onAdd}
          size="sm"
          type="button"
          variant="outline"
        >
          <IconPlus />
          {"添加备选 Key"}
        </Button>
      </div>

      {entries.length === 0 ? (
        <p className="py-2 text-muted-foreground text-xs">
          {"暂未配置备选 API Key，需要故障转移时可点击「添加备选 Key」。"}
        </p>
      ) : (
        <div className="space-y-3">
          {entries.map((entry) => {
            const entryKey = pooledKeyDraftKey(entry);
            const entryErrors = errors?.[entryKey];
            const projection =
              entry.kind === "existing"
                ? projectionsById.get(entry.id)
                : undefined;
            const removed = entry.kind === "existing" && entry.removed;
            const labelInputId = `pooled-key-label-${entryKey}`;
            const secretInputId = `pooled-key-secret-${entryKey}`;

            return (
              <Item
                className={cn(
                  "flex-col items-stretch gap-3",
                  removed && "opacity-65",
                )}
                key={entryKey}
                size="sm"
                variant="muted"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <ItemContent>
                    <ItemTitle className="flex-wrap">
                      <IconKey
                        aria-hidden
                        className="size-4 text-muted-foreground"
                      />
                      {entry.kind === "existing" ? (
                        <>
                          <span>{entry.label.trim() || "未命名备选 Key"}</span>
                          <span
                            className="font-mono text-muted-foreground text-xs"
                            data-private=""
                          >
                            {entry.id}
                          </span>
                          {projection ? (
                            <PooledKeyHealthBadge projection={projection} />
                          ) : null}
                          {removed ? (
                            <StatusPill tone="danger">
                              {"保存后移除"}
                            </StatusPill>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <StatusPill tone="accent">{"新增"}</StatusPill>
                          <span>{entry.label.trim() || "未命名备选 Key"}</span>
                        </>
                      )}
                    </ItemTitle>
                    {removed ? (
                      <ItemDescription>
                        {"将在保存设置后从密钥池中移除。"}
                      </ItemDescription>
                    ) : null}
                  </ItemContent>

                  <ItemActions className="shrink-0">
                    {entry.kind === "existing" ? (
                      removed ? (
                        <Button
                          disabled={disabled}
                          onClick={() => onToggleRemove(entry.id, false)}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          <IconArrowBackUp />
                          {"撤销移除"}
                        </Button>
                      ) : (
                        <Button
                          aria-label={`移除备选 Key「${entry.label.trim() || entry.id}」`}
                          disabled={disabled}
                          onClick={() => onToggleRemove(entry.id, true)}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          <IconTrash />
                          {"移除"}
                        </Button>
                      )
                    ) : (
                      <Button
                        aria-label={`删除新增备选 Key「${entry.label.trim() || entry.clientKey}」`}
                        disabled={disabled}
                        onClick={() => onRemoveNew(entry.clientKey)}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        <IconTrash />
                        {"删除"}
                      </Button>
                    )}
                  </ItemActions>
                </div>

                {removed ? null : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field data-invalid={Boolean(entryErrors?.label)}>
                      <FieldLabel htmlFor={labelInputId}>{"别名"}</FieldLabel>
                      <Input
                        aria-invalid={Boolean(entryErrors?.label)}
                        disabled={disabled}
                        id={labelInputId}
                        onChange={(event) =>
                          onChangeLabel(entryKey, event.target.value)
                        }
                        placeholder="例如：备用通道 1"
                        value={entry.label}
                      />
                      <FieldError>{entryErrors?.label}</FieldError>
                    </Field>
                    <Field data-invalid={Boolean(entryErrors?.apiKey)}>
                      <FieldLabel htmlFor={secretInputId}>
                        {entry.kind === "existing" ? "更换密钥" : "API Key"}
                      </FieldLabel>
                      <SecretInput
                        aria-invalid={Boolean(entryErrors?.apiKey)}
                        className="font-mono"
                        disabled={disabled}
                        id={secretInputId}
                        onChange={(event) =>
                          onChangeSecret(entryKey, event.target.value)
                        }
                        placeholder={
                          entry.kind === "existing"
                            ? entry.hasApiKey
                              ? "留空保持原密钥"
                              : "尚未保存密钥，请填写 API Key"
                            : "输入此备选 Key 的 API Key"
                        }
                        value={
                          entry.kind === "existing"
                            ? entry.newApiKey
                            : entry.apiKey
                        }
                      />
                      <FieldError>{entryErrors?.apiKey}</FieldError>
                    </Field>
                  </div>
                )}
              </Item>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 备选 API Key 池弹窗：汇总展示已保存条目与健康状态，按需展开新增或更换密钥。 */
export function PooledApiKeysDialog({
  open,
  onOpenChange,
  dirty,
  saving,
  error,
  onSave,
  ...sectionProps
}: PooledApiKeysSectionProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dirty: boolean;
  saving: boolean;
  error?: string | null;
  onSave: () => Promise<void>;
}) {
  return (
    <SettingsDialog
      className="sm:max-w-xl"
      description="配置粘性故障转移密钥池；所有密钥仅加密落库并在输入时默认掩码保护。"
      dirty={dirty}
      error={error}
      footer={
        <>
          <Button
            disabled={saving}
            onClick={() => onOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            data-testid="pooled-keys-save"
            disabled={saving || sectionProps.disabled}
            onClick={() => void onSave()}
            type="button"
          >
            {saving ? "保存中…" : "保存密钥池"}
          </Button>
        </>
      }
      onOpenChange={onOpenChange}
      open={open}
      testId="pooled-keys-dialog"
      title="备选 API Key 池（粘性故障转移）"
    >
      <PooledApiKeysSection {...sectionProps} />
    </SettingsDialog>
  );
}
