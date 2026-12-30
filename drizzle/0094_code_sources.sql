ALTER TABLE "ai_repositories" ADD COLUMN "source_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "accepted_commit" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "deny_globs" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "readers_url" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "access_kind" text DEFAULT 'ssh' NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "access_user" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "sealed_secret" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "secret_version" text;--> statement-breakpoint
ALTER TABLE "ai_repositories" ADD COLUMN "ca_certificate" text;