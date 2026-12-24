import { IconCircleCheck } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  redirect,
  useNavigate,
} from "@tanstack/react-router";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import * as React from "react";
import useMeasure from "react-use-measure";
import { BotAvatar } from "@/components/agents/bot-avatar";
import AgentOrb from "@/components/agents/orb/agent-orb";
import { Composer } from "@/components/channels/composer";
import {
  MAIN_CONTENT_ID,
  SkipToMainLink,
} from "@/components/layout/skip-to-main-link";
import { ChatModelFormFields } from "@/components/settings/chat-model-form";
import { ModelProviderPresetPicker } from "@/components/settings/model-provider-presets";
import { Button } from "@/components/ui/button";
import { saveAvatarDraft } from "@/lib/agents/avatars";
import { createAgentMutationOptions } from "@/lib/agents/mutations";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { appConfig } from "@/lib/generated/application-config";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { localizeStarterTemplate } from "@/lib/i18n/starter-templates";
import { modelSettingsQueryOptions } from "@/lib/model-settings/queries";
import {
  type ChatModelFormController,
  useChatModelForm,
} from "@/lib/model-settings/use-chat-model-form";
import { completeOnboardingMutationOptions } from "@/lib/onboarding/mutations";
import { pageHeadKey } from "@/lib/page-title";
import { cn } from "@/lib/utils";
import {
  STARTER_TEMPLATES,
  type StarterTemplate,
} from "../../../../shared/starter-templates";

export const Route = createFileRoute("/_authed/onboarding")({
  head: () => pageHeadKey("page.welcome"),
  beforeLoad: async ({ context }) => {
    const user = await context.queryClient.ensureQueryData(
      currentUserQueryOptions(),
    );
    // Keep /onboarding accessible as an optional manual tour for any signed-in user.
    if (!user) {
      throw redirect({ to: "/" });
    }
    if (user.role === "admin") {
      await context.queryClient
        .ensureQueryData(modelSettingsQueryOptions())
        .catch(() => undefined);
    }
  },
  component: OnboardingPage,
});

function WelcomeStep() {
  const t = useT();
  return (
    <div className="w-full flex flex-col items-center justify-center">
      <h1
        className="text-3xl font-semibold tracking-tight max-w-md text-center outline-none"
        data-onboarding-step-heading
        tabIndex={-1}
      >
        {t("onboarding.welcomeTitle", {
          product: appConfig.brand.productName,
        })}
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
      <div
        aria-hidden="true"
        className="max-w-md w-full mx-auto pointer-events-none mt-10"
        inert={true}
      >
        <Composer
          compact
          className="scale-90"
          editorClassName="text-base"
          initialValue={t("onboarding.posterPrompt")}
        />
      </div>
    </div>
  );
}

function LocalModelSetupStep({
  form,
  onBack,
  onNext,
}: {
  form: ChatModelFormController;
  onBack: () => void;
  onNext: () => void;
}) {
  const t = useT();
  const {
    presetId,
    feedback,
    busy,
    saving,
    testing,
    discovering,
    applyPreset,
    runTest,
    runSave,
  } = form;

  const handleSaveAndContinue = async () => {
    const saved = await runSave();
    if (saved) onNext();
  };

  return (
    <div className="w-full flex flex-col items-center justify-center pb-28 sm:pb-0">
      <h1
        className="text-3xl font-semibold tracking-tight max-w-md text-center outline-none"
        data-onboarding-step-heading
        tabIndex={-1}
      >
        {t("onboarding.modelTitle")}
      </h1>
      <p className="mt-3 max-w-md text-center text-muted-foreground text-sm">
        {t("onboarding.modelSubtitle")}
      </p>

      <ModelProviderPresetPicker
        activePresetId={presetId}
        className="mt-6 w-full max-w-xl"
        collapsible
        disabled={busy || discovering}
        onSelect={applyPreset}
        testIdPrefix="onboarding-preset"
      />

      <div className="mt-5 w-full max-w-lg rounded-2xl border border-border bg-card p-4 sm:p-6">
        <ChatModelFormFields
          form={form}
          idPrefix="onboarding"
          modelLabel={t("onboarding.modelIdLabel")}
          modelPlaceholderFallback={t("onboarding.modelPlaceholder")}
          showDescriptions={false}
          testIdPrefix="onboarding-model"
        />

        {feedback ? (
          <p
            className={`mt-4 flex items-start gap-2 rounded-lg px-3 py-2.5 text-sm ${
              feedback.ok
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                : "bg-destructive/10 text-destructive"
            }`}
            data-testid="onboarding-model-feedback"
            role={feedback.ok ? "status" : "alert"}
          >
            {feedback.ok ? (
              <IconCircleCheck className="mt-0.5 size-4 shrink-0" />
            ) : null}
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
              {feedback.message}
            </span>
          </p>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center justify-start gap-2">
          <Button
            className="rounded-full"
            disabled={busy || discovering}
            onClick={() => void runTest()}
            size="sm"
            type="button"
            variant="outline"
          >
            {testing ? t("onboarding.testing") : t("onboarding.testConnection")}
          </Button>
        </div>
      </div>

      <div
        className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-background/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:static sm:mx-auto sm:mt-6 sm:w-full sm:max-w-lg sm:border-0 sm:bg-transparent sm:p-0"
        data-testid="onboarding-model-actions"
      >
        <div className="mx-auto flex w-full max-w-lg flex-wrap items-center justify-between gap-2">
          <Button
            className="rounded-full"
            disabled={busy}
            onClick={onBack}
            size="sm"
            type="button"
            variant="secondary"
          >
            {t("onboarding.back")}
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={busy}
              onClick={onNext}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("onboarding.configureLater")}
            </Button>
            <Button
              className="rounded-full"
              disabled={busy || discovering}
              onClick={() => void handleSaveAndContinue()}
              size="sm"
              type="button"
            >
              {saving ? t("onboarding.saving") : t("onboarding.saveAndContinue")}
            </Button>
          </div>
        </div>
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
  const t = useT();
  const locale = useLocale();
  const templates = React.useMemo(
    () => STARTER_TEMPLATES.map((template) => localizeStarterTemplate(template, locale)),
    [locale],
  );
  const { data: agents } = useQuery(agentListQueryOptions());
  const explore =
    agents?.filter((a) => !a.mine && a.visibility === "public") ?? [];

  return (
    <div className="w-full flex flex-col items-center justify-center">
      <h1
        className="text-3xl font-semibold tracking-tight max-w-md text-center outline-none"
        data-onboarding-step-heading
        tabIndex={-1}
      >
        {t("onboarding.rosterTitle")}
      </h1>
      <p className="mt-2 text-sm text-muted-foreground text-center max-w-lg">
        {selectedTemplateIds.size > 0
          ? t("onboarding.rosterSelected", { count: selectedTemplateIds.size })
          : t("onboarding.rosterHint")}
      </p>
      <div className="h-6" />
      {explore.length > 0 ? (
        <section
          aria-label={t("onboarding.publicBotsAria")}
          className="mb-5 w-full max-w-lg rounded-xl border border-border/70 bg-muted/35 p-3.5"
          data-testid="onboarding-public-bots"
        >
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">
              {t("onboarding.publicBotsLabel")}
            </p>
            <Link
              className="shrink-0 text-xs font-medium text-primary underline-offset-4 hover:underline"
              data-testid="onboarding-view-all-public-bots"
              to="/bots"
            >
              {t("onboarding.viewAllPublicBots", { count: explore.length })}
            </Link>
          </div>
          <ul className="grid max-h-64 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
            {explore.map((a) => (
              <li
                className="flex items-center gap-2.5 rounded-lg border border-border/60 bg-background/60 px-3 py-2"
                key={a.id}
              >
                <BotAvatar
                  agentId={a.id}
                  decorative
                  name={a.name}
                  seed={a.avatarSeed}
                  size={32}
                />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="line-clamp-1 text-sm font-medium tracking-tight">
                    {a.name}
                  </span>
                  <span className="line-clamp-1 text-xs text-muted-foreground">
                    {a.title}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <div
        className="w-full max-w-lg grid grid-cols-1 md:grid-cols-2 gap-3"
        data-testid="onboarding-starter-templates"
      >
        {templates.map((template: StarterTemplate) => {
          const selected = selectedTemplateIds.has(template.id);
          return (
            <button
              aria-pressed={selected}
              className={cn(
                "bg-card p-4 rounded-xl border text-left flex flex-row gap-3.5 items-center transition-colors cursor-pointer",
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

type StepKind = "welcome" | "model" | "roster";

const STEP_TITLE_KEYS: Record<StepKind, MessageKey> = {
  welcome: "onboarding.step.welcome",
  model: "onboarding.step.model",
  roster: "onboarding.step.roster",
};

/** A pane arrives from the side the journey is moving toward, and leaves out the other. */
const variants = {
  initial: (direction: number) => ({ x: `${110 * direction}%`, opacity: 0 }),
  active: { x: "0%", opacity: 1 },
  exit: (direction: number) => ({ x: `${-110 * direction}%`, opacity: 0 }),
};

function OnboardingPage() {
  const t = useT();
  const locale = useLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const complete = useMutation(completeOnboardingMutationOptions(queryClient));
  const createAgent = useMutation(createAgentMutationOptions(queryClient));
  const { data: user } = useQuery(currentUserQueryOptions());
  const isAdmin = user?.role === "admin";

  const { data: savedModelSettings } = useQuery({
    ...modelSettingsQueryOptions(),
    enabled: isAdmin,
  });

  // Lifted above AnimatePresence so stepping between `model` and `roster` preserves unsaved edits.
  const modelForm = useChatModelForm({
    savedConfig: savedModelSettings,
    fallbackToFirstPreset: true,
  });

  const steps: readonly StepKind[] = isAdmin
    ? ["welcome", "model", "roster"]
    : ["welcome", "roster"];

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
  const mainRef = React.useRef<HTMLElement | null>(null);
  const previousStepRef = React.useRef<StepKind | null>(null);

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
      const chosen = STARTER_TEMPLATES.map((template) =>
        localizeStarterTemplate(template, locale),
      ).filter(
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

  const skipOnboarding = useMutation({
    mutationFn: async () => {
      await complete.mutateAsync();
    },
    onSuccess: () => setLeaving(true),
  });

  const safeStep = Math.min(step, steps.length - 1);
  const currentStep = steps[safeStep];
  const last = safeStep === steps.length - 1;

  React.useEffect(() => {
    if (previousStepRef.current === null) {
      previousStepRef.current = currentStep;
      return;
    }
    if (previousStepRef.current === currentStep) return;
    previousStepRef.current = currentStep;
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active.isConnected &&
      mainRef.current?.contains(active)
    ) {
      return;
    }
    const heading = mainRef.current?.querySelector<HTMLElement>(
      `[data-onboarding-step="${currentStep}"] [data-onboarding-step-heading]`,
    );
    heading?.focus();
  }, [currentStep]);
  const exiting =
    leaving || finishOnboarding.isPending || skipOnboarding.isPending;

  const go = (to: number) => {
    const clamped = Math.max(0, Math.min(to, steps.length - 1));
    setDirection(clamped > safeStep ? 1 : -1);
    setStep(clamped);
  };

  const renderStep = () => {
    switch (currentStep) {
      case "welcome":
        return <WelcomeStep />;
      case "model":
        return (
          <LocalModelSetupStep
            form={modelForm}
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

  const exitError = finishOnboarding.error ?? skipOnboarding.error;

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
        className={`entry-screen relative z-10 min-h-svh flex flex-col items-center justify-center w-full outline-none ${leaving ? "pointer-events-none" : ""}`}
        id={MAIN_CONTENT_ID}
        initial={false}
        onAnimationComplete={() => {
          if (leaving) {
            navigate({ to: "/" });
          }
        }}
        ref={mainRef}
        tabIndex={-1}
        transition={{ duration: 0.3, ease: "easeInOut" }}
      >
      <div className="mx-auto w-full max-w-2xl px-4 py-8">
        <div className="mb-8 flex items-center justify-between gap-4">
          <div
            aria-label={t("onboarding.stepProgressAria", { current: safeStep + 1, total: steps.length })}
            aria-valuemax={steps.length}
            aria-valuemin={1}
            aria-valuenow={safeStep + 1}
            className="flex items-center gap-2.5"
            data-testid="onboarding-progress"
            role="progressbar"
          >
            <div className="flex items-center gap-1.5" aria-hidden="true">
              {steps.map((stepKind, index) => (
                <span
                  className={cn(
                    "h-1.5 rounded-full transition-colors duration-300",
                    index === safeStep
                      ? "w-6 bg-primary"
                      : index < safeStep
                        ? "w-2 bg-primary/50"
                        : "w-2 bg-muted-foreground/30",
                  )}
                  key={stepKind}
                />
              ))}
            </div>
            <span className="text-xs text-muted-foreground tabular-nums">
              {`${safeStep + 1} / ${steps.length}`}
            </span>
          </div>
          {!last ? (
            <Button
              className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              data-testid="onboarding-skip"
              disabled={exiting}
              onClick={() => skipOnboarding.mutate()}
              size="sm"
              type="button"
              variant="ghost"
            >
              {skipOnboarding.isPending ? t("onboarding.skipping") : t("onboarding.skip")}
            </Button>
          ) : (
            <span aria-hidden="true" className="h-8" />
          )}
        </div>

        <p
          aria-atomic="true"
          aria-live="polite"
          className="sr-only"
          data-testid="onboarding-step-announcement"
        >
          {t("onboarding.stepAnnouncement", {
            current: safeStep + 1,
            total: steps.length,
            title: t(STEP_TITLE_KEYS[currentStep]),
          })}
        </p>

        <MotionConfig transition={{ duration: 0.3, ease: "easeOut" }}>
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
                  data-onboarding-step={currentStep}
                  exit="exit"
                  initial="initial"
                  key={currentStep}
                  variants={variants}
                >
                  {renderStep()}
                </motion.div>
              </AnimatePresence>

              {exitError ? (
                <p
                  className="mt-4 break-words [overflow-wrap:anywhere] text-center text-destructive text-sm"
                  role="alert"
                >
                  {exitError.message}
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
                                ? t("onboarding.creatingSelected")
                                : t("onboarding.saving"),
                            success: t("onboarding.ready"),
                            error: t("onboarding.saveFailed"),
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
                    {last ? t("onboarding.start") : t("onboarding.continue")}
                  </Button>
                  {safeStep !== 0 && (
                    <Button
                      className="w-full"
                      onClick={() => go(safeStep - 1)}
                      size="lg"
                      variant="secondary"
                    >
                      {t("onboarding.back")}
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
