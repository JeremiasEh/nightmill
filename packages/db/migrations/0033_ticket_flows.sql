CREATE TABLE "ticket_flows" (
	"ticket_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"flow" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ticket_flows" ADD CONSTRAINT "ticket_flows_ticket_fk" FOREIGN KEY ("ticket_id","org_id") REFERENCES "public"."tickets"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- A ticket's flow is part of its record, as its events are: written once, never changed.
CREATE TRIGGER "ticket_flows_append_only"
  BEFORE UPDATE OR DELETE ON "ticket_flows"
  FOR EACH ROW EXECUTE FUNCTION "nightmill_reject_modification"();
--> statement-breakpoint
CREATE TRIGGER "ticket_flows_no_truncate"
  BEFORE TRUNCATE ON "ticket_flows"
  FOR EACH STATEMENT EXECUTE FUNCTION "nightmill_reject_modification"();
