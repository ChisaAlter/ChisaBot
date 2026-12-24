import {
  IconAlertTriangle,
  IconCheck,
  IconDownload,
  IconFileZip,
  IconPackageExport,
  IconPackageImport,
  IconPlugConnected,
  IconRefresh,
  IconShieldCheck,
  IconShieldOff,
  IconUpload,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import { SettingsTabs, StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { ContentEnter } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { toast } from "@/components/ui/toast";
import { agentKeys, agentListQueryOptions } from "@/lib/agents/queries";
import { chisaSkillKeys } from "@/lib/chisa-skills";
import { memoryNoteKeys } from "@/lib/memory-notes";
import { scheduleKeys } from "@/lib/schedules";
import {
  commitImportZip,
  createExportDraft,
  downloadExportZip,
  previewImportZip,
} from "@/lib/sharing";
import { taskCenterKeys } from "@/lib/task-center-api";
import { cn } from "@/lib/utils";
import type {
  ShareExportDraft,
  ShareImportCommitResult,
  ShareImportPreview,
  ShareSafetyFinding,
} from "../../../../shared/sharing";

type WorkbenchMode = "export" | "import";

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function SafetyBanner({
  findings,
  blocked,
  cleanLabel,
}: {
  findings: readonly ShareSafetyFinding[];
  blocked: boolean;
  cleanLabel: string;
}) {
  if (findings.length === 0) {
    return (
      <div
        className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-700 text-xs dark:text-emerald-300"
        data-slot="banner"
      >
        <IconShieldCheck className="size-4 shrink-0" />
        <span>{cleanLabel}</span>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex flex-col gap-1.5 rounded-xl border px-3 py-2.5 text-xs",
        blocked
          ? "border-destructive/40 bg-destructive/10 text-destructive"
          : "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200",
      )}
      data-slot="banner"
    >
      <div className="flex items-center gap-2 font-medium">
        {blocked ? (
          <IconShieldOff className="size-4 shrink-0" />
        ) : (
          <IconAlertTriangle className="size-4 shrink-0" />
        )}
        <span>
          {blocked
            ? "安全拦截：检测到阻断级凭据或禁传文件，必须清理后才能继续"
            : `安全体检提醒（${findings.length} 项）`}
        </span>
      </div>
      <ul className="flex flex-col gap-1 pl-6">
        {findings.map((finding) => (
          <li
            className="list-disc"
            key={`${finding.rule}:${finding.location ?? ""}:${finding.message}`}
          >
            <span>{finding.message}</span>
            {finding.excerpt ? (
              <code className="ml-1.5 rounded bg-background/60 px-1 py-0.5 font-mono text-[11px]">
                {finding.excerpt}
              </code>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function computeEffectiveExportSafety(
  draft: Pick<
    ShareExportDraft,
    "skills" | "schedules" | "safetyFindings" | "blocked"
  >,
  selectedSkillSlugs: readonly string[],
  selectedScheduleIndices: readonly number[],
): { findings: ShareSafetyFinding[]; blocked: boolean } {
  const allSkillSlugs = new Set(draft.skills.map((skill) => skill.slug));
  const selectedSkillSet = new Set(selectedSkillSlugs);
  const allScheduleLocations = new Set<string>();
  const selectedScheduleLocations = new Set<string>();
  const selectedScheduleSet = new Set(selectedScheduleIndices);
  draft.schedules.forEach((sched, idx) => {
    const titleLoc = `定时任务「${sched.title}」`;
    const instructionLoc = `定时任务「${sched.title}」指令`;
    allScheduleLocations.add(titleLoc);
    allScheduleLocations.add(instructionLoc);
    if (selectedScheduleSet.has(idx)) {
      selectedScheduleLocations.add(titleLoc);
      selectedScheduleLocations.add(instructionLoc);
    }
  });

  const findings = draft.safetyFindings.filter((finding) => {
    const loc = finding.location;
    if (!loc) return true;
    if (loc.startsWith("技能 /")) {
      const slug = loc.slice("技能 /".length).split(" ")[0] ?? "";
      if (slug && allSkillSlugs.has(slug)) {
        return selectedSkillSet.has(slug);
      }
    }
    if (loc.startsWith("skills/")) {
      const slug = loc.slice("skills/".length).split("/")[0] ?? "";
      if (slug && allSkillSlugs.has(slug)) {
        return selectedSkillSet.has(slug);
      }
    }
    if (allScheduleLocations.has(loc)) {
      return selectedScheduleLocations.has(loc);
    }
    return true;
  });

  const blocked =
    draft.safetyFindings.length === 0
      ? draft.blocked
      : findings.some((finding) => finding.severity === "block");
  return { findings, blocked };
}

/**
 * Bot 配方与多文件技能脱敏分享工作台（Wave 5）：
 * - 导出：选机器人 → 组装脱敏草稿 → 安全扫描 → 记忆默认全不选逐条 opt-in → 定时任务强制暂停 → 下载 .zip
 * - 导入：拖入/选择 .zip → 依赖缺失体检 + 触发器剥离审核 + 记忆默认全不选逐条 opt-in → 断点续导提交
 */
export function SharingWorkbench() {
  const queryClient = useQueryClient();
  const botsQuery = useQuery(agentListQueryOptions());
  const bots = botsQuery.data ?? [];

  const [mode, setMode] = useState<WorkbenchMode>("export");

  // ── 导出状态 ───────────────────────────────────────────
  const draftSeqRef = useRef(0);
  const [selectedBotId, setSelectedBotId] = useState("");
  const [draft, setDraft] = useState<ShareExportDraft | null>(null);
  const [draftLoading, setDraftLoading] = useState(false);
  const [exportSkills, setExportSkills] = useState<string[]>([]);
  const [exportSchedules, setExportSchedules] = useState<number[]>([]);
  // 记忆默认恒为空数组，必须逐条勾选
  const [exportMemories, setExportMemories] = useState<number[]>([]);
  const [downloading, setDownloading] = useState(false);

  // ── 导入状态 ───────────────────────────────────────────
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewSeqRef = useRef(0);
  const commitSeqRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ShareImportPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [importId, setImportId] = useState("");
  // 导入记忆同样默认恒为空数组，必须逐条勾选
  const [importMemories, setImportMemories] = useState<number[]>([]);
  const [committing, setCommitting] = useState(false);
  const [commitFailed, setCommitFailed] = useState<string | null>(null);
  const [commitResult, setCommitResult] =
    useState<ShareImportCommitResult | null>(null);

  const effectiveBotId = selectedBotId || bots[0]?.id || "";
  const effectiveExportSafety = useMemo(
    () =>
      draft
        ? computeEffectiveExportSafety(draft, exportSkills, exportSchedules)
        : null,
    [draft, exportSkills, exportSchedules],
  );
  const importMemoriesLocked = Boolean(commitResult) || committing;

  async function handleBuildDraft() {
    if (!effectiveBotId) {
      toast.error("请先选择一个要导出的机器人。");
      return;
    }
    if (draftLoading || downloading) return;
    const seq = ++draftSeqRef.current;
    setDraftLoading(true);
    try {
      const next = await createExportDraft(effectiveBotId);
      if (seq !== draftSeqRef.current) return;
      setDraft(next);
      setExportSkills(next.selectedSkillSlugs);
      setExportSchedules(next.selectedScheduleIndices);
      // 强制归零，绝不沿用上次记忆勾选
      setExportMemories([]);
    } catch (error) {
      if (seq !== draftSeqRef.current) return;
      toast.error(error instanceof Error ? error.message : "组装导出草稿失败");
    } finally {
      if (seq === draftSeqRef.current) {
        setDraftLoading(false);
      }
    }
  }

  async function handleDownloadZip() {
    if (!draft || effectiveExportSafety?.blocked || downloading) return;
    setDownloading(true);
    try {
      const packed = await downloadExportZip({
        botId: draft.botId,
        selectedSkillSlugs: exportSkills,
        selectedScheduleIndices: exportSchedules,
        selectedMemoryIndices: exportMemories,
      });
      triggerBlobDownload(packed.blob, packed.filename);
      toast.success(`已脱敏导出配方包「${packed.filename}」`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "导出配方 ZIP 失败");
    } finally {
      setDownloading(false);
    }
  }

  async function handleInspectZipFile(file: File) {
    if (committing) return;
    const seq = ++previewSeqRef.current;
    commitSeqRef.current += 1;
    setImportFile(file);
    setPreview(null);
    setImportId("");
    setCommitResult(null);
    setCommitFailed(null);
    setImportMemories([]);
    setPreviewLoading(true);
    try {
      const result = await previewImportZip(file);
      if (seq !== previewSeqRef.current) return;
      setPreview(result);
      setImportId(result.suggestedImportId);
      setImportMemories([]);
    } catch (error) {
      if (seq !== previewSeqRef.current) return;
      setImportFile(null);
      setImportId("");
      toast.error(error instanceof Error ? error.message : "解析配方 ZIP 失败");
    } finally {
      if (seq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  }

  async function handleCommitImport() {
    if (!importFile || !preview || !importId || previewLoading || committing) {
      return;
    }
    const seq = ++commitSeqRef.current;
    setCommitting(true);
    setCommitFailed(null);
    try {
      const result = await commitImportZip({
        file: importFile,
        importId,
        packageDigest: preview.packageDigest,
        selectedMemoryIndices: importMemories,
      });
      if (seq !== commitSeqRef.current) return;
      setCommitResult(result);
      const invalidations: Promise<unknown>[] = [
        queryClient.invalidateQueries({ queryKey: agentKeys.all }),
        queryClient.invalidateQueries({ queryKey: chisaSkillKeys.all }),
      ];
      if (result.memoriesImportedCount > 0) {
        invalidations.push(
          queryClient.invalidateQueries({ queryKey: memoryNoteKeys.all }),
        );
      }
      if (result.schedulesImported.length > 0) {
        invalidations.push(
          queryClient.invalidateQueries({ queryKey: scheduleKeys.all }),
          queryClient.invalidateQueries({ queryKey: taskCenterKeys.all }),
        );
      }
      await Promise.all(invalidations);
      toast.success(
        result.reused
          ? "已从断点续导完成（未重复创建已有项）"
          : "配方包导入成功，所有定时任务已保持暂停态",
      );
    } catch (error) {
      if (seq !== commitSeqRef.current) return;
      const msg = error instanceof Error ? error.message : "导入中途失败";
      setCommitFailed(msg);
      toast.error(msg);
    } finally {
      if (seq === commitSeqRef.current) {
        setCommitting(false);
      }
    }
  }

  const toggleSkill = (slug: string, checked: boolean) => {
    setExportSkills((prev) =>
      checked
        ? prev.includes(slug)
          ? prev
          : [...prev, slug]
        : prev.filter((item) => item !== slug),
    );
  };

  const toggleSchedule = (index: number, checked: boolean) => {
    setExportSchedules((prev) =>
      checked
        ? prev.includes(index)
          ? prev
          : [...prev, index].sort((a, b) => a - b)
        : prev.filter((item) => item !== index),
    );
  };

  const toggleExportMemory = (index: number, checked: boolean) => {
    setExportMemories((prev) =>
      checked
        ? prev.includes(index)
          ? prev
          : [...prev, index].sort((a, b) => a - b)
        : prev.filter((item) => item !== index),
    );
  };

  const toggleImportMemory = (index: number, checked: boolean) => {
    if (importMemoriesLocked) return;
    setImportMemories((prev) =>
      checked
        ? prev.includes(index)
          ? prev
          : [...prev, index].sort((a, b) => a - b)
        : prev.filter((item) => item !== index),
    );
  };

  return (
    <PageSection
      description="把机器人的设定、技能包和定时任务打包发给朋友；密钥和隐私文件会自动拦截，记忆默认不导出，需要逐条勾选。"
      settingItem="share.share-recipes"
      title="路径三 · 分享机器人配置与技能包"
    >
      <PageRows data-testid="sharing-workbench-card">
        <Item size="sm">
          <ItemMedia variant="icon">
            <IconFileZip className="size-4" />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>{"机器人配置与技能包"}</ItemTitle>
            <ItemDescription>
              {"密钥不会打包 · 记忆逐条勾选 · 定时任务保持暂停 · 导入可续传"}
            </ItemDescription>
          </ItemContent>
          <ItemActions className="shrink-0">
            <SettingsTabs
              ariaLabel="分享配方模式"
              items={[
                {
                  id: "export" as const,
                  label: "导出脱敏 ZIP",
                  testId: "sharing-mode-export",
                },
                {
                  id: "import" as const,
                  label: "导入 ZIP 配方",
                  testId: "sharing-mode-import",
                },
              ]}
              onChange={setMode}
              value={mode}
            />
          </ItemActions>
        </Item>

        <details
          className="px-4 text-muted-foreground text-xs"
          data-testid="sharing-technical-details"
        >
          <summary className="cursor-pointer select-none font-medium">
            {"技术细节"}
          </summary>
          <p className="mt-2 leading-relaxed">
            {"导出为 .zip，包含机器人人设、多文件技能包、暂停态定时任务与插件依赖元数据；自动拦截私钥、API 密钥与 .env/.db 文件；导入支持缺失依赖体检与断点续导。"}
          </p>
        </details>

        <Separator />

        <div className="flex flex-col gap-4 p-4">
          <ContentEnter className="flex flex-col gap-4" key={mode}>
          {mode === "export" ? (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex w-full min-w-0 flex-1 flex-col gap-1.5 sm:min-w-[220px]">
                  <label
                    className="font-medium text-xs text-muted-foreground"
                    htmlFor="sharing-export-bot-select"
                  >
                    {"选择要打包分享的机器人"}
                  </label>
                  <Select
                    disabled={
                      botsQuery.isPending ||
                      bots.length === 0 ||
                      draftLoading ||
                      downloading
                    }
                    onValueChange={(next) => {
                      if (!next) return;
                      draftSeqRef.current += 1;
                      setSelectedBotId(next);
                      setDraft(null);
                      setExportMemories([]);
                    }}
                    value={effectiveBotId || null}
                  >
                    <SelectTrigger
                      className="w-full"
                      data-testid="sharing-export-bot-select"
                      id="sharing-export-bot-select"
                    >
                      <SelectValue
                        placeholder={
                          bots.length === 0 ? "暂无可导出的机器人" : "选择机器人"
                        }
                      >
                        {(() => {
                          const picked = bots.find(
                            (b) => b.id === effectiveBotId,
                          );
                          return picked
                            ? `${picked.name}${picked.title && picked.title !== picked.name ? ` · ${picked.title}` : ""}`
                            : bots.length === 0
                              ? "暂无可导出的机器人"
                              : "选择机器人";
                        })()}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {bots.map((bot) => (
                        <SelectItem key={bot.id} value={bot.id}>
                          {`${bot.name}${bot.title && bot.title !== bot.name ? ` · ${bot.title}` : ""}`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  data-testid="sharing-build-draft-btn"
                  disabled={!effectiveBotId || draftLoading}
                  onClick={() => void handleBuildDraft()}
                  size="sm"
                  type="button"
                >
                  <IconPackageExport className="size-4" />
                  {draftLoading ? "正在体检并组装…" : "组装脱敏草稿"}
                </Button>
              </div>

              {draft ? (
                <div
                  className="flex flex-col gap-4 rounded-xl border border-border/60 bg-muted/15 p-4"
                  data-testid="sharing-export-draft"
                >
                  <SafetyBanner
                    blocked={Boolean(effectiveExportSafety?.blocked)}
                    cleanLabel="密钥与禁传文件体检通过（未检测到 API 密钥、私钥或敏感数据库文件）"
                    findings={effectiveExportSafety?.findings ?? draft.safetyFindings}
                  />

                  <div className="rounded-lg border border-border/50 bg-background/60 p-3">
                    <div className="font-medium text-sm">
                      {`人设预览：${draft.bot.name}`}
                    </div>
                    {draft.bot.title ? (
                      <div className="text-muted-foreground text-xs">
                        {draft.bot.title}
                      </div>
                    ) : null}
                    {draft.bot.roleDescription ? (
                      <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap text-muted-foreground text-xs">
                        {draft.bot.roleDescription}
                      </p>
                    ) : null}
                  </div>

                  {/* 技能勾选 */}
                  <div className="flex flex-col gap-2">
                    <div className="font-medium text-xs text-muted-foreground">
                      {`附带技能（已选 ${exportSkills.length} / ${draft.skills.length}，含多文件只读资源）`}
                    </div>
                    {draft.skills.length === 0 ? (
                      <div className="text-muted-foreground text-xs">
                        {"当前账号下没有技能可附带。"}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {draft.skills.map((skill) => {
                          const checked = exportSkills.includes(skill.slug);
                          return (
                            <label
                              className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-xs"
                              key={skill.slug}
                            >
                              <Checkbox
                                checked={checked}
                                className="mt-0.5"
                                onCheckedChange={(val) =>
                                  toggleSkill(skill.slug, Boolean(val))
                                }
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5 font-medium">
                                  <span>{skill.title}</span>
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    {`/${skill.slug}`}
                                  </span>
                                  {skill.files?.length ? (
                                    <StatusPill tone="accent">
                                      {`${skill.files.length} 个附属文件`}
                                    </StatusPill>
                                  ) : null}
                                  {skill.requiresTools?.length ? (
                                    <StatusPill tone="neutral">
                                      {`依赖 ${skill.requiresTools.length} 个工具`}
                                    </StatusPill>
                                  ) : null}
                                </div>
                                {skill.summary ? (
                                  <div className="mt-0.5 text-muted-foreground">
                                    {skill.summary}
                                  </div>
                                ) : null}
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* 定时任务（双端强制暂停） */}
                  <div className="flex flex-col gap-2">
                    <div className="font-medium text-xs text-muted-foreground">
                      {`定时任务（已选 ${exportSchedules.length} / ${draft.schedules.length} · 安全红线：导出强制 enabled: false 暂停态）`}
                    </div>
                    {draft.schedules.length === 0 ? (
                      <div className="text-muted-foreground text-xs">
                        {"该机器人暂无定时任务。"}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {draft.schedules.map((sched, schedIdx) => {
                          const checked = exportSchedules.includes(schedIdx);
                          return (
                            <label
                              className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-xs"
                              key={`${sched.title}:${sched.cron ?? sched.kind}:${sched.instruction.slice(0, 24)}`}
                            >
                              <Checkbox
                                checked={checked}
                                className="mt-0.5"
                                onCheckedChange={(val) =>
                                  toggleSchedule(schedIdx, Boolean(val))
                                }
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5 font-medium">
                                  <span>{sched.title}</span>
                                  <StatusPill tone="neutral">{"导出暂停"}</StatusPill>
                                  {sched.cron ? (
                                    <span className="font-mono text-[11px] text-muted-foreground">
                                      {sched.cron}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="mt-0.5 line-clamp-2 text-muted-foreground">
                                  {sched.instruction}
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* 插件依赖元数据 */}
                  {draft.dependencies.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="font-medium text-xs text-muted-foreground">
                        {`依赖插件 / MCP 元数据（${draft.dependencies.length} 项 · 仅声明名称与工具，绝不含密钥与登录态）`}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {draft.dependencies.map((dep) => (
                          <StatusPill key={dep.pluginId} tone="neutral">
                            <IconPlugConnected className="size-3" />
                            <span>{`${dep.name} (${dep.tools.length})`}</span>
                          </StatusPill>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {/* 候选记忆逐条勾选（安全默认全不选） */}
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-xs text-muted-foreground">
                        {`候选记忆（默认全不选 · 当前已显式勾选 ${exportMemories.length} / ${draft.candidateMemories.length} 条）`}
                      </span>
                      {exportMemories.length > 0 ? (
                        <Button
                          onClick={() => setExportMemories([])}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          {"全部取消勾选"}
                        </Button>
                      ) : null}
                    </div>
                    <div
                      className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-amber-800 text-xs dark:text-amber-200"
                      data-slot="banner"
                    >
                      {
                        "隐私保护默认：导出包不包含任何记忆。仅当某条背景知识确实适合分享时，请逐条勾选并确认不含个人敏感信息或密钥。"
                      }
                    </div>
                    {draft.candidateMemories.length > 0 ? (
                      <div className="flex max-h-52 flex-col gap-1.5 overflow-y-auto pr-1">
                        {draft.candidateMemories.map((mem) => {
                          const checked = exportMemories.includes(mem.index);
                          return (
                            <label
                              className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-xs"
                              key={mem.id ?? `exp-mem-${mem.index}`}
                            >
                              <Checkbox
                                checked={checked}
                                className="mt-0.5"
                                data-testid={`sharing-export-mem-${mem.index}`}
                                onCheckedChange={(val) =>
                                  toggleExportMemory(mem.index, Boolean(val))
                                }
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <StatusPill tone="accent">{mem.kind}</StatusPill>
                                  {mem.subject ? (
                                    <span className="font-medium">
                                      {mem.subject}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="mt-0.5 line-clamp-2 text-muted-foreground">
                                  {mem.content}
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 border-border/50 border-t pt-3">
                    <Button
                      data-testid="sharing-download-zip-btn"
                      disabled={Boolean(effectiveExportSafety?.blocked) || downloading}
                      onClick={() => void handleDownloadZip()}
                      size="sm"
                      type="button"
                    >
                      <IconDownload className="size-4" />
                      {downloading ? "正在脱敏打包…" : "校验脱敏并下载 .zip"}
                    </Button>
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <>
              {/* 拖入或选择 ZIP */}
              <input
                accept=".zip,application/zip"
                className="hidden"
                data-testid="sharing-import-file-input"
                disabled={previewLoading || committing}
                onChange={(event) => {
                  const picked = event.target.files?.[0];
                  if (picked && !previewLoading && !committing) {
                    void handleInspectZipFile(picked);
                  }
                  event.target.value = "";
                }}
                ref={fileInputRef}
                type="file"
              />
              <button
                className={cn(
                  "flex w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-70",
                  dragActive
                    ? "border-primary bg-primary/10"
                    : "border-border/70 bg-muted/15 hover:bg-muted/25",
                )}
                data-testid="sharing-import-dropzone"
                disabled={previewLoading || committing}
                onClick={() => fileInputRef.current?.click()}
                onDragLeave={(event) => {
                  if (
                    !event.currentTarget.contains(
                      event.relatedTarget as Node | null,
                    )
                  ) {
                    setDragActive(false);
                  }
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  if (previewLoading || committing) return;
                  event.dataTransfer.dropEffect = "copy";
                  if (!dragActive) setDragActive(true);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragActive(false);
                  if (previewLoading || committing) return;
                  const dropped = event.dataTransfer.files[0];
                  if (dropped) void handleInspectZipFile(dropped);
                }}
                type="button"
              >
                <IconUpload className="size-6 text-muted-foreground" />
                <div className="font-medium text-sm">
                  {previewLoading
                    ? "正在体检解包…"
                    : importFile
                      ? `已选择：${importFile.name}（${Math.max(1, Math.round(importFile.size / 1024))} KiB）· 点击或拖入替换`
                      : "将配方 .zip 文件拖到这里，或点击选择文件预览"}
                </div>
                <div className="text-muted-foreground text-xs">
                  {
                    "纯内存有界解包（≤ 20 MiB / ≤ 200 文件 / 解压 ≤ 50 MiB），自动拦截路径穿越、压缩炸弹与明文密钥"
                  }
                </div>
              </button>

              {preview ? (
                <div
                  className="flex flex-col gap-4 rounded-xl border border-border/60 bg-muted/15 p-4"
                  data-testid="sharing-import-preview"
                >
                  <SafetyBanner
                    blocked={preview.blocked}
                    cleanLabel={`安全体检通过 · 摘要 ${preview.packageDigest.slice(0, 12)} · 定时任务将强制暂停`}
                    findings={preview.safetyFindings}
                  />

                  {preview.bot ? (
                    <Item className="px-0" size="sm">
                      <ItemContent>
                        <ItemTitle>{`将创建新机器人：${preview.bot.name}`}</ItemTitle>
                        <ItemDescription className="line-clamp-none">
                          {preview.bot.roleDescription || preview.bot.title}
                        </ItemDescription>
                      </ItemContent>
                    </Item>
                  ) : null}

                  {/* 依赖体检 */}
                  {preview.dependencies.length > 0 ? (
                    <div className="flex flex-col gap-2">
                      <div className="font-medium text-xs text-muted-foreground">
                        {"插件 / MCP 依赖体检"}
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {preview.dependencies.map((dep) => (
                          <div
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-xs"
                            key={dep.pluginId}
                          >
                            <div className="min-w-0 flex-[1_1_12rem] break-words [overflow-wrap:anywhere]">
                              <span className="font-medium">{dep.name}</span>
                              <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                                {dep.pluginId}
                              </span>
                              {dep.missingTools.length > 0 ? (
                                <div className="mt-0.5 text-amber-700 dark:text-amber-300">
                                  {`缺少工具：${dep.missingTools.join("、")}`}
                                </div>
                              ) : null}
                            </div>
                            <StatusPill tone={dep.installed ? "ok" : "warn"}>
                              {dep.installed ? "已安装" : "缺失依赖"}
                            </StatusPill>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {/* 技能与触发器剥离审核 */}
                  {preview.skills.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="font-medium text-xs text-muted-foreground">
                        {`技能清单（${preview.skills.length} 个，已自动剥离外部触发器与特权声明）`}
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {preview.skills.map((skill) => (
                          <div
                            className="rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-xs"
                            key={skill.slug}
                          >
                            <div className="flex flex-wrap items-center gap-1.5 font-medium">
                              <span>{skill.title}</span>
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {`/${skill.slug}`}
                              </span>
                              {preview.conflictingSkillSlugs.includes(
                                skill.slug,
                              ) ? (
                                <StatusPill tone="warn">
                                  {"同名技能将更新/自动防冲突"}
                                </StatusPill>
                              ) : null}
                              {skill.files?.length ? (
                                <StatusPill tone="accent">
                                  {`${skill.files.length} 个只读辅助文件`}
                                </StatusPill>
                              ) : null}
                            </div>
                            {skill.strippedFrontmatterKeys?.length ? (
                              <div className="mt-1 text-amber-700 dark:text-amber-300">
                                {`已自动剥离特权/触发器字段：${skill.strippedFrontmatterKeys.join("、")}`}
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {/* 定时任务（导入强制暂停） */}
                  {preview.schedules.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="font-medium text-xs text-muted-foreground">
                        {`定时任务（${preview.schedules.length} 个 · 全部以暂停态 enabled: false 导入）`}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {preview.schedules.map((sched) => (
                          <StatusPill
                            key={`${sched.title}:${sched.cron ?? sched.kind}`}
                            tone="neutral"
                          >
                            {`${sched.title}${sched.cron ? ` (${sched.cron})` : ""} · 暂停`}
                          </StatusPill>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {/* 导入候选记忆（默认全不选，逐条 opt-in） */}
                  {preview.candidateMemories.length > 0 ? (
                    <div className="flex flex-col gap-2">
                      <div className="font-medium text-xs text-muted-foreground">
                        {`源包附带的候选记忆（安全默认：不导入任何记忆 · 当前勾选 ${importMemories.length} / ${preview.candidateMemories.length} 条）`}
                      </div>
                      <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto pr-1">
                        {preview.candidateMemories.map((mem) => {
                          const checked = importMemories.includes(mem.index);
                          return (
                            <label
                              className={cn(
                                "flex items-start gap-2.5 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-xs",
                                importMemoriesLocked
                                  ? "cursor-not-allowed opacity-70"
                                  : "cursor-pointer",
                              )}
                              key={`imp-mem-${mem.index}-${mem.subject ?? mem.kind}`}
                            >
                              <Checkbox
                                checked={checked}
                                className="mt-0.5"
                                data-testid={`sharing-import-mem-${mem.index}`}
                                disabled={importMemoriesLocked}
                                onCheckedChange={(val) =>
                                  toggleImportMemory(mem.index, Boolean(val))
                                }
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <StatusPill tone="accent">{mem.kind}</StatusPill>
                                  {mem.subject ? (
                                    <span className="font-medium">
                                      {mem.subject}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="mt-0.5 line-clamp-2 text-muted-foreground">
                                  {mem.content}
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  {commitFailed ? (
                    <div
                      className="break-words rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-xs [overflow-wrap:anywhere]"
                      data-slot="banner"
                      role="alert"
                    >
                      {`上次导入中途中断：${commitFailed}。同一导入会话（${importId.slice(0, 8)}）已保存断点，点击下方按钮可安全续导且不重复创建已成功项。`}
                    </div>
                  ) : null}

                  {commitResult ? (
                    <div
                      className="flex items-start gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2.5 text-emerald-800 text-xs dark:text-emerald-200"
                      data-slot="banner"
                      data-testid="sharing-import-result"
                    >
                      <IconCheck className="mt-0.5 size-4 shrink-0" />
                      <div className="flex flex-col gap-0.5">
                        <div className="font-medium">
                          {commitResult.bot
                            ? `导入完成：已创建机器人「${commitResult.bot.name}」`
                            : "技能包导入完成"}
                        </div>
                        <div>
                          {`技能 ${commitResult.skillsImported.length} 个 · 暂停态定时任务 ${commitResult.schedulesImported.length} 个 · 已勾选记忆 ${commitResult.memoriesImportedCount} 条`}
                        </div>
                      </div>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-between gap-2 border-border/50 border-t pt-3">
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {`幂等导入 ID：${importId.slice(0, 12)}`}
                    </span>
                    <Button
                      data-testid="sharing-import-commit-btn"
                      disabled={preview.blocked || committing}
                      onClick={() => void handleCommitImport()}
                      size="sm"
                      type="button"
                    >
                      {commitFailed ? (
                        <IconRefresh className="size-4" />
                      ) : (
                        <IconPackageImport className="size-4" />
                      )}
                      {committing
                        ? "正在导入…"
                        : commitFailed
                          ? "从断点继续导入"
                          : commitResult
                            ? "再次确认幂等状态"
                            : "确认并导入配方"}
                    </Button>
                  </div>
                </div>
              ) : null}
            </>
          )}
          </ContentEnter>
        </div>
      </PageRows>
    </PageSection>
  );
}
