import { useNavigate } from "@tanstack/react-router";
import { lazyDialog } from "@/components/ui/lazy-dialog";
import { useWindowEvent } from "@/hooks";
import {
  closeCreateBot,
  openCreateBot,
  useCreateBotOpen,
} from "@/lib/agents/create-bot";
import { togglePrivacyMask } from "@/lib/privacy-mask";
import {
  openShortcutsDialog,
  setShortcutsDialogOpen,
  shouldOpenCheatsheetOnQuestionMark,
  toggleShortcutsDialog,
  useHotkey,
  useShortcutsDialogOpen,
} from "./use-hotkey";

const CreateAgentDialog = lazyDialog(() =>
  import("@/components/agents/create-agent-dialog").then(
    (m) => m.CreateAgentDialog,
  ),
);

const ShortcutsDialog = lazyDialog(() =>
  import("@/components/settings/shortcuts-dialog").then(
    (m) => m.ShortcutsDialog,
  ),
);

/**
 * The app-wide shortcuts, bound once for the whole signed-in app — and the shared dialogs
 * (create-bot and keyboard shortcuts cheatsheet) opened from every entry point.
 *
 * Mounted in `_authed` rather than `_app`, so a person on settings or admin can create a Bot
 * or inspect/customize shortcuts without first clicking back into the app frame.
 */
export function AppHotkeys() {
  const navigate = useNavigate();
  const open = useCreateBotOpen();
  const shortcutsOpen = useShortcutsDialogOpen();

  useHotkey("new-bot", openCreateBot);
  useHotkey("privacy-mask", togglePrivacyMask);
  useHotkey("open-cheatsheet", toggleShortcutsDialog);

  useWindowEvent("keydown", (event) => {
    if (!shouldOpenCheatsheetOnQuestionMark(event)) return;
    event.preventDefault();
    openShortcutsDialog();
  });

  return (
    <>
      <CreateAgentDialog
        onClose={closeCreateBot}
        onCreated={(agentId) => {
          closeCreateBot();
          window.dispatchEvent(new Event("chisabot-close-drawer"));
          // Straight into the new Bot's chat; the roster selects it from the URL.
          void navigate({ to: "/channel/new", search: { agent: agentId } });
        }}
        open={open}
      />
      <ShortcutsDialog
        onOpenChange={setShortcutsDialogOpen}
        open={shortcutsOpen}
      />
    </>
  );
}
