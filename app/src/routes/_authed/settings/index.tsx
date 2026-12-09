import { IconKeyboard } from "@tabler/icons-react";
import { createFileRoute } from "@tanstack/react-router";
import React, { useCallback, useRef, useState } from "react";
import {
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { AppearancePreferences } from "@/components/settings/appearance-preferences";
import { NotificationSettingsSection } from "@/components/settings/notification-settings";
import { PrivacyMaskPreference } from "@/components/settings/privacy-mask-preference";
import { ShowThinkingPreference } from "@/components/settings/show-thinking-preference";
import { SecurityAuditCard } from "@/components/settings/security-audit-card";
import {
  SettingsDialog,
  SettingsRow,
} from "@/components/settings/settings-primitives";
import { StandingInstructions } from "@/components/settings/standing-instructions";
import { Button } from "@/components/ui/button";
import {
  GlassSlideToConfirm,
  type GlassTabItem,
  GlassTabs,
} from "@/components/ui/liquid-glass";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import {
  resetVasoOpticsState,
  useOpticsActive,
  useVasoOptics,
  type VasoOpticsMode,
} from "@/components/ui/vaso-optics";
import { formatHotkey, HOTKEYS, SHELL_HOTKEYS } from "@/lib/hotkeys/hotkeys";
import { cn } from "@/lib/utils";

const ALL_HOTKEYS = [...HOTKEYS, ...SHELL_HOTKEYS];

const OPTICS_MODE_ITEMS: readonly GlassTabItem<VasoOpticsMode>[] = [
  { value: "crisp", label: "清透微折射", testId: "optics-mode-crisp" },
  { value: "vivid", label: "明显折射", testId: "optics-mode-vivid" },
  { value: "flat", label: "纯磨砂", testId: "optics-mode-flat" },
  { value: "none", label: "实色无折射", testId: "optics-mode-none" },
];

const DEPTH_MIN = 0.2;
const DEPTH_MAX = 2.4;

function OpticsTuningSection() {
  const [optics, setOptics] = useVasoOptics();
  const opticsActive = useOpticsActive();
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const depthPct = Math.max(
    0,
    Math.min(100, ((optics.depth - DEPTH_MIN) / (DEPTH_MAX - DEPTH_MIN)) * 100),
  );

  const applySliderClientX = useCallback(
    (clientX: number) => {
      const rect = sliderRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const ratio = Math.max(
        0,
        Math.min(1, (clientX - rect.left) / rect.width),
      );
      const nextDepth = Number(
        (DEPTH_MIN + ratio * (DEPTH_MAX - DEPTH_MIN)).toFixed(2),
      );
      setOptics({ depth: nextDepth });
    },
    [setOptics],
  );

  const dispersionOn = optics.dispersion > 0.04;

  return (
    <PageSection
      description={
        "微调 Vaso 超椭圆清透微折射、指针追光边与防误触重置，修改实时生效。"
      }
      title={"纯白玻璃光学微调"}
    >
      <div className="flex flex-col gap-3">
        <div
          className="optics-card lg-card lg-surface"
          data-surface="panel"
          data-testid="optics-tuning-card"
        >
          <div className="optics-setting-row">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-foreground">
                {"折射光学预设"}
              </div>
              <div className="text-xs text-muted-foreground">
                {opticsActive
                  ? "当前启用 Vaso 超椭圆 SDF 边缘折射（中央零畸变）。"
                  : "当前由实色材质 / Claude 暖纸 / 性能模式或无障碍偏好自动关闭折射。"}
              </div>
            </div>
            <span
              className={cn("lg-badge shrink-0", opticsActive && "ok")}
              data-testid="optics-active-badge"
            >
              {opticsActive ? "折射已激活" : "已自动降级"}
            </span>
          </div>

          <div className="optics-setting-row">
            <GlassTabs<VasoOpticsMode>
              ariaLabel="Vaso 折射光学预设"
              items={OPTICS_MODE_ITEMS}
              onValueChange={(mode) => setOptics({ mode })}
              value={optics.mode}
            />
          </div>

          <div className="optics-setting-row">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-foreground">
                {"指针追光镜面边"}
              </div>
              <div className="text-xs text-muted-foreground">
                {"玻璃边缘随光标位置呈现柔和镜面高光"}
              </div>
            </div>
            <Switch
              aria-label="指针追光镜面边"
              checked={optics.pointerLight}
              data-testid="optics-pointer-light-switch"
              onCheckedChange={(checked) =>
                setOptics({ pointerLight: checked })
              }
            />
          </div>

          <div className="optics-setting-row">
            <label className="flex cursor-pointer items-center gap-2.5">
              <input
                checked={dispersionOn}
                className="sr-only"
                data-testid="optics-dispersion-check"
                onChange={(event) =>
                  setOptics({ dispersion: event.target.checked ? 0.35 : 0 })
                }
                type="checkbox"
              />
              <span
                aria-hidden="true"
                className={cn("lg-check", dispersionOn && "on")}
              >
                <svg aria-hidden="true" fill="none" viewBox="0 0 16 16">
                  <path
                    d="M3.2 8.4 6.5 11.6 13 4.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-foreground">
                  {"开启微量边缘色散"}
                </div>
                <div className="text-xs text-muted-foreground">
                  {"默认关闭以保持纯白画面洁净"}
                </div>
              </div>
            </label>
          </div>

          <div className="optics-setting-row is-stack">
            <div className="flex items-center justify-between text-[12.5px]">
              <span className="font-semibold text-foreground">
                {"Vaso 折射深度"}
              </span>
              <span className="optics-kbd" data-testid="optics-depth-value">
                {optics.depth.toFixed(2)}
              </span>
            </div>
            <div
              aria-label="Vaso 折射深度"
              aria-valuemax={DEPTH_MAX}
              aria-valuemin={DEPTH_MIN}
              aria-valuenow={Number(optics.depth.toFixed(2))}
              className={cn("lg-slider", dragging && "dragging")}
              data-testid="optics-depth-slider"
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
                  event.preventDefault();
                  setOptics({
                    depth: Number(
                      Math.max(DEPTH_MIN, optics.depth - 0.05).toFixed(2),
                    ),
                  });
                } else if (
                  event.key === "ArrowRight" ||
                  event.key === "ArrowUp"
                ) {
                  event.preventDefault();
                  setOptics({
                    depth: Number(
                      Math.min(DEPTH_MAX, optics.depth + 0.05).toFixed(2),
                    ),
                  });
                } else if (event.key === "Home") {
                  event.preventDefault();
                  setOptics({ depth: DEPTH_MIN });
                } else if (event.key === "End") {
                  event.preventDefault();
                  setOptics({ depth: DEPTH_MAX });
                }
              }}
              onPointerCancel={() => {
                draggingRef.current = false;
                setDragging(false);
              }}
              onPointerDown={(event) => {
                draggingRef.current = true;
                setDragging(true);
                event.currentTarget.setPointerCapture?.(event.pointerId);
                applySliderClientX(event.clientX);
              }}
              onPointerMove={(event) => {
                if (draggingRef.current) applySliderClientX(event.clientX);
              }}
              onPointerUp={() => {
                draggingRef.current = false;
                setDragging(false);
              }}
              ref={sliderRef}
              role="slider"
              tabIndex={0}
            >
              <div className="lg-slider-track">
                <div
                  className="lg-slider-fill"
                  style={{ width: `${depthPct}%` }}
                />
              </div>
              <div
                className="lg-slider-thumb"
                data-surface="elevated"
                style={{ left: `${depthPct}%` }}
              />
            </div>
          </div>
        </div>

        <div
          className="optics-card lg-card lg-surface gap-3"
          data-surface="panel"
        >
          <div className="flex items-center justify-between gap-2">
            <strong className="text-[13.5px] font-semibold text-foreground">
              {"重置默认光学参数"}
            </strong>
            <span className="lg-badge warn">{"防误触"}</span>
          </div>
          <GlassSlideToConfirm
            ariaLabel="向右滑动确认重置光学参数"
            busyLabel="正在恢复默认…"
            doneLabel="✓ 已恢复默认光学参数"
            idleLabel="向右滑动确认重置"
            onConfirm={() => {
              resetVasoOpticsState();
              toast.success("已恢复默认清透微折射参数");
            }}
            variant="danger"
          />
        </div>
      </div>
    </PageSection>
  );
}

export const Route = createFileRoute("/_authed/settings/")({
  component: RouteComponent,
});

function RouteComponent() {
  const [keysOpen, setKeysOpen] = React.useState(false);

  return (
    <PageShell
      description={"外观与对话偏好保存在此浏览器，常驻指令跟随账号。"}
      title={"通用"}
    >
      <AppearancePreferences />
      <OpticsTuningSection />
      <PageSection
        description={"对话显示偏好与屏幕敏感信息遮罩，保存在此浏览器。"}
        title={"对话与隐私"}
      >
        <PageRows>
          <ShowThinkingPreference />
          <PrivacyMaskPreference />
        </PageRows>
      </PageSection>
      <StandingInstructions />
      <NotificationSettingsSection />
      <SecurityAuditCard />
      {/* 快捷键只读、不可改，收进一行，点开看全部（2026-10-12 精简）。 */}
      <PageSection description={"在 ChisaBot 任意位置可用。"} title={"快捷键"}>
        <PageRows>
          <SettingsRow
            description={`共 ${ALL_HOTKEYS.length} 个，不可修改。`}
            icon={IconKeyboard}
            kind="action"
            onClick={() => setKeysOpen(true)}
            settingItem="general.hotkeys"
            title="键盘快捷键"
            value="查看"
          />
        </PageRows>
      </PageSection>
      <SettingsDialog
        className="sm:max-w-lg"
        description="在 ChisaBot 任意位置可用，不支持自定义修改。"
        footer={
          <Button
            onClick={() => setKeysOpen(false)}
            type="button"
            variant="outline"
          >
            {"关闭"}
          </Button>
        }
        onOpenChange={setKeysOpen}
        open={keysOpen}
        title="键盘快捷键"
      >
        <div>
          {ALL_HOTKEYS.map((hotkey, index) => (
            <React.Fragment key={hotkey.id}>
              <div className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm">{hotkey.label}</div>
                  <div className="text-muted-foreground text-xs">
                    {hotkey.description}
                  </div>
                </div>
                <span className="flex shrink-0 gap-1">
                  {formatHotkey(hotkey.combo).map((part) => (
                    <kbd
                      className="rounded-md border bg-muted px-1.5 py-0.5 font-sans text-muted-foreground text-xs"
                      key={part}
                    >
                      {part}
                    </kbd>
                  ))}
                </span>
              </div>
              {index !== ALL_HOTKEYS.length - 1 && <Separator />}
            </React.Fragment>
          ))}
        </div>
      </SettingsDialog>
    </PageShell>
  );
}
