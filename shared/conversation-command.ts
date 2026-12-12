/** A regeneration keeps its parent message but starts a new command. The
 * committed history revision identifies this action across transport retries. */
export function regenerationRevision(props: unknown): string | undefined {
  const revision = (props as { chisabotRegenerateRevision?: unknown } | null)
    ?.chisabotRegenerateRevision;
  return typeof revision === "string" && /^[1-9]\d{0,18}$/.test(revision)
    ? revision
    : undefined;
}

export function conversationCommandId(messageId: string, props: unknown) {
  const revision = regenerationRevision(props);
  return revision ? `regenerate:${revision}:${messageId}` : messageId;
}
