import { useState } from "react";
import { PageSection } from "@/components/layout/page-shell";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import {
  disableTwoFactor,
  enableTwoFactor,
  regenerateBackupCodes,
  verifyTotpCode,
} from "@/lib/auth/client";

function secretFromTotpUri(totpURI: string): string {
  try {
    return new URL(totpURI).searchParams.get("secret") ?? totpURI;
  } catch {
    return totpURI;
  }
}

export function TwoFactorSection({
  enabled,
  onChanged,
  enable = enableTwoFactor,
  verify = verifyTotpCode,
  disable = disableTwoFactor,
  regenerate = regenerateBackupCodes,
}: {
  enabled: boolean;
  onChanged: () => void;
  enable?: typeof enableTwoFactor;
  verify?: typeof verifyTotpCode;
  disable?: typeof disableTwoFactor;
  regenerate?: typeof regenerateBackupCodes;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [setup, setSetup] = useState<{
    totpURI: string;
    backupCodes: string[];
  } | null>(null);
  const [code, setCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);

  async function startEnable() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const result = await enable(password || undefined);
      if (!result?.totpURI) throw new Error("未能生成两步验证密钥，请重试。");
      setSetup({
        totpURI: result.totpURI,
        backupCodes: result.backupCodes ?? [],
      });
      setPassword("");
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : "启用两步验证失败，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }

  async function confirmEnable() {
    if (busy || !code.trim()) return;
    setError(null);
    setBusy(true);
    try {
      await verify(code.trim());
      setSetup(null);
      setCode("");
      toast.success("两步验证已启用。");
      onChanged();
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : "验证码校验失败，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    if (busy) return;
    const ok = await confirmDialog({
      title: "关闭两步验证？",
      description:
        "关闭后登录只需要密码。已生成的备份码会同时失效，之后可以重新启用。",
      confirmLabel: "关闭两步验证",
      destructive: true,
    });
    if (!ok) return;
    setError(null);
    setBusy(true);
    try {
      await disable(password || undefined);
      setPassword("");
      setBackupCodes(null);
      toast.success("两步验证已关闭。");
      onChanged();
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : "关闭两步验证失败，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }

  async function refreshBackupCodes() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const result = await regenerate(password || undefined);
      setBackupCodes(result?.backupCodes ?? []);
      setPassword("");
      toast.success("已生成新的备份码，旧备份码已失效。");
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : "生成备份码失败，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageSection
      description="使用身份验证器（TOTP）在密码之外增加一层保护。启用后会生成一次性备份码，用于丢失设备时登录。"
      id="account-two-factor"
      settingItem="account.two-factor"
      title="两步验证 (2FA)"
    >
      <div className="flex flex-col gap-3" data-testid="two-factor-section">
        <SettingsRow
          kind="control"
          description={
            enabled
              ? "已启用：登录时除密码外还需要输入身份验证器中的 6 位验证码。"
              : "未启用：登录只需要密码。建议管理员账号开启。"
          }
          title={enabled ? "两步验证已启用" : "两步验证未启用"}
          actions={
            <span
              className="text-sm font-medium"
              data-testid="two-factor-status"
            >
              {enabled ? "已启用" : "未启用"}
            </span>
          }
        />

        {setup ? (
          <div
            className="flex flex-col gap-3 rounded-xl border border-border/70 bg-muted/30 p-4"
            data-testid="two-factor-setup"
          >
            <p className="text-sm">
              {
                "在身份验证器 App 中添加以下密钥（或手动输入），然后输入生成的 6 位验证码完成启用。"
              }
            </p>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">{"密钥"}</span>
              <code
                className="break-all rounded-lg bg-background/70 px-3 py-2 font-mono text-sm"
                data-testid="two-factor-secret"
              >
                {secretFromTotpUri(setup.totpURI)}
              </code>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                {"otpauth 链接"}
              </span>
              <code className="break-all rounded-lg bg-background/70 px-3 py-2 font-mono text-xs">
                {setup.totpURI}
              </code>
            </div>
            {setup.backupCodes.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">
                  {"备份码（每个只能使用一次，请立即保存）"}
                </span>
                <div
                  className="grid grid-cols-2 gap-1 rounded-lg bg-background/70 px-3 py-2 font-mono text-xs"
                  data-testid="two-factor-backup-codes"
                >
                  {setup.backupCodes.map((backupCode) => (
                    <span key={backupCode}>{backupCode}</span>
                  ))}
                </div>
              </div>
            ) : null}
            <label className="flex flex-col gap-1.5 text-sm">
              <span>{"6 位验证码"}</span>
              <Input
                autoComplete="one-time-code"
                data-testid="two-factor-code"
                inputMode="numeric"
                maxLength={6}
                onChange={(event) => setCode(event.target.value)}
                placeholder="000000"
                value={code}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                data-testid="two-factor-confirm"
                disabled={busy || !code.trim()}
                onClick={() => void confirmEnable()}
                type="button"
              >
                {busy ? "正在验证…" : "确认启用"}
              </Button>
              <Button
                disabled={busy}
                onClick={() => {
                  setSetup(null);
                  setCode("");
                  setError(null);
                }}
                type="button"
                variant="ghost"
              >
                {"取消"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-sm">
              <span>
                {
                  "当前密码（本地密码账号必填；仅使用 SSO 登录的账号可留空）"
                }
              </span>
              <Input
                autoComplete="current-password"
                data-testid="two-factor-password"
                onChange={(event) => setPassword(event.target.value)}
                placeholder="请输入当前密码"
                type="password"
                value={password}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              {enabled ? (
                <>
                  <Button
                    data-testid="two-factor-regenerate"
                    disabled={busy}
                    onClick={() => void refreshBackupCodes()}
                    type="button"
                    variant="outline"
                  >
                    {busy ? "正在处理…" : "重新生成备份码"}
                  </Button>
                  <Button
                    data-testid="two-factor-disable"
                    disabled={busy}
                    onClick={() => void turnOff()}
                    type="button"
                    variant="destructive"
                  >
                    {"关闭两步验证"}
                  </Button>
                </>
              ) : (
                <Button
                  data-testid="two-factor-enable"
                  disabled={busy}
                  onClick={() => void startEnable()}
                  type="button"
                >
                  {busy ? "正在生成…" : "启用两步验证"}
                </Button>
              )}
            </div>
          </div>
        )}

        {backupCodes ? (
          <div
            className="flex flex-col gap-1 rounded-xl border border-border/70 bg-muted/30 p-4"
            data-testid="two-factor-new-backup-codes"
          >
            <span className="text-xs text-muted-foreground">
              {"新的备份码（每个只能使用一次，请立即保存）"}
            </span>
            <div className="grid grid-cols-2 gap-1 font-mono text-xs">
              {backupCodes.map((backupCode) => (
                <span key={backupCode}>{backupCode}</span>
              ))}
            </div>
          </div>
        ) : null}

        {error ? (
          <p
            className="break-words [overflow-wrap:anywhere] rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
            data-testid="two-factor-error"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </div>
    </PageSection>
  );
}
