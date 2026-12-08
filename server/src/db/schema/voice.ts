import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** Bidirectional realtime voice call turn ledger (spoken vs draft text for interruption trimming). */
export const voiceTurns = pgTable("chisabot_voice_turns", {
  turnId: text("turn_id").primaryKey(),
  callId: text("call_id").notNull(),
  userId: text("user_id").notNull(),
  botId: text("bot_id").notNull(),
  channelId: text("channel_id").notNull(),
  userText: text("user_text").notNull(),
  spokenText: text("spoken_text").notNull().default(""),
  draftText: text("draft_text"),
  interrupted: boolean("interrupted").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
