import { IconBrain, IconInfoCircle, IconX } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { useModelSetupReturnTo } from "@/components/agents/model-setup-hint";
import {
  openAccountDialog,
  preloadAccountDialog,
} from "@/components/layout/account-dialogs";
import type { ShellScope } from "@/components/layout/roster-scope";
import { Button } from "@/components/ui/button";
import {
  type AuthenticatedUser,
  currentUserQueryOptions,
} from "@/lib/auth/queries";
import { useT } from "@/lib/i18n";
import {
  canLoadModelCatalog,
  type ModelSettingsCurrent,
} from "@/lib/model-settings/form";
import { modelSettingsQueryOptions } from "@/lib/model-settings/queries";

export type SetupPromptKind = "model" | "profile";

const DISMISS_STORAGE_PREFIX = "chisabot-setup-banner-dismissed";
const memoryDismissed = new Set<string>();

function dismissKey(kind: SetupPromptKind, userId: string): string {
  return `${DISMISS_STORAGE_PREFIX}:${kind}:${userId}`;
}

export function isSetupPromptDismissed(
  kind: SetupPromptKind,
  userId: string,
): boolean {
  const key = dismissKey(kind, userId);
  if (memoryDismissed.has(key)) return true;
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function dismissSetupPrompt(
  kind: SetupPromptKind,
  userId: string,
): void {
  const key = dismissKey(kind, userId);
  memoryDismissed.add(key);
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(key, "1");
  } catch {
    // Ignore storage quota or private-mode restrictions; memory fallback handles this session.
  }
}

/** Test-only helper to clear the in-memory dismissal cache between tests. */
export function resetSetupPromptMemoryForTests(): void {
  memoryDismissed.clear();
}

/**
 * Determine whether a deployment's chat model still needs initial configuration.
 * Returns `false` while config is undefined so no banner flashes before loading completes.
 */
export function isModelUnconfigured(
  config: ModelSettingsCurrent | undefined,
): boolean {
  if (!config) return false;
  return !config.model.trim() || !canLoadModelCatalog(config);
}

export type WorkspaceSetupPromptSelection =
  | { kind: "model" }
  | { kind: "profile" }
  | null;

/**
 * Pick at most one compact inline prompt for the workspace header so the banner
 * stays on a single row and never pushes the chat composer off-screen.
 */
export function selectWorkspaceSetupPrompt(input: {
  scope: ShellScope;
  user: AuthenticatedUser | null | undefined;
  isDesktopLocal?: boolean;
  modelSettings: ModelSettingsCurrent | undefined;
  modelSettingsFailed?: boolean;
  dismissedModel: boolean;
  dismissedProfile: boolean;
}): WorkspaceSetupPromptSelection {
  const {
    scope,
    user,
    modelSettings,
    modelSettingsFailed = false,
    dismissedModel,
    dismissedProfile,
  } = input;
  if (scope !== "app" || !user) return null;
  if (user.role === "admin" && !dismissedModel) {
    // Wait for model settings to settle before falling through to profile setup,
    // so an admin never sees the profile banner flash and jump into the model banner.
    if (modelSettings === undefined) {
      if (!modelSettingsFailed) return null;
    } else if (isModelUnconfigured(modelSettings)) {
      return { kind: "model" };
    }
  }
  if (user.profileNeedsSetup && !dismissedProfile) {
    return { kind: "profile" };
  }
  return null;
}

/**
 * Slim, non-blocking, session-dismissible workspace setup strip pinned at the top of the
 * chat workspace. Replaces the blocking first-run onboarding redirect and ProfileSetupGate modal.
 */
export function WorkspaceSetupBanner({ scope }: { scope: ShellScope }) {
  const t = useT();
  const navigate = useNavigate();
  const returnTo = useModelSetupReturnTo();
  const { data: user } = useQuery(currentUserQueryOptions());
  const shouldCheckModel = scope === "app" && user?.role === "admin";
  const modelSettingsQuery = useQuery({
    ...modelSettingsQueryOptions(),
    enabled: shouldCheckModel,
  });
  const modelSettings = modelSettingsQuery.data;

  const [dismissVersion, setDismissVersion] = useState(0);
  const userId = user?.id ?? "";

  const dismissedModel = useMemo(() => {
    void dismissVersion;
    return userId ? isSetupPromptDismissed("model", userId) : false;
  }, [dismissVersion, userId]);

  const dismissedProfile = useMemo(() => {
    void dismissVersion;
    return userId ? isSetupPromptDismissed("profile", userId) : false;
  }, [dismissVersion, userId]);

  const prompt = selectWorkspaceSetupPrompt({
    scope,
    user,
    modelSettings,
    modelSettingsFailed: modelSettingsQuery.isError,
    dismissedModel,
    dismissedProfile,
  });

  const handleDismiss = useCallback(() => {
    if (!prompt || !userId) return;
    dismissSetupPrompt(prompt.kind, userId);
    setDismissVersion((v) => v + 1);
  }, [prompt, userId]);

  if (!prompt) return null;

  const isModelPrompt = prompt.kind === "model";

  return (
    <section
      aria-label={isModelPrompt ? t("setup.modelAria") : t("setup.profileAria")}
      className="mx-3 mt-1 shrink-0 sm:mx-4 sm:mt-2.5"
      data-prompt-kind={prompt.kind}
      data-testid="workspace-setup-banner"
    >
      <div
        className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-xl border border-border/70 bg-card/80 py-1 pl-3 pr-1 sm:px-3.5 sm:py-2"
        data-surface="control"
      >
        <div className="flex min-w-0 flex-[1_1_13rem] items-start gap-2 max-sm:basis-36">
          {isModelPrompt ? (
            <IconBrain
              aria-hidden
              className="mt-0.5 size-[18px] shrink-0 text-primary"
            />
          ) : (
            <IconInfoCircle
              aria-hidden
              className="mt-0.5 size-[18px] shrink-0 text-primary"
            />
          )}
          <p className="min-w-0 break-words text-[13px] text-muted-foreground leading-5">
            {isModelPrompt ? t("setup.modelBody") : t("setup.profileBody")}
          </p>
        </div>
        <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {isModelPrompt ? (
            <Button
              className="h-8 px-2.5 text-[13px] max-sm:min-h-11"
              data-testid="workspace-setup-action"
              onClick={() =>
                void navigate({
                  to: "/admin/models",
                  search: returnTo ? { open: "1", returnTo } : { open: "1" },
                })
              }
              size="sm"
              type="button"
              variant="default"
            >
              {t("setup.configureModel")}
            </Button>
          ) : (
            <Button
              className="h-8 px-2.5 text-[13px] max-sm:min-h-11"
              data-testid="workspace-setup-action"
              onClick={() => openAccountDialog("profile")}
              onFocus={() => preloadAccountDialog("profile")}
              onPointerEnter={() => preloadAccountDialog("profile")}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("setup.setDisplayName")}
            </Button>
          )}
          <button
            aria-label={t("setup.dismiss")}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground outline-none max-sm:size-11"
            data-testid="workspace-setup-dismiss"
            onClick={handleDismiss}
            type="button"
          >
            <IconX aria-hidden className="size-4" />
          </button>
        </div>
      </div>
    </section>
  );
}
