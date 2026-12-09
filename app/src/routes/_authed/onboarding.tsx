import { IconCircleCheck } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import * as React from "react";
import useMeasure from "react-use-measure";
import { BotAvatar } from "@/components/agents/bot-avatar";
import AgentOrb from "@/components/agents/orb/agent-orb";
import { Composer } from "@/components/channels/composer";
import { DesktopIllustration } from "@/components/computer/desktop-illustration";
import { ComputerPlaceholder } from "@/components/computer/placeholder";
import {
  MAIN_CONTENT_ID,
  SkipToMainLink,
} from "@/components/layout/skip-to-main-link";
import {
  ModelDiscoveryField,
  type ModelDiscoveryStatus,
} from "@/components/settings/model-discovery-field";
import { ModelProviderPresetPicker } from "@/components/settings/model-provider-presets";
import { SecretInput } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { saveAvatarDraft } from "@/lib/agents/avatars";
import { createAgentMutationOptions } from "@/lib/agents/mutations";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { appConfig } from "@/lib/generated/application-config";
import {
  type ModelSettingsDraft,
  type ModelSettingsErrors,
  modelDiscoveryInput,
  modelDiscoveryValidation,
  modelSettingsInput,
  modelSettingsValidation,
} from "@/lib/model-settings/form";
import {
  type DiscoveredModelItem,
  discoverModelsMutationOptions,
  saveModelSettingsMutationOptions,
  testModelConnectionMutationOptions,
} from "@/lib/model-settings/mutations";
import {
  applyModelPresetToDraft,
  findMatchingModelPreset,
  MODEL_PROVIDER_PRESETS,
  type ModelProviderPreset,
} from "@/lib/model-settings/presets";
import { completeOnboardingMutationOptions } from "@/lib/onboarding/mutations";
import { pageHead } from "@/lib/page-title";
import { cn } from "@/lib/utils";
import {
  STARTER_TEMPLATES,
  type StarterTemplate,
} from "../../../../shared/starter-templates";

export const Route = createFileRoute("/_authed/onboarding")({
  head: () => pageHead("欢迎使用"),
  beforeLoad: async ({ context }) => {
    const user = await context.queryClient.ensureQueryData(
      currentUserQueryOptions(),
    );
    // Keep /onboarding accessible as an optional manual tour for any signed-in user.
    if (!user) {
      throw redirect({ to: "/" });
    }
    await context.queryClient
      .ensureQueryData(deploymentCapabilitiesQueryOptions())
      .catch(() => undefined);
  },
  component: OnboardingPage,
});

const EMPTY_CURRENT_MODEL = {
  provider: "openai" as const,
  model: "",
  baseUrl: "",
  useApiKey: false,
  hasApiKey: false,
  source: "environment" as const,
};

function WelcomeStep() {
  return (
    <div className="w-full flex flex-col items-center justify-center">
      <h1 className="text-3xl font-semibold tracking-tight max-w-md text-center">
        {"欢迎来到"}
        {appConfig.brand.productName}
      </h1>
      <div className="h-32" />
      <AgentOrb size="72px" />
      {/*
       * A POSTER OF A COMPOSER, AND `pointer-events-none` IS WHAT MAKES IT ONE. Nothing here is
       * meant to be typed in, clicked or dropped on: it is a picture of the thing the person is
       * about to get, shown while they read a sentence about it.
       *
       * THE DROP THAT PASSES STRAIGHT THROUGH IT IS SOMEBODY ELSE'S TO CATCH, WHICH IS WORTH
       * SAYING OUT LOUD. The composer guards its own form against a dropped file navigating the
       * whole app away (`refuseDragOver` in `composer.tsx`), and that guard cannot fire here: an
       * element with no pointer events is never the target of the drop, so the event goes past it
       * to the document as if this composer were not on the page. What catches it is
       * `useUnclaimedDropGuard` in `routes/__root.tsx`, which refuses every drop nobody claimed —
       * the reason that guard lives at the root rather than in the composer, and the reason this
       * wrapper does not need to change to be safe. Taking `pointer-events-none` off to "fix" the
       * drop would turn the poster back into a live composer with nowhere to upload to.
       */}
      <div className="max-w-md w-full mx-auto pointer-events-none mt-10">
        <Composer
          compact
          className="scale-90"
          editorClassName="text-base"
          initialValue="把任务交给你的代理团队"
        />
      </div>
    </div>
  );
}

function ComputerUseStep({ desktopLocal }: { desktopLocal: boolean }) {
  return (
    <div className="w-full flex flex-col items-center justify-center">
      <h1 className="text-3xl font-semibold tracking-tight max-w-md text-center">
        {desktopLocal ? "助手已连接你的本机电脑" : "每个机器人都有自己的计算机"}
      </h1>
      {desktopLocal ? (
        <p className="mt-3 max-w-md text-center text-muted-foreground text-sm">
          {
            "助手可在你授权的范围内受控访问本机文件、终端、浏览器与编程工具；高风险操作均会先经你确认。"
          }
        </p>
      ) : null}
      <div className="h-8" />
      <div className="relative aspect-5/3 w-full max-w-lg rounded-2xl overflow-hidden border border-border">
        <ComputerPlaceholder className="absolute inset-0 h-full w-full" />
        <DesktopIllustration />
      </div>
    </div>
  );
}

function LocalModelSetupStep({
  onBack,
  onNext,
}: {
  onBack: () => void;
  onNext: () => void;
}) {
  const queryClient = useQueryClient();
  const saveModel = useMutation(saveModelSettingsMutationOptions(queryClient));
  const testModel = useMutation(testModelConnectionMutationOptions());
  const discoverModel = useMutation(discoverModelsMutationOptions());

  const firstPreset = MODEL_PROVIDER_PRESETS[0];
  const [presetId, setPresetId] = React.useState(firstPreset.id);
  const [draft, setDraft] = React.useState<ModelSettingsDraft>({
    provider: firstPreset.provider,
    baseUrl: firstPreset.baseUrl,
    model: firstPreset.defaultModel,
    useApiKey: firstPreset.useApiKey,
    apiKey: "",
  });
  const [errors, setErrors] = React.useState<ModelSettingsErrors>({});
  const [feedback, setFeedback] = React.useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [discoveredModels, setDiscoveredModels] = React.useState<
    DiscoveredModelItem[]
  >([]);
  const [discoveryStatus, setDiscoveryStatus] =
    React.useState<ModelDiscoveryStatus>({ kind: "idle" });
  const [comboboxOpen, setComboboxOpen] = React.useState(false);
  const discoverSeqRef = React.useRef(0);

  const activePreset =
    MODEL_PROVIDER_PRESETS.find((preset) => preset.id === presetId) ??
    findMatchingModelPreset(draft.provider, draft.baseUrl);
  const busy = saveModel.isPending || testModel.isPending;

  const resetDiscovery = () => {
    discoverSeqRef.current += 1;
    setDiscoveredModels([]);
    setDiscoveryStatus({ kind: "idle" });
    setComboboxOpen(false);
  };

  const applyPreset = (preset: ModelProviderPreset) => {
    const isDifferentPreset = preset.id !== presetId;
    setPresetId(preset.id);
    setDraft((prev) => applyModelPresetToDraft(prev, preset));
    setErrors({});
    setFeedback(null);
    if (isDifferentPreset) resetDiscovery();
  };

  const updateField = <K extends keyof ModelSettingsDraft>(
    key: K,
    value: ModelSettingsDraft[K],
  ) => {
    const nextProvider =
      key === "provider"
        ? (value as ModelSettingsDraft["provider"])
        : draft.provider;
    const nextBaseUrl =
      key === "baseUrl" ? (value as string) : draft.baseUrl;
    setDraft((prev) => ({
      ...prev,
      [key]: value,
      ...(key === "useApiKey" && !value ? { apiKey: "" } : {}),
    }));
    if (key === "baseUrl" || key === "provider") {
      const matched = findMatchingModelPreset(nextProvider, nextBaseUrl);
      if (matched) setPresetId(matched.id);
    }
    setErrors({});
    setFeedback(null);
    if (key === "baseUrl" || key === "provider" || key === "useApiKey") {
      resetDiscovery();
    }
  };

  const validate = () => {
    const nextErrors = modelSettingsValidation(draft, EMPTY_CURRENT_MODEL);
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  };

  const handleDiscover = async () => {
    if (busy || discoverModel.isPending) return;
    const nextErrors = modelDiscoveryValidation(draft, EMPTY_CURRENT_MODEL);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const seq = ++discoverSeqRef.current;
    setDiscoveryStatus({ kind: "loading" });
    try {
      const result = await discoverModel.mutateAsync(
        modelDiscoveryInput(draft),
      );
      if (discoverSeqRef.current !== seq) return;
      if (!result.ok) {
        setDiscoveryStatus({
          kind: "error",
          message:
            result.message || "无法获取模型列表，请直接手动输入模型 ID。",
        });
        return;
      }
      setDiscoveredModels(result.models);
      if (result.models.length === 0) {
        setDiscoveryStatus({
          kind: "empty",
          message: "接口未返回可用模型，请直接手动输入模型 ID。",
        });
        setComboboxOpen(false);
      } else {
        setDiscoveryStatus({ kind: "loaded", count: result.models.length });
        setComboboxOpen(true);
      }
    } catch (error) {
      if (discoverSeqRef.current !== seq) return;
      setDiscoveryStatus({
        kind: "error",
        message:
          error instanceof Error
            ? error.message
            : "无法获取模型列表，请直接手动输入模型 ID。",
      });
    }
  };

  const handleTest = async () => {
    if (busy || !validate()) return;
    setFeedback(null);
    try {
      const result = await testModel.mutateAsync(modelSettingsInput(draft));
      setFeedback({
        ok: result.ok,
        message: `${result.message}${result.ok ? `（${Math.round(result.latencyMs)} 毫秒）` : ""}`,
      });
    } catch (error) {
      setFeedback({
        ok: false,
        message: error instanceof Error ? error.message : "无法测试模型连接。",
      });
    }
  };

  const handleSaveAndContinue = async () => {
    if (busy || !validate()) return;
    setFeedback(null);
    try {
      await saveModel.mutateAsync(modelSettingsInput(draft));
      onNext();
    } catch (error) {
      setFeedback({
        ok: false,
        message: error instanceof Error ? error.message : "无法保存模型设置。",
      });
    }
  };

  return (
    <div className="w-full flex flex-col items-center justify-center">
      <h1 className="text-3xl font-semibold tracking-tight max-w-md text-center">
        {"配置你的第一个模型"}
      </h1>
      <p className="mt-3 max-w-md text-center text-muted-foreground text-sm">
        {"选择常见服务商预设，一键获取可用模型列表并测试连接。"}
      </p>

      <ModelProviderPresetPicker
        activePresetId={presetId}
        className="mt-6 w-full max-w-xl"
        collapsible
        disabled={busy || discoverModel.isPending}
        onSelect={applyPreset}
        testIdPrefix="onboarding-preset"
      />

      <div className="mt-5 w-full max-w-lg rounded-2xl border border-border bg-card p-6">
        <FieldGroup>
          <Field data-invalid={Boolean(errors.baseUrl)}>
            <FieldLabel htmlFor="onboarding-base-url">
              {"接口地址（Base URL）"}
            </FieldLabel>
            <Input
              disabled={busy}
              id="onboarding-base-url"
              onChange={(event) => updateField("baseUrl", event.target.value)}
              placeholder="https://api.example.com/v1"
              spellCheck={false}
              value={draft.baseUrl}
            />
            {errors.baseUrl ? <FieldError>{errors.baseUrl}</FieldError> : null}
          </Field>

          <Field data-invalid={Boolean(errors.apiKey)}>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor="onboarding-api-key">{"API Key"}</FieldLabel>
              <label className="flex cursor-pointer items-center gap-2 text-muted-foreground text-xs">
                <span>{"需要 API Key"}</span>
                <Switch
                  aria-label="需要 API Key"
                  checked={draft.useApiKey}
                  disabled={busy}
                  onCheckedChange={(checked) =>
                    updateField("useApiKey", checked)
                  }
                  size="sm"
                />
              </label>
            </div>
            <SecretInput
              disabled={busy || !draft.useApiKey}
              id="onboarding-api-key"
              onChange={(event) => updateField("apiKey", event.target.value)}
              placeholder={
                draft.useApiKey
                  ? "填写服务商提供的 API Key"
                  : "本机 Ollama / LM Studio 默认无需 API Key"
              }
              value={draft.apiKey}
            />
            {errors.apiKey ? <FieldError>{errors.apiKey}</FieldError> : null}
          </Field>

          <ModelDiscoveryField
            comboboxOpen={comboboxOpen}
            disabled={busy}
            discoveredModels={discoveredModels}
            discovering={discoverModel.isPending}
            discoveryStatus={discoveryStatus}
            error={errors.model}
            id="onboarding-model-id"
            label="模型 ID"
            onChange={(next) => updateField("model", next)}
            onComboboxOpenChange={setComboboxOpen}
            onDiscover={() => void handleDiscover()}
            placeholder={activePreset?.modelPlaceholder ?? "搜索或输入模型 ID"}
            testIdPrefix="onboarding-model"
            value={draft.model}
          />
        </FieldGroup>

        {feedback ? (
          <p
            className={`mt-4 flex items-center gap-2 rounded-lg px-3 py-2.5 text-sm ${
              feedback.ok
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                : "bg-destructive/10 text-destructive"
            }`}
            data-testid="onboarding-model-feedback"
            role={feedback.ok ? "status" : "alert"}
          >
            {feedback.ok ? (
              <IconCircleCheck className="size-4 shrink-0" />
            ) : null}
            <span>{feedback.message}</span>
          </p>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <Button
            className="rounded-full"
            disabled={busy || discoverModel.isPending}
            onClick={() => void handleTest()}
            size="sm"
            type="button"
            variant="outline"
          >
            {testModel.isPending ? "测试中…" : "测试连接"}
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={busy}
              onClick={onNext}
              size="sm"
              type="button"
              variant="ghost"
            >
              {"稍后在设置中配置"}
            </Button>
            <Button
              className="rounded-full"
              disabled={busy || discoverModel.isPending}
              onClick={() => void handleSaveAndContinue()}
              size="sm"
              type="button"
            >
              {saveModel.isPending ? "保存中…" : "保存并继续"}
            </Button>
          </div>
        </div>
      </div>

      <div className="mt-6 w-full max-w-lg">
        <Button
          className="w-full rounded-full"
          disabled={busy}
          onClick={onBack}
          size="lg"
          type="button"
          variant="secondary"
        >
          {"返回"}
        </Button>
      </div>
    </div>
  );
}

function RosterStep({
  selectedTemplateIds,
  onToggleTemplate,
}: {
  selectedTemplateIds: ReadonlySet<string>;
  onToggleTemplate: (templateId: string) => void;
}) {
  const { data: agents } = useQuery(agentListQueryOptions());
  const explore =
    agents?.filter((a) => !a.mine && a.visibility === "public") ?? [];

  return (
    <div className="w-full flex flex-col items-center justify-center">
      <h1 className="text-3xl font-semibold tracking-tight max-w-md text-center">
        {"选择你的开箱助理，或直接开始"}
      </h1>
      <p className="mt-2 text-sm text-muted-foreground text-center max-w-lg">
        {selectedTemplateIds.size > 0
          ? `已选 ${selectedTemplateIds.size} 个助理模板，点击「开始使用」后将自动创建为私有机器人。`
          : "点击模板可一键创建专属私有机器人；也可以跳过，直接使用默认私人助手。"}
      </p>
      <div className="h-6" />
      <div className="w-full max-w-lg grid grid-cols-1 md:grid-cols-2 gap-3">
        {explore.slice(0, 2).map((a) => (
          <div
            className="bg-card p-4 rounded-xl border border-border flex flex-row gap-3.5 items-center"
            key={a.id}
          >
            <BotAvatar
              agentId={a.id}
              decorative
              name={a.name}
              seed={a.avatarSeed}
              size={40}
            />
            <div className="flex min-w-0 flex-1 flex-col">
              <h3 className="line-clamp-1 text-base font-medium tracking-tight">
                {a.name}
              </h3>
              <span className="line-clamp-1 text-xs text-muted-foreground">
                {a.title}
              </span>
            </div>
          </div>
        ))}
        {STARTER_TEMPLATES.map((template: StarterTemplate) => {
          const selected = selectedTemplateIds.has(template.id);
          return (
            <button
              aria-pressed={selected}
              className={cn(
                "bg-card p-4 rounded-xl border text-left flex flex-row gap-3.5 items-center transition-all cursor-pointer",
                selected
                  ? "border-primary ring-2 ring-primary/30 shadow-sm"
                  : "border-border hover:border-primary/50 hover:bg-card/90",
              )}
              data-testid={`onboarding-template-${template.id}`}
              key={template.id}
              onClick={() => onToggleTemplate(template.id)}
              type="button"
            >
              <BotAvatar
                decorative
                draft={{ kind: "monogram", color: template.avatarColor }}
                name={template.name}
                seed={template.avatarSeed}
                size={40}
              />
              <div className="flex min-w-0 flex-1 flex-col">
                <h3 className="line-clamp-1 text-base font-medium tracking-tight">
                  {template.name}
                </h3>
                <span className="line-clamp-1 text-xs text-muted-foreground">
                  {template.title}
                </span>
              </div>
              <IconCircleCheck
                aria-hidden="true"
                className={cn(
                  "size-5 shrink-0 transition-opacity",
                  selected
                    ? "text-primary opacity-100"
                    : "text-muted-foreground/30 opacity-60",
                )}
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}

type StepKind = "welcome" | "computer" | "model" | "roster";

/** A pane arrives from the side the journey is moving toward, and leaves out the other. */
const variants = {
  initial: (direction: number) => ({ x: `${110 * direction}%`, opacity: 0 }),
  active: { x: "0%", opacity: 1 },
  exit: (direction: number) => ({ x: `${-110 * direction}%`, opacity: 0 }),
};

function OnboardingPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const complete = useMutation(completeOnboardingMutationOptions(queryClient));
  const createAgent = useMutation(createAgentMutationOptions(queryClient));
  const { data: capabilities } = useQuery(deploymentCapabilitiesQueryOptions());
  const desktopLocal = capabilities?.deploymentMode === "desktop-local";

  const steps: readonly StepKind[] = desktopLocal
    ? ["welcome", "computer", "model", "roster"]
    : ["welcome", "computer", "roster"];

  // Browser state on purpose: the step is not persisted while the wizard is being designed.
  const [step, setStep] = React.useState(0);
  const [direction, setDirection] = React.useState(1);
  // The way out: set once the completion is saved, it fades the whole page and then navigates.
  const [leaving, setLeaving] = React.useState(false);
  const [selectedTemplateIds, setSelectedTemplateIds] = React.useState<
    Set<string>
  >(() => new Set());
  const createdTemplateIdsRef = React.useRef<Set<string>>(new Set());
  const [ref, bounds] = useMeasure();

  const toggleTemplate = React.useCallback((templateId: string) => {
    setSelectedTemplateIds((current) => {
      const next = new Set(current);
      if (next.has(templateId)) {
        next.delete(templateId);
      } else {
        next.add(templateId);
      }
      return next;
    });
  }, []);

  const finishOnboarding = useMutation({
    mutationFn: async () => {
      const chosen = STARTER_TEMPLATES.filter(
        (template) =>
          selectedTemplateIds.has(template.id) &&
          !createdTemplateIdsRef.current.has(template.id),
      );
      for (const template of chosen) {
        const created = await createAgent.mutateAsync({
          name: template.name,
          title: template.title,
          roleDescription: template.roleDescription,
          visibility: "private",
          ...(template.persona ? { persona: template.persona } : {}),
          starterPrompts: template.starterPrompts,
        });
        createdTemplateIdsRef.current.add(template.id);
        await saveAvatarDraft(queryClient, created.id, {
          kind: "monogram",
          color: template.avatarColor,
        }).catch(() => undefined);
      }
      await complete.mutateAsync();
    },
    onSuccess: () => setLeaving(true),
  });

  const safeStep = Math.min(step, steps.length - 1);
  const currentStep = steps[safeStep];
  const last = safeStep === steps.length - 1;

  const go = (to: number) => {
    const clamped = Math.max(0, Math.min(to, steps.length - 1));
    setDirection(clamped > safeStep ? 1 : -1);
    setStep(clamped);
  };

  const renderStep = () => {
    switch (currentStep) {
      case "welcome":
        return <WelcomeStep />;
      case "computer":
        return <ComputerUseStep desktopLocal={desktopLocal} />;
      case "model":
        return (
          <LocalModelSetupStep
            onBack={() => go(safeStep - 1)}
            onNext={() => go(safeStep + 1)}
          />
        );
      case "roster":
        return (
          <RosterStep
            onToggleTemplate={toggleTemplate}
            selectedTemplateIds={selectedTemplateIds}
          />
        );
    }
  };

  return (
    // Outside `_app` on purpose: no sidebar and no chrome until onboarding is done.
    // The fade runs only after the completion is saved, so a failed save never fades a page the
    // person still needs — and navigation waits for the fade, so the home screen never pops in
    // over a half-faded wizard.
    // 天空背景 #sky-root 是 fixed z-0；引导页要建立更高层级，否则标题和“继续”会被盖住。
    <>
      <SkipToMainLink />
      <motion.main
        animate={{ opacity: leaving ? 0 : 1 }}
        className={`relative z-10 min-h-svh overflow-hidden flex flex-col items-center justify-center w-full outline-none ${leaving ? "pointer-events-none" : ""}`}
        id={MAIN_CONTENT_ID}
        initial={false}
        onAnimationComplete={() => {
          if (leaving) {
            navigate({ to: "/" });
          }
        }}
        tabIndex={-1}
        transition={{ duration: 0.5, ease: "easeInOut" }}
      >
      <div className="mx-auto w-full max-w-2xl px-4">
        <MotionConfig transition={{ duration: 0.5, type: "spring", bounce: 0 }}>
          {/* The frame follows each pane's height, so the buttons glide instead of jumping. */}
          <motion.div
            animate={{ height: bounds.height > 0 ? bounds.height : "auto" }}
            className="overflow-hidden"
          >
            <div ref={ref}>
              <AnimatePresence
                custom={direction}
                initial={false}
                mode="popLayout"
              >
                <motion.div
                  animate="active"
                  custom={direction}
                  exit="exit"
                  initial="initial"
                  key={currentStep}
                  variants={variants}
                >
                  {renderStep()}
                </motion.div>
              </AnimatePresence>

              {finishOnboarding.error ? (
                <p className="mt-4 text-destructive text-sm text-center" role="alert">
                  {finishOnboarding.error.message}
                </p>
              ) : null}

              {currentStep !== "model" ? (
                <motion.div
                  className="mt-20 flex flex-col items-center justify-center max-w-xs gap-4 w-full mx-auto"
                  layout
                >
                  <Button
                    className="w-full"
                    feedback={
                      last
                        ? {
                            pending:
                              selectedTemplateIds.size > 0
                                ? "正在创建所选助理…"
                                : "保存中…",
                            success: "准备就绪",
                            error: "保存失败",
                          }
                        : undefined
                    }
                    mutation={finishOnboarding}
                    onClick={() => {
                      if (last) {
                        finishOnboarding.mutate();
                      } else {
                        go(safeStep + 1);
                      }
                    }}
                    size="lg"
                  >
                    {last ? "开始使用" : "继续"}
                  </Button>
                  {safeStep !== 0 && (
                    <Button
                      className="w-full"
                      onClick={() => go(safeStep - 1)}
                      size="lg"
                      variant="secondary"
                    >
                      {"返回"}
                    </Button>
                  )}
                </motion.div>
              ) : null}
            </div>
          </motion.div>
        </MotionConfig>
      </div>
      </motion.main>
    </>
  );
}
