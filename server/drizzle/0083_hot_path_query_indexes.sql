CREATE INDEX IF NOT EXISTS "chisabot_local_events_thread_type_seq_idx" ON "chisabot_local_events" USING btree ("thread_id",("event"->>'type'),"sequence");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "group_messages_waiting_approval_idx" ON "group_messages" USING btree (("details"->>'approvalId')) WHERE "group_messages"."status" = 'waiting';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chisabot_local_events_run_error_idx" ON "chisabot_local_events" USING btree ("thread_id","run_id","sequence") WHERE ("chisabot_local_events"."event"->>'type') = 'RUN_ERROR';
