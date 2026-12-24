CREATE TYPE "public"."org_role" AS ENUM('owner', 'admin', 'member', 'viewer');--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "organization_members" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" "org_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_members_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "organization_invites" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"email" text,
	"role" "org_role" NOT NULL,
	"token_hash" text NOT NULL,
	"invited_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_by" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD COLUMN "organization_id" text;--> statement-breakpoint
ALTER TABLE "chisabot_local_threads" ADD COLUMN "organization_id" text;--> statement-breakpoint
ALTER TABLE "credentials" ADD COLUMN "organization_id" text;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organization_members_user_idx" ON "organization_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "organization_members_org_role_idx" ON "organization_members" USING btree ("organization_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "organization_invites_token_hash_idx" ON "organization_invites" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "organization_invites_org_idx" ON "organization_invites" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "organization_invites_email_idx" ON "organization_invites" USING btree ("email");--> statement-breakpoint
CREATE INDEX "agent_profiles_org_deleted_idx" ON "agent_profiles" USING btree ("organization_id","deleted_at");--> statement-breakpoint
CREATE INDEX "chisabot_local_threads_org_owner_updated_idx" ON "chisabot_local_threads" USING btree ("organization_id","owner_user_id","updated_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "credentials_org_idx" ON "credentials" USING btree ("organization_id");--> statement-breakpoint
INSERT INTO "organizations" ("id", "name", "slug") VALUES ('org_default', '默认组织', 'default') ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
INSERT INTO "organization_members" ("organization_id", "user_id", "role")
SELECT 'org_default', u."id",
  CASE WHEN EXISTS (SELECT 1 FROM "user_roles" r WHERE r."user_id" = u."id" AND r."role" = 'admin')
    THEN 'admin'::"org_role" ELSE 'member'::"org_role" END
FROM "users" u
ON CONFLICT ("organization_id", "user_id") DO NOTHING;--> statement-breakpoint
UPDATE "organization_members" SET "role" = 'owner'::"org_role"
WHERE "organization_id" = 'org_default'
  AND "user_id" = (
    SELECT "user_id" FROM "organization_members"
    WHERE "organization_id" = 'org_default'
    ORDER BY CASE WHEN "role" = 'admin' THEN 0 ELSE 1 END, "created_at", "user_id"
    LIMIT 1
  )
  AND NOT EXISTS (
    SELECT 1 FROM "organization_members"
    WHERE "organization_id" = 'org_default' AND "role" = 'owner'
  );--> statement-breakpoint
UPDATE "agent_profiles" SET "organization_id" = 'org_default' WHERE "organization_id" IS NULL;--> statement-breakpoint
UPDATE "chisabot_local_threads" SET "organization_id" = 'org_default' WHERE "organization_id" IS NULL;--> statement-breakpoint
UPDATE "credentials" SET "organization_id" = 'org_default' WHERE "organization_id" IS NULL;
