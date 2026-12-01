CREATE TABLE "followed_projects" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"connection_id" integer NOT NULL,
	"container_remote_id" text NOT NULL,
	"key" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"notify" integer DEFAULT 1 NOT NULL,
	"areas_set" integer DEFAULT 0 NOT NULL,
	"checkpoint" text,
	"first_read_at" bigint,
	"corrected_at" bigint,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_issues" (
	"id" serial PRIMARY KEY NOT NULL,
	"follow_id" integer NOT NULL,
	"remote_id" text NOT NULL,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"url" text NOT NULL,
	"status_id" text NOT NULL,
	"status_name" text NOT NULL,
	"category" text NOT NULL,
	"issue_type" text DEFAULT '' NOT NULL,
	"priority" text,
	"assignee_name" text,
	"reporter_name" text,
	"remote_created_at" bigint,
	"remote_updated_at" bigint,
	"status_changed_at" bigint,
	"noticed_at" bigint,
	"read_at" bigint,
	"handled_at" bigint,
	"hidden_status" text,
	"hidden_at" bigint,
	"synced_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_status_areas" (
	"follow_id" integer NOT NULL,
	"status_key" text NOT NULL,
	"status_name" text NOT NULL,
	"area" text NOT NULL,
	CONSTRAINT "project_status_areas_follow_id_status_key_pk" PRIMARY KEY("follow_id","status_key"),
	CONSTRAINT "project_status_areas_area" CHECK ("project_status_areas"."area" IN ('parked', 'active', 'completed'))
);
--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "followed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "followed_at" bigint;--> statement-breakpoint
ALTER TABLE "followed_projects" ADD CONSTRAINT "followed_projects_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followed_projects" ADD CONSTRAINT "followed_projects_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_issues" ADD CONSTRAINT "project_issues_follow_id_followed_projects_id_fk" FOREIGN KEY ("follow_id") REFERENCES "public"."followed_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_status_areas" ADD CONSTRAINT "project_status_areas_follow_id_followed_projects_id_fk" FOREIGN KEY ("follow_id") REFERENCES "public"."followed_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_followed_projects" ON "followed_projects" USING btree ("user_id","connection_id","container_remote_id");--> statement-breakpoint
CREATE INDEX "idx_followed_projects_connection" ON "followed_projects" USING btree ("connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_issues_remote" ON "project_issues" USING btree ("follow_id","remote_id");--> statement-breakpoint
CREATE INDEX "idx_project_issues_follow_noticed" ON "project_issues" USING btree ("follow_id","noticed_at");