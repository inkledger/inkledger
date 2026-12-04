CREATE TABLE "ai_org_key_users" (
	"user_id" integer PRIMARY KEY NOT NULL,
	"org_key_id" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_org_keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"sealed_key" text NOT NULL,
	"key_last4" text NOT NULL,
	"monthly_unit_cap" bigint,
	"disabled" boolean DEFAULT false NOT NULL,
	"key_verified_at" bigint,
	"created_by" integer,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_usage_daily" (
	"id" serial PRIMARY KEY NOT NULL,
	"day" text NOT NULL,
	"user_id" integer NOT NULL,
	"feature" text NOT NULL,
	"provider" text NOT NULL,
	"paid_by" text NOT NULL,
	"org_key_id" integer DEFAULT 0 NOT NULL,
	"runs" integer DEFAULT 0 NOT NULL,
	"input_units" bigint DEFAULT 0 NOT NULL,
	"output_units" bigint DEFAULT 0 NOT NULL,
	"reserved_units" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_user_settings" ADD COLUMN "sealed_key" text;--> statement-breakpoint
ALTER TABLE "ai_user_settings" ADD COLUMN "key_last4" text;--> statement-breakpoint
ALTER TABLE "ai_user_settings" ADD COLUMN "key_verified_at" bigint;--> statement-breakpoint
ALTER TABLE "ai_org_key_users" ADD CONSTRAINT "ai_org_key_users_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_org_key_users" ADD CONSTRAINT "ai_org_key_users_org_key_id_ai_org_keys_id_fk" FOREIGN KEY ("org_key_id") REFERENCES "public"."ai_org_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_org_keys" ADD CONSTRAINT "ai_org_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_usage_daily" ADD CONSTRAINT "ai_usage_daily_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_ai_org_key_users_key" ON "ai_org_key_users" USING btree ("org_key_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_org_keys_name" ON "ai_org_keys" USING btree ("name");--> statement-breakpoint
CREATE INDEX "idx_ai_org_keys_created_by" ON "ai_org_keys" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_usage_daily" ON "ai_usage_daily" USING btree ("day","user_id","feature","provider","paid_by","org_key_id");--> statement-breakpoint
CREATE INDEX "idx_ai_usage_daily_user" ON "ai_usage_daily" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_ai_usage_daily_key" ON "ai_usage_daily" USING btree ("org_key_id","day");--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD CONSTRAINT "ai_analyses_org_key_id_ai_org_keys_id_fk" FOREIGN KEY ("org_key_id") REFERENCES "public"."ai_org_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_org_key" ON "ai_analyses" USING btree ("org_key_id");