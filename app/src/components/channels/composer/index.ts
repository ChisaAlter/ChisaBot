export {
  Composer,
  type ComposerProps,
  ComposerShell,
  type ComposerShellProps,
  type DroppedAttachmentCause,
  type DroppedAttachments,
} from "./composer";
export type { ComposerShape } from "./dock-geometry";
export {
  AGENT_TRIGGER,
  COMMAND_TRIGGER,
  type CommandActionContext,
  type CommandKind,
  type CommandOption,
  type ComposerDraft,
  canSendDraft,
  insertTextAtSegmentOffset,
  type PromptTemplatePayload,
} from "./draft";
export {
  type QueueAction,
  type QueuedMessage,
  type QueueTransition,
  reduceQueue,
} from "./queue";
export {
  holdReasonLabel,
  QueueDock,
  type QueueDockProps,
  selectQueueDockItems,
} from "./queue-dock";
export { PLACEHOLDER_COMMANDS } from "./sources";
export { type AgentOption, toAgentOptions } from "./triggers";
