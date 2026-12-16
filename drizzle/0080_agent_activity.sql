CREATE TABLE "agent_activity" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"connection_id" integer NOT NULL,
	"issue_key" text NOT NULL,
	"session_hash" text NOT NULL,
	"instance" text NOT NULL,
	"seq" integer NOT NULL,
	"part" integer DEFAULT 0 NOT NULL,
	"started_at" bigint NOT NULL,
	"ended_at" bigint NOT NULL,
	"bucket" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "agent_activity_bucket" CHECK ("agent_activity"."bucket" IN ('you', 'following', 'testing', 'waiting', 'elsewhere', 'idle', 'unknown')),
	CONSTRAINT "agent_activity_span" CHECK ("agent_activity"."ended_at" > "agent_activity"."started_at")
);
--> statement-breakpoint
CREATE TABLE "agent_activity_apps" (
	"user_id" integer NOT NULL,
	"app_id" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"testing" integer DEFAULT 0 NOT NULL,
	"seen_at" bigint NOT NULL,
	CONSTRAINT "agent_activity_apps_user_id_app_id_pk" PRIMARY KEY("user_id","app_id")
);
--> statement-breakpoint
CREATE TABLE "agent_activity_viewers" (
	"user_id" integer NOT NULL,
	"viewer_id" integer,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "agent_activity" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_activity" ADD CONSTRAINT "agent_activity_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_activity" ADD CONSTRAINT "agent_activity_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_activity_apps" ADD CONSTRAINT "agent_activity_apps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_activity_viewers" ADD CONSTRAINT "agent_activity_viewers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_activity_viewers" ADD CONSTRAINT "agent_activity_viewers_viewer_id_users_id_fk" FOREIGN KEY ("viewer_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_activity_piece" ON "agent_activity" USING btree ("user_id","session_hash","instance","seq","connection_id","issue_key","part");--> statement-breakpoint
CREATE INDEX "idx_agent_activity_user_start" ON "agent_activity" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_agent_activity_issue" ON "agent_activity" USING btree ("user_id","connection_id","issue_key");--> statement-breakpoint
CREATE INDEX "idx_agent_activity_connection" ON "agent_activity" USING btree ("connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_activity_viewers" ON "agent_activity_viewers" USING btree ("user_id","viewer_id");--> statement-breakpoint
CREATE INDEX "idx_agent_activity_viewers_viewer" ON "agent_activity_viewers" USING btree ("viewer_id");