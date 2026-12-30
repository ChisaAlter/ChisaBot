import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { cn } from "@/lib/utils";

/**
 * 全站唯一 Switch 原语（样式唯一定义在此处，无祖先作用域覆写、无平行 CSS 规则）：
 * - 统一尺寸档位：轨道 44×24px（高度取 `--ctl-2xs`），圆角 `--r-pill`，拇指 18×18px 正圆；
 * - 水平位移 = 轨道宽 − 2×外边距 − 拇指宽（3px 外边距 = 1px 边框 + 2px 内边距），垂直由 flex `items-center` 居中；
 * - `size` 仅为旧调用点类型兼容保留，所有实例渲染同一尺寸档位，避免同组件尺寸分叉；
 * - 完整保留 `@base-ui/react/switch` 的 `role="switch"`、`aria-checked` 与 `data-checked`/`data-unchecked` 状态属性。
 */
function Switch({
  className,
  size = "default",
  ...props
}: SwitchPrimitive.Root.Props & {
  size?: "sm" | "default";
}) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        "peer group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-[var(--r-pill)] border bg-[var(--inset)] p-[2px] [--sw-h:var(--ctl-2xs)] [--sw-inset:3px] [--sw-thumb:18px] [--sw-w:44px] h-[var(--sw-h)] w-[var(--sw-w)] outline-none transition-[background-color,border-color,box-shadow] duration-200 ease-[var(--ease-out)] after:absolute after:-inset-x-3 after:-inset-y-2 border-[var(--glass-border-strong)] data-checked:border-[var(--accent)] data-checked:bg-[var(--accent)] data-unchecked:border-[var(--glass-border-strong)] data-unchecked:bg-[var(--inset)] aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      data-size={size}
      data-slot="switch"
      {...props}
    >
      <SwitchPrimitive.Thumb
        className="pointer-events-none block h-[var(--sw-thumb)] w-[var(--sw-thumb)] shrink-0 rounded-[var(--r-pill)] border border-[var(--control-border)] bg-[var(--ink-on-accent)] shadow-[var(--shadow-1)] ring-0 transition-transform duration-200 ease-[var(--ease-out)] group-data-checked/switch:translate-x-[calc(var(--sw-w)-var(--sw-inset)-var(--sw-inset)-var(--sw-thumb))] group-data-unchecked/switch:translate-x-0 motion-reduce:transition-none"
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
