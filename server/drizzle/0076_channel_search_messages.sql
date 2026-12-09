CREATE TABLE IF NOT EXISTS "channel_search_messages" (
	"owner_user_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"thread_id" text DEFAULT '' NOT NULL,
	"message_id" text NOT NULL,
	"source_kind" text NOT NULL,
	"role" text NOT NULL,
	"agent_id" text,
	"message_ord" integer DEFAULT 0 NOT NULL,
	"message_created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"body_text" text NOT NULL,
	"search_grams" text[] DEFAULT '{}' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_search_messages_pkey" PRIMARY KEY("source_kind","channel_id","thread_id","message_id"),
	CONSTRAINT "channel_search_messages_source_kind_check" CHECK ("channel_search_messages"."source_kind" IN ('direct', 'group')),
	CONSTRAINT "channel_search_messages_role_check" CHECK ("channel_search_messages"."role" IN ('user', 'assistant'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_search_messages_grams_gin_idx" ON "channel_search_messages" USING gin ("search_grams") WITH (fastupdate = off);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_search_messages_owner_channel_recency_idx" ON "channel_search_messages" USING btree ("owner_user_id","channel_id","message_created_at" DESC NULLS LAST,"message_ord" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_search_messages_thread_idx" ON "channel_search_messages" USING btree ("source_kind","thread_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_search_messages_channel_recency_idx" ON "channel_search_messages" USING btree ("channel_id","message_created_at" DESC NULLS LAST,"message_ord" DESC NULLS LAST);