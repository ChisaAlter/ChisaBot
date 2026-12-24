import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { PageRows, PageSection, PageShell } from "@/components/layout/page-shell";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { TwoFactorSection } from "@/components/settings/two-factor-section";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { authKeys, currentUserQueryOptions } from "@/lib/auth/queries";
import { client } from "@/lib/client";
import { useT } from "@/lib/i18n";
import { pageHeadKey } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/account")({
  head: () => pageHeadKey("page.account"),
  component: AccountDataPage,
});

function AccountDataPage() {
  const t = useT();
  const queryClient = useQueryClient();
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
        fallback: t("settings.account.export.failed"),
        timeoutMs: 120_000,
      })) as Response;
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `chisabot-export-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      toast.success(t("settings.account.export.started"));
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("settings.account.export.failed"),
      );
    } finally {
      setExporting(false);
    }
  }

  async function deleteAccount() {
    if (!canDelete) return;
    const ok = await confirmDialog({
      title: t("settings.account.delete.dialogTitle"),
      description: t("settings.account.delete.dialogDescription"),
      confirmLabel: t("settings.account.delete.dialogConfirm"),
      destructive: true,
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await client("/api/me/delete", {
        method: "POST",
        body: { confirm, email },
        fallback: t("settings.account.delete.failed"),
        timeoutMs: 120_000,
      });
      toast.success(t("settings.account.delete.deleted"));
      window.location.assign("/sign-in");
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("settings.account.delete.failed"),
      );
      setDeleting(false);
    }
  }

  return (
    <PageShell
      description={t("settings.account.description")}
      title={t("settings.page.account.title")}
    >
      <PageRows>
        <PageSection
          description={t("settings.account.export.description")}
          id="account-export"
          settingItem="account.export"
          title={t("settings.account.export.title")}
        >
          <SettingsRow
            kind="control"
            description={t("settings.account.export.rowDescription")}
            title={t("settings.account.export.rowTitle")}
            actions={
              <Button disabled={exporting} onClick={exportData} variant="outline">
                {exporting
                  ? t("settings.account.export.exporting")
                  : t("settings.account.export.button")}
              </Button>
            }
          />
        </PageSection>

        <TwoFactorSection
          enabled={user?.twoFactorEnabled === true}
          onChanged={() => {
            void queryClient.invalidateQueries({
              queryKey: authKeys.currentUser(),
            });
          }}
        />

        <PageSection
          description={t("settings.account.delete.description")}
          id="account-delete"
          settingItem="account.delete"
          title={t("settings.account.delete.title")}
        >
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-sm">
              <span>{t("settings.account.delete.emailLabel")}</span>
              <Input
                autoComplete="off"
                onChange={(event) => setEmail(event.target.value)}
                placeholder={user?.email ?? "name@example.com"}
                value={email}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span>{t("settings.account.delete.confirmLabel")}</span>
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
                {deleting
                  ? t("settings.account.delete.deleting")
                  : t("settings.account.delete.button")}
              </Button>
            </div>
          </div>
        </PageSection>

        <PageSection
          description={t("settings.account.importHistory.description")}
          id="account-import-history"
          settingItem="account.import-history"
          title={t("settings.account.importHistory.title")}
        >
          <SettingsRow
            description={t("settings.account.importHistory.rowDescription")}
            kind="action"
            linkProps={{ to: "/settings/import-history" }}
            title={t("settings.account.importHistory.rowTitle")}
          />
        </PageSection>

        <PageSection
          description={t("settings.account.retention.description")}
          id="account-retention"
          settingItem="account.retention"
          title={t("settings.account.retention.title")}
        >
          <SettingsRow
            description={t("settings.account.retention.docsDescription")}
            href="https://github.com/ChisaAlter/ChisaBot/blob/main/docs/data-retention.md"
            kind="action"
            title={t("settings.account.retention.docsTitle")}
          />
          <SettingsRow
            description={t("settings.account.retention.legalDescription")}
            href="https://github.com/ChisaAlter/ChisaBot/tree/main/docs/legal"
            kind="action"
            title={t("settings.account.retention.legalTitle")}
          />
        </PageSection>
      </PageRows>
    </PageShell>
  );
}
