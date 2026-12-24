CREATE TABLE "stops" (
	"scope" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"reason" text NOT NULL,
	"stopped_by_id" uuid,
	"stopped_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stops_scope_name_pk" PRIMARY KEY("scope","name"),
	CONSTRAINT "stops_scope" CHECK ("stops"."scope" in ('instance', 'group', 'project')),
	CONSTRAINT "stops_instance_unnamed" CHECK (("stops"."scope" = 'instance') = ("stops"."name" = ''))
);
--> statement-breakpoint
ALTER TABLE "stops" ADD CONSTRAINT "stops_stopped_by_id_users_id_fk" FOREIGN KEY ("stopped_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;