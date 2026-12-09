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
  canSendDraft,
  COMMAND_TRIGGER,
  type CommandActionContext,
  type CommandKind,
  type CommandOption,
  type ComposerDraft,
  insertTextAtSegmentOffset,
  type PromptTemplatePayload,
} from "./draft";
export {
  type QueueAction,
  type QueuedMessage,
  type QueueTransition,
  reduceQueue,
} from "./queue";
export { PLACEHOLDER_COMMANDS } from "./sources";
export { type AgentOption, toAgentOptions } from "./triggers";
