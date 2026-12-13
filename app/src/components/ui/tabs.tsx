import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * 共享规范选项卡原语（基于 `@base-ui/react/tabs`）。
 *
 * 自动提供 roving `tabIndex`、方向键 / Home / End 导航、`aria-selected`、
 * `aria-controls` ↔ `role="tabpanel"` / `aria-labelledby` 语义绑定，同时透传
 * `data-active="true"` 兼容全站既有样式选择器。
 */
export function Tabs({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      className={className}
      data-slot="tabs"
      {...props}
    />
  );
}

export function TabsList({
  activateOnFocus = true,
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      activateOnFocus={activateOnFocus}
      className={className}
      data-slot="tabs-list"
      {...props}
    />
  );
}

export function TabsTrigger({
  className,
  render,
  ...props
}: ComponentProps<typeof TabsPrimitive.Tab>) {
  return (
    <TabsPrimitive.Tab
      className={className}
      data-slot="tabs-trigger"
      render={
        render ??
        ((tabProps, state) => (
          <button
            {...tabProps}
            data-active={state.active ? "true" : undefined}
            type="button"
          />
        ))
      }
      {...props}
    />
  );
}

export interface TabsContentProps
  extends ComponentProps<typeof TabsPrimitive.Panel> {
  /**
   * 响应式多列布局（桌面同时展示全部面板、移动端靠媒体查询切换）配合 `keepMounted` 使用时，
   * 剥离原生 `hidden` 属性交由 CSS 媒体查询控制显示，同时保留 `role="tabpanel"` 与 `aria-labelledby`。
   */
  preserveVisibility?: boolean;
}

export function TabsContent({
  className,
  keepMounted,
  preserveVisibility = false,
  render,
  ...props
}: TabsContentProps) {
  return (
    <TabsPrimitive.Panel
      className={cn(className)}
      data-slot="tabs-content"
      keepMounted={keepMounted || preserveVisibility}
      render={
        render ??
        (preserveVisibility
          ? (panelProps) => {
              const { hidden: _hidden, ...rest } = panelProps;
              return <div {...rest} />;
            }
          : undefined)
      }
      {...props}
    />
  );
}

export { TabsContent as TabsPanel, TabsTrigger as TabsTab };
