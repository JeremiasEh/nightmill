ALTER TABLE "runs" ADD COLUMN "input" jsonb;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "replay" jsonb;--> statement-breakpoint
CREATE INDEX "tickets_project_id_replay_idx" ON "tickets" USING btree ("project_id","created_at") WHERE "tickets"."replay" is not null;