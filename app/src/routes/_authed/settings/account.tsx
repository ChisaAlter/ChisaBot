import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { PageRows, PageSection, PageShell } from "@/components/layout/page-shell";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { client } from "@/lib/client";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/account")({
  head: () => pageHead("账号与数据"),
  component: AccountDataPage,
});

function AccountDataPage() {
  const { data: user } = useQuery(currentUserQueryOptions());
  const [exporting, setExporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [email, setEmail] = useState("");
  const [confirm, setConfirm] = useState("");

  const emailMatches =
    Boolean(user?.email) &&
    email.trim().toLowerCase() === user?.email.trim().toLowerCase();
  const canDelete = emailMatches && confirm === "DELETE" && !deleting;

  async function exportData() {
    if (exporting) return;
    setExporting(true);
    try {
      const response = (await client("/api/me/export", {
        fallback: "导出账号数据失败。",
        timeoutMs: 120_000,
      })) as Response;
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `chisabot-export-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      toast.success("账号数据已开始下载。");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "导出账号数据失败。");
    } finally {
      setExporting(false);
    }
  }

  async function deleteAccount() {
    if (!canDelete) return;
    const ok = await confirmDialog({
      title: "永久删除账号与数据？",
      description:
        "你的机器人、会话、记忆、技能、定时任务、凭据与设备都会被删除，且无法恢复。审计日志按保留策略保留。",
      confirmLabel: "永久删除",
      destructive: true,
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await client("/api/me/delete", {
        method: "POST",
        body: { confirm, email },
        fallback: "删除账号失败。",
        timeoutMs: 120_000,
      });
      toast.success("账号已删除。");
      window.location.assign("/sign-in");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除账号失败。");
      setDeleting(false);
    }
  }

  return (
    <PageShell
      description="导出你的个人数据，或永久删除账号。删除前请先导出备份。"
      title="账号与数据"
    >
      <PageRows>
        <PageSection
          description="导出为 JSON 文件，包含个人资料、机器人、会话、记忆、技能、定时任务、用量与连接元数据。密钥、令牌、密码和二进制文件不会导出。"
          id="account-export"
          settingItem="account.export"
          title="导出我的数据"
        >
          <SettingsRow
            kind="control"
            description="下载当前账号的数据副本（JSON）。"
            title="导出账号数据"
            actions={
              <Button disabled={exporting} onClick={exportData} variant="outline">
                {exporting ? "正在导出…" : "导出 JSON"}
              </Button>
            }
          />
        </PageSection>

        <PageSection
          description="删除后无法恢复。你的机器人、会话、记忆、技能、定时任务、凭据与设备会被删除；审计日志按保留策略保留。"
          id="account-delete"
          settingItem="account.delete"
          title="删除账号"
        >
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-sm">
              <span>输入当前账号邮箱以确认</span>
              <Input
                autoComplete="off"
                onChange={(event) => setEmail(event.target.value)}
                placeholder={user?.email ?? "name@example.com"}
                value={email}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span>输入 DELETE 以确认永久删除</span>
              <Input
                autoComplete="off"
                onChange={(event) => setConfirm(event.target.value)}
                placeholder="DELETE"
                value={confirm}
              />
            </label>
            <div>
              <Button
                disabled={!canDelete}
                onClick={deleteAccount}
                variant="destructive"
              >
                {deleting ? "正在删除…" : "永久删除账号"}
              </Button>
            </div>
          </div>
        </PageSection>

        <PageSection
          description="审计日志默认长期保留，可通过部署环境变量 AUDIT_RETENTION_DAYS 设置保留天数；本地运行事件默认保留 14 天或最近 2 次运行，可通过 LOCAL_EVENT_RETENTION_DAYS / LOCAL_EVENT_RETENTION_KEEP_RUNS 调整。"
          id="account-retention"
          settingItem="account.retention"
          title="数据保留策略"
        >
          <p className="text-sm text-muted-foreground">
            详细说明见仓库文档 docs/data-retention.md。
          </p>
        </PageSection>
      </PageRows>
    </PageShell>
  );
}
