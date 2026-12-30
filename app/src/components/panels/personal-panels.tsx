import { IconFile, IconPencil, IconPin, IconTrash } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Card } from "@/components/ui/skyglass";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { botCoreQueryOptions } from "@/lib/agent-core/queries";
import { botChatFilesQueryOptions } from "@/lib/chat-files";
import {
  isPreviewableFile,
  tryOpenInFilePreviewHost,
} from "@/lib/file-preview-store";
import { newId } from "@/lib/new-id";
import type {
  PersonalPanel,
  PersonalPanelStore,
} from "@/lib/panels/personal-panels";
import { setPanelSheetOpen, setPinnedPanel } from "@/lib/panels/rail-open";

const names = {
  list: "待办清单",
  note: "便签",
  files: "最近文件",
  workspace: "当前工作区",
};
const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
const saveError = () => toast.error("本机保存失败，请检查浏览器存储空间。");

function Files({
  botId,
  channelId,
}: {
  botId: string;
  channelId?: string | undefined;
}) {
  const files = useQuery(botChatFilesQueryOptions(botId));
  if (files.isPending) return <p>{"正在读取文件…"}</p>;
  if (files.isError)
    return (
      <Button size="xs" onClick={() => void files.refetch()}>
        {"重新读取文件"}
      </Button>
    );
  if (!files.data.length) return <p>{"暂无文件"}</p>;
  return files.data.slice(0, 5).map((file) => (
    <a
      className="flex items-center gap-2 py-1.5 text-sm hover:underline"
      href={file.url}
      key={file.id}
      onClick={(event) => {
        if (
          !channelId ||
          !isPreviewableFile(file) ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        if (
          tryOpenInFilePreviewHost(file, {
            sourceElement: event.currentTarget,
            preferredScopeKey: channelId,
          })
        ) {
          event.preventDefault();
          setPanelSheetOpen(false);
        }
      }}
    >
      <IconFile aria-hidden className="size-4 shrink-0" />
      <span className="truncate">{file.name}</span>
    </a>
  ));
}

function Workspace({ botId }: { botId: string }) {
  const { data } = useQuery(botCoreQueryOptions(botId));
  return (
    <div className="grid gap-1 text-sm [overflow-wrap:anywhere]">
      <span>{data?.effectiveName}</span>
      <span className="text-muted-foreground">
        {data?.workspaceRoot || "未指定个人工作区"}
      </span>
    </div>
  );
}

function PanelEditor({
  initial,
  onClose,
  onSave,
}: {
  initial: PersonalPanel | null;
  onClose: () => void;
  onSave: (value: PersonalPanel) => void;
}) {
  const [kind, setKind] = useState<PersonalPanel["kind"]>(
    initial?.kind ?? "list",
  );
  const [title, setTitle] = useState(initial?.title ?? "");
  const [text, setText] = useState(initial?.text ?? "");
  const needsBody = kind === "list" || kind === "note";
  const save = () => {
    const checked: number[] = [];
    if (initial?.kind === "list" && kind === "list") {
      const previous = lines(initial.text).map((item, index) => ({
        item,
        done: initial.checked.includes(index),
      }));
      lines(text).forEach((item, index) => {
        const match = previous.findIndex((prior) => prior.item === item);
        if (match >= 0 && previous.splice(match, 1)[0]?.done)
          checked.push(index);
      });
    }
    onSave({
      id: initial?.id ?? `local:${newId()}`,
      title: title.trim() || names[kind],
      kind,
      text: needsBody ? text.trim() : "",
      checked,
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{initial ? "编辑面板" : "添加个人面板"}</DialogTitle>
          <DialogDescription>
            {"仅保存在此设备，跟随当前账号和 Bot。"}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid min-w-0 gap-4 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <Select
            items={names}
            value={kind}
            onValueChange={(value) => {
              if (value) setKind(value);
            }}
          >
            <SelectTrigger aria-label="面板类型" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(names).map(([key, label]) => (
                <SelectItem key={key} value={key}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <label className="grid gap-1.5">
            {"名称"}
            <Input
              value={title}
              placeholder={names[kind]}
              maxLength={60}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          {needsBody ? (
            <label className="grid gap-1.5">
              {kind === "list" ? "待办事项，每行一项" : "内容"}
              <Textarea
                className="max-h-52"
                value={text}
                onChange={(event) => setText(event.target.value)}
                required
                rows={5}
              />
            </label>
          ) : null}
          <DialogFooter>
            <Button onClick={onClose} type="button" variant="ghost">
              {"取消"}
            </Button>
            <Button disabled={needsBody && !text.trim()} type="submit">
              {"保存"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export type PersonalPanelsProps = {
  botId: string;
  channelId: string | undefined;
  store: PersonalPanelStore;
  pinned: string | null;
  pinnedOnly: boolean;
  creating: boolean;
  onClose: () => void;
};

export function PersonalPanels({
  botId,
  channelId,
  store,
  pinned,
  pinnedOnly,
  creating,
  onClose,
}: PersonalPanelsProps) {
  const [editing, setEditing] = useState<PersonalPanel | null>(null);
  const close = () => {
    setEditing(null);
    onClose();
  };
  const save = (panel: PersonalPanel) => {
    const saved = store.update((current) =>
      current.some((item) => item.id === panel.id)
        ? current.map((item) => (item.id === panel.id ? panel : item))
        : [panel, ...current],
    );
    if (!saved) return saveError();
    if (!pinned && !store.items.length) setPinnedPanel(botId, panel.id);
    close();
  };
  const remove = (panel: PersonalPanel) => {
    if (
      !store.update((current) => current.filter((item) => item.id !== panel.id))
    )
      return saveError();
    if (pinned === panel.id) setPinnedPanel(botId, null);
    toast.undo(`已移除「${panel.title}」`, () => {
      if (!store.update((current) => [panel, ...current])) saveError();
    });
  };
  return (
    <>
      {store.items
        .filter((item) => !pinnedOnly || item.id === pinned)
        .map((item) => {
          const isPinned = item.id === pinned;
          const tasks = item.kind === "list" ? lines(item.text) : [];
          return (
            <Card
              className="rail-item rail-personal"
              data-surface="elevated"
              data-private=""
              key={item.id}
            >
              <header>
                <h3 dir="auto">{item.title}</h3>
                {tasks.length ? (
                  <small>
                    {item.checked.length} / {tasks.length}
                  </small>
                ) : null}
                <button
                  aria-label={isPinned ? "取消固定到动态" : "固定到动态下方"}
                  aria-pressed={isPinned}
                  className="rail-head-icon live-panel-pin"
                  onClick={() =>
                    setPinnedPanel(botId, isPinned ? null : item.id)
                  }
                  type="button"
                >
                  <IconPin aria-hidden className="size-4" />
                </button>
                <button
                  aria-label="编辑面板"
                  className="rail-head-icon"
                  onClick={() => setEditing(item)}
                  type="button"
                >
                  <IconPencil aria-hidden className="size-4" />
                </button>
                {!pinnedOnly ? (
                  <button
                    aria-label="移除面板"
                    className="rail-head-icon"
                    onClick={() => remove(item)}
                    type="button"
                  >
                    <IconTrash aria-hidden className="size-4" />
                  </button>
                ) : null}
              </header>
              {item.kind === "files" ? (
                <Files botId={botId} channelId={channelId} />
              ) : null}
              {item.kind === "workspace" ? <Workspace botId={botId} /> : null}
              {item.kind === "note" ? (
                <p className="whitespace-pre-wrap leading-7" dir="auto">
                  {item.text}
                </p>
              ) : null}
              {tasks.map((task, index) => (
                <label
                  className="flex min-h-10 items-center gap-3 py-1.5"
                  key={JSON.stringify([task, index])}
                >
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-primary"
                    checked={item.checked.includes(index)}
                    onChange={(event) => {
                      const done = event.currentTarget.checked;
                      if (
                        !store.update((current) =>
                          current.map((row) => {
                            if (row.id !== item.id || row.text !== item.text)
                              return row;
                            const checked = new Set(row.checked);
                            if (done) checked.add(index);
                            else checked.delete(index);
                            return { ...row, checked: Array.from(checked) };
                          }),
                        )
                      )
                        saveError();
                    }}
                  />
                  <span
                    dir="auto"
                    className={
                      item.checked.includes(index)
                        ? "text-muted-foreground line-through"
                        : undefined
                    }
                  >
                    {task}
                  </span>
                </label>
              ))}
            </Card>
          );
        })}
      {creating || editing ? (
        <PanelEditor initial={editing} onClose={close} onSave={save} />
      ) : null}
    </>
  );
}
