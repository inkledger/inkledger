CREATE TABLE "ai_analyses" (
	"id" serial PRIMARY KEY NOT NULL,
	"tracker_type" text NOT NULL,
	"tracker_base" text NOT NULL,
	"issue_remote_id" text NOT NULL,
	"issue_key" text NOT NULL,
	"issue_title" text DEFAULT '' NOT NULL,
	"project_key" text NOT NULL,
	"requested_by" integer,
	"connection_id" integer,
	"trigger" text NOT NULL,
	"pay_mode" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"lease_until" bigint,
	"next_attempt_at" bigint,
	"playbook_version" integer NOT NULL,
	"provider" text,
	"model" text,
	"org_key_id" integer,
	"scope_id" integer,
	"deny_globs" text DEFAULT '[]' NOT NULL,
	"deny_hash" text,
	"input_units" bigint DEFAULT 0 NOT NULL,
	"output_units" bigint DEFAULT 0 NOT NULL,
	"result" text,
	"error_code" text,
	"source_hash" text,
	"source_updated_at" bigint,
	"provenance" text,
	"parent_id" integer,
	"version" integer DEFAULT 1 NOT NULL,
	"published_comment_id" text,
	"published_by" integer,
	"published_at" bigint,
	"created_at" bigint NOT NULL,
	"started_at" bigint,
	"finished_at" bigint,
	CONSTRAINT "ai_analyses_status" CHECK ("ai_analyses"."status" IN ('queued','running','done','failed','cancelled','superseded')),
	CONSTRAINT "ai_analyses_trigger" CHECK ("ai_analyses"."trigger" IN ('assigned','manual','chat'))
);
--> statement-breakpoint
CREATE TABLE "ai_project_scopes" (
	"id" serial PRIMARY KEY NOT NULL,
	"tracker_type" text NOT NULL,
	"tracker_base" text NOT NULL,
	"project_key" text NOT NULL,
	"deny_globs" text DEFAULT '[]' NOT NULL,
	"addendum" text DEFAULT '' NOT NULL,
	"linked_projects" text DEFAULT '[]' NOT NULL,
	"created_by" integer,
	"updated_by" integer,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD CONSTRAINT "ai_analyses_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD CONSTRAINT "ai_analyses_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD CONSTRAINT "ai_analyses_scope_id_ai_project_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."ai_project_scopes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD CONSTRAINT "ai_analyses_parent_id_ai_analyses_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."ai_analyses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD CONSTRAINT "ai_analyses_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_project_scopes" ADD CONSTRAINT "ai_project_scopes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_project_scopes" ADD CONSTRAINT "ai_project_scopes_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_analyses_active" ON "ai_analyses" USING btree ("tracker_type","tracker_base","issue_remote_id") WHERE "ai_analyses"."status" IN ('queued','running');--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_issue" ON "ai_analyses" USING btree ("tracker_type","tracker_base","issue_remote_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_queue" ON "ai_analyses" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_requested_by" ON "ai_analyses" USING btree ("requested_by");--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_connection" ON "ai_analyses" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_scope" ON "ai_analyses" USING btree ("scope_id");--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_parent" ON "ai_analyses" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_published_by" ON "ai_analyses" USING btree ("published_by");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_project_scopes_project" ON "ai_project_scopes" USING btree ("tracker_type","tracker_base","project_key");--> statement-breakpoint
CREATE INDEX "idx_ai_project_scopes_created_by" ON "ai_project_scopes" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "idx_ai_project_scopes_updated_by" ON "ai_project_scopes" USING btree ("updated_by");
--> statement-breakpoint
-- Issue planning (docs/work/ai-layer.md D2): owners and IT admins may plan issues with their own
-- Claude Code on their desktop (localClaude), by hand. Only their roles' rows as batch 2 seeded
-- them: a row an administrator has already edited (updated_by set) is left as it is.
UPDATE "ai_user_policies"
  SET "modes" = CASE WHEN "modes"::jsonb ? 'localClaude' THEN "modes" ELSE ("modes"::jsonb || '["localClaude"]'::jsonb)::text END,
      "features" = jsonb_set("features"::jsonb, '{planning}', '{"allowed":true,"modes":["localClaude"]}'::jsonb)::text
  WHERE "updated_by" IS NULL
    AND "role_id" IN (SELECT "id" FROM "roles" WHERE "system" = 1 AND "key" IN ('owner', 'it-admin'));
