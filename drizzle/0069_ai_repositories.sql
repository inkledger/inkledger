CREATE TABLE "ai_repositories" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 22 NOT NULL,
	"branch" text,
	"sealed_private_key" text NOT NULL,
	"public_key" text NOT NULL,
	"key_fingerprint" text NOT NULL,
	"host_key" text,
	"host_key_fingerprint" text,
	"host_key_confirmed_at" bigint,
	"host_key_confirmed_by" integer,
	"status" text DEFAULT 'new' NOT NULL,
	"last_commit" text,
	"last_fetch_at" bigint,
	"error_code" text,
	"created_by" integer,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "ai_repositories_status" CHECK ("ai_repositories"."status" IN ('new','ok','failed','hostKeyChanged'))
);
--> statement-breakpoint
CREATE TABLE "ai_scope_repositories" (
	"scope_id" integer NOT NULL,
	"repository_id" integer NOT NULL,
	CONSTRAINT "ai_scope_repositories_scope_id_repository_id_pk" PRIMARY KEY("scope_id","repository_id")
);
--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD COLUMN "reserved_units" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD COLUMN "reserved_day" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD CONSTRAINT "ai_repositories_host_key_confirmed_by_users_id_fk" FOREIGN KEY ("host_key_confirmed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD CONSTRAINT "ai_repositories_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_scope_repositories" ADD CONSTRAINT "ai_scope_repositories_scope_id_ai_project_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."ai_project_scopes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_scope_repositories" ADD CONSTRAINT "ai_scope_repositories_repository_id_ai_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."ai_repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_repositories_name" ON "ai_repositories" USING btree ("name");--> statement-breakpoint
CREATE INDEX "idx_ai_repositories_created_by" ON "ai_repositories" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "idx_ai_repositories_confirmed_by" ON "ai_repositories" USING btree ("host_key_confirmed_by");--> statement-breakpoint
CREATE INDEX "idx_ai_scope_repositories_repo" ON "ai_scope_repositories" USING btree ("repository_id");