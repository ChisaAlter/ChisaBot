import {
  IconAlertTriangle,
  IconBrandDingtalk,
  IconBrandQq,
  IconBrandTelegram,
  IconBrandWechat,
  IconCheck,
  IconChevronDown,
  IconDots,
  IconFileText,
  IconMessageCircle,
  IconPencil,
  IconPlugConnected,
  IconQrcode,
  IconRefresh,
  IconRobot,
  IconTrash,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { useAbortScope, useExternalConnection } from "@/hooks";
import {
  IM_PLATFORMS,
  IM_STATUS_LABEL,
  type ImConnectionView,
  type ImField,
  type ImPlatform,
  type ImPlatformInfo,
  imPlatform,
} from "../../../../shared/im";
import { PairQr } from "@/components/devices/pair-phone";
import {
  PageEmpty,
  PageRows,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SecretInput,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useRetainedValue } from "@/lib/motion";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import {
  agoText,
  createImConnection,
  deleteImConnection,
  type ImConnectionDraft,
  type ImConnectionInput,
  imConnectionInput,
  type ImQrStartResult,
  type ImTestResult,
  imKeys,
  imLogsQueryOptions,
  pollImQr,
  startImQr,
  testImConnection,
  testImDraft,
  updateImConnection,
} from "@/lib/im";
import { cn } from "@/lib/utils";

/**
 * 设置 → IM 接入（DESIGN.md §49）。一行一个连接：平台图标 · 名字 · 平台 / 机器人 / 最后消息 · 状态徽章 · 启用开关 · ⋯。
 * 添加 / 编辑在玻璃弹窗里：先选平台（新建时），支持扫码一键绑定或手动填写凭据、选机器人；保存前可以「测试连接」。
 */

const DOCS_URL = "https://github.com/ChisaAlter/ChisaBot/blob/main/docs/im.md";

export function PlatformIcon({
  platform,
  className,
}: {
  platform: ImPlatform;
  className?: string;
}) {
  const Icon =
    platform === "qq_official" || platform === "onebot"
      ? IconBrandQq
      : platform === "weixin" || platform === "wecom_bot"
        ? IconBrandWechat
        : platform === "dingtalk"
          ? IconBrandDingtalk
          : platform === "telegram"
            ? IconBrandTelegram
            : IconMessageCircle;
  return (
    <span className={cn("im-ico", `is-${platform}`, className)}>
      <Icon className="size-5" />
    </span>
  );
}

export function ImStatusBadge({
  connection,
}: {
  connection: Pick<ImConnectionView, "status">;
}) {
  const tone =
    connection.status === "connected"
      ? "ok"
      : connection.status === "error"
        ? "danger"
        : connection.status === "disabled"
          ? "neutral"
          : "warn";
  return (
    <StatusPill aria-live="polite" dot tone={tone}>
      {IM_STATUS_LABEL[connection.status]}
    </StatusPill>
  );
}

/** 平台卡片网格：空状态和「添加连接」第一步都用它。 */
export function PlatformGrid({
  onPick,
}: {
  onPick: (platform: ImPlatform) => void;
}) {
  return (
    <div className="im-platforms">
      {IM_PLATFORMS.map((platform) => (
        <button
          className="im-platform"
          key={platform.id}
          onClick={() => onPick(platform.id)}
          type="button"
        >
          <PlatformIcon platform={platform.id} />
          <span className="min-w-0 flex-1">
            <span className="im-platform-t">
              {platform.name}
              <StatusPill tone={platform.official ? "ok" : "warn"}>
                {platform.official ? "官方" : "非官方"}
              </StatusPill>
              {platform.qrAuth ? (
                <StatusPill tone="accent">{"扫码绑定"}</StatusPill>
              ) : null}
            </span>
            <span className="im-platform-s">{platform.summary}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

export function ConnectionRow({
  connection,
  botName,
  onEdit,
  onLogs,
}: {
  connection: ImConnectionView;
  botName: string | null;
  onEdit: () => void;
  onLogs: () => void;
}) {
  const queryClient = useQueryClient();
  const info = imPlatform(connection.platform);
  const refresh = () => queryClient.invalidateQueries({ queryKey: imKeys.all });
  const [enabled, setEnabled] = useState(connection.enabled);
  const [prevEnabled, setPrevEnabled] = useState(connection.enabled);
  if (connection.enabled !== prevEnabled) {
    setPrevEnabled(connection.enabled);
    setEnabled(connection.enabled);
  }
  const toggle = useAsyncAction(
    async (next: boolean) => {
      setEnabled(next);
      try {
        await updateImConnection(connection.id, { enabled: next });
      } catch (error) {
        setEnabled(!next);
        throw error;
      }
      await refresh();
    },
    { errorToast: (error) => `${error.message}` },
  );
  const test = useAsyncAction(
    async () => {
      const result = await testImConnection(connection.id);
      if (result.ok) toast.success(result.detail);
      else toast.error(result.detail);
      await refresh();
    },
    { errorToast: (error) => `测试失败：${error.message}` },
  );
  const remove = useAsyncAction(
    async () => {
      await deleteImConnection(connection.id);
      await refresh();
    },
    { errorToast: (error) => `删除失败：${error.message}` },
  );
  const facts = [
    info?.name ?? connection.platform,
    connection.account,
    connection.lastMessageAt
      ? `最后消息 ${agoText(connection.lastMessageAt)}`
      : "还没有收到消息",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Item
      className={cn(
        remove.state === "pending" && "pointer-events-none opacity-60",
      )}
      size="sm"
    >
      <ItemMedia>
        <PlatformIcon platform={connection.platform} />
      </ItemMedia>
      <ItemContent>
        <button
          className="block w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onEdit}
          type="button"
        >
          <ItemTitle className="flex flex-wrap items-center gap-2">
            <span>{connection.name}</span>
            <StatusPill tone="neutral">
              <IconRobot aria-hidden className="mr-1 inline size-3" />
              {botName ?? "机器人已不在"}
            </StatusPill>
            {connection.ownerUsers.length ? (
              <StatusPill tone="neutral">{`主人 ${connection.ownerUsers.length} 人`}</StatusPill>
            ) : (
              <StatusPill tone="warn">{"未绑定主人"}</StatusPill>
            )}
            {connection.allowUsers.length ? (
              <StatusPill tone="neutral">{`白名单 ${connection.allowUsers.length} 人`}</StatusPill>
            ) : null}
            {connection.allowDevices ? (
              <StatusPill tone="warn">{"可用电脑和设备"}</StatusPill>
            ) : null}
            {connection.allowPrivate ? (
              <StatusPill tone="warn">{"允许内网地址"}</StatusPill>
            ) : null}
          </ItemTitle>
          <ItemDescription className="line-clamp-none space-y-1">
            <span className="block">{facts}</span>
            {!connection.ownerUsers.length ? (
              <span className="block text-amber-600 text-xs dark:text-amber-400">
                {connection.allowUsers.length
                  ? "未绑定主人：白名单里的人能聊天，但没人能在 IM 里审批。在平台里给机器人发 /id 拿到你的 id，编辑连接填到「主人」里。"
                  : "未绑定主人：机器人不会回复任何人。在平台里给机器人发 /id 拿到你的 id，编辑连接填到「主人」里。"}
              </span>
            ) : null}
            {connection.enabled &&
            connection.status === "error" &&
            connection.statusDetail ? (
              <span className="block text-destructive text-xs">
                {connection.statusDetail}
              </span>
            ) : null}
          </ItemDescription>
        </button>
      </ItemContent>
      <ItemActions className="shrink-0">
        <ImStatusBadge
          connection={{
            status: enabled
              ? connection.enabled
                ? connection.status
                : "connecting"
              : "disabled",
          }}
        />
        <Switch
          aria-label={
            enabled
              ? `停用「${connection.name}」`
              : `启用「${connection.name}」`
          }
          checked={enabled}
          disabled={toggle.state === "pending"}
          onCheckedChange={(next) => void toggle.run(next)}
        />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                aria-label={`「${connection.name}」的更多操作`}
                size="icon-sm"
                title={"更多操作"}
                type="button"
                variant="ghost"
              />
            }
          >
            <IconDots className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="glass-pop w-[220px] p-1.5"
          >
            <DropdownMenuItem className="glass-mi" onClick={onEdit}>
              <IconPencil className="size-[18px] shrink-0 opacity-80" />
              <span className="min-w-0 flex-1">{"编辑…"}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="glass-mi"
              disabled={test.state === "pending"}
              onClick={() => void test.run()}
            >
              <IconPlugConnected className="size-[18px] shrink-0 opacity-80" />
              <span className="min-w-0 flex-1">
                {test.state === "pending" ? "测试中…" : "测试连接"}
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem className="glass-mi" onClick={onLogs}>
              <IconFileText className="size-[18px] shrink-0 opacity-80" />
              <span className="min-w-0 flex-1">{"查看日志…"}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator className="glass-sep" />
            <DropdownMenuItem
              className="glass-mi is-danger"
              onClick={async () => {
                const ok = await confirmDialog({
                  title: `删除「${connection.name}」？`,
                  description:
                    "会断开这个平台账号，删掉保存的凭据和日志。机器人在网页上的对话记录会保留。",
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
      </ItemActions>
    </Item>
  );
}

/** 一个平台字段的输入框。密钥字段：已保存时占位写「已保存，留空不改」。 */
function FieldInput({
  field,
  value,
  saved,
  onChange,
}: {
  field: ImField;
  value: string;
  saved: boolean;
  onChange: (value: string) => void;
}) {
  const id = `im-field-${field.key}`;
  return (
    <Field>
      <FieldLabel htmlFor={id}>
        {field.label}
        {field.required ? (
          <span className="ml-1.5 font-normal text-xs text-muted-foreground">
            {"必填"}
          </span>
        ) : null}
      </FieldLabel>
      {field.type === "select" ? (
        <Select
          onValueChange={(next) => onChange(String(next))}
          value={value || field.default || field.options?.[0]?.value || ""}
        >
          <SelectTrigger className="w-full" id={id}>
            <SelectValue>
              {(current: string) =>
                field.options?.find((option) => option.value === current)
                  ?.label ?? current
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {field.options?.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      ) : field.type === "secret" ? (
        <SecretInput
          id={id}
          onChange={(event) => onChange(event.target.value)}
          placeholder={
            saved
              ? "已保存，留空不改"
              : (field.placeholder ?? field.default ?? "")
          }
          value={value}
        />
      ) : (
        <Input
          autoComplete="off"
          id={id}
          onChange={(event) => onChange(event.target.value)}
          placeholder={field.placeholder ?? field.default ?? ""}
          spellCheck={false}
          type="text"
          value={value}
        />
      )}
      {field.help ? <FieldDescription>{field.help}</FieldDescription> : null}
    </Field>
  );
}

/** 多平台统一扫码授权（微信 / QQ 机器人 / 企业微信智能机器人 / 钉钉 / 飞书）：令牌留在服务器，浏览器只拿一次性键。 */
function PlatformQrLogin({
  platform,
  hint,
  baseUrl,
  domain,
  done,
  account,
  onDone,
}: {
  platform: ImPlatform;
  hint?: string;
  baseUrl?: string;
  domain?: string;
  done: boolean;
  account?: string | null;
  onDone: (
    loginKey: string,
    account: string | null,
    config?: Record<string, string>,
  ) => void;
}) {
  const [qr, setQr] = useState<ImQrStartResult | null>(null);
  const [status, setStatus] = useState<
    "idle" | "loading" | "wait" | "scanned" | "expired" | "error"
  >("idle");
  const [error, setError] = useState<string | null>(null);
  const scope = useAbortScope();
  const activeRun = useRef<AbortController | null>(null);
  const start = async () => {
    const controller = scope.fork(activeRun.current);
    activeRun.current = controller;
    setStatus("loading");
    setError(null);
    try {
      const next = await startImQr({ platform, baseUrl, domain });
      if (controller.signal.aborted) return;
      setQr(next);
      setStatus("wait");
      for (let round = 0; round < 60 && !controller.signal.aborted; round++) {
        const result = await pollImQr(next.qrcode);
        if (controller.signal.aborted) return;
        if (result.status === "confirmed" && result.loginKey) {
          setQr(null);
          setStatus("idle");
          onDone(result.loginKey, result.account ?? null, result.config);
          return;
        }
        if (result.status === "expired") {
          setStatus("expired");
          return;
        }
        setStatus(result.status === "scanned" ? "scanned" : "wait");
      }
      if (!controller.signal.aborted) setStatus("expired");
    } catch (err) {
      if (controller.signal.aborted) return;
      setStatus("error");
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  if (done && !qr)
    return (
      <div className="im-wx is-done">
        <IconCheck className="size-5" />
        <span className="flex-1">
          {account
            ? `已扫码绑定（${account}）。保存后即可开始对话。`
            : "已授权。保存后即可开始收发消息。"}
        </span>
        <Button onClick={() => void start()} size="sm" variant="outline">
          {"重新扫码"}
        </Button>
      </div>
    );
  return (
    <div className="im-wx">
      {qr ? (
        <div className="im-wx-qr">
          {qr.qrKind === "image" && qr.url.startsWith("data:image/") ? (
            <img
              alt="扫码绑定二维码"
              className={cn(
                "size-44 rounded-lg bg-white p-2",
                status === "expired" && "opacity-40",
              )}
              src={qr.url}
            />
          ) : (
            <PairQr dim={status === "expired"} value={qr.url} />
          )}
          <span className="im-wx-s">
            {status === "scanned"
              ? "已扫码，请在手机上确认授权…"
              : status === "expired"
                ? "二维码过期了"
                : (hint ?? "用对应手机客户端扫码绑定")}
          </span>
        </div>
      ) : (
        <span className="text-muted-foreground text-xs">
          {hint ?? "支持直接扫码一键创建并绑定机器人凭据"}
        </span>
      )}
      {error ? <span className="text-destructive text-xs">{error}</span> : null}
      {!qr || status === "expired" || status === "error" ? (
        <Button
          disabled={status === "loading"}
          onClick={() => void start()}
          size="sm"
          type="button"
        >
          {status === "expired" ? <IconRefresh /> : <IconQrcode />}
          {status === "loading"
            ? "获取二维码…"
            : status === "expired"
              ? "换一个二维码"
              : "扫码绑定"}
        </Button>
      ) : null}
    </div>
  );
}

type FormState = ImConnectionDraft & { qrAccount?: string | null };

function initialForm(
  info: ImPlatformInfo,
  connection?: ImConnectionView,
  defaultBot?: string,
): FormState {
  const config: Record<string, string> = {};
  for (const field of info.fields)
    if (field.type !== "secret")
      config[field.key] = connection?.config[field.key] ?? field.default ?? "";
  return {
    name: connection?.name ?? info.name,
    agentId: connection?.agentId ?? defaultBot ?? "",
    config,
    secrets: {},
    allowUsers: (connection?.allowUsers ?? []).join("\n"),
    ownerUsers: (connection?.ownerUsers ?? []).join("\n"),
    allowDevices: connection?.allowDevices ?? false,
    allowPrivate: connection?.allowPrivate ?? false,
    allowPrivateTouched: false,
  };
}

/** 添加 / 编辑连接的弹窗。 */
function ImDisclosure({
  summary,
  children,
}: {
  summary: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="im-adv" data-open={open || undefined}>
      <button
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between gap-2 py-3 text-left font-medium text-[13px] text-[var(--ink-2)]"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        <span>{summary}</span>
        <IconChevronDown
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform duration-200",
            open && "rotate-180",
          )}
        />
      </button>
      <SmoothCollapse open={open}>
        <div className="flex flex-col gap-3 pb-3">{children}</div>
      </SmoothCollapse>
    </div>
  );
}

export function ConnectionDialog({
  open,
  onOpenChange,
  connection,
  initialPlatform,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connection?: ImConnectionView;
  initialPlatform?: ImPlatform | null;
}) {
  const queryClient = useQueryClient();
  const bots = useQuery({ ...agentListQueryOptions(), enabled: open });
  // 只读缓存里已登录的用户（_authed 进门时就查过）：不引入 auth/queries——它带着
  // login-redirect → md-cache 一整串，曾把设置页块图连出 browser ↔ vendor-markdown 循环（§41.5）。
  const me = useQuery<AuthenticatedUser | null>({
    queryKey: authKeys.currentUser(),
    enabled: false,
  });
  const isAdmin = me.data?.role === "admin";
  const roster = useMemo(() => bots.data ?? [], [bots.data]);
  const defaultBotId = roster.find((bot) => bot.pinned)?.id ?? roster[0]?.id;
  const initialPlatformValue = connection?.platform ?? initialPlatform ?? null;
  const [platform, setPlatform] = useState<ImPlatform | null>(
    initialPlatformValue,
  );
  const info = platform ? imPlatform(platform) : undefined;
  const [form, setForm] = useState<FormState | null>(() =>
    open && info ? initialForm(info, connection, defaultBotId) : null,
  );
  const [stepsOpen, setStepsOpen] = useState(!connection);
  const [testResult, setTestResult] = useState<ImTestResult | null>(null);
  const [saved, setSaved] = useState<ImConnectionView | null>(null);
  const [resetEpoch, setResetEpoch] = useState(0);
  const [prevDialogDeps, setPrevDialogDeps] = useState({
    open,
    connection,
    initialPlatform,
    info,
  });

  const openOrTargetChanged =
    prevDialogDeps.open !== open ||
    prevDialogDeps.connection !== connection ||
    prevDialogDeps.initialPlatform !== initialPlatform;

  if (openOrTargetChanged) {
    if (open) {
      const nextPlatform = initialPlatformValue;
      const nextInfo = nextPlatform ? imPlatform(nextPlatform) : undefined;
      setPrevDialogDeps({ open, connection, initialPlatform, info: nextInfo });
      setPlatform(nextPlatform);
      setTestResult(null);
      setSaved(null);
      setStepsOpen(!connection);
      setResetEpoch(resetEpoch + 1);
      if (nextInfo) setForm(initialForm(nextInfo, connection, defaultBotId));
    } else {
      setPrevDialogDeps({ open, connection, initialPlatform, info });
    }
  } else if (prevDialogDeps.info !== info) {
    setPrevDialogDeps({ open, connection, initialPlatform, info });
    if (open && info) setForm(initialForm(info, connection, defaultBotId));
  } else if (form && !form.agentId && defaultBotId) {
    // 机器人列表晚到：新建时补上默认机器人。
    setForm({ ...form, agentId: defaultBotId });
  }

  const input = (): ImConnectionInput | null => {
    if (!form || !platform) return null;
    return imConnectionInput(form, platform, isAdmin);
  };

  const save = useAsyncAction(async () => {
    const body = input();
    if (!body) return;
    const result = connection
      ? await updateImConnection(connection.id, body)
      : await createImConnection(body);
    await queryClient.invalidateQueries({ queryKey: imKeys.all });
    // 反向连接：保存后要把地址和 token 给协议端，先别关。
    if (result.reversePath && !connection) setSaved(result);
    else setTimeout(() => onOpenChange(false), 600);
  });
  const test = useAsyncAction(
    async () => {
      const body = input();
      if (!body) return;
      setTestResult(null);
      const result = await testImDraft({
        ...body,
        ...(connection ? { id: connection.id } : {}),
      });
      setTestResult(result);
      // 没通过：按钮显示 ✕「测试失败」，原因在下面的红条里（不另弹提示）。
      if (!result.ok) throw new Error(result.detail);
    },
    { errorToast: false },
  );
  const resetTest = test.reset;
  useExternalConnection(open ? resetEpoch : null, () => {
    resetTest();
  });

  const visible = (field: ImField) =>
    !field.showIf ||
    (form?.config[field.showIf.key] ?? "") === field.showIf.equals;
  const reverse = saved ?? (connection?.reversePath ? connection : null);
  const visibleFields = info ? info.fields.filter(visible) : [];
  const primaryFields = info?.qrAuth
    ? visibleFields.filter((field) => field.type === "select")
    : visibleFields;
  const manualFields = info?.qrAuth
    ? visibleFields.filter(
        (field) =>
          field.type !== "select" &&
          !(platform === "weixin" && field.key === "token"),
      )
    : [];
  const hasSavedSecrets = Boolean(
    connection && Object.values(connection.secrets).some(Boolean),
  );

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {connection
              ? `编辑「${connection.name}」`
              : info
                ? `接入${info.name}`
                : "添加 IM 连接"}
          </DialogTitle>
          <DialogDescription>
            {info
              ? info.summary
              : "选一个平台。每个连接把一个平台账号交给你的一个机器人来回复，并与网页端共享该机器人的会话。"}
          </DialogDescription>
        </DialogHeader>
        {!info ? (
          <DialogBody className="mt-4">
            <PlatformGrid onPick={setPlatform} />
          </DialogBody>
        ) : form ? (
          <form
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            onSubmit={(event) => {
              event.preventDefault();
              if (save.state !== "pending" && !saved) void save.run();
            }}
          >
            <DialogBody className="mt-4">
              <FieldGroup>
                {info.risk ? (
                  <div className={cn("im-note", !info.official && "is-risk")}>
                    <IconAlertTriangle className="size-4 shrink-0" />
                    <span>{info.risk}</span>
                  </div>
                ) : null}
                <div className="im-steps">
                  <button
                    aria-expanded={stepsOpen}
                    className="im-steps-h"
                    onClick={() => setStepsOpen(!stepsOpen)}
                    type="button"
                  >
                    <span className="flex-1">{"怎么获取这些信息"}</span>
                    <IconChevronDown
                      className={cn(
                        "size-4 transition-transform",
                        stepsOpen && "rotate-180",
                      )}
                    />
                  </button>
                  {stepsOpen ? (
                    <ol>
                      {info.steps.map((step) => (
                        <li key={step}>{step}</li>
                      ))}
                      <li className="is-link">
                        <a
                          href={`${DOCS_URL}#${info.docAnchor}`}
                          rel="noreferrer"
                          target="_blank"
                        >
                          {"完整说明（docs/im.md）"}
                        </a>
                      </li>
                    </ol>
                  ) : null}
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="im-name">{"名称"}</FieldLabel>
                    <Input
                      id="im-name"
                      maxLength={40}
                      onChange={(event) =>
                        setForm({ ...form, name: event.target.value })
                      }
                      value={form.name}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="im-bot">
                      {"绑定机器人（与网页端共享对话）"}
                      <span className="ml-1.5 font-normal text-xs text-muted-foreground">
                        {"必填"}
                      </span>
                    </FieldLabel>
                    <Select
                      onValueChange={(next) =>
                        setForm({ ...form, agentId: String(next) })
                      }
                      value={form.agentId}
                    >
                      <SelectTrigger className="w-full" id="im-bot">
                        <SelectValue>
                          {(current: string) =>
                            roster.find((bot) => bot.id === current)?.name ??
                            (bots.isPending ? "加载中…" : "选择机器人")
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {roster.map((bot) => (
                            <SelectItem key={bot.id} value={bot.id}>
                              {bot.name}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                  {primaryFields.map((field) => (
                    <FieldInput
                      field={field}
                      key={field.key}
                      onChange={(value) =>
                        field.type === "secret"
                          ? setForm({
                              ...form,
                              secrets: { ...form.secrets, [field.key]: value },
                            })
                          : setForm({
                              ...form,
                              config: { ...form.config, [field.key]: value },
                            })
                      }
                      saved={Boolean(connection?.secrets[field.key])}
                      value={
                        field.type === "secret"
                          ? (form.secrets[field.key] ?? "")
                          : (form.config[field.key] ?? "")
                      }
                    />
                  ))}
                </div>
                {info.qrAuth && platform ? (
                  <PlatformQrLogin
                    account={form.qrAccount ?? connection?.account}
                    baseUrl={form.config.baseUrl}
                    domain={form.config.domain}
                    done={Boolean(form.qrLogin || hasSavedSecrets)}
                    hint={info.qrHint}
                    onDone={(loginKey, account, nextConfig) =>
                      setForm({
                        ...form,
                        qrLogin: loginKey,
                        qrAccount: account,
                        config: nextConfig
                          ? { ...form.config, ...nextConfig }
                          : form.config,
                      })
                    }
                    platform={platform}
                  />
                ) : null}
                {manualFields.length > 0 ? (
                  <ImDisclosure summary={"手动填写凭据（已有应用时可选）"}>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {manualFields.map((field) => (
                        <FieldInput
                          field={{ ...field, required: false }}
                          key={field.key}
                          onChange={(value) =>
                            field.type === "secret"
                              ? setForm({
                                  ...form,
                                  secrets: {
                                    ...form.secrets,
                                    [field.key]: value,
                                  },
                                })
                              : setForm({
                                  ...form,
                                  config: {
                                    ...form.config,
                                    [field.key]: value,
                                  },
                                })
                          }
                          saved={Boolean(connection?.secrets[field.key])}
                          value={
                            field.type === "secret"
                              ? (form.secrets[field.key] ?? "")
                              : (form.config[field.key] ?? "")
                          }
                        />
                      ))}
                    </div>
                  </ImDisclosure>
                ) : null}
                {reverse?.reversePath ? (
                  <div className="im-reverse">
                    <div className="font-medium text-xs text-muted-foreground">
                      {"在协议端新建「WebSocket 客户端」，填："}
                    </div>
                    <div className="im-reverse-row">
                      <span>{"地址"}</span>
                      <code className="device-code">{`${location.origin.replace(/^http/, "ws")}${reverse.reversePath}`}</code>
                      <CopyButton
                        size="sm"
                        value={`${location.origin.replace(/^http/, "ws")}${reverse.reversePath}`}
                      />
                    </div>
                    <div className="im-reverse-row">
                      <span>{"Token"}</span>
                      <code className="device-code">
                        {reverse.reverseToken ?? ""}
                      </code>
                      <CopyButton
                        size="sm"
                        value={reverse.reverseToken ?? ""}
                      />
                    </div>
                  </div>
                ) : null}
                <ImDisclosure summary={"谁能用 · 权限"}>
                  <Field>
                    <FieldLabel htmlFor="im-owner">
                      {"主人的平台用户 id（一行一个）"}
                    </FieldLabel>
                    <Textarea
                      id="im-owner"
                      onChange={(event) =>
                        setForm({ ...form, ownerUsers: event.target.value })
                      }
                      placeholder={"在平台里给机器人发 /id 可以看到自己的 id"}
                      rows={2}
                      value={form.ownerUsers}
                    />
                    <FieldDescription>
                      {
                        "主人本人的平台账号：能聊天，也是唯一能在私聊里回复「允许 / 拒绝」审批待确认操作的人。"
                      }
                    </FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="im-allow">
                      {"白名单（平台用户 id，一行一个；除主人外还能聊天的人）"}
                    </FieldLabel>
                    <Textarea
                      id="im-allow"
                      onChange={(event) =>
                        setForm({ ...form, allowUsers: event.target.value })
                      }
                      placeholder={"在平台里给机器人发 /id 可以看到自己的 id"}
                      rows={3}
                      value={form.allowUsers}
                    />
                    <FieldDescription>
                      {
                        "白名单里的人可以聊天，但不能在 IM 里审批。主人和白名单都不填 = 机器人不理任何人（不是所有人可用）。"
                      }
                    </FieldDescription>
                  </Field>
                  <Item size="sm" variant="muted">
                    <ItemContent>
                      <ItemTitle>{"允许使用电脑和设备"}</ItemTitle>
                      <ItemDescription className="line-clamp-none">
                        {
                          "打开后，在这里和机器人聊天的人也能让它操作云端浏览器和你关联的设备（仍按设备的「询问」规则）。机器人以你的身份运行，请确认名单里都是信得过的人。"
                        }
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <Switch
                        aria-label="允许使用电脑和设备"
                        checked={form.allowDevices}
                        onCheckedChange={(next) =>
                          setForm({ ...form, allowDevices: next })
                        }
                      />
                    </ItemActions>
                  </Item>
                  {isAdmin ? (
                    <Item size="sm" variant="muted">
                      <ItemContent>
                        <ItemTitle>{"允许内网地址（仅管理员可改）"}</ItemTitle>
                        <ItemDescription className="line-clamp-none">
                          {
                            "打开后，这个连接里管理员配置的协议端地址可以指向本机 / 内网 / Docker 容器（例如 NapCat 就在同一台机器上），云元数据地址照样拦截；用户和模型给的网址永远不放行。协议端在内网又开不了这个开关时，请用反向 WebSocket。"
                          }
                        </ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <Switch
                          aria-label="允许内网地址"
                          checked={form.allowPrivate}
                          onCheckedChange={(next) =>
                            setForm({
                              ...form,
                              allowPrivate: next,
                              allowPrivateTouched: true,
                            })
                          }
                        />
                      </ItemActions>
                    </Item>
                  ) : null}
                </ImDisclosure>
                <p className="text-muted-foreground text-xs">{`群聊：${info.groupNote} 在平台里发 /new 开始新话题，/id 查看自己的 id。`}</p>
                {testResult ? (
                  <div
                    className={cn(
                      "im-test",
                      testResult.ok ? "is-ok" : "is-bad",
                    )}
                    role="status"
                  >
                    {testResult.ok ? (
                      <IconCheck className="size-4 shrink-0" />
                    ) : (
                      <IconAlertTriangle className="size-4 shrink-0" />
                    )}
                    <span>{testResult.detail}</span>
                  </div>
                ) : null}
              </FieldGroup>
            </DialogBody>
            <DialogFooter className="mt-4">
              {!connection && !saved ? (
                <Button
                  className="mr-auto"
                  onClick={() => setPlatform(null)}
                  type="button"
                  variant="ghost"
                >
                  {"换平台"}
                </Button>
              ) : null}
              <Button
                feedback={{
                  pending: "测试中…",
                  success: "已测试",
                  error: "测试失败",
                }}
                onClick={() => void test.run()}
                state={test.state}
                type="button"
                variant="outline"
              >
                {"测试连接"}
              </Button>
              {saved ? (
                <Button onClick={() => onOpenChange(false)} type="button">
                  {"完成"}
                </Button>
              ) : (
                <Button
                  disabled={!form.agentId}
                  feedback="save"
                  state={save.state}
                  type="submit"
                >
                  {connection ? "保存" : "保存并连接"}
                </Button>
              )}
            </DialogFooter>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function LogsDialog({
  connection,
  open,
  onOpenChange,
}: {
  connection: ImConnectionView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const retainedConnection = useRetainedValue(connection);
  const logs = useQuery({
    ...imLogsQueryOptions(retainedConnection?.id ?? ""),
    enabled: open && Boolean(connection),
  });
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {retainedConnection
              ? `「${retainedConnection.name}」的日志`
              : "日志"}
          </DialogTitle>
          <DialogDescription>
            {"最近 100 条：连接、收发消息和出错原因。消息只记前 80 个字。"}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="mt-4">
          {logs.isPending ? (
            <PageSkeleton rows={3} />
          ) : logs.isError ? (
            <ErrorCard
              action={
                <Button
                  className="mt-2"
                  onClick={() => void logs.refetch()}
                  size="sm"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              description={logs.error.message}
              title="连接日志暂时无法读取"
            />
          ) : logs.data.length ? (
            <ol className="im-logs">
              {logs.data.map((entry, index) => (
                <li
                  className={cn("im-log", `is-${entry.level}`)}
                  // biome-ignore lint/suspicious/noArrayIndexKey: 静态列表：只追加、不重排、没有稳定 id
                  key={`${entry.at}-${index}`}
                >
                  <time dateTime={entry.at}>
                    {new Date(entry.at).toLocaleString("zh-CN", {
                      hour12: false,
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                    })}
                  </time>
                  <span>{entry.text}</span>
                </li>
              ))}
            </ol>
          ) : (
            <PageEmpty>{"还没有日志"}</PageEmpty>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

export function ConnectionList({
  connections,
  onEdit,
  onLogs,
}: {
  connections: ImConnectionView[];
  onEdit: (connection: ImConnectionView) => void;
  onLogs: (connection: ImConnectionView) => void;
}) {
  const bots = useQuery(agentListQueryOptions());
  const names = new Map((bots.data ?? []).map((bot) => [bot.id, bot.name]));
  return (
    <PageRows>
      {connections.map((connection, index) => (
        <div key={connection.id}>
          {index > 0 ? <Separator /> : null}
          <ConnectionRow
            botName={
              bots.isPending ? "…" : (names.get(connection.agentId) ?? null)
            }
            connection={connection}
            onEdit={() => onEdit(connection)}
            onLogs={() => onLogs(connection)}
          />
        </div>
      ))}
    </PageRows>
  );
}
