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
import { type AgentProfile, agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { appConfig } from "@/lib/generated/application-config";
import {
  type ModelSettingsDraft,
  type ModelSettingsErrors,
  modelSettingsInput,
  modelSettingsValidation,
} from "@/lib/model-settings/form";
import {
  saveModelSettingsMutationOptions,
  testModelConnectionMutationOptions,
} from "@/lib/model-settings/mutations";
import { completeOnboardingMutationOptions } from "@/lib/onboarding/mutations";
import { pageHead } from "@/lib/page-title";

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

type ModelPreset = {
  id: string;
  label: string;
  provider: ModelSettingsDraft["provider"];
  baseUrl: string;
  model: string;
  useApiKey: boolean;
};

const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o",
    useApiKey: true,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-20250514",
    useApiKey: true,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    provider: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    useApiKey: true,
  },
  {
    id: "openai-compat",
    label: "OpenAI 兼容",
    provider: "openai",
    baseUrl: "https://api.example.com/v1",
    model: "",
    useApiKey: true,
  },
  {
    id: "ollama",
    label: "本机 Ollama",
    provider: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:14b",
    useApiKey: false,
  },
];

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

  const firstPreset = MODEL_PRESETS[0];
  const [presetId, setPresetId] = React.useState(firstPreset.id);
  const [draft, setDraft] = React.useState<ModelSettingsDraft>({
    provider: firstPreset.provider,
    baseUrl: firstPreset.baseUrl,
    model: firstPreset.model,
    useApiKey: firstPreset.useApiKey,
    apiKey: "",
  });
  const [errors, setErrors] = React.useState<ModelSettingsErrors>({});
  const [feedback, setFeedback] = React.useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const busy = saveModel.isPending || testModel.isPending;

  const applyPreset = (preset: ModelPreset) => {
    setPresetId(preset.id);
    setDraft((prev) => ({
      provider: preset.provider,
      baseUrl: preset.baseUrl,
      model: preset.model,
      useApiKey: preset.useApiKey,
      apiKey: preset.useApiKey ? prev.apiKey : "",
    }));
    setErrors({});
    setFeedback(null);
  };

  const updateField = <K extends keyof ModelSettingsDraft>(
    key: K,
    value: ModelSettingsDraft[K],
  ) => {
    setDraft((prev) => ({
      ...prev,
      [key]: value,
      ...(key === "useApiKey" && !value ? { apiKey: "" } : {}),
    }));
    setErrors({});
    setFeedback(null);
  };

  const validate = () => {
    const nextErrors = modelSettingsValidation(draft, EMPTY_CURRENT_MODEL);
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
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
        {
          "选择一个常见预设或填写自定义兼容接口，测试通过后即可保存；也可以稍后在「设置 → 模型」中配置。"
        }
      </p>
      <div className="mt-6 flex w-full max-w-lg flex-wrap items-center justify-center gap-2">
        {MODEL_PRESETS.map((preset) => (
          <Button
            data-testid={`onboarding-preset-${preset.id}`}
            disabled={busy}
            key={preset.id}
            onClick={() => applyPreset(preset)}
            size="sm"
            type="button"
            variant={presetId === preset.id ? "default" : "outline"}
          >
            {preset.label}
          </Button>
        ))}
      </div>

      <div className="mt-4 w-full max-w-lg rounded-2xl border border-border bg-card p-5">
        <FieldGroup>
          <Field data-invalid={Boolean(errors.baseUrl)}>
            <FieldLabel htmlFor="onboarding-base-url">
              {"接口地址（Base URL）"}
            </FieldLabel>
            <Input
              disabled={busy}
              id="onboarding-base-url"
              onChange={(event) => updateField("baseUrl", event.target.value)}
              placeholder="https://api.openai.com/v1"
              spellCheck={false}
              value={draft.baseUrl}
            />
            {errors.baseUrl ? <FieldError>{errors.baseUrl}</FieldError> : null}
          </Field>

          <Field data-invalid={Boolean(errors.model)}>
            <FieldLabel htmlFor="onboarding-model-id">{"模型 ID"}</FieldLabel>
            <Input
              disabled={busy}
              id="onboarding-model-id"
              onChange={(event) => updateField("model", event.target.value)}
              placeholder="例如 gpt-4o、claude-sonnet-4-20250514、deepseek-chat"
              spellCheck={false}
              value={draft.model}
            />
            {errors.model ? <FieldError>{errors.model}</FieldError> : null}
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
                  : "本机 Ollama 默认无需 API Key"
              }
              value={draft.apiKey}
            />
            {errors.apiKey ? <FieldError>{errors.apiKey}</FieldError> : null}
          </Field>
        </FieldGroup>

        {feedback ? (
          <p
            className={`mt-4 rounded-lg px-3 py-2 text-sm ${
              feedback.ok
                ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "bg-destructive/10 text-destructive"
            }`}
            data-testid="onboarding-model-feedback"
            role={feedback.ok ? "status" : "alert"}
          >
            {feedback.message}
          </p>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <Button
            disabled={busy}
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
              disabled={busy}
              onClick={() => void handleSaveAndContinue()}
              size="sm"
              type="button"
            >
              {saveModel.isPending ? "保存中…" : "保存并继续"}
            </Button>
          </div>
        </div>
      </div>

      <div className="mt-6 w-full max-w-xs">
        <Button
          className="w-full"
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

/** What a roster card needs — placeholders carry these three fields and nothing more. */
type RosterCard = Pick<AgentProfile, "id" | "name" | "avatarSeed">;

/**
 * Stand-ins for a deployment that has fewer than three public agents to show. Invented names on
 * purpose: they illustrate what a roster looks like without claiming any of these exist here.
 */
const AGENTS_PLACEHOLDER: RosterCard[] = [
  {
    id: "placeholder-research",
    name: "深度调研助理",
    avatarSeed: "research-analyst",
  },
  { id: "placeholder-data", name: "数据分析助理", avatarSeed: "data-analyst" },
  {
    id: "placeholder-support",
    name: "日常事务管家",
    avatarSeed: "support-agent",
  },
];

function RosterStep() {
  const { data: agents } = useQuery(agentListQueryOptions());
  const explore =
    agents?.filter((a) => !a.mine && a.visibility === "public") ?? [];
  // Always three cards: real public agents first, placeholders topping up a sparse deployment.
  // slice past the end is just [], so a roster of three or more takes no placeholders at all.
  const roster: Array<RosterCard & { example?: boolean }> = [
    ...explore.slice(0, 3),
    ...AGENTS_PLACEHOLDER.slice(explore.length).map((placeholder) => ({
      ...placeholder,
      example: true,
    })),
  ];

  return (
    <div className="w-full flex flex-col items-center justify-center">
      <h1 className="text-3xl font-semibold tracking-tight max-w-md text-center">
        {"从各种代理中选择或创建自己的"}
      </h1>
      <div className="h-8" />
      <div className="w-full max-w-lg overflow-hidden grid grid-cols-1 md:grid-cols-2 gap-4">
        {roster.map((a) => {
          return (
            <div
              key={a.id}
              // Dimmed and labelled, so an invented name never reads as a Bot this deployment has.
              className={`bg-card p-4 rounded-lg flex flex-row gap-4 items-center ${a.example ? "opacity-70" : ""}`}
            >
              {/* 审查 10-14：和其他地方一样用 BotAvatar，真机器人显示自己的自定义头像；示例卡没有 id，用花纹。 */}
              <BotAvatar
                agentId={a.example ? undefined : a.id}
                decorative
                name={a.name}
                seed={a.avatarSeed}
                size={40}
              />
              <div className="flex min-w-0 flex-col">
                <h3 className="line-clamp-1 text-base font-medium tracking-tight">
                  {a.name}
                </h3>
                {a.example ? (
                  <span className="text-xs text-muted-foreground">
                    {"示例"}
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
        <div className="bg-card p-4 rounded-lg flex flex-row gap-4 items-center">
          <div className="rounded-full size-[40px] border border-foreground/30 border-dashed" />
          <h3 className="line-clamp-1 text-base font-medium tracking-tight text-foreground/70">
            {"您的代理"}
          </h3>
        </div>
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
  const [ref, bounds] = useMeasure();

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
        return <RosterStep />;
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

              {complete.error ? (
                <p className="mt-4 text-destructive text-sm" role="alert">
                  {complete.error.message}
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
                            pending: "保存中…",
                            success: "准备就绪",
                            error: "保存失败",
                          }
                        : undefined
                    }
                    mutation={complete}
                    onClick={() => {
                      if (last) {
                        complete.mutate(undefined, {
                          onSuccess: () => setLeaving(true),
                        });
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
