/**
 * The rules a compose screen follows before there is a channel to hold them.
 *
 * Pure helpers so recipient-cap and sendability behavior stay testable without rendering.
 */

export type Recipient = {
  id: string;
  name: string;
};

/**
 * One coworker per channel.
 *
 * Matches the chat screen's current one-coworker render contract.
 */
export const MAX_RECIPIENTS = 1;

/** Whether this draft can start a channel. */
export function canSend(
  recipients: readonly Recipient[],
  text: string,
): boolean {
  return recipients.length === MAX_RECIPIENTS && text.trim().length > 0;
}
