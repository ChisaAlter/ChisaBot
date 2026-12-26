import { IconPlus } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type SubmitEvent, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { Textarea } from "@/components/ui/textarea";
import {
  taskCenterApi,
  taskCenterKeys,
  taskCenterWatchItemsOptions,
} from "@/lib/task-center-api";
import type {
  TaskWatchItem,
  TaskWatchItemCreateInput,
  TaskWatchItemResolveInput,
} from "../../../../shared/task-center-proactive";

function formatNextCheck(value: string | null): string {
  if (!value) return "待下次巡检核实";
  const timeMs = Date.parse(value);
  if (!Number.isFinite(timeMs)) return "待下次巡检核实";
  return `下次核实 ${new Date(timeMs).toLocaleString("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })}`;
}

/**
 * 暂缓观察项管理区块：展示主动研判转入观察或手动添加的待核实事项，
 * 支持转入 Inbox、标记已解决、不再关注并静音，以及行内展开添加新关注项。
 */
export function WatchItemsSection({ onChanged }: { onChanged?: () => void }) {
  const formId = useId();
  const queryClient = useQueryClient();
  const watchItemsQuery = useQuery(taskCenterWatchItemsOptions());
  const [addOpen, setAddOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [reason, setReason] = useState("");

  const invalidateRelated = () => {
    void queryClient.invalidateQueries({ queryKey: taskCenterKeys.watchItems });
    void queryClient.invalidateQueries({ queryKey: taskCenterKeys.budget });
    void queryClient.invalidateQueries({
      queryKey: taskCenterKeys.suppressions,
    });
    void queryClient.invalidateQueries({ queryKey: taskCenterKeys.snapshot });
    void queryClient.invalidateQueries({ queryKey: ["task-center", "tasks"] });
    onChanged?.();
  };

  const createMutation = useMutation({
    mutationFn: (input: TaskWatchItemCreateInput) =>
      taskCenterApi.createWatchItem(input),
    onSuccess: () => {
      setTitle("");
      setReason("");
      setAddOpen(false);
      invalidateRelated();
    },
  });

  const promoteMutation = useMutation({
    mutationFn: (id: string) => taskCenterApi.promoteWatchItem(id),
    onSuccess: invalidateRelated,
  });

  const reopenMutation = useMutation({
    mutationFn: (id: string) => taskCenterApi.reopenWatchItem(id),
    onSuccess: invalidateRelated,
  });

  const resolveMutation = useMutation({
    mutationFn: ({
      id,
      input,
    }: {
      id: string;
      input: TaskWatchItemResolveInput;
    }) => taskCenterApi.resolveWatchItem(id, input),
    onSuccess: invalidateRelated,
  });

  const submitCreate = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanTitle = title.trim();
    const cleanReason = reason.trim();
    if (!cleanTitle || !cleanReason) return;
    createMutation.mutate({ title: cleanTitle, reason: cleanReason });
  };

  const allItems: TaskWatchItem[] = watchItemsQuery.data?.watchItems ?? [];
  const watchItems = allItems.filter((item) => item.status === "watching");
  // Pushed out by capacity rather than decided on: still on record, still shown, one click back.
  const overflowedItems = allItems.filter(
    (item) => item.status === "overflowed",
  );

  const activeError =
    watchItemsQuery.error ??
    createMutation.error ??
    promoteMutation.error ??
    reopenMutation.error ??
    resolveMutation.error;

  return (
    <section aria-label="暂缓观察项" className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_14rem] space-y-1">
          <h3 className="text-base font-medium">
            暂缓观察项{watchItems.length ? `（${watchItems.length}）` : ""}
          </h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            尚未到处理时机、正在持续跟踪变化的线索；确认需要推进时可一键转入
            Inbox。
          </p>
        </div>
        <Button
          aria-expanded={addOpen}
          onClick={() => {
            createMutation.reset();
            setAddOpen((prev) => !prev);
          }}
          size="sm"
          variant="outline"
        >
          <IconPlus aria-hidden />
          添加关注项
        </Button>
      </div>

      <SmoothCollapse open={addOpen} unmountOnExit>
        <form
          aria-label="添加关注项"
          className="space-y-3 rounded-2xl border border-border bg-[var(--glass-1)] p-4"
          onSubmit={submitCreate}
        >
          <div className="space-y-1.5">
            <label
              className="block text-sm font-medium"
              htmlFor={`${formId}-title`}
            >
              关注标题
            </label>
            <Input
              autoComplete="off"
              disabled={createMutation.isPending}
              id={`${formId}-title`}
              maxLength={200}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：跟进上游仓库发布计划"
              required
              value={title}
            />
          </div>
          <div className="space-y-1.5">
            <label
              className="block text-sm font-medium"
              htmlFor={`${formId}-reason`}
            >
              观察依据
            </label>
            <Textarea
              disabled={createMutation.isPending}
              id={`${formId}-reason`}
              maxLength={400}
              onChange={(event) => setReason(event.target.value)}
              placeholder="说明为何暂缓，以及出现什么信号时需要提醒或转入 Inbox"
              required
              rows={2}
              value={reason}
            />
          </div>
          {createMutation.error ? (
            <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
              {createMutation.error.message}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              disabled={createMutation.isPending}
              onClick={() => {
                setAddOpen(false);
                createMutation.reset();
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              取消
            </Button>
            <Button
              disabled={!title.trim() || !reason.trim()}
              feedback="add"
              mutation={createMutation}
              size="sm"
              type="submit"
              variant="outline"
            >
              保存关注项
            </Button>
          </div>
        </form>
      </SmoothCollapse>

      {activeError && !addOpen ? (
        <p className="break-words text-sm text-destructive [overflow-wrap:anywhere]" role="alert">
          {activeError.message}
        </p>
      ) : null}

      {watchItems.length ? (
        <div className="divide-y divide-border rounded-2xl border border-border">
          {watchItems.map((item) => {
            const promoting =
              promoteMutation.isPending &&
              promoteMutation.variables === item.id;
            const resolving =
              resolveMutation.isPending &&
              resolveMutation.variables?.id === item.id;
            const resolveOutcome = resolving
              ? resolveMutation.variables?.input.outcome
              : undefined;
            const rowBusy = promoting || resolving;

            return (
              <div
                className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 sm:px-5"
                key={item.id}
              >
                <div className="min-w-0 flex-[1_1_14rem] space-y-1">
                  <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">
                    {item.title}
                  </p>
                  <p className="break-words text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                    {item.reason}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    已核实 {item.checkCount} 次 ·{" "}
                    {formatNextCheck(item.nextCheckAt)}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    disabled={rowBusy}
                    onClick={() => promoteMutation.mutate(item.id)}
                    size="sm"
                    state={promoting ? "pending" : "idle"}
                    variant="outline"
                  >
                    转入 Inbox
                  </Button>
                  <Button
                    disabled={rowBusy}
                    onClick={() =>
                      resolveMutation.mutate({
                        id: item.id,
                        input: { outcome: "resolved" },
                      })
                    }
                    size="sm"
                    state={
                      resolving && resolveOutcome === "resolved"
                        ? "pending"
                        : "idle"
                    }
                    variant="ghost"
                  >
                    已解决
                  </Button>
                  <Button
                    disabled={rowBusy}
                    onClick={() =>
                      resolveMutation.mutate({
                        id: item.id,
                        input: { outcome: "dismissed", suppress: true },
                      })
                    }
                    size="sm"
                    state={
                      resolving && resolveOutcome === "dismissed"
                        ? "pending"
                        : "idle"
                    }
                    variant="ghost"
                  >
                    不再关注
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : watchItemsQuery.isPending ? null : (
        <p className="text-sm text-muted-foreground">
          暂无暂缓观察项；后台研判决定先观察的事项或手动添加的线索会显示在这里。
        </p>
      )}

      {overflowedItems.length ? (
        <div className="space-y-2">
          <div className="space-y-1">
            <h4 className="text-sm font-medium text-muted-foreground">
              已挤出的关注项（{overflowedItems.length}）
            </h4>
            <p className="text-xs leading-relaxed text-muted-foreground">
              观察列表满了时被移到这里的线索：不再自动核实，但没有被丢弃；恢复任意一条即可重新开始观察。
            </p>
          </div>
          <div className="divide-y divide-border rounded-2xl border border-border opacity-90">
            {overflowedItems.map((item) => {
              const reopening =
                reopenMutation.isPending &&
                reopenMutation.variables === item.id;
              return (
                <div
                  className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 sm:px-5"
                  key={item.id}
                >
                  <div className="min-w-0 flex-[1_1_14rem] space-y-1">
                    <p className="break-words text-sm font-medium [overflow-wrap:anywhere]">
                      {item.title}
                    </p>
                    <p className="break-words text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                      {item.reason}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      已核实 {item.checkCount} 次 · 已暂停观察
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      disabled={reopening}
                      onClick={() => reopenMutation.mutate(item.id)}
                      size="sm"
                      state={reopening ? "pending" : "idle"}
                      variant="outline"
                    >
                      恢复观察
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
