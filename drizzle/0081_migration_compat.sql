CREATE TABLE "migration_compat" (
	"tag" text PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"created_at" bigint NOT NULL,
	"compatible" boolean NOT NULL
);
