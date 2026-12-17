CREATE TABLE "device_login_flows" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"user_id" integer NOT NULL,
	"secret_enc" text NOT NULL,
	"interval_ms" integer NOT NULL,
	"next_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_leases" (
	"name" text PRIMARY KEY NOT NULL,
	"holder" text NOT NULL,
	"until" bigint NOT NULL,
	"beat_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"name" text NOT NULL,
	"key" text NOT NULL,
	"count" integer NOT NULL,
	"reset_at" bigint NOT NULL,
	CONSTRAINT "rate_limits_name_key_pk" PRIMARY KEY("name","key")
);
--> statement-breakpoint
CREATE TABLE "sso_test_results" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"provider_id" integer NOT NULL,
	"at" bigint NOT NULL,
	"result" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD COLUMN "progress" text;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD COLUMN "progress_at" bigint;--> statement-breakpoint
ALTER TABLE "device_login_flows" ADD CONSTRAINT "device_login_flows_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_test_results" ADD CONSTRAINT "sso_test_results_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_test_results" ADD CONSTRAINT "sso_test_results_provider_id_identity_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."identity_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_device_login_flows_user" ON "device_login_flows" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_device_login_flows_expires" ON "device_login_flows" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_rate_limits_reset" ON "rate_limits" USING btree ("reset_at");