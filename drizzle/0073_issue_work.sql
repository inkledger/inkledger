CREATE TABLE "issue_work" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tracker_type" text NOT NULL,
	"tracker_base" text NOT NULL,
	"remote_id" text NOT NULL,
	"issue_key" text NOT NULL,
	"kind" text NOT NULL,
	"number" integer NOT NULL,
	"author_id" integer,
	"status" text NOT NULL,
	"implemented" boolean DEFAULT false NOT NULL,
	"relation" text DEFAULT 'unclassified' NOT NULL,
	"revision_of" uuid,
	"superseded_by" uuid,
	"plan_id" uuid,
	"topic" text DEFAULT '' NOT NULL,
	"tags" text DEFAULT '[]' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"revision_reason" text DEFAULT '' NOT NULL,
	"plan_text" text DEFAULT '' NOT NULL,
	"sections" text DEFAULT '{}' NOT NULL,
	"updates" text DEFAULT '[]' NOT NULL,
	"commits" text DEFAULT '[]' NOT NULL,
	"session_id" text,
	"session_title" text,
	"project" text,
	"source_id" text,
	"hash" text,
	"original_number" integer,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "issue_work_kind" CHECK ("issue_work"."kind" IN ('plan','resolution')),
	CONSTRAINT "issue_work_status" CHECK ("issue_work"."status" IN ('pending','approved','done','superseded')),
	CONSTRAINT "issue_work_relation" CHECK ("issue_work"."relation" IN ('new','revision','unclassified'))
);
--> statement-breakpoint
CREATE TABLE "issue_work_issues" (
	"tracker_type" text NOT NULL,
	"tracker_base" text NOT NULL,
	"remote_id" text NOT NULL,
	"issue_key" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"related" text DEFAULT '[]' NOT NULL,
	"verified_at" bigint,
	"updated_by" integer,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "issue_work_issues_tracker_type_tracker_base_remote_id_pk" PRIMARY KEY("tracker_type","tracker_base","remote_id")
);
--> statement-breakpoint
CREATE TABLE "issue_work_tags" (
	"team_id" integer NOT NULL,
	"tag" text NOT NULL,
	"meaning" text DEFAULT '' NOT NULL,
	"created_by" integer,
	"created_at" bigint NOT NULL,
	CONSTRAINT "issue_work_tags_team_id_tag_pk" PRIMARY KEY("team_id","tag")
);
--> statement-breakpoint
ALTER TABLE "issue_work" ADD CONSTRAINT "issue_work_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_work" ADD CONSTRAINT "issue_work_revision_of_issue_work_id_fk" FOREIGN KEY ("revision_of") REFERENCES "public"."issue_work"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_work" ADD CONSTRAINT "issue_work_superseded_by_issue_work_id_fk" FOREIGN KEY ("superseded_by") REFERENCES "public"."issue_work"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_work" ADD CONSTRAINT "issue_work_plan_id_issue_work_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."issue_work"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_work_issues" ADD CONSTRAINT "issue_work_issues_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_work_tags" ADD CONSTRAINT "issue_work_tags_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_work_tags" ADD CONSTRAINT "issue_work_tags_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_issue_work_number" ON "issue_work" USING btree ("tracker_type","tracker_base","remote_id","kind","number");--> statement-breakpoint
CREATE INDEX "idx_issue_work_author" ON "issue_work" USING btree ("author_id");--> statement-breakpoint
CREATE INDEX "idx_issue_work_status" ON "issue_work" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_issue_work_updated" ON "issue_work" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "idx_issue_work_revision_of" ON "issue_work" USING btree ("revision_of");--> statement-breakpoint
CREATE INDEX "idx_issue_work_superseded_by" ON "issue_work" USING btree ("superseded_by");--> statement-breakpoint
CREATE INDEX "idx_issue_work_plan" ON "issue_work" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "idx_issue_work_issues_updated_by" ON "issue_work_issues" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "idx_issue_work_tags_created_by" ON "issue_work_tags" USING btree ("created_by");