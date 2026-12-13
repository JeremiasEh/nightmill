ALTER TABLE "tasks" ADD COLUMN "seen" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "problem" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "cause" jsonb;