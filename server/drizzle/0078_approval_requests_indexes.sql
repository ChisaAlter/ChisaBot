CREATE INDEX IF NOT EXISTS "approval_requests_owner_created_idx" ON "approval_requests" USING btree ("owner_user_id","created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "approval_requests_equiv_idx" ON "approval_requests" USING btree ("owner_user_id",("action"->>'threadId'),("action"->>'equivalence'),"created_at" DESC);
