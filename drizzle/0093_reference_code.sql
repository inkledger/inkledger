CREATE TABLE "code_reads" (
	"user_id" integer NOT NULL,
	"repository_id" integer NOT NULL,
	"day" text NOT NULL,
	CONSTRAINT "code_reads_user_id_repository_id_day_pk" PRIMARY KEY("user_id","repository_id","day")
);
--> statement-breakpoint
CREATE TABLE "code_repository_access" (
	"id" serial PRIMARY KEY NOT NULL,
	"repository_id" integer NOT NULL,
	"role_id" integer,
	"team_id" integer,
	CONSTRAINT "code_repository_access_one" CHECK (("code_repository_access"."role_id" IS NULL) <> ("code_repository_access"."team_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "ready_commit" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "ready_at" bigint;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "ready_branch" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "checked_at" bigint;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "copy_error" text;--> statement-breakpoint
ALTER TABLE "ai_user_settings" ADD COLUMN "read_repositories" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "code_reads" ADD CONSTRAINT "code_reads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_reads" ADD CONSTRAINT "code_reads_repository_id_ai_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."ai_repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_repository_access" ADD CONSTRAINT "code_repository_access_repository_id_ai_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."ai_repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_repository_access" ADD CONSTRAINT "code_repository_access_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_repository_access" ADD CONSTRAINT "code_repository_access_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_code_reads_repository" ON "code_reads" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "idx_code_reads_day" ON "code_reads" USING btree ("day");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_code_repository_access" ON "code_repository_access" USING btree ("repository_id",coalesce("role_id", 0),coalesce("team_id", 0));--> statement-breakpoint
CREATE INDEX "idx_code_repository_access_role" ON "code_repository_access" USING btree ("role_id");--> statement-breakpoint
CREATE INDEX "idx_code_repository_access_team" ON "code_repository_access" USING btree ("team_id");