import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Database } from "../db/client";
import { logger } from "../lib/logger";
import type { AlertChannels, AlertMessage } from "./alert-channels";
import type { createPersonalNotifications } from "./personal-notifications";

const labels: Record<string, string> = {
  app: "核心服务",
  dsh: "DSH 执行服务",
  assistant: "助理任务或待核对结果",
  backup: "全量备份",
  disk: "磁盘空间",
  certificate: "HTTPS 证书",
};
type HostObservation = {
  owner: string | null;
  incident: {
    id: string;
    startedAt: string;
    changedAt: string;
    revision: number;
    failures: string[];
    recoveredAt: string | null;
  } | null;
};

const DEFAULT_REPEAT_MINUTES = 60;

function repeatMinutesFromEnv(
  env: Record<string, string | undefined> | undefined,
): number {
  const raw = env?.CHISABOT_ALERT_REPEAT_MINUTES?.trim();
  if (raw === undefined || raw === "") return DEFAULT_REPEAT_MINUTES;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_REPEAT_MINUTES;
  return Math.min(Math.round(value), 24 * 60);
}

/** The root-owned monitor observation uses the same per-owner notification outbox as tasks. */
export function createHostNotifications(options: {
  updaterDir?: string;
  database: Database;
  deliver: ReturnType<typeof createPersonalNotifications>["deliver"];
  alerts?: AlertChannels;
  env?: Record<string, string | undefined>;
  repeatMinutes?: number;
  now?: () => number;
}) {
  const file = options.updaterDir
    ? join(options.updaterDir, "state", "host-monitor.json")
    : null;
  const repeatMinutes =
    options.repeatMinutes ?? repeatMinutesFromEnv(options.env);
  const now = options.now ?? Date.now;
  return async function sweep() {
    if (!file) return;
    let observation: HostObservation;
    try {
      observation = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const { owner, incident } = observation;
    if (!incident) return;
    const failed = incident.failures
      .map((check) => labels[check])
      .filter(Boolean)
      .join("、");
    if (!failed) return;
    // Enabling notifications must not release an outage from before this connection existed.
    const [connection] = owner
      ? await options.database.$client.unsafe(
          `SELECT owner_user_id FROM chisabot_personal_sources
           WHERE owner_user_id=$1 AND notify_webhook_enc IS NOT NULL AND notify_connected_at<=$2::timestamptz`,
          [owner, incident.changedAt],
        )
      : [];
    const deliverPersonal = async (notice: {
      id: string;
      title: string;
      message: string;
    }) => {
      if (!owner || !connection) return;
      await options.deliver({ ...notice, owner, path: "/admin/system-update" });
    };
    const dispatchAlert = async (alert: AlertMessage) => {
      if (!options.alerts?.configured) return;
      try {
        await options.alerts.dispatch(alert);
      } catch (error) {
        logger.warn(
          JSON.stringify({
            type: "alert-channel",
            channel: "dispatch",
            id: alert.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    };
    const base = {
      incidentId: incident.id,
      checks: incident.failures,
      startedAt: incident.startedAt,
      changedAt: incident.changedAt,
    };
    const firingId = `host:${incident.id}:failed:${incident.revision}`;
    const firingTitle = "ChisaBot 服务需要处理";
    const firingMessage = `检测时间：${incident.changedAt}\n当次异常项：${failed}。请查看系统状态。`;
    await deliverPersonal({
      id: firingId,
      title: firingTitle,
      message: firingMessage,
    });
    await dispatchAlert({
      id: firingId,
      status: "firing",
      title: firingTitle,
      message: firingMessage,
      ...base,
      recoveredAt: null,
    });
    if (incident.recoveredAt) {
      const recoveredId = `host:${incident.id}:recovered`;
      const recoveredTitle = "ChisaBot 服务已恢复";
      const recoveredMessage = `恢复时间：${incident.recoveredAt}\n本次故障涉及的检查项已恢复正常。`;
      await deliverPersonal({
        id: recoveredId,
        title: recoveredTitle,
        message: recoveredMessage,
      });
      await dispatchAlert({
        id: recoveredId,
        status: "resolved",
        title: recoveredTitle,
        message: recoveredMessage,
        ...base,
        recoveredAt: incident.recoveredAt,
      });
      return;
    }
    if (repeatMinutes <= 0) return;
    const startedMs = Date.parse(incident.startedAt);
    if (!Number.isFinite(startedMs)) return;
    const elapsedMs = now() - startedMs;
    const intervalMs = repeatMinutes * 60_000;
    if (elapsedMs < intervalMs) return;
    const bucket = Math.floor(elapsedMs / intervalMs);
    const reminderId = `host:${incident.id}:reminder:${bucket}`;
    const elapsedMinutes = Math.floor(elapsedMs / 60_000);
    const reminderTitle = "ChisaBot 服务仍未恢复";
    const reminderMessage = `故障已持续 ${elapsedMinutes} 分钟。\n开始时间：${incident.startedAt}\n当次异常项：${failed}。请查看系统状态。`;
    await deliverPersonal({
      id: reminderId,
      title: reminderTitle,
      message: reminderMessage,
    });
    await dispatchAlert({
      id: reminderId,
      status: "reminder",
      title: reminderTitle,
      message: reminderMessage,
      ...base,
      recoveredAt: null,
    });
  };
}
