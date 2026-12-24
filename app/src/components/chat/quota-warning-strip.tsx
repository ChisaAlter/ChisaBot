import { IconAlertTriangle } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { memo } from "react";
import { t, useT } from "@/lib/i18n";
import { myQuotaQueryOptions, selectQuotaWarning } from "@/lib/quotas";
import { cn } from "@/lib/utils";

/**
 * 悬浮在输入框上方的账号配额预警条：
 * - 仅在账号配额任意指标 >= 80%（warn）或达到 100%（danger）时展示；
 * - 管理员豁免、未配置任何上限或正常用量（< 80%）时返回 null，不占任何底留白空间；
 * - 一键直达 `/settings/quota` 查看完整用量明细。
 */
export const QuotaWarningStrip = memo(function QuotaWarningStrip({
  className,
}: {
  className?: string;
}) {
  useT();
  const quotaQuery = useQuery({
    ...myQuotaQueryOptions(),
    retry: false,
    throwOnError: false,
  });
  const warning = selectQuotaWarning(quotaQuery.data);
  if (!warning) return null;

  const summaryParts = [warning.statusText, warning.ratioText];
  if (warning.resetText) summaryParts.push(warning.resetText);

  return (
    <div
      className={cn("composer-quota-strip", className)}
      data-limit-type={warning.limitType}
      data-testid="composer-quota-warning"
      data-tone={warning.tone}
      role="status"
    >
      <div className="composer-quota-left">
        <IconAlertTriangle
          aria-hidden="true"
          className="composer-quota-icon size-4 shrink-0"
        />
        <span className="composer-quota-text tabular-nums">
          {summaryParts.join(" · ")}
        </span>
      </div>
      <Link
        className="composer-quota-link"
        data-testid="composer-quota-warning-link"
        to="/settings/quota"
      >
        {t("quota.view")}
      </Link>
    </div>
  );
});
