import { IconLoader2, IconRefresh } from "@tabler/icons-react";
import {
  ModelIdCombobox,
  type ModelIdOption,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import type { DiscoveredModelItem } from "@/lib/model-settings/mutations";

export type ModelDiscoveryStatus =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "loaded"; count: number }
  | { kind: "empty"; message: string }
  | { kind: "error"; message: string };

export function ModelDiscoveryField({
  id,
  label = "模型 ID",
  value,
  onChange,
  placeholder = "搜索或输入模型 ID",
  description,
  error,
  disabled = false,
  discovering = false,
  onDiscover,
  discoveredModels,
  discoveryStatus,
  comboboxOpen,
  onComboboxOpenChange,
  testIdPrefix = "model-discovery",
}: {
  id: string;
  label?: string;
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  description?: string;
  error?: string;
  disabled?: boolean;
  discovering?: boolean;
  onDiscover: () => void;
  discoveredModels: readonly DiscoveredModelItem[];
  discoveryStatus: ModelDiscoveryStatus;
  comboboxOpen?: boolean;
  onComboboxOpenChange?: (open: boolean) => void;
  testIdPrefix?: string;
}) {
  const options: ModelIdOption[] = discoveredModels.map((item) => ({
    id: item.id,
    label: item.label && item.label !== item.id ? item.label : undefined,
  }));
  const helpId = `${id}-help`;

  return (
    <Field data-invalid={Boolean(error)}>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <Button
          className="h-7 rounded-full px-3 text-xs"
          data-testid={`${testIdPrefix}-fetch`}
          disabled={disabled || discovering}
          onClick={onDiscover}
          size="xs"
          type="button"
          variant="outline"
        >
          {discovering ? (
            <IconLoader2 className="size-3.5 animate-spin" />
          ) : (
            <IconRefresh className="size-3.5" />
          )}
          <span>{discovering ? "获取中…" : "获取模型列表"}</span>
        </Button>
      </div>

      <ModelIdCombobox
        ariaDescribedBy={description ? helpId : undefined}
        ariaInvalid={Boolean(error)}
        disabled={disabled}
        footer={
          options.length > 0
            ? `已从接口获取 ${options.length} 个可用模型，也可直接输入自定义模型 ID`
            : undefined
        }
        id={id}
        onChange={onChange}
        onOpenChange={onComboboxOpenChange}
        open={comboboxOpen}
        options={options}
        placeholder={placeholder}
        testId={`${testIdPrefix}-input`}
        value={value}
      />

      {discoveryStatus.kind === "loaded" ? (
        <p
          className="text-muted-foreground text-xs"
          data-testid={`${testIdPrefix}-status`}
          role="status"
        >
          {`已获取 ${discoveryStatus.count} 个可用模型，可下拉选择或直接输入自定义模型 ID。`}
        </p>
      ) : null}

      {discoveryStatus.kind === "empty" ? (
        <p
          className="text-amber-600 text-xs dark:text-amber-400"
          data-testid={`${testIdPrefix}-empty`}
          role="status"
        >
          {discoveryStatus.message}
        </p>
      ) : null}

      {discoveryStatus.kind === "error" ? (
        <p
          className="break-words text-destructive text-xs [overflow-wrap:anywhere]"
          data-testid={`${testIdPrefix}-error`}
          role="alert"
        >
          {discoveryStatus.message}
        </p>
      ) : null}

      {description && discoveryStatus.kind === "idle" ? (
        <FieldDescription id={helpId}>{description}</FieldDescription>
      ) : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </Field>
  );
}
