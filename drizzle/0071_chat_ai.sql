ALTER TABLE "ai_analyses" ADD COLUMN "chat_thread_id" integer;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD COLUMN "chat_message_id" integer;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "author_kind" text DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "ai_line" text;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "ai_run_id" integer;--> statement-breakpoint
ALTER TABLE "chat_threads" ADD COLUMN "ai_since" bigint;--> statement-breakpoint
ALTER TABLE "chat_threads" ADD COLUMN "ai_host_id" integer;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD CONSTRAINT "ai_analyses_chat_thread_id_chat_threads_id_fk" FOREIGN KEY ("chat_thread_id") REFERENCES "public"."chat_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analyses" ADD CONSTRAINT "ai_analyses_chat_message_id_chat_messages_id_fk" FOREIGN KEY ("chat_message_id") REFERENCES "public"."chat_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_ai_run_id_ai_analyses_id_fk" FOREIGN KEY ("ai_run_id") REFERENCES "public"."ai_analyses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_threads" ADD CONSTRAINT "chat_threads_ai_host_id_users_id_fk" FOREIGN KEY ("ai_host_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_chat_thread" ON "ai_analyses" USING btree ("chat_thread_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_ai_analyses_chat_message" ON "ai_analyses" USING btree ("chat_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_chat_messages_ai_run" ON "chat_messages" USING btree ("ai_run_id");--> statement-breakpoint
CREATE INDEX "idx_chat_threads_ai_host" ON "chat_threads" USING btree ("ai_host_id");--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_author_kind" CHECK ("chat_messages"."author_kind" IN ('person', 'ai'));