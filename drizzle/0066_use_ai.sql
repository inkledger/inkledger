CREATE TABLE "ai_user_policies" (
	"id" serial PRIMARY KEY NOT NULL,
	"role_id" integer,
	"user_id" integer,
	"modes" text DEFAULT '[]' NOT NULL,
	"features" text DEFAULT '{}' NOT NULL,
	"planning_trigger" text DEFAULT 'manual' NOT NULL,
	"budgets" text,
	"updated_by" integer,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "ai_user_policies_one" CHECK (("ai_user_policies"."role_id" IS NULL) <> ("ai_user_policies"."user_id" IS NULL)),
	CONSTRAINT "ai_user_policies_trigger" CHECK ("ai_user_policies"."planning_trigger" IN ('auto','manual'))
);
--> statement-breakpoint
CREATE TABLE "ai_user_settings" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"auto_plan_opt_out" boolean DEFAULT false NOT NULL,
	"local_seen_at" bigint,
	"local_version" text,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_user_policies" ADD CONSTRAINT "ai_user_policies_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_user_policies" ADD CONSTRAINT "ai_user_policies_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_user_policies" ADD CONSTRAINT "ai_user_policies_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_user_settings" ADD CONSTRAINT "ai_user_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_user_policies_role" ON "ai_user_policies" USING btree ("role_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_user_policies_user" ON "ai_user_policies" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_ai_user_policies_updated_by" ON "ai_user_policies" USING btree ("updated_by");
--> statement-breakpoint
-- useAi (docs/work/ai-layer.md §2): the features that call a model. Owners (who hold everything
-- anyway) and IT admins get it; members don't. Their roles' policies are seeded so nothing changes
-- for them: the local model for note tidy and summary, ideas, the planner and the Desk's chat;
-- issue planning and the chat agent stay off until batch 3 seeds them.
UPDATE "roles" SET "permissions" = ("permissions"::jsonb || '["useAi"]'::jsonb)::text
  WHERE "system" = 1 AND "key" IN ('owner', 'it-admin') AND NOT ("permissions"::jsonb ? 'useAi');--> statement-breakpoint
INSERT INTO "ai_user_policies" ("role_id", "modes", "features", "planning_trigger", "updated_at")
  SELECT "id", '["localModel"]', '{"tidy":{"allowed":true,"modes":["localModel"]},"summary":{"allowed":true,"modes":["localModel"]},"idea":{"allowed":true,"modes":["localModel"]},"planner":{"allowed":true,"modes":["localModel"]},"deskChat":{"allowed":true,"modes":["localModel"]},"planning":{"allowed":false,"modes":[]},"chatAgent":{"allowed":false,"modes":[]}}', 'manual', (extract(epoch FROM now()) * 1000)::bigint
  FROM "roles" WHERE "system" = 1 AND "key" IN ('owner', 'it-admin')
  ON CONFLICT DO NOTHING;
