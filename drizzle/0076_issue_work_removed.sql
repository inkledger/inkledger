CREATE TABLE "issue_work_removed" (
	"user_id" integer NOT NULL,
	"tracker_type" text NOT NULL,
	"tracker_base" text NOT NULL,
	"remote_id" text NOT NULL,
	"kind" text NOT NULL,
	"original_number" integer NOT NULL,
	"removed_at" bigint NOT NULL,
	CONSTRAINT "issue_work_removed_user_id_tracker_type_tracker_base_remote_id_kind_original_number_pk" PRIMARY KEY("user_id","tracker_type","tracker_base","remote_id","kind","original_number"),
	CONSTRAINT "issue_work_removed_kind" CHECK ("issue_work_removed"."kind" IN ('plan','resolution'))
);
--> statement-breakpoint
ALTER TABLE "issue_work_removed" ADD CONSTRAINT "issue_work_removed_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;