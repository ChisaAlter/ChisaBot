import {
  IconBrandAndroid,
  IconBrandApple,
  IconBrandChrome,
  IconBrandWindows,
  IconCheck,
  IconChevronRight,
  IconClipboard,
  IconDeviceDesktop,
  IconDeviceMobile,
  IconDots,
  IconDownload,
  IconExternalLink,
  IconFileText,
  IconFolder,
  IconFolderPlus,
  IconKeyboard,
  IconPencil,
  IconPhoto,
  IconPlayerStopFilled,
  IconRobot,
  IconServer,
  IconShieldCheck,
  IconTerminal2,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useInterval } from "@/hooks";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { CopyButton } from "@/components/ui/copy-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { useSegmentedKeys } from "@/components/ui/segmented";
import { Separator } from "@/components/ui/separator";
import {
  EmptyState,
  ListRow,
  SaveBar,
} from "@/components/ui/skyglass";
import { toast } from "@/components/ui/toast";
import { useUnsavedGuard } from "@/components/ui/unsaved-guard";
import { PageRows } from "@/components/layout/page-shell";
import {
  SettingsDialog,
  SettingsRow,
  StatusPill,
  type StatusTone,
} from "@/components/settings/settings-primitives";
import {
  ACTION_LABEL,
  bytesText,
  DEVICE_KIND_LABEL,
  type DeviceKind,
  decideApproval,
  deleteDevice,
  deviceKeys,
  deviceKind,
  lastUsedText,
  linkedText,
  OUTCOME_LABEL,
  type PcDownload,
  patchDevice,
  pcDownloadQueryOptions,
  platformLabel,
  revokeDevice,
  seenText,
} from "@/lib/devices";
import {
  type PcLocalPatch,
  type PcLocalState,
  type PcUpdateState,
  pcBridge,
} from "@/lib/pc-bridge";
import {
  DEFAULT_QUICK_ASK_SHORTCUT,
  formatQuickAskAccelerator,
  keyboardEventToAccelerator,
} from "@/lib/quick-ask-shortcut";
import { cn } from "@/lib/utils";
import {
  BROWSER_PERMISSION_INFO,
  isBrowserPermissionTier,
} from "../../../../shared/browser-companion";
import {
  CAPABILITY_INFO,
  type CapabilityPolicy,
  DEVICE_CAPABILITIES,
  type DeviceApprovalView,
  type DeviceAuditEntry,
  type DeviceCapabilities,
  type DeviceCapability,
  type DeviceView,
  isBrowserExtensionPlatform,
  isMobilePlatform,
  OPERATION_LABEL,
} from "../../../../shared/devices";
import { ChromeExtensionCard } from "./chrome-extension-card";
import { FullAccessBadge, FullAccessCard } from "./full-access";
import { PairPhoneButton } from "./pair-phone";

export { ChromeExtensionCard };

const CAP_ICON: Record<DeviceCapability, typeof IconTerminal2> = {
  shell: IconTerminal2,
  files_read: IconFileText,
  files_write: IconPencil,
  screenshot: IconPhoto,
  input: IconKeyboard,
  open: IconExternalLink,
  clipboard: IconClipboard,
};

export function platformIcon(platform: string, kind?: DeviceKind) {
  if (kind === "extension" || isBrowserExtensionPlatform(platform))
    return IconBrandChrome;
  if (kind === "server") return IconServer;
  if (platform === "win32") return IconBrandWindows;
  if (platform === "android") return IconBrandAndroid;
  if (platform === "darwin") return IconBrandApple;
  if (platform === "ios") return IconDeviceMobile;
  return IconDeviceDesktop;
}

export function DeviceIcon({
  device,
  size = "md",
}: {
  device: Pick<DeviceView, "platform" | "online" | "paused" | "revoked"> &
    Partial<Pick<DeviceView, "clientVersion">>;
  size?: "md" | "lg";
}) {
  const Icon = platformIcon(
    device.platform,
    deviceKind({
      platform: device.platform,
      clientVersion: device.clientVersion ?? null,
    }),
  );
  const status = device.revoked
    ? "is-revoked"
    : device.paused
      ? "is-paused"
      : device.online
        ? "is-online"
        : "is-offline";
  return (
    <span className={cn("device-icon", size === "lg" && "is-lg", status)}>
      <Icon className={size === "lg" ? "size-8" : "size-5"} />
      <span aria-hidden className="device-icon-dot" />
    </span>
  );
}

export function StatusBadge({
  device,
}: {
  device: Pick<DeviceView, "online" | "paused" | "revoked">;
}) {
  if (device.revoked) return <StatusPill tone="neutral">{"已撤销"}</StatusPill>;
  if (device.paused)
    return (
      <StatusPill tone="danger">
        <IconPlayerStopFilled className="size-3" />
        <span>{"已紧急停止"}</span>
      </StatusPill>
    );
  return device.online ? (
    <StatusPill dot tone="ok">
      {"在线"}
    </StatusPill>
  ) : (
    <StatusPill dot tone="neutral">
      {"离线"}
    </StatusPill>
  );
}

export function ThisPcBadge() {
  return (
    <StatusPill tone="accent">
      <IconDeviceDesktop className="size-3" />
      <span>{"这台电脑"}</span>
    </StatusPill>
  );
}

/** 「Windows 11 Pro 24H2」：系统版本里已经带了系统名时不再重复「Windows」。 */
function osText(platform: string, osVersion: string | null) {
  const label = platformLabel(platform);
  if (!osVersion) return label;
  return osVersion.toLowerCase().includes(label.toLowerCase())
    ? osVersion
    : `${label} ${osVersion}`;
}

function enabledCaps(capabilities: DeviceCapabilities) {
  return DEVICE_CAPABILITIES.filter((cap) => capabilities[cap] !== "off");
}

/** 设备列表的一行：点主体进详情；右侧 ⋯ 菜单 = 查看详情 / 能力与权限 / 重命名… / 撤销… / 删除…。 */
export function DeviceRow({
  device,
  showOwner,
  isThisPc,
}: {
  device: DeviceView;
  showOwner?: boolean;
  isThisPc?: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const caps = enabledCaps(device.capabilities);
  const mobile = isMobilePlatform(device.platform);
  const extension = isBrowserExtensionPlatform(device.platform);
  const companionTierLabel =
    extension &&
    device.companionState &&
    isBrowserPermissionTier(device.companionState.tier)
      ? BROWSER_PERMISSION_INFO[device.companionState.tier].label
      : null;
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: deviceKeys.all });
  const revoke = useAsyncAction(
    async () => {
      await revokeDevice(device.id);
      await refresh();
    },
    { errorToast: (error) => `撤销失败：${error.message}` },
  );
  const remove = useAsyncAction(
    async () => {
      await deleteDevice(device.id);
      await refresh();
    },
    { errorToast: (error) => `删除失败：${error.message}` },
  );
  const busy =
    revoke.state === "pending"
      ? "撤销中…"
      : remove.state === "pending"
        ? "删除中…"
        : revoke.state === "success"
          ? "已撤销"
          : remove.state === "success"
            ? "已删除"
            : null;
  const facts = [
    `${DEVICE_KIND_LABEL[deviceKind(device)]} · ${osText(device.platform, device.osVersion)}`,
    device.clientVersion ? `客户端 ${device.clientVersion}` : null,
    // 在线时右侧徽标已经写了「在线」，这里只在离线时写最后在线时间。
    device.online ? null : seenText(device.lastSeenAt, device.online),
    linkedText(device.createdAt),
    showOwner ? `所有者 ${device.ownerUserId.slice(0, 8)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className={cn("device-row", busy && "is-busy")}>
      <Link
        className="device-row-link"
        params={{ deviceId: device.id }}
        to="/settings/devices/$deviceId"
      >
        <ListRow
          actions={
            <span className="device-row-actions">
              {isThisPc ? <ThisPcBadge /> : null}
              {busy ? null : <FullAccessBadge device={device} size="sm" />}
              {busy ? (
                <StatusPill
                  aria-live="polite"
                  tone={busy.startsWith("已") ? "neutral" : "warn"}
                >
                  {busy}
                </StatusPill>
              ) : (
                <StatusBadge device={device} />
              )}
            </span>
          }
          icon={<DeviceIcon device={device} />}
          sub={
            <>
              <span className="device-row-facts">{facts}</span>
              <span className="device-row-meta">
                {device.revoked ? (
                  <StatusPill tone="neutral">{"令牌已作废"}</StatusPill>
                ) : extension ? (
                  <>
                    <StatusPill tone="accent">
                      {companionTierLabel
                        ? `本机浏览器伴侣 · ${companionTierLabel}`
                        : "本机浏览器伴侣 · 侧栏实时接管与审计"}
                    </StatusPill>
                    {device.companionState?.allowRemoteDispatch ? (
                      <StatusPill tone="neutral">{"允许跨端调度"}</StatusPill>
                    ) : null}
                    {device.companionState && device.companionState.tabCount > 0 ? (
                      <StatusPill tone="neutral">
                        {`${device.companionState.tabCount} 个受控标签页`}
                      </StatusPill>
                    ) : null}
                  </>
                ) : mobile ? (
                  <StatusPill tone="accent">{"扫码绑定 · 用于登录聊天"}</StatusPill>
                ) : caps.length ? (
                  caps.map((cap) => (
                    <StatusPill
                      key={cap}
                      tone={
                        device.capabilities[cap] === "ask" ? "warn" : "accent"
                      }
                    >
                      {`${CAPABILITY_INFO[cap].label}${device.capabilities[cap] === "ask" ? "·询问" : ""}`}
                    </StatusPill>
                  ))
                ) : (
                  <StatusPill tone="neutral">{"能力全部关闭"}</StatusPill>
                )}
                {device.lastUsedBy ? (
                  <span className="device-row-used">
                    <IconRobot aria-hidden className="size-3.5" />
                    {lastUsedText(device.lastUsedBy)}
                  </span>
                ) : null}
              </span>
            </>
          }
          title={device.name}
        />
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label={`「${device.name}」的更多操作`}
              className="mr-3.5 shrink-0 text-muted-foreground max-sm:mr-2"
              size="icon-sm"
              title={"更多操作"}
              type="button"
              variant="ghost"
            />
          }
        >
          <IconDots className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="glass-pop w-[220px] p-1.5">
          <DropdownMenuItem
            className="glass-mi"
            onClick={() =>
              void navigate({
                to: "/settings/devices/$deviceId",
                params: { deviceId: device.id },
              })
            }
          >
            <IconChevronRight className="size-[18px] shrink-0 opacity-80" />
            <span className="min-w-0 flex-1">{"查看详情"}</span>
          </DropdownMenuItem>
          {!device.revoked ? (
            <>
              {mobile || extension ? null : (
                <DropdownMenuItem
                  className="glass-mi"
                  onClick={() =>
                    void navigate({
                      to: "/settings/devices/$deviceId",
                      params: { deviceId: device.id },
                      search: { tab: "permissions" },
                    })
                  }
                >
                  <IconShieldCheck className="size-[18px] shrink-0 opacity-80" />
                  <span className="min-w-0 flex-1">{"能力与权限"}</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                className="glass-mi"
                onClick={() => setRenaming(true)}
              >
                <IconPencil className="size-[18px] shrink-0 opacity-80" />
                <span className="min-w-0 flex-1">{"重命名…"}</span>
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuSeparator className="glass-sep" />
          {!device.revoked ? (
            <DropdownMenuItem
              className="glass-mi is-danger"
              onClick={async () => {
                const ok = await confirmDialog({
                  title: `撤销「${device.name}」？`,
                  description: mobile
                    ? "这台手机会在半分钟内退出登录，回到登录页。需要重新扫码才能再次绑定。"
                    : extension
                      ? "这个浏览器扩展会立即断开连接，所有机器人都不能再操作该浏览器标签页。需要在扩展侧栏重新登录或配对。"
                      : "这台设备会立即断开，所有机器人都不能再使用它。客户端需要重新登录才能再次关联。",
                  confirmLabel: "撤销",
                  destructive: true,
                });
                if (ok) void revoke.run();
              }}
            >
              <IconPlayerStopFilled className="size-[18px] shrink-0 opacity-80" />
              <span className="min-w-0 flex-1">{"撤销关联…"}</span>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            className="glass-mi is-danger"
            onClick={async () => {
              const ok = await confirmDialog({
                title: `删除「${device.name}」？`,
                description:
                  "会同时删除这台设备的权限设置和全部操作记录，无法恢复。",
                confirmLabel: "删除",
                destructive: true,
              });
              if (ok) void remove.run();
            }}
          >
            <IconTrash className="size-[18px] shrink-0 opacity-80" />
            <span className="min-w-0 flex-1">{"删除…"}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameDeviceDialog
        device={device}
        onOpenChange={setRenaming}
        open={renaming}
      />
    </div>
  );
}

/** 重命名设备的玻璃弹窗（异步保存按钮：保存中… → ✓ 已保存，然后自动关闭）。 */
export function RenameDeviceDialog({
  device,
  open,
  onOpenChange,
}: {
  device: Pick<DeviceView, "id" | "name">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(device.name);
  const resetKey = `${open}:${device.name}`;
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    if (open) setName(device.name);
  }
  const trimmed = name.trim();
  const save = useAsyncAction(async () => {
    const next = await patchDevice(device.id, { name: trimmed });
    queryClient.setQueryData(deviceKeys.detail(device.id), next);
    await queryClient.invalidateQueries({ queryKey: deviceKeys.all });
    setTimeout(() => onOpenChange(false), 600);
  });
  return (
    <SettingsDialog
      className="max-w-md"
      description={"名字会显示在设备列表、审批弹窗和机器人看到的设备列表里。"}
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="outline"
          >
            {"取消"}
          </Button>
          <Button
            disabled={!trimmed || trimmed === device.name}
            feedback="save"
            state={save.state}
            type="submit"
          >
            {"保存"}
          </Button>
        </>
      }
      onOpenChange={onOpenChange}
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmed && trimmed !== device.name && save.state !== "pending")
          void save.run();
      }}
      open={open}
      title={"重命名设备"}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="device-rename-input">{"设备名称"}</FieldLabel>
          <Input
            aria-label="设备名称"
            autoFocus
            id="device-rename-input"
            maxLength={64}
            onChange={(event) => setName(event.target.value)}
            value={name}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

/**
 * 审批剩余时间（O2）。expiresAt / createdAt 都是服务器时钟，本机时钟可能差几十秒甚至几分钟。
 * - 服务器给了 remainingMs（发给 PC 的那份有，网页版以后带上也能直接用）就以它为准；
 * - 否则用本机算出的剩余时间，夹在 [0, 总时长] 之间：本机慢了最多按总时长算，**已经过期的不再重置成整段 TTL**；
 * - 第一次见到某个审批时把截止时刻钉在单调时钟 performance.now() 上（按审批 id 记在模块里），
 *   之后列表 5 秒一刷、组件重挂都只会沿用或提前这个截止时刻，永不延长；到 0 就停在 0。
 */
const approvalDeadlines = new Map<string, number>();

export function approvalDeadline(
  approval: Pick<DeviceApprovalView, "id" | "createdAt" | "expiresAt"> & {
    remainingMs?: number | null;
  },
  now: number = performance.now(),
  wallNow: number = Date.now(),
): number {
  const ttl =
    Math.max(
      0,
      Date.parse(approval.expiresAt) - Date.parse(approval.createdAt),
    ) || 120_000;
  const fromServer =
    typeof approval.remainingMs === "number" &&
    Number.isFinite(approval.remainingMs)
      ? approval.remainingMs
      : null;
  const naive = Date.parse(approval.expiresAt) - wallNow;
  const remaining = Math.min(
    ttl,
    Math.max(0, fromServer ?? (Number.isFinite(naive) ? naive : ttl)),
  );
  const candidate = now + remaining;
  const seen = approvalDeadlines.get(approval.id);
  const deadline = seen === undefined ? candidate : Math.min(seen, candidate);
  approvalDeadlines.set(approval.id, deadline);
  if (approvalDeadlines.size > 200)
    approvalDeadlines.delete(approvalDeadlines.keys().next().value as string);
  return deadline;
}

export function useApprovalCountdown(
  approval: Pick<DeviceApprovalView, "id" | "createdAt" | "expiresAt"> & {
    remainingMs?: number | null;
  },
) {
  const [deadline] = useState(() => approvalDeadline(approval));
  const [left, setLeft] = useState(() =>
    Math.max(0, deadline - performance.now()),
  );
  useInterval(
    () => {
      setLeft(Math.max(0, deadline - performance.now()));
    },
    left > 0 ? 1000 : null,
    deadline,
  );
  return left;
}

/**
 * 设备审批行（S4 / O1）：「允许」「拒绝」各有自己的 处理中 / 已处理 / 失败 状态，
 * 和聊天确认卡（chat/confirm-card.tsx）同一套：两个独立的 useAsyncAction，一个在跑时另一个禁用，
 * 一个成功后两个都锁住；倒计时到 0 时两个都禁用并显示「已过期」。
 */
export function ApprovalRow({
  approval,
  onDecide = decideApproval,
}: {
  approval: DeviceApprovalView;
  onDecide?: (id: string, decision: "approve" | "deny") => Promise<unknown>;
}) {
  const queryClient = useQueryClient();
  // 成功后一直锁住（按钮自己的「已允许 / 已拒绝」1.5 秒后会回到常态，但这次审批已经处理完了）。
  const [done, setDone] = useState<"approve" | "deny" | null>(null);
  const decide = async (decision: "approve" | "deny") => {
    await onDecide(approval.id, decision);
    setDone(decision);
    await queryClient.invalidateQueries({ queryKey: deviceKeys.all });
  };
  const approve = useAsyncAction(() => decide("approve"), {
    errorToast: (error) => `允许失败：${error.message}`,
  });
  const deny = useAsyncAction(() => decide("deny"), {
    errorToast: (error) => `拒绝失败：${error.message}`,
  });
  const left = useApprovalCountdown(approval);
  const busy = approve.state === "pending" || deny.state === "pending";
  const decided = done !== null;
  const expired = left <= 0 && !busy && !decided;
  const metaId = `device-approval-m-${approval.id}`;
  return (
    <div
      className={cn("device-approval list-enter", expired && "opacity-70")}
      data-testid="device-approval"
    >
      <span className="device-approval-ic">
        <IconShieldCheck className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="device-approval-t">
          {`${approval.botName ?? "机器人"} 想在「${approval.deviceName}」上${OPERATION_LABEL[approval.operation]}`}
        </div>
        <code className="device-approval-s">{approval.summary}</code>
        {approval.diff ? <DiffBlock diff={approval.diff} /> : null}
        <div
          className="device-approval-m"
          data-testid="device-approval-meta"
          id={metaId}
        >
          {expired
            ? "已过期，没有执行"
            : decided
              ? done === "approve"
                ? "已允许"
                : "已拒绝"
              : `${Math.ceil(left / 1000)} 秒后自动拒绝 · 也可以在这台电脑的弹窗里处理`}
        </div>
      </div>
      <div className="device-approval-a">
        {expired ? (
          <StatusPill data-testid="device-approval-expired" tone="neutral">
            {"已过期"}
          </StatusPill>
        ) : null}
        <Button
          aria-describedby={metaId}
          data-testid="device-approval-deny"
          disabled={expired || decided || (busy && deny.state !== "pending")}
          feedback={{
            pending: "拒绝中…",
            success: "已拒绝",
            error: "拒绝失败",
          }}
          onClick={() => void deny.run()}
          size="sm"
          state={deny.state}
          variant="outline"
        >
          <IconX />
          {"拒绝"}
        </Button>
        <Button
          aria-describedby={metaId}
          data-testid="device-approval-approve"
          disabled={expired || decided || (busy && approve.state !== "pending")}
          feedback={{
            pending: "允许中…",
            success: "已允许",
            error: "允许失败",
          }}
          onClick={() => void approve.run()}
          size="sm"
          state={approve.state}
        >
          <IconCheck />
          {"允许"}
        </Button>
      </div>
    </div>
  );
}

/** 审批卡片里的改动预览：删行红、加行绿，最多 240px 高可滚动。 */
export function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split("\n").slice(0, 400);
  return (
    <pre className="device-diff is-approval">
      {lines.map((line, index) => (
        <span
          className={cn(
            line.startsWith("+") && !line.startsWith("+++") && "is-add",
            line.startsWith("-") && !line.startsWith("---") && "is-del",
            line.startsWith("@@") && "is-hunk",
          )}
          // biome-ignore lint/suspicious/noArrayIndexKey: diff 文本按行渲染：只读、不重排、行没有稳定 id
          key={index}
        >
          {`${line}\n`}
        </span>
      ))}
    </pre>
  );
}

export function ApprovalsCard({
  approvals,
}: {
  approvals: DeviceApprovalView[];
}) {
  if (!approvals.length) return null;
  return (
    <PageRows className="device-approvals">
      <Item size="sm">
        <ItemMedia variant="icon">
          <IconShieldCheck className="size-4" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>{`等待你审批（${approvals.length}）`}</ItemTitle>
          <ItemDescription>
            {"机器人请求的操作需要你确认。允许后只执行这一次。"}
          </ItemDescription>
        </ItemContent>
      </Item>
      {approvals.map((approval) => (
        <ApprovalRow approval={approval} key={approval.id} />
      ))}
    </PageRows>
  );
}

export function DownloadCard({
  download,
}: {
  download: PcDownload | null | undefined;
}) {
  const installer = download?.files.find((file) => file.kind === "installer");
  const portable = download?.files.find((file) => file.kind === "portable");
  return (
    <PageRows>
      <Item size="sm">
        <ItemMedia variant="icon">
          <IconBrandWindows className="size-4" />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>{"ChisaBot 桌面客户端"}</ItemTitle>
          <ItemDescription>
            {download
              ? `版本 ${download.version} · Windows 10 / 11（64 位）${installer ? ` · 安装包 ${bytesText(installer.bytes)}` : ""}`
              : "安装包还没有发布到这台服务器。"}
          </ItemDescription>
        </ItemContent>
        {installer ? (
          <ItemActions className="shrink-0">
            <Button
              nativeButton={false}
              render={<a download href={installer.url} />}
              size="sm"
            >
              <IconDownload />
              {"下载安装包"}
            </Button>
          </ItemActions>
        ) : null}
      </Item>
      {portable ? (
        <>
          <Separator />
          <SettingsRow
            actions={
              <Button
                nativeButton={false}
                render={<a download href={portable.url} />}
                size="sm"
                variant="ghost"
              >
                <IconDownload />
                {"下载"}
              </Button>
            }
            description={`解压即用，不写注册表 · ${bytesText(portable.bytes)}`}
            kind="control"
            title="免安装版（zip）"
          />
        </>
      ) : null}
      {installer?.sha256 ? (
        <>
          <Separator />
          <SettingsRow
            description={
              <code className="device-code device-sha">{installer.sha256}</code>
            }
            kind="info"
            title="SHA-256"
          />
        </>
      ) : null}
    </PageRows>
  );
}

/**
 * 设备页顶部的「连接状态」（2026-10-13，用户：「我安装了 Windows 端，但是 bot 还是识别不到我的电脑」）。
 * 一眼说清三件事：机器人现在能不能用到你的电脑（在线几台 / 都离线时怎么办）、谁能用（你的所有机器人）、
 * 能力是不是全关着。在 PC 客户端里再加一行「这台电脑」：没登记 / 令牌失效时给「登记这台电脑」按钮。
 */
export function ConnectionCard({
  devices,
  local,
  onLocal,
}: {
  devices: DeviceView[];
  local: PcLocalState | null;
  onLocal: (next: PcLocalState) => void;
}) {
  const bridge = pcBridge();
  const enroll = useAsyncAction(
    async () => {
      if (!bridge?.enroll) return;
      const result = await bridge.enroll();
      onLocal(result.state);
      if (result.status === "enrolled" || result.status === "already")
        toast.success(result.message);
      else if (result.status !== "cancelled") throw new Error(result.message);
    },
    { errorToast: (error) => error.message },
  );
  const reconnect = useAsyncAction(
    async () => {
      if (!bridge?.reconnect) return;
      const result = await bridge.reconnect();
      onLocal(result.state);
      if (result.status === "failed" || result.status === "login")
        throw new Error(result.message);
    },
    { errorToast: (error) => error.message },
  );
  const online = devices.filter((device) => device.online);
  const thisPc = local
    ? devices.find((device) => device.id === local.deviceId)
    : undefined;
  const pcConnected = local ? local.agentState === "online" : false;
  const pcOnline = online.filter(
    (device) => !isBrowserExtensionPlatform(device.platform),
  );
  const allOff =
    pcOnline.length > 0 &&
    pcOnline.every((device) => enabledCaps(device.capabilities).length === 0);
  // 网页里看不到 PC 就不显示（没有设备时「添加一台电脑」已经说清楚了）。
  if (!devices.length && !local) return null;
  const summary = online.length
    ? `${online.map((device) => `「${device.name}」`).join("、")}在线：你的所有机器人都能使用，范围是每台开启的能力和允许的文件夹。`
    : devices.length
      ? "都不在线，机器人现在用不了你的电脑。在电脑上打开 ChisaBot，托盘图标变蓝就是在线；问机器人时它也会如实告诉你。"
      : "这台电脑还没有关联到你的账号。";
  return (
    <PageRows className="device-connection">
      <SettingsRow
        actions={
          <StatusPill dot tone={online.length ? "ok" : "warn"}>
            {online.length ? `${online.length} 台在线` : "没有在线设备"}
          </StatusPill>
        }
        description={summary}
        kind="control"
        title="机器人能用的设备"
      />
      {allOff ? (
        <>
          <Separator />
          <SettingsRow
            actions={
              pcOnline[0] ? (
                <Button
                  nativeButton={false}
                  render={
                    <Link
                      params={{ deviceId: pcOnline[0].id }}
                      search={{ tab: "permissions" }}
                      to="/settings/devices/$deviceId"
                    />
                  }
                  size="sm"
                  variant="outline"
                >
                  {"打开权限"}
                </Button>
              ) : undefined
            }
            description="机器人现在只能看到电脑在线、读系统信息。要让它截图、读写文件或操作鼠标键盘，进入设备详情 → 权限，把需要的能力设为「询问」或「允许」。"
            kind="control"
            title="能力全部关闭"
          />
        </>
      ) : null}
      {local ? (
        <>
          <Separator />
          <SettingsRow
            actions={
              local.needsEnroll && bridge?.enroll ? (
                <Button
                  feedback={{
                    pending: "登记中…",
                    success: "已登记",
                    error: "失败",
                  }}
                  onClick={() => void enroll.run()}
                  size="sm"
                  state={enroll.state}
                >
                  {"登记这台电脑"}
                </Button>
              ) : !pcConnected &&
                !local.localPaused &&
                local.agentState !== "revoked" &&
                bridge?.reconnect ? (
                // 客户端离线：原因已经写在说明里（statusText 带真实原因），这里给一个立刻重连的按钮，不用等退避。
                <Button
                  feedback={{
                    pending: "连接中…",
                    success: "已发起",
                    error: "失败",
                  }}
                  onClick={() => void reconnect.run()}
                  size="sm"
                  state={reconnect.state}
                  variant="outline"
                >
                  {"重新连接"}
                </Button>
              ) : (
                <StatusPill
                  dot={pcConnected}
                  tone={
                    pcConnected ? "ok" : local.localPaused ? "danger" : "warn"
                  }
                >
                  {pcConnected ? "在线" : local.statusText}
                </StatusPill>
              )
            }
            description={
              pcConnected
                ? `已连接${thisPc ? `为「${thisPc.name}」` : ""} · 客户端 ${local.version}`
                : local.needsEnroll
                  ? `${local.statusText}。点「登记这台电脑」用当前登录重新关联，能力默认「询问」（每次要你批准）。`
                  : `${local.statusText} · 客户端 ${local.version}${local.networkRoute ? ` · ${local.networkRoute}` : ""}`
            }
            kind="control"
            title={
              <span className="device-cap-t">
                <IconDeviceDesktop className="size-4" />
                {"这台电脑"}
              </span>
            }
          />
        </>
      ) : null}
    </PageRows>
  );
}

export function AddDeviceCard() {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const download = useQuery(pcDownloadQueryOptions());
  return (
    <>
      <DownloadCard download={download.data} />
      <PageRows className="mt-3 device-steps">
        <ol>
          <li>
            <b>{"安装并打开 PC 客户端"}</b>
            <span>{"首次打开会出现设置向导。"}</span>
          </li>
          <li>
            <b>{"填写服务器地址"}</b>
            <span className="device-step-inline">
              <code className="device-code">{origin}</code>
              <CopyButton size="sm" value={origin} variant="ghost" />
            </span>
          </li>
          <li>
            <b>{"用 ChisaBot 账号密码登录"}</b>
            <span>
              {
                "登录后这台电脑会出现在下方列表里。能力默认「询问」：机器人每次操作都会弹窗请你批准，可以在这里改成「允许」或「关闭」。"
              }
            </span>
          </li>
        </ol>
      </PageRows>
    </>
  );
}

/** 「添加一台手机」：扫码绑定（DESIGN.md §33）。 */
export function AddPhoneCard() {
  return (
    <PageRows className="device-steps pair-card">
      <div className="pair-card-row">
        <span aria-hidden className="pair-card-ic">
          <IconDeviceMobile className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <b>{"用手机扫码登录"}</b>
          <span>
            {
              "在 ChisaBot 安卓 App 的登录页点「扫码绑定」，扫一下就登录到这个账号并直接进入主机器人，不用输入地址和密码。二维码 5 分钟有效、只能用一次；随时可以在这里撤销，手机会自动退出登录。"
            }
          </span>
        </div>
        <PairPhoneButton variant="default" />
      </div>
    </PageRows>
  );
}

export function NoDevices() {
  return (
    <EmptyState
      description="在电脑上安装 ChisaBot 客户端并用这个账号登录，或用安卓 App 扫「绑定手机」的二维码，它就会出现在这里。电脑关联后你的每个机器人都能在你开启的能力范围内使用它（能力默认「询问」，每次操作要你批准）；手机只用来登录聊天。"
      icon={<IconDeviceDesktop className="size-6" />}
      title="还没有关联的设备"
    />
  );
}

const POLICIES: Array<{ value: CapabilityPolicy; label: string }> = [
  { value: "off", label: "关闭" },
  { value: "ask", label: "询问" },
  { value: "allow", label: "允许" },
];

function PolicySegmented({
  value,
  onChange,
  label,
  disabled,
}: {
  value: CapabilityPolicy;
  onChange: (value: CapabilityPolicy) => void;
  label: string;
  disabled?: boolean;
}) {
  // 分段选择的键盘约定（2026-10-20）：roving tabindex + 方向键换档。
  const keys = useSegmentedKeys<CapabilityPolicy>({
    value,
    values: POLICIES.map((policy) => policy.value),
    onChange,
    disabled,
  });
  return (
    <div
      aria-label={label}
      className="sg-segmented device-seg"
      {...keys.groupProps}
      ref={keys.groupRef}
      role="radiogroup"
    >
      {POLICIES.map((policy) => (
        // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了
        <button
          aria-checked={value === policy.value}
          className={cn("sg-segmented-item", `is-${policy.value}`)}
          disabled={disabled}
          key={policy.value}
          onClick={() => onChange(policy.value)}
          role="radio"
          tabIndex={keys.itemTabIndex(policy.value)}
          type="button"
        >
          {policy.label}
        </button>
      ))}
    </div>
  );
}

type Draft = {
  capabilities: DeviceCapabilities;
  allowedRoots: string[];
  name: string;
};

function draftOf(device: DeviceView): Draft {
  return {
    capabilities: { ...device.capabilities },
    allowedRoots: [...device.allowedRoots],
    name: device.name,
  };
}

function sameDraft(a: Draft, b: Draft) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 权限页：能力、允许的文件夹、谁可以使用（说明 + 最近使用）、名称；改动后出现未保存栏。 */
export function DevicePermissions({
  device,
  isThisPc = false,
}: {
  device: DeviceView;
  isThisPc?: boolean;
}) {
  const queryClient = useQueryClient();
  const base = useMemo(() => draftOf(device), [device]);
  const [edits, setEdits] = useState<Draft | null>(null);
  const [newRoot, setNewRoot] = useState("");
  const fieldId = useId();
  const draft = edits ?? base;
  const dirty = edits !== null && !sameDraft(edits, base);
  /* 保存栏亮着时切左栏、后退先确认，和常驻指令页同一套（审查模块 12 第 3 条）。 */
  useUnsavedGuard(dirty);
  const locked = device.revoked;

  const save = useAsyncAction(async () => {
    const next = await patchDevice(device.id, {
      capabilities: draft.capabilities,
      allowedRoots: draft.allowedRoots,
      name: draft.name.trim() || device.name,
    });
    queryClient.setQueryData(deviceKeys.detail(device.id), next);
    void queryClient.invalidateQueries({ queryKey: deviceKeys.all });
    setEdits(null);
  });

  const update = (fn: (current: Draft) => Draft) => {
    setEdits((current) => fn(current ?? base));
  };
  const addRoots = (paths: string[]) =>
    update((current) => {
      const next = [...current.allowedRoots];
      for (const value of paths)
        if (!next.some((r) => r.toLowerCase() === value.toLowerCase()))
          next.push(value);
      return { ...current, allowedRoots: next };
    });
  const pick = useAsyncAction(async () => {
    const paths = (await pcBridge()?.pickFolders()) ?? [];
    if (paths.length) addRoots(paths);
  });
  const rootProblem =
    newRoot.trim() && !/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(newRoot.trim())
      ? "请填写绝对路径，例如 C:\\Users\\你\\Documents"
      : null;

  return (
    <>
      <FullAccessCard device={device} />
      <section
        className={cn("device-section", device.fullAccess && "is-overridden")}
      >
        <h2 className="device-section-t">
          {device.fullAccess
            ? "能力（完全访问开启中，以下设置暂不生效）"
            : "能力"}
        </h2>
        <p className="device-section-s">
          {
            "新电脑默认全部「询问」。「询问」= 每次在这台电脑的弹窗或这里确认；「允许」= 直接执行。所有操作都会记录。"
          }
        </p>
        <PageRows>
          {DEVICE_CAPABILITIES.map((capability, index) => {
            const info = CAPABILITY_INFO[capability];
            const Icon = CAP_ICON[capability];
            return (
              <div key={capability}>
                {index > 0 ? <Separator /> : null}
                <SettingsRow
                  actions={
                    <PolicySegmented
                      disabled={locked}
                      label={info.label}
                      onChange={(value) =>
                        update((current) => ({
                          ...current,
                          capabilities: {
                            ...current.capabilities,
                            [capability]: value,
                          },
                        }))
                      }
                      value={draft.capabilities[capability]}
                    />
                  }
                  description={info.description}
                  kind="control"
                  title={
                    <span className="device-cap-t">
                      <Icon className="size-4" />
                      {info.label}
                      {info.dangerous ? (
                        <StatusPill tone="warn">{"高风险"}</StatusPill>
                      ) : null}
                    </span>
                  }
                />
              </div>
            );
          })}
        </PageRows>
      </section>

      <section className="device-section">
        <h2 className="device-section-t">{"允许的文件夹"}</h2>
        <p className="device-section-s">
          {isThisPc
            ? "「读取文件」「写入文件」只能访问这些文件夹（含子文件夹）。在这台电脑上可以直接用「选择文件夹…」挑选。"
            : "「读取文件」「写入文件」只能访问这些文件夹（含子文件夹）。也可以在那台电脑的 PC 客户端里用文件夹选择器添加。"}
        </p>
        <PageRows>
          {draft.allowedRoots.length ? (
            draft.allowedRoots.map((root, index) => (
              <div key={root}>
                {index > 0 ? <Separator /> : null}
                <ListRow
                  actions={
                    <Button
                      aria-label={`移除 ${root}`}
                      disabled={locked}
                      onClick={() =>
                        update((current) => ({
                          ...current,
                          allowedRoots: current.allowedRoots.filter(
                            (r) => r !== root,
                          ),
                        }))
                      }
                      size="icon"
                      variant="ghost"
                    >
                      <IconTrash />
                    </Button>
                  }
                  icon={<IconFolder className="size-5" />}
                  title={<code className="device-path">{root}</code>}
                />
              </div>
            ))
          ) : (
            <div className="device-empty-line">
              {"还没有允许的文件夹，文件类能力暂时用不了。"}
            </div>
          )}
          <Separator />
          <form
            className="device-root-form"
            onSubmit={(event) => {
              event.preventDefault();
              const value = newRoot.trim();
              if (!value || rootProblem) return;
              addRoots([value]);
              setNewRoot("");
            }}
          >
            <Input
              aria-describedby={
                rootProblem ? `${fieldId}-root-error` : undefined
              }
              aria-invalid={!!rootProblem}
              aria-label="添加允许的文件夹"
              disabled={locked}
              onChange={(event) => setNewRoot(event.target.value)}
              placeholder={
                device.platform === "win32"
                  ? "C:\\Users\\你\\Documents"
                  : "/home/你/Documents"
              }
              value={newRoot}
            />
            <Button
              disabled={locked || !newRoot.trim() || !!rootProblem}
              size="sm"
              type="submit"
              variant="outline"
            >
              <IconFolderPlus />
              {"添加"}
            </Button>
            {isThisPc && pcBridge() ? (
              <Button
                disabled={locked}
                feedback={{
                  pending: "选择中…",
                  success: "已添加",
                  error: "失败",
                }}
                onClick={() => void pick.run()}
                size="sm"
                state={pick.state}
                type="button"
              >
                <IconFolder />
                {"选择文件夹…"}
              </Button>
            ) : null}
          </form>
          {rootProblem ? (
            <div className="device-field-error" id={`${fieldId}-root-error`}>
              {rootProblem}
            </div>
          ) : null}
        </PageRows>
      </section>

      <section className="device-section">
        <h2 className="device-section-t">{"谁可以使用"}</h2>
        <p className="device-section-s">
          {
            "设备属于你的账号，不再按机器人单独授权：你的每个机器人都能在上面开启的能力和允许的文件夹范围内使用它（只在它在线时），「询问」的操作每次先问你，紧急停止对所有机器人立即生效。"
          }
        </p>
        <PageRows>
          <SettingsRow
            actions={<StatusPill tone="accent">{"共用"}</StatusPill>}
            description={
              device.lastUsedBy
                ? `最近使用：${lastUsedText(device.lastUsedBy)}`
                : "还没有机器人使用过这台设备。"
            }
            kind="control"
            title={
              <span className="device-cap-t">
                <IconRobot className="size-4" />
                {"你的所有机器人"}
              </span>
            }
          />
        </PageRows>
      </section>

      <section className="device-section">
        <h2 className="device-section-t">{"名称"}</h2>
        <PageRows>
          <SettingsRow
            actions={
              <Input
                aria-label="设备名称"
                className="device-name-input"
                disabled={locked}
                maxLength={64}
                onChange={(event) => {
                  const name = event.target.value;
                  update((current) => ({ ...current, name }));
                }}
                value={draft.name}
              />
            }
            description="在设备列表、审批弹窗和机器人看到的设备列表里显示的名字。"
            kind="control"
            title="设备名称"
          />
        </PageRows>
      </section>

      <SaveBar show={dirty || save.state !== "idle"}>
        <Button
          disabled={save.state === "pending"}
          onClick={() => {
            setEdits(null);
          }}
          size="sm"
          variant="ghost"
        >
          {"放弃"}
        </Button>
        <Button
          feedback="save"
          onClick={() => void save.run()}
          size="sm"
          state={save.state}
        >
          {"保存"}
        </Button>
      </SaveBar>
    </>
  );
}

function actorText(entry: DeviceAuditEntry) {
  if (entry.actorType === "bot") return entry.actorName ?? "机器人";
  if (entry.actorType === "device") return "PC 客户端";
  if (entry.actorType === "user")
    return entry.actorName ? `${entry.actorName}（网页）` : "网页";
  return "系统";
}

export function AuditList({ entries }: { entries: DeviceAuditEntry[] }) {
  if (!entries.length)
    return <div className="device-empty-line">{"还没有任何操作记录。"}</div>;
  return (
    <div className="device-audit">
      {entries.map((entry) => {
        const outcome = OUTCOME_LABEL[entry.outcome] ?? {
          text: entry.outcome,
          tone: "muted" as const,
        };
        const action =
          ACTION_LABEL[entry.action] ??
          (entry.action in OPERATION_LABEL
            ? OPERATION_LABEL[entry.action as keyof typeof OPERATION_LABEL]
            : entry.action);
        return (
          <div className="device-audit-row" key={entry.id}>
            <time className="device-audit-time" dateTime={entry.at}>
              {new Date(entry.at).toLocaleString("zh-CN", {
                month: "numeric",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
            </time>
            <div className="min-w-0 flex-1">
              <div className="device-audit-t">
                <b>{actorText(entry)}</b>
                <span>{action}</span>
              </div>
              {entry.summary ? (
                <div className="device-audit-s">{entry.summary}</div>
              ) : null}
              {entry.detail ? (
                <div className="device-audit-d">{entry.detail}</div>
              ) : null}
            </div>
            <div className="device-audit-r">
              <StatusPill
                tone={
                  (outcome.tone === "muted"
                    ? "neutral"
                    : outcome.tone) as StatusTone
                }
              >
                {outcome.text}
              </StatusPill>
              {entry.durationMs !== null ? (
                <span className="device-audit-ms">{`${entry.durationMs} ms`}</span>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const PC_UPDATE_TEXT: Record<PcUpdateState["status"], string> = {
  idle: "",
  checking: "正在检查…",
  available: "发现新版本，准备下载",
  downloading: "正在后台下载",
  verifying: "正在校验更新包签名",
  downloaded: "已下载，重启后安装",
  none: "已是最新版本",
  error: "检查更新失败",
};

/** 「本机」标签里的客户端更新（docs/online-update.md）：自动更新开关 + 当前状态 + 检查 / 重启安装。 */
function PcUpdateRows({
  local,
  onLocal,
}: {
  local: PcLocalState;
  onLocal: (next: PcLocalState) => void;
}) {
  const bridge = pcBridge();
  const update = local.update as PcUpdateState;
  const [busy, setBusy] = useState(false);
  const check = useAsyncAction(
    async () => {
      const next = await bridge?.checkUpdate?.();
      if (next?.status === "error")
        throw new Error(next.error || "检查更新失败");
      if (bridge) onLocal(await bridge.state());
    },
    { errorToast: (error) => error.message },
  );
  const install = useAsyncAction(async () => {
    await bridge?.installUpdate?.();
  });
  const stale = update.feedStale;
  const status = stale
    ? `更新源已失效（源上最高 ${stale.version}）${update.feedUrl && update.feedUrl !== stale.url ? "，已改用内置更新源" : ""}`
    : update.status === "downloading" && typeof update.percent === "number"
      ? `正在后台下载 ${Math.round(update.percent)}%`
      : PC_UPDATE_TEXT[update.status];
  const detail = [
    `当前 ${local.version}`,
    update.version && update.status !== "none"
      ? `新版本 ${update.version}`
      : "",
    status,
    update.status === "error" && update.error ? update.error : "",
    update.supported && update.signing === false ? "此版本未启用更新验签" : "",
    update.checkedAt
      ? `上次检查 ${new Date(update.checkedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      <SettingsRow
        checked={!!local.autoUpdate && update.supported}
        description={
          update.supported
            ? "实时接收服务端发版推送并定期检查，有新版本自动后台下载并在验签后提示重启安装（也可在「设置 → 版本与更新」统一管理）。"
            : "只有安装版能自动更新；免安装版请到「设置 → 设备」下载最新安装包。"
        }
        disabled={busy || !update.supported}
        kind="toggle"
        onCheckedChange={async (value) => {
          if (!bridge) return;
          setBusy(true);
          try {
            onLocal(await bridge.setLocal({ autoUpdate: value }));
          } catch (error) {
            toast.error(error instanceof Error ? error.message : "修改失败");
          } finally {
            setBusy(false);
          }
        }}
        switchLabel="自动更新"
        title="自动更新"
      />
      <Separator />
      <SettingsRow
        actions={
          update.status === "downloaded" ? (
            <Button
              feedback={{
                pending: "等待确认…",
                success: "正在重启",
                error: "失败",
              }}
              onClick={() => void install.run()}
              size="sm"
              state={install.state}
            >
              {"立即重启以安装"}
            </Button>
          ) : update.status === "downloading" || update.status === "verifying" ? (
            <Button
              onClick={() => void install.run()}
              size="sm"
              variant="outline"
            >
              {"查看更新进度"}
            </Button>
          ) : (
            <Button
              disabled={!update.supported || update.status === "checking"}
              feedback={{
                pending: "检查中…",
                success: "已检查",
                error: "检查失败",
              }}
              onClick={() => void check.run()}
              size="sm"
              state={check.state}
              variant="outline"
            >
              {"检查更新"}
            </Button>
          )
        }
        description={detail}
        kind="control"
        title="客户端版本"
      />
    </>
  );
}

/**
 * 「本机」标签：只在 PC 客户端里、而且看的正是这台电脑时出现（DESIGN.md §16.4）。这些设置只存在这台电脑上，
 * 通过 PC 客户端的本机桥读写；放松安全的改动由 PC 弹出本机确认窗，用户在那里取消时这里的开关回到原位。
 */
export function ThisPcPanel({
  local,
  onLocal,
}: {
  local: PcLocalState;
  onLocal: (next: PcLocalState) => void;
}) {
  const bridge = pcBridge();
  const [busy, setBusy] = useState<string | null>(null);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [shortcutFeedback, setShortcutFeedback] = useState<string | null>(null);
  const logout = useAsyncAction(async () => {
    await bridge?.logout();
  });
  const set = async (key: keyof PcLocalPatch, value: boolean) => {
    if (!bridge) return;
    setBusy(key);
    try {
      const next = await bridge.setLocal({ [key]: value });
      onLocal(next);
      if (key === "quickAskEnabled") {
        setShortcutFeedback(next.quickAskShortcutStatus?.error || null);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "修改失败");
    } finally {
      setBusy(null);
    }
  };
  const applyShortcut = useCallback(
    async (accelerator: string) => {
      if (!bridge) return;
      setBusy("quickAskShortcut");
      setShortcutFeedback(null);
      try {
        const next = await bridge.setLocal({
          quickAskEnabled: true,
          quickAskShortcut: accelerator,
        });
        onLocal(next);
        const status = next.quickAskShortcutStatus;
        if (status?.conflict || status?.status === "invalid") {
          setShortcutFeedback(
            status.error || "该快捷键已被系统或其他应用占用，已保留原快捷键。",
          );
        } else {
          setShortcutFeedback(null);
          toast.success(
            `已更新全局随手问快捷键为 ${next.quickAskShortcutLabel || formatQuickAskAccelerator(accelerator, next.platform)}`,
          );
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : "修改快捷键失败";
        setShortcutFeedback(msg);
        toast.error(msg);
      } finally {
        setBusy(null);
        setRecordingShortcut(false);
      }
    },
    [bridge, onLocal],
  );

  useEffect(() => {
    if (!recordingShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (
        event.key === "Escape" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        setRecordingShortcut(false);
        return;
      }
      const parsed = keyboardEventToAccelerator(event, local.platform);
      if (!parsed) return;
      if (!parsed.ok) {
        setShortcutFeedback(parsed.error);
        return;
      }
      void applyShortcut(parsed.accelerator);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [applyShortcut, local.platform, recordingShortcut]);

  const quickAskEnabled = local.quickAskEnabled !== false;
  const quickAskShortcut =
    local.quickAskShortcut || DEFAULT_QUICK_ASK_SHORTCUT;
  const quickAskLabel =
    local.quickAskShortcutLabel ||
    formatQuickAskAccelerator(quickAskShortcut, local.platform);
  const shortcutStatus = local.quickAskShortcutStatus;
  const shortcutError =
    shortcutFeedback ||
    (shortcutStatus?.conflict || shortcutStatus?.status === "invalid"
      ? shortcutStatus.error
      : "");
  const isDefaultShortcut = quickAskShortcut === DEFAULT_QUICK_ASK_SHORTCUT;
  const online = local.agentState === "online";
  return (
    <>
      <section className="device-section">
        <h2 className="device-section-t">{"这台电脑"}</h2>
        <p className="device-section-s">
          {
            "这些设置只保存在这台电脑上，网页和手机看不到也改不了。放松安全的改动需要在这台电脑上再确认一次。"
          }
        </p>
        <PageRows>
          <SettingsRow
            actions={
              <StatusPill
                dot={online}
                tone={
                  online
                    ? "ok"
                    : local.localPaused
                      ? "danger"
                      : local.agentState === "revoked"
                        ? "neutral"
                        : "warn"
                }
              >
                {local.statusText}
              </StatusPill>
            }
            description={`${local.serverUrl} · 客户端 ${local.version} · ${local.hostname}`}
            kind="control"
            title="节点连接"
          />
          <Separator />
          <SettingsRow
            checked={local.localPaused}
            description="立即拒绝一切远程操作、取消进行中的操作和审批；断网时也有效。也可以在托盘菜单里按。"
            disabled={busy === "localPaused"}
            kind="toggle"
            onCheckedChange={(value) => void set("localPaused", value)}
            switchLabel="本机紧急停止"
            title={
              <span className="device-cap-t">
                <IconPlayerStopFilled className="size-4 text-[var(--danger)]" />
                {"本机紧急停止"}
              </span>
            }
          />
          <Separator />
          <SettingsRow
            badge={<StatusPill tone="ok">{"推荐"}</StatusPill>}
            checked={local.forceLocalApproval}
            description="命令行、写入文件、鼠标键盘即使在权限里设为「允许」，也先在这台电脑上弹窗确认。服务器被攻破也无法静默操作这台电脑。"
            disabled={busy === "forceLocalApproval"}
            kind="toggle"
            onCheckedChange={(value) => void set("forceLocalApproval", value)}
            switchLabel="高风险操作始终在本机确认"
            title={
              <span className="device-cap-t">
                <IconShieldCheck className="size-4" />
                {"高风险操作始终在本机确认"}
              </span>
            }
          />
          <Separator />
          <SettingsRow
            checked={local.autoStart}
            description="登录 Windows 后自动启动 ChisaBot，保持节点在线。"
            disabled={busy === "autoStart"}
            kind="toggle"
            onCheckedChange={(value) => void set("autoStart", value)}
            switchLabel="开机自动启动"
            title="开机自动启动"
          />
          <Separator />
          <SettingsRow
            checked={local.startHidden}
            description="启动时不打开窗口，只在托盘里运行。"
            disabled={busy === "startHidden"}
            kind="toggle"
            onCheckedChange={(value) => void set("startHidden", value)}
            switchLabel="启动时隐藏到托盘"
            title="启动时隐藏到托盘"
          />
          <Separator />
          <SettingsRow
            badge={
              shortcutStatus?.conflict ? (
                <StatusPill tone="warn">{"快捷键冲突"}</StatusPill>
              ) : null
            }
            checked={quickAskEnabled}
            description="在任意应用前通过全局快捷键唤起轻量化悬浮随手问条，不打断当前窗口。"
            disabled={busy === "quickAskEnabled"}
            kind="toggle"
            onCheckedChange={(value) => {
              setRecordingShortcut(false);
              void set("quickAskEnabled", value);
            }}
            switchLabel="启用全局随手问快捷键"
            title={
              <span className="device-cap-t">
                <IconKeyboard className="size-4" />
                {"全局随手问快捷键"}
              </span>
            }
          />
          <Separator />
          <SettingsRow
            actions={
              <div className="flex flex-wrap items-center justify-end gap-2">
                <kbd
                  className="inline-flex min-w-16 items-center justify-center rounded-md border border-border/80 bg-muted/60 px-2.5 py-1 font-mono text-xs text-foreground"
                  data-testid="quick-ask-shortcut-badge"
                >
                  {recordingShortcut ? "请按下组合键…" : quickAskLabel}
                </kbd>
                <Button
                  data-testid="quick-ask-shortcut-record-btn"
                  disabled={busy === "quickAskShortcut"}
                  onClick={() => {
                    setShortcutFeedback(null);
                    setRecordingShortcut((prev) => !prev);
                  }}
                  size="sm"
                  type="button"
                  variant={recordingShortcut ? "default" : "outline"}
                >
                  {recordingShortcut ? "取消录制 (Esc)" : "录制快捷键"}
                </Button>
                {!isDefaultShortcut ? (
                  <Button
                    data-testid="quick-ask-shortcut-reset-btn"
                    disabled={busy === "quickAskShortcut"}
                    onClick={() => {
                      setRecordingShortcut(false);
                      void applyShortcut(DEFAULT_QUICK_ASK_SHORTCUT);
                    }}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {"恢复默认"}
                  </Button>
                ) : null}
              </div>
            }
            description={
              shortcutError ? (
                <span
                  className="text-[var(--danger)]"
                  data-testid="quick-ask-shortcut-conflict"
                  role="alert"
                >
                  {shortcutError}
                </span>
              ) : recordingShortcut ? (
                "请同时按下修饰键（Ctrl / Cmd / Alt / Shift）与主键完成录制，按 Esc 取消。"
              ) : quickAskEnabled ? (
                `当前使用 ${quickAskLabel} 唤起悬浮随手问条；更改后立即生效，无需重启。`
              ) : (
                `全局快捷键当前已关闭；重新开启后将使用 ${quickAskLabel}。`
              )
            }
            kind="control"
            title="随手问唤起组合键"
          />
          {local.update ? (
            <>
              <Separator />
              <PcUpdateRows local={local} onLocal={onLocal} />
            </>
          ) : null}
          <Separator />
          <SettingsRow
            actions={
              <StatusPill tone={local.tokenProtected ? "ok" : "warn"}>
                {local.tokenProtected ? "已加密" : "未加密"}
              </StatusPill>
            }
            description={
              local.tokenProtected
                ? "已用 Windows 数据保护（DPAPI）加密，只有当前 Windows 用户能解开。"
                : "这台电脑不支持系统加密，令牌以普通文件保存。"
            }
            kind="control"
            title="设备令牌"
          />
        </PageRows>
      </section>
      <section className="device-section">
        <h2 className="device-section-t is-danger">{"账号"}</h2>
        <PageRows className="device-danger">
          <SettingsRow
            actions={
              <Button
                feedback={{
                  pending: "等待确认…",
                  success: "已退出",
                  error: "失败",
                }}
                onClick={() => void logout.run()}
                size="sm"
                state={logout.state}
                variant="destructive"
              >
                {"退出登录"}
              </Button>
            }
            description="作废这台电脑的设备令牌、清除登录状态，回到设置向导。可以换一台服务器或换个账号重新登录。"
            kind="control"
            title="退出登录 / 换服务器"
          />
        </PageRows>
      </section>
    </>
  );
}
