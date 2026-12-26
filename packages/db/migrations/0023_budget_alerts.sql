CREATE TABLE "budget_alerts" (
	"scope" text NOT NULL,
	"period" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"percent" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_alerts_scope_period_period_start_percent_pk" PRIMARY KEY("scope","period","period_start","percent"),
	CONSTRAINT "budget_alerts_period" CHECK ("budget_alerts"."period" in ('day', 'month'))
);
