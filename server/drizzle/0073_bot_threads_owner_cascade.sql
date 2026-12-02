CREATE TABLE IF NOT EXISTS "chisabot_bot_threads" (
	"owner_user_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chisabot_bot_threads_pkey" PRIMARY KEY("owner_user_id","agent_id")
);
--> statement-breakpoint
DELETE FROM "chisabot_bot_threads" bt
WHERE NOT EXISTS (
	SELECT 1 FROM "public"."users" u WHERE u."id" = bt."owner_user_id"
);
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1
		FROM pg_constraint c
		JOIN pg_class t ON t.oid = c.conrelid
		JOIN pg_namespace n ON n.oid = t.relnamespace
		WHERE n.nspname = 'public'
			AND t.relname = 'chisabot_bot_threads'
			AND c.conname = 'chisabot_bot_threads_owner_user_id_users_id_fk'
	) THEN
		ALTER TABLE "chisabot_bot_threads"
			ADD CONSTRAINT "chisabot_bot_threads_owner_user_id_users_id_fk"
			FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
