import {
  IconActivity,
  IconArrowUpRight,
  IconBrowser,
  IconCheck,
  IconChevronRight,
  IconCircleCheck,
  IconClockPause,
  IconExclamationMark,
  IconFilePencil,
  IconFileText,
  IconFolder,
  IconPlayerPlay,
  IconPlayerStop,
  IconSearch,
  IconTerminal2,
} from "@tabler/icons-react";
import { memo, useContext, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ActivityTurn } from "@/components/channels/transcript/turn-compaction";
import { Card } from "@/components/ui/skyglass";
import { useInterval } from "@/hooks";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import { useLiveToolCallArgs } from "@/lib/chat/session-client";
import { parseWorkArgs, workCallState } from "@/lib/chat/work-steps";
import {
  parseWorkspaceDownloadUrl,
  workspaceDownloadUrl,
} from "@/lib/chat/workspace-links";
import {
  isComputerTool,
  requestActivityJump,
} from "@/lib/computers/activity-jump";
import { isPreviewableFile, openFilePreview } from "@/lib/file-preview-store";
import { useKeptVisible } from "@/lib/kept-visible";
import { setPanelSheetOpen } from "@/lib/panels/rail-open";
import {
  type ActivityItemGroup,
  formatCommandGroupLabel,
  getToolActionLabel,
  groupActivityItems,
  toolActionDetailText,
} from "../../../../shared/tool-action-label";
import { ActivityTargetContext } from "./activity-outlet";

const states = {
  done: { label: "已完成", icon: IconCircleCheck },
  running: { label: "执行中", icon: IconActivity },
  waiting: { label: "等待确认", icon: IconClockPause },
  failed: { label: "未完成", icon: IconExclamationMark },
  stopped: { label: "已停止", icon: IconPlayerStop },
};
const time = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium" });

function actionIcon(tool: string) {
  switch (tool) {
    case "web_search":
    case "device_search":
    case "memory_search":
      return IconSearch;
    case "computer_read_file":
    case "device_read_file":
    case "github_read_file":
      return IconFileText;
    case "computer_write_file":
    case "device_write_file":
      return IconFilePencil;
    case "computer_list_files":
    case "device_list_files":
      return IconFolder;
    case "computer_run_command":
    case "device_run_command":
      return IconTerminal2;
    default:
      return tool.startsWith("computer_") || tool === "web_fetch"
        ? IconBrowser
        : IconCheck;
  }
}

function CommandGroupRow({
  group,
  statusOf,
}: {
  group: Extract<
    ActivityItemGroup<ActivityTurn["calls"][number]>,
    { type: "commands" }
  >;
  statusOf: (item: ActivityTurn["calls"][number]) => keyof typeof states;
}) {
  const itemStates = group.items.map((item) => statusOf(item));
  const status: keyof typeof states = itemStates.includes("running")
    ? "running"
    : itemStates.includes("waiting")
      ? "waiting"
      : itemStates.every((s) => s === "done")
        ? "done"
        : itemStates.some((s) => s === "failed")
          ? "failed"
          : itemStates.some((s) => s === "stopped")
            ? "stopped"
            : "done";
  const { label, icon: StatusIcon } = states[status];
  const Icon = status === "done" ? actionIcon(group.toolName) : StatusIcon;
  const first = group.items[0];
  const firstArgs = first ? parseWorkArgs(first.arguments ?? "") : {};
  const firstSummary = toolActionDetailText(group.toolName, firstArgs);
  const groupLabel = formatCommandGroupLabel(group.count, status === "running");
  const summaryText = firstSummary
    ? `${groupLabel} · ${firstSummary}`
    : groupLabel;
  const lastCreatedAt = group.items.at(-1)?.createdAt;
  const formattedTime = (() => {
    if (!lastCreatedAt) return null;
    const date = new Date(lastCreatedAt);
    return Number.isNaN(date.getTime()) ? null : time.format(date);
  })();
  return (
    <li className="rail-action" data-status={status}>
      <details>
        <summary>
          <span className="rail-action-mark">
            <Icon aria-hidden className="size-3.5" />
          </span>
          <span className="rail-action-copy">
            <span
              className="rail-action-label block truncate"
              data-private=""
              dir="auto"
              title={summaryText}
            >
              {summaryText}
            </span>
            <span className="rail-action-meta">
              {label}
              {formattedTime && lastCreatedAt ? (
                <time dateTime={lastCreatedAt}>{formattedTime}</time>
              ) : null}
            </span>
          </span>
          <IconChevronRight
            aria-hidden
            className="rail-action-chevron size-3.5"
          />
        </summary>
        <div className="rail-action-detail">
          {group.items.map((item, index) => {
            const itemState = itemStates[index] ?? "done";
            const command =
              toolActionDetailText(
                item.name,
                parseWorkArgs(item.arguments ?? ""),
              ) || getToolActionLabel(item.name, { state: "done" });
            return (
              <div className="flex w-full flex-col gap-1" key={item.id}>
                <code
                  className="block w-full whitespace-pre-wrap break-words"
                  data-private=""
                  dir="auto"
                >
                  {command}
                </code>
                <span className="w-full break-words">
                  {states[itemState].label}
                </span>
                {isComputerTool(item.name) ? (
                  <button
                    onClick={() => requestActivityJump(item.id)}
                    type="button"
                  >
                    {"查看操作记录"}
                  </button>
                ) : null}
              </div>
            );
          })}
          <span className="w-full break-words">
            {getToolActionLabel(group.toolName, { state: "done" })}（
            {group.toolName}）
          </span>
        </div>
      </details>
    </li>
  );
}

type ActivityProps = {
  botId: string;
  channelId: string;
  turns: ActivityTurn[];
  live: boolean;
  awaitingPerson: boolean;
  waitingCalls: ReadonlySet<string>;
  onJump: (id: string) => void;
};

/** 只渲染可观察的动作。正文、思考内容、命令参数和工具的原始返回值留在原来的展示链路中。 */
const ActionRow = memo(function ActionRow({
  botId,
  channelId,
  drawer,
  id,
  name,
  args,
  createdAt,
  status,
}: {
  botId: string;
  channelId: string;
  drawer: boolean;
  id: string;
  name: string;
  args: string;
  createdAt: string | undefined;
  status: keyof typeof states;
}) {
  const { label, icon: StatusIcon } = states[status];
  const scope = useConversationScope();
  const liveArgs = useLiveToolCallArgs(
    status === "running" ? scope?.threadId : undefined,
    status === "running" ? id : undefined,
    args,
  );
  const values = parseWorkArgs(liveArgs.text);
  const tool = name.startsWith("browser_")
    ? name.replace("browser_", "computer_")
    : name;
  const Icon = status === "done" ? actionIcon(tool) : StatusIcon;
  const workspaceFile =
    (name === "computer_read_file" || name === "computer_write_file") &&
    typeof values.path === "string"
      ? parseWorkspaceDownloadUrl(workspaceDownloadUrl(botId, values.path))
      : null;
  const preview = workspaceFile && {
    url: workspaceFile.canonicalUrl,
    name: workspaceFile.fileName,
    canonicalPath: workspaceFile.workspacePath,
  };
  const labelState =
    status === "running" || status === "failed" || status === "stopped"
      ? status
      : "done";
  const actionLabel = getToolActionLabel(name, { state: labelState });
  const description = workspaceFile
    ? `${name === "computer_read_file" ? "读文件" : "写文件"} ${workspaceFile.fileName}`
    : actionLabel;
  const detailText = toolActionDetailText(name, values);
  const formattedTime = (() => {
    if (!createdAt) return null;
    const date = new Date(createdAt);
    return Number.isNaN(date.getTime()) ? null : time.format(date);
  })();
  return (
    <li className="rail-action" data-status={status}>
      <details>
        <summary>
          <span className="rail-action-mark">
            <Icon aria-hidden className="size-3.5" />
          </span>
          <span className="rail-action-copy">
            <span
              className="rail-action-label block truncate"
              data-private=""
              dir="auto"
              title={description}
            >
              {description}
            </span>
            <span className="rail-action-meta">
              {label}
              {formattedTime && createdAt ? (
                <time dateTime={createdAt}>{formattedTime}</time>
              ) : null}
            </span>
          </span>
          <IconChevronRight
            aria-hidden
            className="rail-action-chevron size-3.5"
          />
        </summary>
        <div className="rail-action-detail">
          <span className="w-full break-words">
            {actionLabel}（{name}）
          </span>
          {detailText && detailText !== workspaceFile?.workspacePath ? (
            <code
              className="block w-full whitespace-pre-wrap break-words"
              data-private=""
              dir="auto"
            >
              {detailText}
            </code>
          ) : null}
          {workspaceFile ? (
            <span data-private="" dir="auto">
              {workspaceFile.workspacePath}
            </span>
          ) : null}
          {preview && status === "done" && isPreviewableFile(preview) ? (
            <a
              href={preview.url}
              onClick={(event) => {
                if (
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                if (
                  openFilePreview(preview, {
                    sourceElement: event.currentTarget,
                    preferredScopeKey: channelId,
                  })
                ) {
                  event.preventDefault();
                  if (drawer) setPanelSheetOpen(false);
                }
              }}
            >
              {"预览文件"}
            </a>
          ) : null}
          {isComputerTool(name) ? (
            <button onClick={() => requestActivityJump(id)} type="button">
              {"查看操作记录"}
            </button>
          ) : null}
        </div>
      </details>
    </li>
  );
});

function TurnActions({
  turn,
  current,
  drawer,
  activity,
}: {
  turn: ActivityTurn;
  current: boolean;
  drawer: boolean;
  activity: ActivityProps;
}) {
  const [replay, setReplay] = useState<number | null>(null);
  const waiting = current && activity.awaitingPerson;
  const calls = turn.calls;
  const canReplay = !turn.live && !waiting && calls.length > 1;
  const replaying = canReplay && replay !== null;
  const list = useRef<HTMLOListElement>(null);
  const visibleCalls = replaying ? calls.slice(0, replay) : calls;
  const lastId = visibleCalls.at(-1)?.id;
  // 仅推进右栏自己的滚动位置。用户上翻历史或展开旧步骤时保留阅读位置。
  useLayoutEffect(() => {
    if (!lastId || !current || !(turn.live || replaying)) return;
    const last = list.current?.lastElementChild;
    const scroller = last?.closest<HTMLElement>(".rail-log-scroll");
    if (!last || !scroller) return;
    const bounds = scroller.getBoundingClientRect();
    const step = last.getBoundingClientRect();
    if (
      step.top >= bounds.top &&
      step.top <= bounds.bottom + 16 &&
      step.bottom > bounds.bottom
    ) {
      scroller.scrollTop += step.bottom - bounds.bottom;
    }
  }, [lastId, current, turn.live, replaying]);
  useInterval(
    () => {
      setReplay((count) =>
        count !== null && count < calls.length ? count + 1 : null,
      );
    },
    replaying ? 950 : null,
  );
  const status = waiting
    ? "waiting"
    : turn.live
      ? "running"
      : turn.stopped
        ? "stopped"
        : turn.answered
          ? "done"
          : "failed";
  const { label, icon: StatusIcon } = states[status];
  const jump = () => {
    if (drawer) setPanelSheetOpen(false);
    activity.onJump(turn.key);
  };
  return (
    <>
      <div className="rail-turn-head">
        {current ? <h3>{"本轮"}</h3> : null}
        <span role="status" data-turn-status={replaying ? "replay" : status}>
          {replaying ? (
            <IconPlayerPlay aria-hidden />
          ) : (
            <StatusIcon aria-hidden />
          )}
          {replaying ? "回放中" : label}
        </span>
        {canReplay ? (
          <button onClick={() => setReplay(replaying ? null : 1)} type="button">
            {replaying ? (
              <IconPlayerStop aria-hidden />
            ) : (
              <IconPlayerPlay aria-hidden />
            )}
            {replaying ? "结束回放" : "回放"}
          </button>
        ) : null}
      </div>
      {calls.length ? (
        <ol className="rail-action-list" ref={list}>
          {groupActivityItems(visibleCalls).map((group) =>
            group.type === "single" ? (
              <ActionRow
                args={group.item.arguments}
                botId={activity.botId}
                channelId={activity.channelId}
                createdAt={group.item.createdAt}
                drawer={drawer}
                id={group.item.id}
                key={group.key}
                name={group.item.name}
                status={
                  activity.waitingCalls.has(group.item.id)
                    ? "waiting"
                    : workCallState(group.item, turn.live)
                }
              />
            ) : (
              <CommandGroupRow
                group={group}
                key={group.key}
                statusOf={(item) =>
                  activity.waitingCalls.has(item.id)
                    ? "waiting"
                    : workCallState(item, turn.live)
                }
              />
            ),
          )}
        </ol>
      ) : (
        <p className="rail-activity-note">
          {turn.live ? "正在回复…" : "本轮没有工具调用"}
        </p>
      )}
      <button className="rail-turn-jump" onClick={jump} type="button">
        {waiting ? "回到对话确认" : "定位到对话"}
        <IconArrowUpRight aria-hidden className="size-3.5" />
      </button>
    </>
  );
}

function PastTurn({
  turn,
  drawer,
  activity,
}: {
  turn: ActivityTurn;
  drawer: boolean;
  activity: ActivityProps;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rail-past"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span data-private="" dir="auto">
          {turn.title}
        </span>
        <IconChevronRight
          aria-hidden
          className="rail-action-chevron size-3.5"
        />
      </summary>
      {open ? (
        <TurnActions
          activity={activity}
          current={false}
          drawer={drawer}
          turn={turn}
        />
      ) : null}
    </details>
  );
}

/** 只有正在显示的主对话能写到这个位置。后台保活的话题仍沿用自己的会话客户端。 */
export function ChatActivity(props: ActivityProps) {
  const target = useContext(ActivityTargetContext);
  const visible = useKeptVisible();
  if (
    !visible ||
    target?.botId !== props.botId ||
    target.channelId !== props.channelId
  )
    return null;
  const latest = props.turns.at(-1);
  if (!latest && !props.live) return null;
  return createPortal(
    <section aria-label="当前话题动态" className="rail-activity">
      <Card className="rail-item" data-surface="elevated" key={latest?.key}>
        {latest ? (
          <TurnActions
            activity={props}
            current
            drawer={target.drawer}
            turn={latest}
          />
        ) : (
          <p className="rail-activity-note" role="status">
            {"正在回复…"}
          </p>
        )}
      </Card>
      {props.turns.length > 1 ? (
        <h3 className="rail-history">{"此前"}</h3>
      ) : null}
      {props.turns
        .slice(0, -1)
        .reverse()
        .map((turn) => (
          <Card className="rail-item" data-surface="elevated" key={turn.key}>
            <PastTurn activity={props} drawer={target.drawer} turn={turn} />
          </Card>
        ))}
    </section>,
    target.node,
  );
}
