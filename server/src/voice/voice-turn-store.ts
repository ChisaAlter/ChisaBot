import type { Message } from "@ag-ui/client";
import type { Database } from "../db/client";
import { trimInterruptedVoiceTurnMessages } from "./voice-session";

export type VoiceTurnRecordInput = {
  turnId: string;
  callId: string;
  userId: string;
  botId: string;
  channelId: string;
  userText: string;
  spokenText: string;
  draftText?: string | null;
  interrupted: boolean;
};

export async function upsertVoiceTurn(
  database: Database,
  record: VoiceTurnRecordInput,
): Promise<void> {
  await database.$client.unsafe(
    `INSERT INTO chisabot_voice_turns
      (turn_id, call_id, user_id, bot_id, channel_id, user_text, spoken_text, draft_text, interrupted)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (turn_id) DO UPDATE SET
      spoken_text = EXCLUDED.spoken_text,
      draft_text = EXCLUDED.draft_text,
      interrupted = EXCLUDED.interrupted`,
    [
      record.turnId,
      record.callId,
      record.userId,
      record.botId,
      record.channelId,
      record.userText,
      record.spokenText,
      record.draftText ?? null,
      record.interrupted,
    ],
  );
}

/**
 * Trims an interrupted voice turn's assistant message inside a `FOR UPDATE` row lock
 * on `chisabot_local_threads` when the thread is idle (`run_id IS NULL`).
 */
export async function trimInterruptedVoiceThread(
  database: Database,
  input: {
    threadId: string;
    ownerUserId: string;
    turnId: string;
    spokenText: string;
  },
): Promise<void> {
  await database.$client.begin(async (tx) => {
    const rows = await tx.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1 AND owner_user_id = $2 AND run_id IS NULL FOR UPDATE",
      [input.threadId, input.ownerUserId],
    );
    const current = rows[0]?.messages;
    if (!Array.isArray(current)) return;
    const { updated, changed } = trimInterruptedVoiceTurnMessages(
      current,
      input.turnId,
      input.spokenText,
    );
    if (!changed) return;
    await tx.unsafe(
      "UPDATE chisabot_local_threads SET messages = $3::text::jsonb, updated_at = now() WHERE id = $1 AND owner_user_id = $2 AND run_id IS NULL",
      [input.threadId, input.ownerUserId, JSON.stringify(updated)],
    );
  });
}
