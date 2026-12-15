ALTER TABLE "issue_work" DROP CONSTRAINT "issue_work_kind";--> statement-breakpoint
ALTER TABLE "issue_work" ADD COLUMN "batch" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_issue_work_assessment" ON "issue_work" USING btree ("tracker_type","tracker_base","remote_id","author_id",lower("batch")) WHERE "issue_work"."kind" = 'assessment';--> statement-breakpoint
ALTER TABLE "issue_work" ADD CONSTRAINT "issue_work_batch" CHECK (("issue_work"."kind" = 'assessment') = ("issue_work"."batch" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "issue_work" ADD CONSTRAINT "issue_work_kind" CHECK ("issue_work"."kind" IN ('plan','resolution','assessment'));