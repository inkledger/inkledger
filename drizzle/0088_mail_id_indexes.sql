CREATE INDEX "idx_ideas_mail" ON "ideas" USING btree ("mail_id") WHERE "ideas"."mail_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_pinboard_notes_mail" ON "pinboard_notes" USING btree ("mail_id") WHERE "pinboard_notes"."mail_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_todos_mail" ON "todos" USING btree ("mail_id") WHERE "todos"."mail_id" IS NOT NULL;