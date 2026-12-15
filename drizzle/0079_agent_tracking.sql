CREATE TABLE "agent_tracking" (
	"user_id" integer NOT NULL,
	"connection_id" integer NOT NULL,
	"issue_key" text NOT NULL,
	"session_id" text NOT NULL,
	"key_id" integer NOT NULL,
	"project" text DEFAULT '' NOT NULL,
	"started_at" bigint NOT NULL,
	"last_seen" bigint NOT NULL,
	CONSTRAINT "agent_tracking_user_id_connection_id_issue_key_session_id_pk" PRIMARY KEY("user_id","connection_id","issue_key","session_id")
);
--> statement-breakpoint
ALTER TABLE "agent_tracking" ADD CONSTRAINT "agent_tracking_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tracking" ADD CONSTRAINT "agent_tracking_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tracking" ADD CONSTRAINT "agent_tracking_key_id_agent_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."agent_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_tracking_connection" ON "agent_tracking" USING btree ("connection_id");--> statement-breakpoint
CREATE INDEX "idx_agent_tracking_key" ON "agent_tracking" USING btree ("key_id");