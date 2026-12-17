CREATE TABLE "server_processes" (
	"instance" text PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"version" text NOT NULL,
	"build" text,
	"commit" text,
	"host" text NOT NULL,
	"pid" integer NOT NULL,
	"started_at" bigint NOT NULL,
	"seen_at" bigint NOT NULL,
	"public_url" text,
	"bus" text NOT NULL,
	"pool_total" integer,
	"pool_in_use" integer,
	"sync_beat_at" bigint
);
--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "cluster_in_menu" integer DEFAULT 0 NOT NULL;