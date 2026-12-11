import { useMutation, useQuery } from "@tanstack/react-query";
import { type RefObject, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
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
import { Textarea } from "@/components/ui/textarea";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  taskCenterApi,
  taskCenterCapabilityOptions,
} from "@/lib/task-center-api";
import {
  TASK_CATEGORIES,
  TASK_LEVEL_LABELS,
  TASK_LEVELS,
  TASK_RISKS,
  type TaskCategory,
  type TaskInput,
  type TaskRisk,
} from "../../../../shared/task-center";
import { CATEGORY_LABELS, RISK_LABELS } from "./labels";

export function CreateTask({
  open,
  onOpenChange,
  onCreated,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (id: string) => void;
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <CreateTaskForm
          finalFocus={finalFocus}
          onCreated={onCreated}
          onClose={() => onOpenChange(false)}
        />
      ) : null}
    </Dialog>
  );
}
function CreateTaskForm({
  onCreated,
  onClose,
  finalFocus,
}: {
  onCreated: (id: string) => void;
  onClose: () => void;
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  const agents = useQuery(agentListQueryOptions());
  const capabilities = useQuery(taskCenterCapabilityOptions());
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<TaskCategory>("other");
  const [risk, setRisk] = useState<TaskRisk>("internal");
  const [level, setLevel] = useState(3);
  const [executor, setExecutor] = useState("bot");
  const [agentId, setAgentId] = useState("");
  const [start, setStart] = useState(true);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const executors =
    capabilities.data?.capabilities.filter(
      (entry) => entry.kind === "executor",
    ) ?? [];
  const save = useMutation({
    mutationFn: async () => {
      const input: TaskInput = {
        title,
        description,
        category,
        risk,
        level,
        executor,
        agentId: agentId || null,
      };
      const id = createdId ?? (await taskCenterApi.createTask(input)).task.id;
      setCreatedId(id);
      if (start) await taskCenterApi.controlTask(id, "start");
      return id;
    },
    onSuccess: onCreated,
  });
  return (
    <DialogContent
      className="tc-create-dialog"
      finalFocus={finalFocus}
      overlayClassName="bg-black/40"
    >
      <DialogHeader>
        <DialogTitle>新建任务</DialogTitle>
        <DialogDescription>
          写下目标和交付标准，任务中心会规划执行步骤。
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <form
          id="task-center-create"
          className="tc-form"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <label className="tc-field">
            任务名称
            <Input
              autoFocus
              required
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              disabled={Boolean(createdId)}
              placeholder="例如：整理本周项目的未完成事项"
            />
          </label>
          <label className="tc-field">
            目标与交付标准
            <Textarea
              required
              maxLength={16000}
              rows={5}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              disabled={Boolean(createdId)}
              placeholder="需要完成什么、可使用哪些资料，以及怎样算完成。"
            />
          </label>
          <div className="tc-form-grid">
            <div className="tc-field">
              <span>分类</span>
              <Select
                disabled={Boolean(createdId)}
                onValueChange={(next) => {
                  if (next) setCategory(next as TaskCategory);
                }}
                value={category}
              >
                <SelectTrigger aria-label="分类" className="w-full">
                  <SelectValue>{CATEGORY_LABELS[category]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {TASK_CATEGORIES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {CATEGORY_LABELS[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="tc-field">
              <span>执行方式</span>
              <Select
                disabled={Boolean(createdId)}
                onValueChange={(next) => {
                  if (next) setExecutor(next);
                }}
                value={executor}
              >
                <SelectTrigger aria-label="执行方式" className="w-full">
                  <SelectValue>
                    {executor === "bot"
                      ? "ChisaBot 机器人"
                      : (executors.find((entry) => entry.id === executor)
                          ?.name ?? executor)}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="bot">ChisaBot 机器人</SelectItem>
                  {executors
                    .filter((entry) => entry.id !== "bot")
                    .map((entry) => (
                      <SelectItem
                        disabled={!entry.available}
                        key={entry.id}
                        value={entry.id}
                      >
                        {entry.name}
                        {entry.available ? "" : "（待配置）"}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="tc-field">
              <span>负责机器人</span>
              <Select
                disabled={Boolean(createdId) || agents.isPending}
                onValueChange={(next) =>
                  setAgentId(!next || next === "__default__" ? "" : next)
                }
                value={agentId || "__default__"}
              >
                <SelectTrigger aria-label="负责机器人" className="w-full">
                  <SelectValue>
                    {agentId
                      ? (agents.data?.find((agent) => agent.id === agentId)
                          ?.name ?? agentId)
                      : "使用默认机器人"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__default__">使用默认机器人</SelectItem>
                  {agents.data
                    ?.filter((agent) => !agent.hidden)
                    .map((agent) => (
                      <SelectItem key={agent.id} value={agent.id}>
                        {agent.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="tc-field">
              <span>自主程度</span>
              <Select
                disabled={Boolean(createdId)}
                onValueChange={(next) => {
                  if (next) setLevel(Number(next));
                }}
                value={String(level)}
              >
                <SelectTrigger aria-label="自主程度" className="w-full">
                  <SelectValue>
                    {`L${level} · ${TASK_LEVEL_LABELS[level as keyof typeof TASK_LEVEL_LABELS] ?? ""}`}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {TASK_LEVELS.map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      L{value} · {TASK_LEVEL_LABELS[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="tc-field">
            <span>操作范围</span>
            <Select
              disabled={Boolean(createdId)}
              onValueChange={(next) => {
                if (next) setRisk(next as TaskRisk);
              }}
              value={risk}
            >
              <SelectTrigger aria-label="操作范围" className="w-full">
                <SelectValue>{RISK_LABELS[risk]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {TASK_RISKS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {RISK_LABELS[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="tc-muted">
              对外沟通、发布与敏感操作会进入 Outbox，等待你确认。
            </span>
          </div>
          <label className="tc-checkbox">
            <input
              type="checkbox"
              checked={start}
              onChange={(event) => setStart(event.target.checked)}
            />
            创建后开始规划与执行
          </label>
          {agents.error ? (
            <p
              className="rounded-xl bg-destructive/10 px-3 py-2 text-destructive text-sm"
              role="alert"
            >
              {agents.error.message}
            </p>
          ) : null}
          {capabilities.error ? (
            <p
              className="rounded-xl bg-destructive/10 px-3 py-2 text-destructive text-sm"
              role="alert"
            >
              执行能力加载失败：{capabilities.error.message}
            </p>
          ) : null}
          {save.error ? (
            <p
              className="rounded-xl bg-destructive/10 px-3 py-2 text-destructive text-sm"
              role="alert"
            >
              {createdId ? "任务已保存，但未能开始。" : ""}
              {save.error.message}
            </p>
          ) : null}
        </form>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          取消
        </Button>
        <Button
          type="submit"
          form="task-center-create"
          disabled={!title.trim() || !description.trim()}
          state={save.isPending ? "pending" : "idle"}
          feedback={{
            pending: "正在保存…",
            success: "已保存",
            error: "保存失败",
          }}
        >
          {createdId ? "重新开始" : start ? "创建并开始" : "放入 Inbox"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
