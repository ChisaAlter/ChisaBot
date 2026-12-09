import type { Message } from "@ag-ui/client";
import { attachmentIdsIn } from "../channels/attachment-parts";
import {
  findAccessibleAttachmentIdsForTurn,
  isUuidShaped,
  recordAttachmentsSent,
} from "../channels/attachments";
import type { Database } from "../db/client";
import { wrapSqlClientAsDrizzle } from "../db/tx-drizzle";

type InboxContext = { skillIds: string[]; skillInstructions: string[] };
type WithContext = Message & {
  metadata?: Record<string, unknown> & { chisabotInbox?: InboxContext };
};

export function inboxInstructions(messages: readonly Message[]): string[] {
  return messages.flatMap(
    (message) =>
      (message as WithContext).metadata?.chisabotInbox?.skillInstructions ?? [],
  );
}

/** Only a stored inbox row may supply this server-owned instruction context. */
export function stripInboxContext(message: Message): Message {
  const metadata = (message as WithContext).metadata;
  if (!metadata?.chisabotInbox) return message;
  const { chisabotInbox: _context, ...rest } = metadata;
  return { ...message, metadata: rest } as Message;
}

export async function resolveInboxMessage(
  database: Database,
  actorId: string,
  agentId: string,
  message: Message,
  skillIds: string[],
): Promise<Message> {
  if (!skillIds.length) return stripInboxContext(message);
  const rows = await database.$client.unsafe<
    { slug: string; instructions: string }[]
  >(
    `SELECT s.slug, s.instructions FROM skills s
    WHERE s.slug IN (SELECT jsonb_array_elements_text($1::text::jsonb))
    AND (s.owner_user_id IS NULL OR s.owner_user_id=$2 OR EXISTS
      (SELECT 1 FROM plugin_grants g WHERE g.kind='skill' AND g.agent_id=$3 AND g.ref=s.slug))`,
    [JSON.stringify(skillIds), actorId, agentId],
  );
  const byId = new Map(rows.map((row) => [row.slug, row.instructions]));
  // In the order the person picked them, only those this actor may use.
  const accessible = skillIds.flatMap((id) => {
    const instructions = byId.get(id);
    return instructions === undefined ? [] : [{ id, instructions }];
  });
  const cleaned = stripInboxContext(message);
  const existing = (cleaned as WithContext).metadata;
  return {
    ...cleaned,
    metadata: {
      ...(existing && typeof existing === "object" && !Array.isArray(existing)
        ? existing
        : {}),
      chisabotInbox: {
        skillIds: accessible.map((skill) => skill.id),
        skillInstructions: accessible.map((skill) => skill.instructions),
      },
    },
  } as Message;
}

const INBOX_ATTACHMENT_ACCESS_ERROR =
  "附件不存在或你没有访问权限，请重新添加。";

/** Retain the exact typed refs under the same transaction that admits their durable message. */
export async function retainInboxAttachments(
  client: Database["$client"],
  turn: { actorId: string; threadId: string },
  message: Message,
) {
  const ids = attachmentIdsIn(message.content);
  if (!ids.length) return;

  const chatFileIdSet = new Set<string>();
  const channelIdSet = new Set<string>();
  for (const id of ids) {
    if (id.startsWith("cf:")) {
      const fileId = id.slice(3);
      if (!isUuidShaped(fileId)) {
        throw new Error(INBOX_ATTACHMENT_ACCESS_ERROR);
      }
      chatFileIdSet.add(fileId.toLowerCase());
    } else {
      if (!isUuidShaped(id)) {
        throw new Error(INBOX_ATTACHMENT_ACCESS_ERROR);
      }
      channelIdSet.add(id.toLowerCase());
    }
  }
  const chatFileIds = [...chatFileIdSet];
  const channelIds = [...channelIdSet];

  if (chatFileIds.length > 0) {
    const found = await client.unsafe<{ id: string }[]>(
      `SELECT id FROM chisabot_chat_files
       WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb))
         AND owner_user_id = $2
       ORDER BY id
       FOR UPDATE`,
      [JSON.stringify(chatFileIds), turn.actorId],
    );
    if (found.length !== chatFileIds.length) {
      throw new Error(INBOX_ATTACHMENT_ACCESS_ERROR);
    }
  }

  if (channelIds.length > 0) {
    const database = wrapSqlClientAsDrizzle(client);
    const accessible = await findAccessibleAttachmentIdsForTurn(
      database,
      turn,
      channelIds,
    );
    if (channelIds.some((id) => !accessible.has(id))) {
      throw new Error(INBOX_ATTACHMENT_ACCESS_ERROR);
    }
    await recordAttachmentsSent(database, turn, channelIds);
  }
}
