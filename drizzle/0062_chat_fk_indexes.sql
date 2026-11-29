CREATE INDEX "idx_chat_files_uploader" ON "chat_files" USING btree ("uploader_id");--> statement-breakpoint
CREATE INDEX "idx_chat_messages_reply_to" ON "chat_messages" USING btree ("reply_to_id");