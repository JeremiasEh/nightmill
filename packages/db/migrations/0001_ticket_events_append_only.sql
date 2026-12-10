-- ticket_events is the audit trail and the source for crash recovery:
-- rows may be inserted, never changed or removed.
CREATE FUNCTION "nightmill_reject_modification"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on table "%" is not allowed: it is append-only', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "ticket_events_append_only"
  BEFORE UPDATE OR DELETE ON "ticket_events"
  FOR EACH ROW EXECUTE FUNCTION "nightmill_reject_modification"();
--> statement-breakpoint
CREATE TRIGGER "ticket_events_no_truncate"
  BEFORE TRUNCATE ON "ticket_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "nightmill_reject_modification"();
