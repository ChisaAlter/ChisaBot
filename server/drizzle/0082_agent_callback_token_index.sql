CREATE INDEX IF NOT EXISTS "agent_profiles_callback_token_hash_idx" ON "agent_profiles" USING btree ("callback_token_hash") WHERE "callback_token_hash" IS NOT NULL;
