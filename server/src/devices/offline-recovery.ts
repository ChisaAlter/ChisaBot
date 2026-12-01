import type { DeviceRecord } from "./store";

/** 「3 分钟前」「约 15 小时前」「2 天前」；没有记录时「从未连接过」。服务器不知道用户时区，所以只说相对时间。 */
export function agoText(iso: string | null, now = Date.now()) {
  if (!iso) return "从未连接过";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "刚刚";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `约 ${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

export const OFFLINE_DEVICE_NEXT_STEP_ZH =
  "下一步：请在这台电脑上打开 ChisaBot 桌面客户端，等托盘图标变蓝后再试；如果已经打开但仍显示离线，在托盘菜单选择「重新登记这台电脑」，或退出登录后重新登录。若人就在这台电脑旁，也可以直接在电脑本地处理。";

/**
 * 离线设备操作的结构化拒绝：名称、最后在线时间和下一步必须在同一份工具结果里。
 * 不把这次调用发往设备；设备上线前的重试只会得到同一个事实。
 */
export function offlineDeviceRefusal(
  device: Pick<DeviceRecord, "name" | "lastSeenAt">,
  now = Date.now(),
): string {
  return `「${device.name}」当前离线（最后在线：${agoText(device.lastSeenAt, now)}），这一步没有执行。\n${OFFLINE_DEVICE_NEXT_STEP_ZH}`;
}
