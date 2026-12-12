import { IconDownload } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { SystemUpdateOverview } from "../../../../shared/system-update";
import {
  PageEmpty,
  PageRows,
  PageSection,
} from "@/components/layout/page-shell";
import {
  SettingsRow,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { ErrorCard } from "@/components/ui/skyglass";
import { agoText } from "@/lib/magpie";
import {
  durationText,
  requestSystemUpdate,
  systemUpdateKeys,
  systemUpdateQueryOptions,
  useElapsed,
} from "@/lib/system-update";

const MAGPIE_UPDATE_STEPS: Record<string, string> = {
  prepare: "准备",
  pull: "拉取镜像",
  swap: "重建容器",
  health: "健康检查",
  done: "完成",
};

function stepLabel(step?: string) {
  return (step && MAGPIE_UPDATE_STEPS[step]) || "进行中";
}

function shortDigest(digest: string) {
  return digest.replace(/^sha256:/u, "").slice(0, 12);
}

export function GatewayUpdateSection({
  magpieVersion,
}: {
  magpieVersion?: string;
}) {
  const queryClient = useQueryClient();
  const update = useQuery(systemUpdateQueryOptions());
  const [busy, setBusy] = useState<"check" | "magpie" | null>(null);
  const [error, setError] = useState<{
    action: "check" | "magpie";
    message: string;
  } | null>(null);

  const data: SystemUpdateOverview | undefined = update.data;
  const gateway = data?.magpie;
  const job = data?.job?.action === "magpie" ? data.job : null;
  const queued = !job && (data?.pending.includes("magpie") ?? false);
  const running =
    queued || job?.status === "running" || job?.status === "queued";
  const blocked = data ? !data.configured || data.updaterOutdated : false;
  const lastLog = job?.log?.length ? job.log[job.log.length - 1] : undefined;
  const elapsed = useElapsed(job?.startedAt, running);
  const lastAttempt = data?.history.find((entry) => entry.action === "magpie");
  const rejected =
    lastAttempt?.status === "rejected" &&
    (!job ||
      Date.parse(lastAttempt.at) >
        Date.parse(job.finishedAt ?? job.startedAt ?? ""));

  async function run(action: "check" | "magpie") {
    setBusy(action);
    setError(null);
    try {
      await requestSystemUpdate(action);
      await queryClient.invalidateQueries({
        queryKey: systemUpdateKeys.overview,
      });
    } catch (failure) {
      setError({
        action,
        message: failure instanceof Error ? failure.message : "请求失败。",
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <PageSection
      action={
        <div className="flex items-center gap-2">
          <Button
            disabled={busy !== null || running}
            onClick={() => void run("check")}
            size="sm"
            type="button"
            variant="outline"
          >
            {"检查更新"}
          </Button>
          <Button
            disabled={busy !== null || running || blocked}
            onClick={() => void run("magpie")}
            size="sm"
            type="button"
          >
            <IconDownload />
            {gateway?.installed === false ? "安装最新版" : "更新到最新版"}
          </Button>
        </div>
      }
      description="Magpie 是自托管的模型网关，可就地升级到镜像标签最新版本，正在回答的对话不受影响。"
      title="网关版本与更新"
    >
      {error ? (
        <ErrorCard
          description={error.message}
          onRetry={() => void run(error.action)}
          title="操作没有完成"
        />
      ) : null}
      {blocked ? (
        <PageEmpty>
          {data?.configured
            ? "宿主机上的更新程序还是旧版本，请先在「系统更新」里更新一次。"
            : "这个部署尚未安装宿主机更新程序，暂不支持页面在线更新 Magpie。"}
        </PageEmpty>
      ) : null}

      <PageRows>
        <SettingsRow
          description="Magpie 接口返回的版本号。"
          kind="info"
          title="当前版本"
          value={<code className="magpie-code">{magpieVersion ?? "—"}</code>}
        />
        <SettingsRow
          badge={
            <StatusPill tone={gateway?.updateAvailable ? "warn" : "ok"}>
              {gateway?.updateAvailable
                ? "有新版本"
                : gateway
                  ? "已是最新"
                  : "未知"}
            </StatusPill>
          }
          description={
            gateway?.error
              ? `上次检查失败：${gateway.error}`
              : gateway?.checkedAt
                ? `宿主机 ${agoText(Date.parse(gateway.checkedAt))}查过镜像仓库。`
                : "宿主机尚未写入检查结果，可点击「检查更新」。"
          }
          kind="info"
          title="镜像版本"
        />
        {gateway?.currentDigest ? (
          <SettingsRow
            description={
              gateway.latestDigest && gateway.updateAvailable
                ? `镜像仓库最新为 ${shortDigest(gateway.latestDigest)}。`
                : "与镜像仓库摘要一致。"
            }
            kind="info"
            title="当前镜像摘要"
            value={
              <code className="magpie-code">
                {shortDigest(gateway.currentDigest)}
              </code>
            }
          />
        ) : null}
        {queued ? (
          <SettingsRow
            badge={<StatusPill tone="warn">{"排队中"}</StatusPill>}
            description="已提交，等待宿主机更新程序接手。"
            kind="info"
            title="正在更新"
          />
        ) : null}
        {job && (job.status === "running" || job.status === "queued") ? (
          <SettingsRow
            badge={<StatusPill tone="warn">{stepLabel(job.step)}</StatusPill>}
            description={
              [
                lastLog ?? "正在准备。",
                elapsed !== undefined ? `已用 ${durationText(elapsed)}` : "",
              ]
                .filter(Boolean)
                .join(" · ")
            }
            kind="info"
            title="正在更新"
          />
        ) : null}
        {job && job.status === "succeeded" ? (
          <SettingsRow
            badge={<StatusPill tone="ok">{"成功"}</StatusPill>}
            description={
              [
                job.durationSec ? `用时 ${durationText(job.durationSec)}` : "",
                "摘要已与镜像仓库同步。",
              ]
                .filter(Boolean)
                .join(" · ")
            }
            kind="info"
            title="上次更新"
          />
        ) : null}
        {job && !running && job.status === "failed" ? (
          <SettingsRow
            badge={<StatusPill tone="danger">{"失败"}</StatusPill>}
            description={job.error ?? "详细日志见「系统更新」历史。"}
            kind="info"
            title="上次更新失败"
          />
        ) : null}
        {rejected ? (
          <SettingsRow
            badge={<StatusPill tone="warn">{"未执行"}</StatusPill>}
            description={lastAttempt?.error ?? "宿主机没有执行这个请求。"}
            kind="info"
            title="上次更新没有执行"
          />
        ) : null}
      </PageRows>
    </PageSection>
  );
}
