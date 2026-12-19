import {
  IconActivity,
  IconBrowser,
  IconCheck,
  IconChevronRight,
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
import {
  isPreviewableFile,
  tryOpenInFilePreviewHost,
} from "@/lib/file-preview-store";
import { useKeptVisible } from "@/lib/kept-visible";
import { setPanelSheetOpen } from "@/lib/panels/rail-open";
import { describeWorkerStep } from "../../../../shared/work-step";
import { ActivityTargetContext } from "./activity-outlet";

const states = {
  done: { label: "已完成", icon: IconCheck },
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
      return tool.startsWith("computer_") || tool === "web_fetch" ? IconBrowser : IconCheck;
  }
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
  const description =
    describeWorkerStep(tool, values)?.replace(/^正在/, "") || "更新计划";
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
            <span className="rail-action-label" data-private="">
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
          <code>{name}</code>
          {workspaceFile ? (
            <span data-private="">{workspaceFile.workspacePath}</span>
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
                  tryOpenInFilePreviewHost(preview, {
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
    ? "等待确认"
    : turn.live
      ? "执行中"
      : turn.stopped
        ? "已停止"
        : turn.answered
          ? "已完成"
          : "未完成";
  const jump = () => {
    if (drawer) setPanelSheetOpen(false);
    activity.onJump(turn.key);
  };
  return (
    <>
      <div className="rail-turn-head">
        <span role="status">{replaying ? "回放中" : status}</span>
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
          {visibleCalls.map((call) => (
            <ActionRow
              args={call.arguments}
              botId={activity.botId}
              channelId={activity.channelId}
              createdAt={call.createdAt}
              drawer={drawer}
              id={call.id}
              key={call.id}
              name={call.name}
              status={
                activity.waitingCalls.has(call.id)
                  ? "waiting"
                  : workCallState(call, turn.live)
              }
            />
          ))}
        </ol>
      ) : (
        <p className="rail-activity-note">
          {turn.live ? "正在回复…" : "本轮没有工具调用"}
        </p>
      )}
      <button className="rail-turn-jump" onClick={jump} type="button">
        {waiting ? "回到对话确认" : "定位到对话"}
        <IconChevronRight aria-hidden className="size-3.5" />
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
        <IconChevronRight
          aria-hidden
          className="rail-action-chevron size-3.5"
        />
        <span className="truncate" data-private="">
          {turn.title}
        </span>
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
      {latest ? (
        <TurnActions
          activity={props}
          current
          drawer={target.drawer}
          key={latest.key}
          turn={latest}
        />
      ) : (
        <p className="rail-activity-note" role="status">
          {"正在回复…"}
        </p>
      )}
      {props.turns
        .slice(0, -1)
        .reverse()
        .map((turn) => (
          <PastTurn
            activity={props}
            drawer={target.drawer}
            key={turn.key}
            turn={turn}
          />
        ))}
    </section>,
    target.node,
  );
}
