import {
  IconBrowser,
  IconHistory,
  IconMessagePlus,
  IconShare2,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useRef } from "react";
import { useComputerAttention } from "@/components/computer/computer-controls";
import {
  DropdownMenuItem,
  DropdownMenuShortcut,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useExternalConnection } from "@/hooks";
import {
  type BotChatContext,
  publishBotChat,
} from "@/lib/agents/bot-chat-context";
import { useSingleKeyShortcutsEnabled } from "@/lib/hotkeys/hotkey-preferences";
import {
  formatHotkey,
  isCharacterOnlyCombo,
  useEffectiveHotkey,
} from "@/lib/hotkeys/hotkeys";
import { useHotkey } from "@/lib/hotkeys/use-hotkey";
import { useT } from "@/lib/i18n";

type RegisterProps = {
  agentId: string | undefined;
  settingsOpen?: boolean;
  /** Absent where the page has no settings pane (the empty chat): the row menu links instead. */
  onSettingsChange?: (open: boolean) => void;
  computerOpen?: boolean;
  computerAvailable: boolean;
  onComputerChange?: (open: boolean) => void;
  onNewTopic?: () => void;
  /** 打开「历史对话」（DESIGN.md §42.6）。 */
  onHistory?: () => void;
  /** 打开「导出与分享」弹窗。 */
  onExportShare?: () => void;
  /** 当前会话无消息或为未发送草稿时禁用导出与分享。 */
  exportShareDisabled?: boolean;
  /** Already on an empty topic: 新话题 has nothing to clear. */
  freshTopic?: boolean;
  /** Shown in the roster when the Bot is hidden from it (e.g. the browser Bot). */
  fallbackName?: string;
};

/**
 * 页面登记当前 Bot 的话题、设置和接管入口。左栏和右栏共享同一个待处理状态。
 */
export function RegisterBotChat({
  agentId,
  settingsOpen = false,
  onSettingsChange,
  computerOpen = false,
  computerAvailable,
  onComputerChange,
  onNewTopic,
  onHistory,
  onExportShare,
  exportShareDisabled = false,
  freshTopic = false,
  fallbackName,
}: RegisterProps) {
  const canComputer = computerAvailable && Boolean(onComputerChange);
  const needsYou = useComputerAttention(canComputer ? agentId : undefined);
  useHotkey(
    "new-topic",
    () => {
      if (freshTopic || !onNewTopic) return false;
      onNewTopic();
    },
    { enabled: !freshTopic && Boolean(onNewTopic) },
  );
  // Handlers change identity every render; the published snapshot only changes with the state.
  const latest = useRef({
    settingsOpen,
    onSettingsChange,
    computerOpen,
    onComputerChange,
    onNewTopic,
    onHistory,
    onExportShare,
  });
  latest.current = {
    settingsOpen,
    onSettingsChange,
    computerOpen,
    onComputerChange,
    onNewTopic,
    onHistory,
    onExportShare,
  };
  const canHistory = Boolean(onHistory);
  const canExportShare = Boolean(onExportShare);
  const effectiveExportDisabled = freshTopic || exportShareDisabled;
  const canSettings = Boolean(onSettingsChange);
  const canNewTopic = Boolean(onNewTopic) && !freshTopic;
  const snapshot = useMemo<BotChatContext | null>(
    () =>
      agentId
        ? {
            agentId,
            fallbackName,
            settingsOpen,
            computerOpen,
            needsYou,
            freshTopic,
            canSettings,
            canComputer,
            canNewTopic,
            canHistory,
            canExportShare,
            exportShareDisabled: effectiveExportDisabled,
            openHistory: () => latest.current.onHistory?.(),
            openExportShare: () => latest.current.onExportShare?.(),
            toggleSettings: () =>
              latest.current.onSettingsChange?.(!latest.current.settingsOpen),
            toggleComputer: () =>
              latest.current.onComputerChange?.(!latest.current.computerOpen),
            newTopic: () => latest.current.onNewTopic?.(),
          }
        : null,
    [
      agentId,
      fallbackName,
      settingsOpen,
      computerOpen,
      needsYou,
      freshTopic,
      canSettings,
      canComputer,
      canNewTopic,
      canHistory,
      canExportShare,
      effectiveExportDisabled,
    ],
  );
  const snapshotKey = snapshot
    ? [
        snapshot.agentId,
        snapshot.fallbackName,
        snapshot.settingsOpen,
        snapshot.computerOpen,
        snapshot.needsYou,
        snapshot.freshTopic,
        snapshot.canSettings,
        snapshot.canComputer,
        snapshot.canNewTopic,
        snapshot.canHistory,
        snapshot.canExportShare,
        snapshot.exportShareDisabled,
      ].join("\0")
    : null;
  useExternalConnection(snapshotKey, () =>
    snapshot ? publishBotChat(snapshot) : undefined,
  );
  return null;
}

/** 只在浏览器需要本人处理、且未打开时提供快捷入口。 */
export function BotRowComputerChip({ chat }: { chat: BotChatContext | null }) {
  const t = useT();
  if (!chat?.canComputer || chat.computerOpen || !chat.needsYou) return null;
  const label = t("botChat.browserNeedsYou");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            aria-label={label}
            className="glass-bot-comp"
            onClick={chat.toggleComputer}
            type="button"
          />
        }
      >
        <IconBrowser className="size-4" />
        <span aria-hidden className="glass-bot-comp-dot" />
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={8}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/** 当前 Bot 就地操作，其他 Bot 从自己的历史或空白话题开始。 */
export function BotChatMenuItems({
  agentId,
  chat,
  onHistory,
  onDone,
}: {
  agentId: string;
  chat: BotChatContext | null;
  onHistory?: (() => void) | undefined;
  /** 选完一项之后（例如手机抽屉里的菜单要收起抽屉，M3-11）。 */
  onDone?: () => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const singleKeyShortcutsEnabled = useSingleKeyShortcutsEnabled();
  const icon = "size-[18px] shrink-0 opacity-80";
  const topicKey = useEffectiveHotkey("new-topic");
  const showTopicShortcut =
    Boolean(chat) &&
    (!isCharacterOnlyCombo(topicKey) || singleKeyShortcutsEnabled);
  return (
    <>
      {chat?.canHistory || onHistory ? (
        <DropdownMenuItem
          className="glass-mi"
          onClick={() => {
            if (!chat?.canHistory) {
              onHistory?.();
              return;
            }
            chat.openHistory?.();
            onDone?.();
          }}
        >
          <IconHistory className={icon} />
          <span className="min-w-0 flex-1">{t("botChat.history")}</span>
        </DropdownMenuItem>
      ) : null}
      {chat ? (
        <DropdownMenuItem
          className="glass-mi"
          disabled={Boolean(chat.exportShareDisabled || !chat.canExportShare)}
          onClick={() => {
            chat.openExportShare?.();
            onDone?.();
          }}
        >
          <IconShare2 className={icon} />
          <span className="min-w-0 flex-1">
            <span className="block">{t("botChat.exportShare")}</span>
            {chat.exportShareDisabled || !chat.canExportShare ? (
              <span className="glass-mi-sub">
                {t("botChat.exportShareHint")}
              </span>
            ) : null}
          </span>
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        className="glass-mi"
        disabled={Boolean(chat?.freshTopic)}
        onClick={() => {
          if (chat?.canNewTopic) chat.newTopic();
          else
            void navigate({
              to: "/channel/new",
              search: { agent: agentId, topic: "new" },
            });
          onDone?.();
        }}
      >
        <IconMessagePlus className={icon} />
        <span className="min-w-0 flex-1">
          <span className="block">{t("botChat.newTopic")}</span>
          <span className="glass-mi-sub">{t("botChat.newTopicHint")}</span>
        </span>
        {showTopicShortcut ? (
          <DropdownMenuShortcut className="glass-mi-key">
            {formatHotkey(topicKey).join("+")}
          </DropdownMenuShortcut>
        ) : null}
      </DropdownMenuItem>
    </>
  );
}
