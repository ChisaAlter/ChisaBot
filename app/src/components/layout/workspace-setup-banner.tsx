import { IconBrain, IconInfoCircle, IconX } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import {
  openAccountDialog,
  preloadAccountDialog,
} from "@/components/layout/account-dialogs";
import type { ShellScope } from "@/components/layout/glass-topbar";
import { Button } from "@/components/ui/button";
import { type AuthenticatedUser, currentUserQueryOptions } from "@/lib/auth/queries";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import type { ModelSettingsCurrent } from "@/lib/model-settings/form";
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
  if (!config.model.trim() || !config.baseUrl.trim()) return true;
  if (config.useApiKey) {
    const hasPooledKey = config.pooledKeys?.some((entry) => entry.hasApiKey) ?? false;
    return !config.hasApiKey && !hasPooledKey;
  }
  return false;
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
  isDesktopLocal: boolean;
  modelSettings: ModelSettingsCurrent | undefined;
  dismissedModel: boolean;
  dismissedProfile: boolean;
}): WorkspaceSetupPromptSelection {
  const {
    scope,
    user,
    isDesktopLocal,
    modelSettings,
    dismissedModel,
    dismissedProfile,
  } = input;
  if (scope !== "app" || !user) return null;
  if (
    isDesktopLocal &&
    user.role === "admin" &&
    !dismissedModel &&
    isModelUnconfigured(modelSettings)
  ) {
    return { kind: "model" };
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
  const navigate = useNavigate();
  const { data: user } = useQuery(currentUserQueryOptions());
  const { data: capabilities } = useQuery(deploymentCapabilitiesQueryOptions());
  const isDesktopLocal = capabilities?.deploymentMode === "desktop-local";
  const shouldCheckModel =
    scope === "app" && isDesktopLocal && user?.role === "admin";
  const { data: modelSettings } = useQuery({
    ...modelSettingsQueryOptions(),
    enabled: shouldCheckModel,
  });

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
    isDesktopLocal,
    modelSettings,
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
      aria-label={isModelPrompt ? "模型配置提示" : "个人资料设置提示"}
      className="mx-3 mt-2.5 shrink-0 sm:mx-4"
      data-prompt-kind={prompt.kind}
      data-testid="workspace-setup-banner"
    >
      <div
        className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-card/80 px-3.5 py-2 shadow-xs backdrop-blur-md"
        data-surface="elevated"
      >
        <div className="flex min-w-0 items-center gap-2">
          {isModelPrompt ? (
            <IconBrain
              aria-hidden
              className="size-[18px] shrink-0 text-primary"
            />
          ) : (
            <IconInfoCircle
              aria-hidden
              className="size-[18px] shrink-0 text-primary"
            />
          )}
          <p className="truncate text-[13px] text-muted-foreground leading-5">
            {isModelPrompt
              ? "尚未配置模型服务商，配置后即可开始本地对话"
              : "欢迎来到 ChisaBot，随时设置你的显示名称与头像"}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {isModelPrompt ? (
            <Button
              className="h-7 px-2.5 text-xs"
              data-testid="workspace-setup-action"
              onClick={() => void navigate({ to: "/admin/models" })}
              size="sm"
              type="button"
              variant="outline"
            >
              {"配置模型"}
            </Button>
          ) : (
            <Button
              className="h-7 px-2.5 text-xs"
              data-testid="workspace-setup-action"
              onClick={() => openAccountDialog("profile")}
              onFocus={() => preloadAccountDialog("profile")}
              onPointerEnter={() => preloadAccountDialog("profile")}
              size="sm"
              type="button"
              variant="outline"
            >
              {"设置显示名称"}
            </Button>
          )}
          <button
            aria-label="关闭提示"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
