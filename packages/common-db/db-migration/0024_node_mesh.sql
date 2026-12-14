CREATE TABLE "node_mesh_link" (
	"node_id" uuid NOT NULL,
	"peer_id" uuid NOT NULL,
	"reachable_since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "node_mesh_link_node_id_peer_id_pk" PRIMARY KEY("node_id","peer_id")
);
--> statement-breakpoint
ALTER TABLE "ai_node" ADD COLUMN "mesh" jsonb;--> statement-breakpoint
ALTER TABLE "node_mesh_link" ADD CONSTRAINT "node_mesh_link_node_id_ai_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."ai_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_mesh_link" ADD CONSTRAINT "node_mesh_link_peer_id_ai_node_id_fk" FOREIGN KEY ("peer_id") REFERENCES "public"."ai_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "node_mesh_link_peer_id_idx" ON "node_mesh_link" USING btree ("peer_id");