import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { cn } from "@/lib/utils";

/**
 * 全站唯一液态凝胶开关（对齐 v9.3 `.lg-switch` 视觉与按压拉伸规范）：
 * - `size="default"`：`44×24px` 胶囊轨道 + `18×18px` 拇指（按下凝胶拉伸至 `24px`，开启位移 `20px`）；
 * - `size="sm"`：`36×20px` 紧凑胶囊轨道 + `14×14px` 拇指；
 * - 完整保留 `@base-ui/react/switch` 的 `role="switch"`、`aria-checked`、`data-checked` 与键盘 `:focus-visible` 外环。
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
        "lg-switch peer group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full border outline-none transition-[background-color,border-color,box-shadow] duration-200 ease-[var(--ease-out)] after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)] aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-[size=default]:h-[24px] data-[size=default]:w-[44px] data-[size=sm]:h-[20px] data-[size=sm]:w-[36px] dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      data-size={size}
      data-slot="switch"
      {...props}
    >
      <SwitchPrimitive.Thumb
        className="lg-switch-thumb pointer-events-none block rounded-full ring-0 motion-reduce:transition-none"
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
