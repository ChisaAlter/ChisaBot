import { IconChevronRight, IconExternalLink, IconEye, IconEyeOff } from "@tabler/icons-react";
import { Link, type LinkProps } from "@tanstack/react-router";
import type * as React from "react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { useSegmentedKeys } from "@/components/ui/segmented";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { useGuardedOpenChange } from "@/components/ui/unsaved-guard";
import { cn } from "@/lib/utils";

export type { StatusTone };

/** 统一设置状态胶囊，替代散落的 magpie-badge / device-cap-chip 与硬编码圆角 span。 */
export function StatusPill({
  tone = "neutral",
  dot = false,
  children,
  className,
  ...rest
}: {
  tone?: StatusTone;
  dot?: boolean;
  children: React.ReactNode;
  className?: string;
} & Omit<React.ComponentPropsWithoutRef<"span">, "children" | "className">) {
  return (
    <StatusBadge
      className={cn("settings-status-pill", `is-${tone}`, className)}
      dot={dot}
      size="sm"
      tone={tone}
      {...rest}
    >
      {children}
    </StatusBadge>
  );
}

export type SettingsTabItem<T extends string> = {
  id: T;
  label: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
  testId?: string;
};

/** 基于 `.sg-segmented` + `useSegmentedKeys` 的标准分段切换控件，支持完整方向键与窄屏横滑不溢出。 */
export function SettingsTabs<T extends string>({
  value,
  onChange,
  items,
  ariaLabel,
  className,
  disabled = false,
}: {
  value: T;
  onChange: (next: T) => void;
  items: readonly SettingsTabItem<T>[];
  ariaLabel: string;
  className?: string;
  disabled?: boolean;
}) {
  const values = items.map((item) => item.id);
  const keys = useSegmentedKeys({
    value,
    values,
    onChange,
    disabled,
  });

  return (
    <div className={cn("settings-tabs-bar", className)}>
      <div
        aria-label={ariaLabel}
        className="sg-segmented"
        data-surface="inset"
        ref={keys.groupRef}
        role="tablist"
        {...keys.groupProps}
      >
        {items.map((item) => {
          const active = item.id === value;
          return (
            <button
              aria-selected={active}
              className="sg-segmented-item"
              data-testid={item.testId}
              disabled={disabled || item.disabled}
              key={item.id}
              onClick={() => onChange(item.id)}
              role="tab"
              tabIndex={keys.itemTabIndex(item.id)}
              type="button"
            >
              <span>{item.label}</span>
              {item.badge !== undefined ? item.badge : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

type SettingsRowBase = {
  icon?: React.ComponentType<{ className?: string }>;
  media?: React.ReactNode;
  title: React.ReactNode;
  badge?: React.ReactNode;
  description?: React.ReactNode;
  descriptionClassName?: string;
  footer?: React.ReactNode;
  variant?: "default" | "outline" | "muted";
  size?: "sm" | "default";
  settingItem?: string;
  id?: string;
  testId?: string;
  className?: string;
};

export type SettingsRowProps = SettingsRowBase &
  (
    | {
        kind: "toggle";
        checked: boolean;
        onCheckedChange: (next: boolean) => void;
        disabled?: boolean;
        switchLabel?: string;
        status?: React.ReactNode;
      }
    | {
        kind: "action";
        value?: React.ReactNode;
        onClick?: () => void;
        linkProps?: LinkProps;
        href?: string;
        disabled?: boolean;
      }
    | {
        kind: "info";
        value?: React.ReactNode;
      }
    | {
        kind: "control";
        actions?: React.ReactNode;
      }
  );

/**
 * 统一设置行（chisabot-screen-layout Procedure 2 & 3）：
 * - toggle：右侧即时 Switch，无保存按钮；
 * - action：整行可点（button / Link / a）+ 摘要 + Chevron；
 * - info：只读摘要，无 Chevron；
 * - control：自定义单控件或通过 footer 承载多控件组。
 */
export function SettingsRow(props: SettingsRowProps) {
  const {
    icon: Icon,
    media,
    title,
    badge,
    description,
    descriptionClassName,
    footer,
    variant = "default",
    size = "sm",
    settingItem,
    id,
    testId,
    className,
  } = props;

  const mediaNode = media ?? (Icon ? (
    <ItemMedia variant="icon">
      <Icon />
    </ItemMedia>
  ) : null);

  let render: React.ComponentProps<typeof Item>["render"];
  let actionsNode: React.ReactNode = null;

  if (props.kind === "action") {
    if (props.linkProps) {
      render = <Link {...props.linkProps} />;
    } else if (props.href) {
      const externalHref = props.href;
      render = (itemProps) => (
        <a
          {...(itemProps as React.AnchorHTMLAttributes<HTMLAnchorElement>)}
          href={externalHref}
          rel="noopener noreferrer"
          target="_blank"
        >
          {itemProps.children}
        </a>
      );
    } else if (props.onClick) {
      render = (
        <button
          disabled={props.disabled}
          onClick={props.onClick}
          type="button"
        />
      );
    }
    actionsNode = (
      <ItemActions className="shrink-0">
        {props.value ? (
          <span className="settings-inline-summary">{props.value}</span>
        ) : null}
        {props.href ? (
          <IconExternalLink
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        ) : (
          <IconChevronRight
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        )}
      </ItemActions>
    );
  } else if (props.kind === "toggle") {
    actionsNode = (
      <ItemActions className="shrink-0">
        {props.status}
        <Switch
          aria-label={
            props.switchLabel ?? (typeof title === "string" ? title : undefined)
          }
          checked={props.checked}
          disabled={props.disabled}
          onCheckedChange={props.onCheckedChange}
        />
      </ItemActions>
    );
  } else if (props.kind === "info") {
    actionsNode = props.value ? (
      <ItemActions className="shrink-0">
        <span className="settings-inline-summary">{props.value}</span>
      </ItemActions>
    ) : null;
  } else if (props.kind === "control") {
    actionsNode = props.actions ? (
      <ItemActions className="shrink-0">{props.actions}</ItemActions>
    ) : null;
  }

  return (
    <Item
      className={className}
      data-setting-item={settingItem}
      data-testid={testId}
      id={id}
      render={render}
      size={size}
      variant={variant}
    >
      {mediaNode}
      <ItemContent>
        <ItemTitle>
          {badge ? (
            <>
              <span>{title}</span>
              {badge}
            </>
          ) : (
            title
          )}
        </ItemTitle>
        {description ? (
          <ItemDescription className={descriptionClassName}>
            {description}
          </ItemDescription>
        ) : null}
      </ItemContent>
      {actionsNode}
      {footer ? <ItemFooter>{footer}</ItemFooter> : null}
    </Item>
  );
}

/**
 * 统一设置弹窗（chisabot-screen-layout Procedure 5）：
 * 自动接入未保存离开拦截、保证 form 收缩链 `flex min-h-0 flex-1 flex-col overflow-hidden`，
 * 以及 `DialogHeader` / `DialogBody className="mt-4"` / `DialogFooter className="mt-4"`。
 */
export function SettingsDialog({
  open,
  onOpenChange,
  dirty = false,
  title,
  description,
  error,
  children,
  footer,
  onSubmit,
  className,
  testId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dirty?: boolean;
  title: React.ReactNode;
  description?: React.ReactNode;
  error?: string | null;
  children: React.ReactNode;
  footer?: React.ReactNode;
  onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void;
  className?: string;
  testId?: string;
}) {
  const guardedOnOpenChange = useGuardedOpenChange(dirty, onOpenChange);

  const body = (
    <>
      <DialogBody className="mt-4">
        {error ? (
          <p
            className="rounded-lg bg-destructive/10 px-3 py-2 text-destructive text-sm"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        {children}
      </DialogBody>
      {footer ? <DialogFooter className="mt-4">{footer}</DialogFooter> : null}
    </>
  );

  return (
    <Dialog onOpenChange={guardedOnOpenChange} open={open}>
      <DialogContent className={className} data-testid={testId}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : null}
        </DialogHeader>
        {onSubmit ? (
          <form
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            noValidate
            onSubmit={onSubmit}
          >
            {body}
          </form>
        ) : (
          body
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * 密钥 / 令牌专用只写输入框：默认掩码显示并标 `data-private=""` 响应隐私遮罩模式，
 * 仅允许查看用户本地刚刚键入的草稿明文。
 */
export function SecretInput({
  className,
  disabled,
  ...props
}: Omit<React.ComponentProps<typeof Input>, "type">) {
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="relative flex w-full items-center">
      <Input
        autoComplete="new-password"
        className={cn("pr-10", className)}
        data-private=""
        disabled={disabled}
        spellCheck={false}
        type={revealed ? "text" : "password"}
        {...props}
      />
      <Button
        aria-label={revealed ? "隐藏输入内容" : "显示输入内容"}
        className="absolute right-1.5 text-muted-foreground"
        disabled={disabled}
        onClick={() => setRevealed((prev) => !prev)}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        {revealed ? <IconEyeOff className="size-4" /> : <IconEye className="size-4" />}
      </Button>
    </div>
  );
}

export type ModelIdOption = {
  id: string;
  label?: string;
};

/** 支持手动输入任意模型 ID，也支持从网关目录检索并选取已知模型。 */
export function ModelIdCombobox({
  id,
  value,
  onChange,
  options,
  placeholder = "例如 claude-sonnet-4",
  disabled,
  testId,
  className,
  open,
  onOpenChange,
  ariaDescribedBy,
  ariaInvalid,
  footer,
}: {
  id?: string;
  value: string;
  onChange: (next: string) => void;
  options: readonly ModelIdOption[];
  placeholder?: string;
  disabled?: boolean;
  testId?: string;
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  ariaDescribedBy?: string;
  ariaInvalid?: boolean;
  footer?: React.ReactNode;
}) {
  const items = options.map((item) => item.id);
  const labels = new Map(options.map((item) => [item.id, item.label]));

  return (
    <Combobox
      disabled={disabled}
      filter={(item, query) => {
        const needle = query.trim().toLowerCase();
        if (!needle) return true;
        return (
          item.toLowerCase().includes(needle) ||
          (labels.get(item)?.toLowerCase().includes(needle) ?? false)
        );
      }}
      inputValue={value}
      items={items}
      onInputValueChange={(nextInput, details) => {
        if (
          details.reason === "input-change" ||
          details.reason === "input-clear" ||
          details.reason === "clear-press"
        ) {
          onChange(nextInput);
        }
      }}
      onOpenChange={onOpenChange}
      onValueChange={(picked) => {
        if (typeof picked === "string") onChange(picked);
      }}
      open={open}
      value={value || null}
    >
      <ComboboxInput
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        className={cn("w-full font-mono", className)}
        data-testid={testId}
        disabled={disabled}
        id={id}
        placeholder={placeholder}
        showClear={Boolean(value)}
        showTrigger={items.length > 0}
        spellCheck={false}
      />
      {items.length > 0 ? (
        <ComboboxContent>
          <ComboboxEmpty>{"未匹配到目录模型，将按手动输入 ID 生效"}</ComboboxEmpty>
          <ComboboxList>
            {(item: string) => {
              const label = labels.get(item);
              return (
                <ComboboxItem key={item} value={item}>
                  <span className="truncate font-mono text-xs">{item}</span>
                  {label && label !== item ? (
                    <span className="ml-auto truncate text-muted-foreground text-xs">
                      {label}
                    </span>
                  ) : null}
                </ComboboxItem>
              );
            }}
          </ComboboxList>
          {footer ? (
            <div className="border-t border-border/60 bg-muted/40 px-3 py-1.5 text-muted-foreground text-xs">
              {footer}
            </div>
          ) : null}
        </ComboboxContent>
      ) : null}
    </Combobox>
  );
}
