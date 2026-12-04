import { IconKeyboard } from "@tabler/icons-react";
import { createFileRoute } from "@tanstack/react-router";
import React from "react";
import {
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { AppearancePreferences } from "@/components/settings/appearance-preferences";
import { NotificationSettingsSection } from "@/components/settings/notification-settings";
import { PrivacyMaskPreference } from "@/components/settings/privacy-mask-preference";
import { SecurityAuditCard } from "@/components/settings/security-audit-card";
import { SimpleModePreference } from "@/components/settings/simple-mode-preference";
import { StandingInstructions } from "@/components/settings/standing-instructions";
import { SettingsDialog, SettingsRow } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { formatHotkey, HOTKEYS, SHELL_HOTKEYS } from "@/lib/hotkeys/hotkeys";

const ALL_HOTKEYS = [...HOTKEYS, ...SHELL_HOTKEYS];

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
      <PageSection
        description={"精简双栏界面与屏幕敏感信息遮罩，保存在此浏览器。"}
        title={"对话与隐私"}
      >
        <PageRows>
          <SimpleModePreference />
          <Separator />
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
