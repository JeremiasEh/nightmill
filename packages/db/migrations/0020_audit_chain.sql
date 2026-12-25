-- The audit log as a hash chain: each entry's hash covers the hash before it,
-- so an entry changed, removed or put in afterwards breaks the chain from there.
CREATE FUNCTION "nightmill_audit_digest"(
  previous text, seq bigint, actor text, action text, subject text, details jsonb, at timestamptz
) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(
    jsonb_build_array(previous, seq, actor, action, subject, details,
      (extract(epoch FROM at) * 1000000)::bigint)::text,
    'UTF8')), 'hex')
$$;
--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "seq" bigint;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "hash" text;--> statement-breakpoint
-- The entries there are already, in the order they came.
ALTER TABLE "audit_events" DISABLE TRIGGER "audit_events_append_only";--> statement-breakpoint
DO $$
DECLARE
  entry record;
  chained text := '';
  n bigint := 0;
BEGIN
  FOR entry IN SELECT * FROM "audit_events" ORDER BY id LOOP
    n := n + 1;
    chained := nightmill_audit_digest(chained, n, entry.actor_name, entry.action, entry.subject, entry.details, entry.created_at);
    UPDATE "audit_events" SET seq = n, hash = chained WHERE id = entry.id;
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "audit_events" ENABLE TRIGGER "audit_events_append_only";--> statement-breakpoint
ALTER TABLE "audit_events" ALTER COLUMN "seq" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_events" ALTER COLUMN "hash" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_seq_unique" UNIQUE("seq");--> statement-breakpoint
-- New entries one at a time, each after the last one committed, whatever the inserting code says.
CREATE FUNCTION "nightmill_audit_chain"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  last_seq bigint;
  last_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(7080, 24);
  SELECT seq, hash INTO last_seq, last_hash FROM "audit_events" ORDER BY seq DESC LIMIT 1;
  NEW.seq := coalesce(last_seq, 0) + 1;
  NEW.hash := nightmill_audit_digest(coalesce(last_hash, ''), NEW.seq, NEW.actor_name, NEW.action, NEW.subject, NEW.details, NEW.created_at);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "audit_events_chain"
  BEFORE INSERT ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "nightmill_audit_chain"();
