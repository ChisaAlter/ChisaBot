ALTER TABLE "approval_requests" DROP CONSTRAINT IF EXISTS "approval_decision_check";--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_decision_check" CHECK ("approval_requests"."decision" IN ('allow_once', 'allow_session', 'allow_always', 'deny', 'handled'));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "approval_session_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"tool_ref" text NOT NULL,
	"effect" text NOT NULL,
	"scope" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'approval_session_grants_owner_user_id_users_id_fk'
  ) THEN
    ALTER TABLE "approval_session_grants" ADD CONSTRAINT "approval_session_grants_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approval_session_grants_owner_thread_idx" ON "approval_session_grants" USING btree ("owner_user_id","thread_id");
