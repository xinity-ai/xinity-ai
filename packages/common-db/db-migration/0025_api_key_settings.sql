DROP INDEX "call_data"."usage_event_api_key_id_idx";--> statement-breakpoint
ALTER TABLE "ai_api_key" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_api_key" ADD COLUMN "settings" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "usage_event_api_key_id_created_at_idx" ON "call_data"."usage_event" USING btree ("api_key_id","created_at");