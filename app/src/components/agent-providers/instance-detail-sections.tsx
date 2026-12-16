import {
  IconEye,
  IconEyeOff,
  IconLock,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import type { Dispatch, SetStateAction } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type {
  AgentDriverFieldSpec,
  AgentDriverKind,
} from "../../../../shared/agent-providers";
import { ISOLATION_INFO, ISOLATIONS } from "../../../../shared/local-agents";
import {
  ANTIGRAVITY_PROTOCOL_LABELS,
  type InstanceDraft,
} from "./instance-draft";

type SetInstanceDraft = (
  updater: (prev: InstanceDraft) => InstanceDraft,
) => void;
export function InstanceRuntimeSection({
  driver,
  specLabel,
  fields,
  draft,
  setDraft,
  readOnly,
}: {
  driver: AgentDriverKind;
  specLabel: string;
  fields: AgentDriverFieldSpec;
  draft: InstanceDraft;
  setDraft: SetInstanceDraft;
  readOnly: boolean;
}) {
  return (
    <>
      {/* 运行时区块 */}
      <div className="flex flex-col gap-4 py-5">
        <h4 className="text-[13.5px] font-semibold text-[var(--ink-1)]">
          {"运行时"}
        </h4>

        {fields.supportsCommandPath ? (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"可执行文件路径"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {fields.commandHint ??
                  `该实例使用的 ${specLabel} 可执行文件路径或命令名。`}
              </div>
            </div>
            <Input
              className="font-mono text-xs"
              disabled={readOnly}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, commandPath: e.target.value }))
              }
              placeholder={
                fields.commandPlaceholder ?? fields.defaultCommand ?? ""
              }
              value={draft.commandPath}
            />
          </div>
        ) : null}

        {fields.supportsHomePath ? (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {`${fields.homeEnvName ?? "HOME"} 路径`}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {fields.homeHint ?? `自定义 ${specLabel} 主配置与状态目录。`}
              </div>
            </div>
            <Input
              className="font-mono text-xs"
              disabled={readOnly}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, homePath: e.target.value }))
              }
              placeholder={
                fields.homePlaceholder ?? fields.defaultHomePath ?? ""
              }
              value={draft.homePath}
            />
          </div>
        ) : null}

        {fields.supportsShadowHome ? (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"影子 home 路径"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {`按账号隔离的 ${specLabel} home，独立保存认证凭据（如 auth.json），同时通过链接共享主目录的会话与技能状态。`}
              </div>
            </div>
            <Input
              className="font-mono text-xs"
              disabled={readOnly}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  shadowHomePath: e.target.value,
                }))
              }
              placeholder={fields.defaultShadowHint ?? ""}
              value={draft.shadowHomePath}
            />
          </div>
        ) : null}

        {driver === "acp" ? (
          <>
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"启动方式"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {"通过包管理工具或本地已安装命令启动兼容扩展智能体服务。"}
                </div>
              </div>
              <Select
                disabled={readOnly}
                onValueChange={(v) =>
                  v &&
                  setDraft((prev) => ({
                    ...prev,
                    acpLauncher: v as InstanceDraft["acpLauncher"],
                  }))
                }
                value={draft.acpLauncher}
              >
                <SelectTrigger className="w-full" size="sm">
                  <SelectValue>{draft.acpLauncher}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="npx">
                    {"npx（Node 包自动拉取）"}
                  </SelectItem>
                  <SelectItem value="uvx">
                    {"uvx（Python 包自动拉取）"}
                  </SelectItem>
                  <SelectItem value="binary">
                    {"binary（本地已安装命令）"}
                  </SelectItem>
                  <SelectItem value="custom">
                    {"custom（自定义命令）"}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {draft.acpLauncher === "npx" || draft.acpLauncher === "uvx" ? (
              <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
                <div>
                  <div className="text-sm font-medium text-[var(--ink-1)]">
                    {"扩展包名称"}
                  </div>
                  <div className="text-xs text-[var(--ink-3)]">
                    {
                      "例如 @tencent-ai/codebuddy-code 或 @zed-industries/claude-code-acp。"
                    }
                  </div>
                </div>
                <Input
                  className="font-mono text-xs"
                  disabled={readOnly}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      acpPackage: e.target.value,
                    }))
                  }
                  placeholder="@tencent-ai/codebuddy-code"
                  value={draft.acpPackage}
                />
              </div>
            ) : null}
          </>
        ) : null}

        {driver === "antigravity" ? (
          <>
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"连接方式"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {
                    "自动模式优先使用原生协议连接，不可用时自动切换为命令行模式；也可按需固定连接方式。"
                  }
                </div>
              </div>
              <Select
                disabled={readOnly}
                onValueChange={(v) =>
                  v &&
                  setDraft((prev) => ({
                    ...prev,
                    protocolMode: v as InstanceDraft["protocolMode"],
                  }))
                }
                value={draft.protocolMode}
              >
                <SelectTrigger
                  aria-label="Antigravity 连接方式"
                  className="w-full"
                  size="sm"
                >
                  <SelectValue>
                    {ANTIGRAVITY_PROTOCOL_LABELS[draft.protocolMode]}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">
                    {"自动（优先原生连接，失败切换命令行）"}
                  </SelectItem>
                  <SelectItem value="acp">{"仅原生协议连接"}</SelectItem>
                  <SelectItem value="cli">{"仅命令行模式"}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
              <div>
                <div className="text-sm font-medium text-[var(--ink-1)]">
                  {"自动修正 Windows 代理前缀"}
                </div>
                <div className="text-xs text-[var(--ink-3)]">
                  {
                    "自动为缺少协议头的 HTTP_PROXY 补齐 http:// 并清理冲突变量。"
                  }
                </div>
              </div>
              <div className="flex justify-end">
                <Switch
                  checked={draft.fixProxy}
                  disabled={readOnly}
                  onCheckedChange={(v) =>
                    setDraft((prev) => ({ ...prev, fixProxy: Boolean(v) }))
                  }
                />
              </div>
            </div>
          </>
        ) : null}

        {fields.supportsCustomIO ? (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"通过标准输入（stdin）传入任务"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {
                  "关闭时可在启动参数中使用 {{prompt}}、{{workdir}}、{{model}} 占位符。"
                }
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <Select
                disabled={readOnly}
                onValueChange={(v) =>
                  v &&
                  setDraft((prev) => ({
                    ...prev,
                    outputFormat: v as "text" | "jsonl",
                  }))
                }
                value={draft.outputFormat}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {draft.outputFormat === "jsonl" ? "JSONL 流" : "纯文本"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="text">{"纯文本输出"}</SelectItem>
                  <SelectItem value="jsonl">{"JSONL 事件流"}</SelectItem>
                </SelectContent>
              </Select>
              <Switch
                checked={draft.stdinPrompt}
                disabled={readOnly}
                onCheckedChange={(v) =>
                  setDraft((prev) => ({ ...prev, stdinPrompt: Boolean(v) }))
                }
              />
            </div>
          </div>
        ) : null}

        {fields.supportsExtraArgs ? (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"启动参数"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {`会话启动时传给 ${specLabel} 的额外命令行参数。`}
              </div>
            </div>
            <Input
              className="font-mono text-xs"
              disabled={readOnly}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  extraArgsText: e.target.value,
                }))
              }
              placeholder="例如：--full-auto"
              value={draft.extraArgsText}
            />
          </div>
        ) : null}

        {fields.supportsModel ? (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"默认模型覆盖"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {"留空则使用该智能体自身的默认模型配置。"}
              </div>
            </div>
            <Input
              className="font-mono text-xs"
              disabled={readOnly}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, model: e.target.value }))
              }
              placeholder="留空跟随默认"
              value={draft.model}
            />
          </div>
        ) : null}

        {driver === "codex" ? (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
            <div>
              <div className="text-sm font-medium text-[var(--ink-1)]">
                {"接口地址"}
              </div>
              <div className="text-xs text-[var(--ink-3)]">
                {
                  "OpenAI 兼容 Responses API 的接口地址（通常以 /v1 结尾）。留空则使用 OpenAI 官方服务。"
                }
              </div>
            </div>
            <Input
              className="font-mono text-xs"
              disabled={readOnly}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, baseUrl: e.target.value }))
              }
              placeholder="https://example.com/v1"
              value={draft.baseUrl}
            />
          </div>
        ) : null}

        <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
          <div>
            <div className="text-sm font-medium text-[var(--ink-1)]">
              {"工作区隔离覆盖"}
            </div>
            <div className="text-xs text-[var(--ink-3)]">
              {
                "可单独指定该实例在 Git worktree 或临时副本中运行，改动完成后在聊天卡片一键应用。"
              }
            </div>
          </div>
          <Select
            disabled={readOnly}
            onValueChange={(v) =>
              v &&
              setDraft((prev) => ({
                ...prev,
                defaultIsolation: v as InstanceDraft["defaultIsolation"],
              }))
            }
            value={draft.defaultIsolation}
          >
            <SelectTrigger className="w-full" size="sm">
              <SelectValue>
                {draft.defaultIsolation === "inherit"
                  ? "跟随环境默认"
                  : ISOLATION_INFO[draft.defaultIsolation]?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="inherit">{"跟随环境默认"}</SelectItem>
              {ISOLATIONS.map((iso) => (
                <SelectItem key={iso} value={iso}>
                  {ISOLATION_INFO[iso].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_260px]">
          <div>
            <div className="text-sm font-medium text-[var(--ink-1)]">
              {"启动前人工确认"}
            </div>
            <div className="text-xs text-[var(--ink-3)]">
              {
                "开启后每次派发任务前先弹出确认卡片；关闭时在受控工作区与隔离沙盒内直接启动（越界操作仍会拦截询问）。"
              }
            </div>
          </div>
          <div className="flex justify-end">
            <Switch
              checked={draft.requireStartApproval}
              disabled={readOnly}
              onCheckedChange={(v) =>
                setDraft((prev) => ({
                  ...prev,
                  requireStartApproval: Boolean(v),
                }))
              }
            />
          </div>
        </div>
      </div>
    </>
  );
}

export function InstanceEnvironmentSection({
  envRows,
  setDraft,
  readOnly,
  revealedIds,
  setRevealedIds,
  removeEnvRow,
}: {
  envRows: InstanceDraft["envRows"];
  setDraft: SetInstanceDraft;
  readOnly: boolean;
  revealedIds: Record<string, boolean>;
  setRevealedIds: Dispatch<SetStateAction<Record<string, boolean>>>;
  removeEnvRow: (idx: number) => void;
}) {
  return (
    <>
      {/* 段 4：加密环境变量（<640px 强制单列堆叠，密码框满宽零挤压） */}
      <div
        className="flex flex-col gap-3 py-5"
        data-setting-item="agent-providers.agent-provider-env"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-[1_1_14rem]">
            <h4 className="text-[13.5px] font-semibold text-[var(--ink-1)]">
              {"环境"}
            </h4>
            <p className="text-xs text-[var(--ink-3)]">
              {
                "注入到该提供方进程的专属环境变量（如 API 密钥、自定义网关地址）。勾选锁图标后使用服务端 AES-GCM 加密保存。"
              }
            </p>
          </div>
          {!readOnly ? (
            <Button
              onClick={() =>
                setDraft((prev) => ({
                  ...prev,
                  envRows: [
                    ...prev.envRows,
                    {
                      id: `new-${Date.now()}-${prev.envRows.length}`,
                      originName: null,
                      name: "",
                      value: "",
                      sensitive: true,
                      hasExistingSecret: false,
                      dirtySecret: true,
                      dirty: true,
                    },
                  ],
                }))
              }
              size="xs"
              type="button"
              variant="outline"
            >
              <IconPlus className="size-3.5" />
              {"添加变量"}
            </Button>
          ) : null}
        </div>

        {envRows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--line)] px-3 py-3 text-xs text-[var(--ink-3)]">
            {"暂未配置额外环境变量，将直接使用宿主默认环境。"}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {envRows.map((row, idx) => {
              const revealed = Boolean(revealedIds[row.id]);
              return (
                <div
                  className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[170px_minmax(0,1fr)_auto]"
                  key={row.id}
                >
                  <Input
                    aria-label="环境变量名"
                    autoComplete={row.sensitive ? "new-password" : undefined}
                    className="w-full font-mono text-xs"
                    data-private={row.sensitive ? "" : undefined}
                    disabled={readOnly}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      setDraft((prev) => ({
                        ...prev,
                        envRows: prev.envRows.map((item, i) => {
                          if (i !== idx) return item;
                          const renamedAway =
                            item.originName !== null &&
                            nextName.trim() !== item.originName;
                          return {
                            ...item,
                            name: nextName,
                            ...(renamedAway
                              ? { hasExistingSecret: false, dirtySecret: true }
                              : {}),
                            dirty: true,
                          };
                        }),
                      }));
                    }}
                    placeholder="OPENAI_API_KEY"
                    value={row.name}
                  />
                  <Input
                    aria-label="环境变量值"
                    autoComplete={row.sensitive ? "new-password" : undefined}
                    className="w-full font-mono text-xs"
                    data-private={row.sensitive ? "" : undefined}
                    disabled={readOnly}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setDraft((prev) => ({
                        ...prev,
                        envRows: prev.envRows.map((item, i) =>
                          i === idx
                            ? {
                                ...item,
                                value: nextVal,
                                dirtySecret: true,
                                dirty: true,
                              }
                            : item,
                        ),
                      }));
                    }}
                    placeholder={
                      row.hasExistingSecret && !row.dirtySecret
                        ? row.sensitive
                          ? "••••••••（已加密保存，留空保持不变）"
                          : "已保存值（留空保持不变；输入新值可覆盖）"
                        : "变量值"
                    }
                    type={row.sensitive && !revealed ? "password" : "text"}
                    value={row.value}
                  />
                  <div className="flex items-center justify-start gap-1 sm:justify-end">
                    {row.sensitive ? (
                      <Button
                        aria-label={revealed ? "隐藏值" : "显示输入值"}
                        className="size-7 p-0"
                        onClick={() =>
                          setRevealedIds((prev) => ({
                            ...prev,
                            [row.id]: !revealed,
                          }))
                        }
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        {revealed ? (
                          <IconEyeOff className="size-3.5" />
                        ) : (
                          <IconEye className="size-3.5" />
                        )}
                      </Button>
                    ) : null}
                    <Button
                      aria-label="切换敏感加密存储"
                      className={cn(
                        "size-7 p-0",
                        row.sensitive
                          ? "text-[var(--accent)]"
                          : "text-[var(--ink-3)]",
                      )}
                      disabled={readOnly}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          envRows: prev.envRows.map((item, i) =>
                            i === idx
                              ? {
                                  ...item,
                                  sensitive: !item.sensitive,
                                  dirtySecret: item.hasExistingSecret
                                    ? item.dirtySecret
                                    : true,
                                  dirty: true,
                                }
                              : item,
                          ),
                        }))
                      }
                      size="xs"
                      title={
                        row.sensitive
                          ? "当前：加密存储（不回传明文）"
                          : "当前：普通明文变量"
                      }
                      type="button"
                      variant="ghost"
                    >
                      <IconLock className="size-3.5" />
                    </Button>
                    {!readOnly ? (
                      <Button
                        aria-label="移除变量"
                        className="size-7 p-0 text-[var(--ink-3)] hover:text-[var(--sem-danger)]"
                        onClick={() => removeEnvRow(idx)}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <IconTrash className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
