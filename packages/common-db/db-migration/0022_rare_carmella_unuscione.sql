ALTER TYPE "public"."deployment_type" ADD VALUE 'external';--> statement-breakpoint
CREATE TABLE "deployment_external_credential" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"external_id" uuid NOT NULL,
	"label" text NOT NULL,
	"sealed_key" text,
	"key_hint" text NOT NULL,
	"last_failure" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "deployment_external_credential_key_check" CHECK (("deployment_external_credential"."deleted_at" IS NULL) = ("deployment_external_credential"."sealed_key" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "deployment_external" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection" jsonb NOT NULL,
	"model" text NOT NULL,
	"metadata" jsonb NOT NULL,
	"balancing" jsonb DEFAULT '{"type":"round-robin","version":1}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deployment" DROP CONSTRAINT "deployment_type_row_check";--> statement-breakpoint
ALTER TABLE "call_data"."usage_event" ADD COLUMN "credential_id" uuid;--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN "external_id" uuid;--> statement-breakpoint
ALTER TABLE "deployment_external_credential" ADD CONSTRAINT "deployment_external_credential_external_id_deployment_external_id_fk" FOREIGN KEY ("external_id") REFERENCES "public"."deployment_external"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deployment_external_credential_external_id_label_idx" ON "deployment_external_credential" USING btree ("external_id","label") WHERE "deployment_external_credential"."deleted_at" IS NULL;--> statement-breakpoint
ALTER TABLE "call_data"."usage_event" ADD CONSTRAINT "usage_event_credential_id_deployment_external_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."deployment_external_credential"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment" ADD CONSTRAINT "deployment_external_id_deployment_external_id_fk" FOREIGN KEY ("external_id") REFERENCES "public"."deployment_external"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_event_credential_id_created_at_idx" ON "call_data"."usage_event" USING btree ("credential_id","created_at") WHERE "call_data"."usage_event"."credential_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "deployment_external_id_idx" ON "deployment" USING btree ("external_id");--> statement-breakpoint
ALTER TABLE "deployment" ADD CONSTRAINT "deployment_type_row_check" CHECK (num_nonnulls("deployment"."legacy_id", "deployment"."managed_id", "deployment"."canary_id", "deployment"."external_id") = 1 AND CASE "deployment"."type"
    WHEN 'legacy' THEN "deployment"."legacy_id" IS NOT NULL
    WHEN 'managed' THEN "deployment"."managed_id" IS NOT NULL
    WHEN 'canary' THEN "deployment"."canary_id" IS NOT NULL
    WHEN 'external' THEN "deployment"."external_id" IS NOT NULL
    ELSE false
  END);