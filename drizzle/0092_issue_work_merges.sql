CREATE TABLE "issue_work_merges" (
	"plan_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	CONSTRAINT "issue_work_merges_plan_id_source_id_pk" PRIMARY KEY("plan_id","source_id")
);
--> statement-breakpoint
ALTER TABLE "issue_work_merges" ADD CONSTRAINT "issue_work_merges_plan_id_issue_work_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."issue_work"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_work_merges" ADD CONSTRAINT "issue_work_merges_source_id_issue_work_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."issue_work"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_issue_work_merges_source" ON "issue_work_merges" USING btree ("source_id");