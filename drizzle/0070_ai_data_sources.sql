CREATE TABLE "ai_data_sources" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 5432 NOT NULL,
	"database" text NOT NULL,
	"login" text NOT NULL,
	"sealed_password" text NOT NULL,
	"ssl_mode" text DEFAULT 'verify-full' NOT NULL,
	"ca_cert" text,
	"allow_tables" text DEFAULT '[]' NOT NULL,
	"deny_tables" text DEFAULT '[]' NOT NULL,
	"masked_columns" text DEFAULT '[]' NOT NULL,
	"rows_enabled" boolean DEFAULT false NOT NULL,
	"row_cap" integer DEFAULT 100 NOT NULL,
	"statement_timeout_ms" integer DEFAULT 5000 NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"check_report" text,
	"checked_at" bigint,
	"error_code" text,
	"created_by" integer,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "ai_data_sources_status" CHECK ("ai_data_sources"."status" IN ('new','ok','unsafe','failed')),
	CONSTRAINT "ai_data_sources_ssl_mode" CHECK ("ai_data_sources"."ssl_mode" IN ('verify-full','require','disable')),
	CONSTRAINT "ai_data_sources_row_cap" CHECK ("ai_data_sources"."row_cap" BETWEEN 1 AND 500),
	CONSTRAINT "ai_data_sources_statement_timeout" CHECK ("ai_data_sources"."statement_timeout_ms" BETWEEN 100 AND 30000)
);
--> statement-breakpoint
CREATE TABLE "ai_scope_data_sources" (
	"scope_id" integer NOT NULL,
	"data_source_id" integer NOT NULL,
	CONSTRAINT "ai_scope_data_sources_scope_id_data_source_id_pk" PRIMARY KEY("scope_id","data_source_id")
);
--> statement-breakpoint
ALTER TABLE "ai_data_sources" ADD CONSTRAINT "ai_data_sources_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_scope_data_sources" ADD CONSTRAINT "ai_scope_data_sources_scope_id_ai_project_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."ai_project_scopes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_scope_data_sources" ADD CONSTRAINT "ai_scope_data_sources_data_source_id_ai_data_sources_id_fk" FOREIGN KEY ("data_source_id") REFERENCES "public"."ai_data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_data_sources_name" ON "ai_data_sources" USING btree ("name");--> statement-breakpoint
CREATE INDEX "idx_ai_data_sources_created_by" ON "ai_data_sources" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "idx_ai_scope_data_sources_source" ON "ai_scope_data_sources" USING btree ("data_source_id");