CREATE TABLE "questionnaire_answers" (
	"questionnaire_id" uuid NOT NULL,
	"field_id" text NOT NULL,
	"value" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"answered_by" integer,
	"answered_at" bigint NOT NULL,
	CONSTRAINT "questionnaire_answers_questionnaire_id_field_id_pk" PRIMARY KEY("questionnaire_id","field_id")
);
--> statement-breakpoint
CREATE TABLE "questionnaires" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tracker_type" text NOT NULL,
	"tracker_base" text NOT NULL,
	"remote_id" text NOT NULL,
	"issue_key" text NOT NULL,
	"definition" text NOT NULL,
	"definition_revision" integer DEFAULT 1 NOT NULL,
	"author_id" integer,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "questionnaire_answers" ADD CONSTRAINT "questionnaire_answers_questionnaire_id_questionnaires_id_fk" FOREIGN KEY ("questionnaire_id") REFERENCES "public"."questionnaires"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questionnaire_answers" ADD CONSTRAINT "questionnaire_answers_answered_by_users_id_fk" FOREIGN KEY ("answered_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questionnaires" ADD CONSTRAINT "questionnaires_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_questionnaire_answers_by" ON "questionnaire_answers" USING btree ("answered_by");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_questionnaires_issue" ON "questionnaires" USING btree ("tracker_type","tracker_base","remote_id");--> statement-breakpoint
CREATE INDEX "idx_questionnaires_author" ON "questionnaires" USING btree ("author_id");