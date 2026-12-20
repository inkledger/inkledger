CREATE INDEX "idx_ideas_source_item" ON "ideas" USING btree ("source_item_id") WHERE "ideas"."source_item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_ideas_promoted_item" ON "ideas" USING btree ("promoted_item_id") WHERE "ideas"."promoted_item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_issue_notes_item" ON "issue_notes" USING btree ("item_id") WHERE "issue_notes"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_mail_links_item" ON "mail_links" USING btree ("item_id") WHERE "mail_links"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_markdown_notes_item" ON "markdown_notes" USING btree ("item_id") WHERE "markdown_notes"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_notifications_item" ON "notifications" USING btree ("item_id") WHERE "notifications"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_outbox_item" ON "outbox" USING btree ("item_id") WHERE "outbox"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_pinboard_notes_item" ON "pinboard_notes" USING btree ("item_id") WHERE "pinboard_notes"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_planned_entries_item" ON "planned_entries" USING btree ("item_id") WHERE "planned_entries"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_timers_item" ON "timers" USING btree ("item_id") WHERE "timers"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_todos_item" ON "todos" USING btree ("item_id") WHERE "todos"."item_id" IS NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.inkledger_runs_follow_issue_key()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  -- A timer's runs and shares, an agent's tracking and activity follow an issue renamed in place
  -- (a Jira move, a repository renamed), as renameRuns/renameTracking/renameActivity do on a transfer.
  -- An open run already on the new key closes the old one there (one open run per timer).
  UPDATE "timer_runs" o SET "ended_at" = (extract(epoch FROM now()) * 1000)::bigint
    WHERE o."user_id" = NEW."user_id" AND o."connection_id" = NEW."connection_id" AND o."issue_key" = OLD."key" AND o."ended_at" IS NULL
      AND EXISTS (SELECT 1 FROM "timer_runs" n WHERE n."user_id" = NEW."user_id" AND n."connection_id" = NEW."connection_id" AND n."issue_key" = NEW."key" AND n."ended_at" IS NULL);
  UPDATE "timer_runs" SET "issue_key" = NEW."key" WHERE "user_id" = NEW."user_id" AND "connection_id" = NEW."connection_id" AND "issue_key" = OLD."key";
  UPDATE "timer_shares" SET "issue_key" = NEW."key" WHERE "user_id" = NEW."user_id" AND "connection_id" = NEW."connection_id" AND "issue_key" = OLD."key";
  DELETE FROM "agent_tracking" a WHERE a."user_id" = NEW."user_id" AND a."connection_id" = NEW."connection_id" AND a."issue_key" = OLD."key"
    AND EXISTS (SELECT 1 FROM "agent_tracking" b WHERE b."user_id" = a."user_id" AND b."connection_id" = a."connection_id" AND b."issue_key" = NEW."key" AND b."session_id" = a."session_id");
  UPDATE "agent_tracking" SET "issue_key" = NEW."key" WHERE "user_id" = NEW."user_id" AND "connection_id" = NEW."connection_id" AND "issue_key" = OLD."key";
  DELETE FROM "agent_activity" a WHERE a."user_id" = NEW."user_id" AND a."connection_id" = NEW."connection_id" AND a."issue_key" = OLD."key"
    AND EXISTS (SELECT 1 FROM "agent_activity" b WHERE b."user_id" = a."user_id" AND b."connection_id" = a."connection_id" AND b."issue_key" = NEW."key"
      AND b."session_hash" = a."session_hash" AND b."instance" = a."instance" AND b."seq" = a."seq" AND b."part" = a."part");
  UPDATE "agent_activity" SET "issue_key" = NEW."key" WHERE "user_id" = NEW."user_id" AND "connection_id" = NEW."connection_id" AND "issue_key" = OLD."key";
  RETURN NULL;
END $function$;--> statement-breakpoint
CREATE TRIGGER issues_runs_follow_key AFTER UPDATE OF key ON public.issues FOR EACH ROW WHEN (OLD.key IS DISTINCT FROM NEW.key) EXECUTE FUNCTION inkledger_runs_follow_issue_key();
