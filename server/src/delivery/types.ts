export type DeliveryScope = {
  ownerUserId: string;
  channelId: string;
  agentId: string;
  threadId: string;
};
/** Chat platforms reached through the OpenTag pairing (Channels SDK front for Slack and Teams). */
export type ChatTransport = "slack" | "teams";
export type BindingTransport = ChatTransport | "sms";
export type DeliveryBinding = DeliveryScope & {
  id: string;
  transport: BindingTransport;
  identity: string;
  realm: string;
  address: string;
  enabled: boolean;
  mentionId?: string | null;
  /** SMS only: the recipient replied STOP. Outbound is recorded `opted_out`, never sent. */
  optedOutAt?: Date | null;
};
export type PushDevice = {
  id: string;
  ownerUserId: string;
  token: string;
  projectId: string;
  platform: "ios" | "android";
  enabled: boolean;
};
export type DeliveryState =
  | "queued"
  | "running"
  | "accepted"
  | "sent"
  | "delivered"
  | "failed"
  | "unknown"
  /** The SMS recipient replied STOP (Twilio Advanced Opt-Out); nothing was sent. */
  | "opted_out";
export class DeliveryRefusedError extends Error {
  override name = "DeliveryRefusedError";
}
export class DeliveryNotFoundError extends Error {
  override name = "DeliveryNotFoundError";
}
