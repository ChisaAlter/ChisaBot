import { IconCircleCheck, IconCircleX, IconLock } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ToolLine } from "@/components/channels/tool-line";
import { DecisionCard } from "@/components/chat/decision-card";
import { SignInForm } from "@/components/passwords/sign-in-form";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useExternalConnection } from "@/hooks";
import type { ToolRenderProps } from "@/lib/chat/renderers";
import {
  assignToolCallRequests,
  resolveToolCallBinding,
  useToolCallBindings,
} from "@/lib/chat/tool-call-binding";
import { client } from "@/lib/client";
import { objectConnectionKey } from "@/lib/connection-key";
import { useKeptVisibility } from "@/lib/kept-visible";
import { pollingInterval } from "@/lib/polling";
import { useComputerToolRenderer } from "./approval-tools";

type Outcome = {
  ok?: boolean;
  signedIn?: boolean;
  site?: string;
  requestId?: string;
  result?: string;
  reason?: string;
};

function parse(result: string | undefined): Outcome {
  if (!result) return {};
  try {
    const value = JSON.parse(result) as unknown;
    return value && typeof value === "object" ? (value as Outcome) : {};
  } catch {
    return {};
  }
}

/**
 * `computer_request_sign_in` 私有登录决策卡（收编至完整 `DecisionCard` 外壳，
 * 彻底根治关闭调试过程行后仅剩孤立裸按钮的问题）。
 */
export function SignInTool() {
  useComputerToolRenderer({
    name: "computer_request_sign_in",
    parameters: z.object({
      site: z
        .string()
        .describe("The website's address, e.g. https://example.com"),
      reason: z
        .string()
        .optional()
        .describe("Why you need to be signed in, in a few words"),
    }),
    render: SignInCall,
  });
  return null;
}

function SignInCall({
  args,
  result,
  status,
  toolCallId,
  callKey,
}: ToolRenderProps<{ site: string; reason?: string }>) {
  const visibility = useKeptVisibility();
  const queryClient = useQueryClient();
  const bindings = useToolCallBindings();
  const waitingRef = useRef(result === undefined);
  waitingRef.current = result === undefined;
  const { binding, candidates } = useMemo(
    () =>
      resolveToolCallBinding(bindings, {
        ...(callKey ? { callKey } : {}),
        callId: toolCallId,
        toolName: "computer_request_sign_in",
        hasResult: result !== undefined,
      }),
    [bindings, callKey, toolCallId, result],
  );
  const requests = useQuery({
    queryKey: ["passwords", "pending"],
    enabled: result === undefined,
    refetchInterval: pollingInterval({
      intervalMs: 1500,
      enabled: () => result === undefined && visibility.get(),
    }),
    refetchIntervalInBackground: false,
    queryFn: async () =>
      (await client("/api/sign-in-requests")).json() as Promise<{
        requests: {
          id: string;
          toolCallId?: string;
          status?: string;
          createdAt?: string;
        }[];
      }>,
  });
  useExternalConnection(
    result === undefined
      ? `sign-in-vis:${binding?.key ?? toolCallId}:${objectConnectionKey(visibility)}:${objectConnectionKey(queryClient)}`
      : false,
    () => {
      let wasVisible = visibility.get();
      return visibility.subscribe(() => {
        const nowVisible = visibility.get();
        if (!wasVisible && nowVisible && waitingRef.current) {
          void queryClient.invalidateQueries({
            queryKey: ["passwords", "pending"],
          });
        }
        wasVisible = nowVisible;
      });
    },
  );
  const outcome = parse(result);
  const assignedIds = useMemo(() => {
    if (!binding) return new Set<string>();
    const pending = (requests.data?.requests ?? [])
      .filter((request) => typeof request.toolCallId === "string")
      .map((request) => ({
        id: request.id,
        toolCallId: request.toolCallId ?? "",
        status: request.status ?? "pending",
        createdAt: request.createdAt,
      }));
    const matched =
      assignToolCallRequests(candidates, pending).byCallKey.get(binding.key) ??
      [];
    return new Set(matched.map((request) => request.id));
  }, [binding, candidates, requests.data?.requests]);
  const requestId =
    outcome.requestId ??
    requests.data?.requests.find((request) => assignedIds.has(request.id))?.id;
  return (
    <SignInCard
      outcome={outcome}
      reason={args.reason}
      requestId={requestId}
      running={status !== "complete"}
      site={args.site ?? ""}
    />
  );
}

export function SignInCard({
  site,
  reason,
  requestId,
  running,
  outcome,
}: {
  site: string;
  reason?: string;
  requestId?: string;
  running: boolean;
  outcome: Outcome;
}) {
  const [open, setOpen] = useState(false);
  const signedIn = Boolean(outcome.signedIn);
  const displaySite = site || outcome.site || "目标网站";
  const subtitle = running
    ? reason?.trim() ||
      "在机器人浏览器中完成私有登录，密码与会话不进入对话记录。"
    : (outcome.result ?? outcome.reason) ||
      (signedIn ? "已完成登录，机器人可继续操作。" : "未完成登录。");

  return (
    <div className="flex flex-col gap-1.5">
      <ToolLine
        detail={displaySite}
        failed={!running && !signedIn}
        label={running ? "等待您登录" : signedIn ? "已登录" : "登录未完成"}
        running={running}
      >
        {!running && (outcome.result ?? outcome.reason) ? (
          <p className="text-xs text-[var(--ink-3)]">
            {outcome.result ?? outcome.reason}
          </p>
        ) : undefined}
      </ToolLine>

      <DecisionCard
        actions={
          running ? (
            <Button
              disabled={!requestId}
              onClick={() => setOpen(true)}
              size="sm"
              type="button"
            >
              <IconLock className="size-3.5" />
              {requestId ? "打开私有登录" : "正在准备登录通道…"}
            </Button>
          ) : undefined
        }
        ariaLabel={`私有登录：${displaySite}`}
        eyebrow={running ? "需要你亲自登录 · 隐私保护" : undefined}
        icon={
          running ? (
            <IconLock className="size-4" />
          ) : signedIn ? (
            <IconCircleCheck className="size-4" />
          ) : (
            <IconCircleX className="size-4" />
          )
        }
        settled={!running}
        settledSummary={subtitle}
        state={running ? "pending" : signedIn ? "done" : "failed"}
        subtitle={subtitle}
        testId="sign-in-card"
        title={
          running
            ? `登录到 ${displaySite}`
            : signedIn
              ? `已登录 ${displaySite}`
              : `未能登录 ${displaySite}`
        }
        tone={running ? "warn" : signedIn ? "success" : "danger"}
      />

      {running && requestId ? (
        <Dialog onOpenChange={setOpen} open={open}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{`登录到 ${displaySite}`}</DialogTitle>
              <DialogDescription>
                {"在您的机器人浏览器中打开，不进入此对话。"}
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="mt-4 overflow-y-auto">
              <SignInForm requestId={requestId} />
            </DialogBody>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
