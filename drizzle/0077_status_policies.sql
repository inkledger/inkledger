CREATE TABLE "status_policies" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"team_id" integer,
	"tracker_type" text NOT NULL,
	"tracker_base" text NOT NULL,
	"project_key" text,
	"situation" text NOT NULL,
	"target_status_id" text NOT NULL,
	"target_status_name" text NOT NULL,
	"allow_backward" boolean DEFAULT false NOT NULL,
	"updated_by" integer,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "status_policies_one" CHECK (("status_policies"."user_id" IS NULL) <> ("status_policies"."team_id" IS NULL)),
	CONSTRAINT "status_policies_situation" CHECK ("status_policies"."situation" IN ('started','needsInfo','fixCommitted','fixPushed','inTest','verified','reopened','wontFix'))
);
--> statement-breakpoint
ALTER TABLE "status_policies" ADD CONSTRAINT "status_policies_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_policies" ADD CONSTRAINT "status_policies_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_policies" ADD CONSTRAINT "status_policies_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_status_policies" ON "status_policies" USING btree (coalesce("user_id", 0),coalesce("team_id", 0),"tracker_type","tracker_base",coalesce("project_key", ''),"situation");--> statement-breakpoint
CREATE INDEX "idx_status_policies_team" ON "status_policies" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "idx_status_policies_updated_by" ON "status_policies" USING btree ("updated_by");--> statement-breakpoint
-- manageTeamPolicies (contracts/accounts.ts): a team lead sets which status each situation moves
-- the team's issues to. Team leads get it for their teams; owners hold everything anyway.
UPDATE "roles" SET "permissions" = ("permissions"::jsonb || '["manageTeamPolicies"]'::jsonb)::text
  WHERE "system" = 1 AND "key" = 'team-lead' AND NOT ("permissions"::jsonb ? 'manageTeamPolicies');