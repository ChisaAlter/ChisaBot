import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { stashFirstMessage } from "@/lib/channels/transcript-messages";
import { adoptNewTopicReasoningOverride } from "@/lib/chat/thread-reasoning-overrides";
import { stashDraftFiles } from "@/lib/chat/ui-memory";
import { markDraftChannel, moveTextDraft } from "./draft-channel";
import {
  createChannelMutationOptions,
  createDraftChannelMutationOptions,
} from "./mutations";
import { channelKeys } from "./queries";

const firstMessageSkillInstructions = new Map<string, string[]>();

export function stashFirstMessageSkillInstructions(
  channelId: string,
  skillInstructions: readonly string[],
): void {
  const cleaned = skillInstructions.filter(Boolean);
  if (cleaned.length > 0) {
    firstMessageSkillInstructions.set(channelId, cleaned);
  } else {
    firstMessageSkillInstructions.delete(channelId);
  }
}

export function takeFirstMessageSkillInstructions(channelId: string): string[] {
  const instructions = firstMessageSkillInstructions.get(channelId) ?? [];
  firstMessageSkillInstructions.delete(channelId);
  return instructions;
}

/**
 * Start a channel from a just-submitted first message, then navigate there.
 *
 * Ordering matters: create, seed the channel cache, stash the first message, then navigate. That
 * keeps the first message visible while the channel thread joins.
 */
export function useStartChannel() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const createChannel = useMutation(createChannelMutationOptions(queryClient));
  const createDraft = useMutation(createDraftChannelMutationOptions());

  /**
   * `watch`: the empty chat already had the Bot's 计算机 open in the right column (DESIGN.md §79);
   * carry it into the new conversation so the screen does not close under the first message.
   */
  const start = async (
    agentId: string,
    text: string,
    options: { watch?: boolean; skillInstructions?: readonly string[] } = {},
  ) => {
    const channel = await createChannel.mutateAsync([agentId]);
    // 在第一帧呈现和发送前校验之前，把新对话的思考深度选择交给真实会话。
    adoptNewTopicReasoningOverride(agentId, channel.threadId);
    queryClient.setQueryData(channelKeys.detail(channel.id), channel);
    stashFirstMessage(channel.id, text);
    if (options.skillInstructions?.length) {
      stashFirstMessageSkillInstructions(channel.id, options.skillInstructions);
    }
    await navigate({
      params: { channelId: channel.id },
      replace: true,
      ...(options.watch ? { search: { watch: true } } : {}),
      to: "/channel/$channelId",
    });
  };

  /**
   * 新话题页上加了附件（A1）：先建一段草稿对话，把 `fromKey` 下写了一半的字和这些文件交给它（它的输入框以
   * 频道 id 为草稿键），再替换地址跳过去。那边的输入框挂上时放回字、重新上传文件。没发就离开时删掉
   * （`draft-channel.ts`）。
   *
   * `files` 在草稿建好之后才取：建的那一下里又加进来的文件也在里面（调用方一直往同一个队列里追加）。
   * 返回草稿对话的 id：跳转那一下里又加的文件由调用方用 `addDraftFiles` 追加过去。
   */
  const startDraft = async (
    agentId: string,
    files: readonly File[] | (() => readonly File[]),
    options: { fromKey: string; watch?: boolean },
  ): Promise<string> => {
    const channel = await createDraft.mutateAsync([agentId]);
    adoptNewTopicReasoningOverride(agentId, channel.threadId);
    queryClient.setQueryData(channelKeys.detail(channel.id), channel);
    markDraftChannel(channel.id, options.fromKey);
    moveTextDraft(options.fromKey, channel.id);
    stashDraftFiles(channel.id, typeof files === "function" ? files() : files);
    await navigate({
      params: { channelId: channel.id },
      replace: true,
      ...(options.watch ? { search: { watch: true } } : {}),
      to: "/channel/$channelId",
    });
    return channel.id;
  };

  return {
    pending: createChannel.isPending,
    start,
    startDraft,
    /** Same as `start`. The upstream intent-routing audit row (`POST /api/route`) is gone (slimming P4b). */
    startChosen: start,
  };
}
