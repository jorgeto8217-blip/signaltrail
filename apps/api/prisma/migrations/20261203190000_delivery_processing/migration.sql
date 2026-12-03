-- Normalization state for stored webhook deliveries. The table doubles as the
-- worker's durable queue: a delivery is pending until the worker settles it,
-- and settling stores the event and the final status in one transaction.
ALTER TABLE "webhook_deliveries"
    ADD COLUMN "processing_status" TEXT NOT NULL DEFAULT 'pending',
    ADD COLUMN "processing_attempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "processed_at" TIMESTAMPTZ(3),
    ADD COLUMN "processing_note" TEXT,
    ADD COLUMN "event_id" TEXT,
    ADD COLUMN "retry_after" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "webhook_deliveries_processing_status_received_at_id_idx" ON "webhook_deliveries"("processing_status", "received_at", "id");

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_processing_status_known"
  CHECK ("processing_status" IN ('pending', 'normalized', 'duplicate', 'ignored', 'failed'));
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_processing_attempts_non_negative"
  CHECK ("processing_attempts" >= 0);
-- A settled delivery records when; a pending one has not settled.
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_processed_at_when_settled"
  CHECK (("processing_status" = 'pending') = ("processed_at" IS NULL));
-- Exactly the deliveries that produced or repeated an event name it.
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event_id_when_normalized"
  CHECK (("processing_status" IN ('normalized', 'duplicate')) = ("event_id" IS NOT NULL));
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event_id_format"
  CHECK ("event_id" IS NULL OR "event_id" ~ '^evt_[a-z0-9_]{1,64}$');
-- Ignored and failed deliveries always say why.
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_note_when_skipped"
  CHECK ("processing_status" NOT IN ('ignored', 'failed') OR "processing_note" IS NOT NULL);
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_processing_note_length"
  CHECK ("processing_note" IS NULL OR char_length("processing_note") BETWEEN 1 AND 500);
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_retry_only_when_pending"
  CHECK ("processing_status" = 'pending' OR "retry_after" IS NULL);

-- Received content stays immutable and the redelivery counters only move
-- forwards (as before); in addition a settled status is final and the
-- attempt counter never goes back.
CREATE OR REPLACE FUNCTION "webhook_deliveries_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."workspace_id" IS DISTINCT FROM OLD."workspace_id"
     OR NEW."repository_id" IS DISTINCT FROM OLD."repository_id"
     OR NEW."delivery_id" IS DISTINCT FROM OLD."delivery_id"
     OR NEW."event" IS DISTINCT FROM OLD."event"
     OR NEW."action" IS DISTINCT FROM OLD."action"
     OR NEW."payload" IS DISTINCT FROM OLD."payload"
     OR NEW."payload_sha256" IS DISTINCT FROM OLD."payload_sha256"
     OR NEW."received_at" IS DISTINCT FROM OLD."received_at" THEN
    RAISE EXCEPTION 'webhook_deliveries content is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."receive_count" < OLD."receive_count" OR NEW."last_received_at" < OLD."last_received_at" THEN
    RAISE EXCEPTION 'webhook_deliveries counters only move forwards' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."processing_status" <> 'pending' AND (
       NEW."processing_status" IS DISTINCT FROM OLD."processing_status"
       OR NEW."processing_attempts" IS DISTINCT FROM OLD."processing_attempts"
       OR NEW."processed_at" IS DISTINCT FROM OLD."processed_at"
       OR NEW."processing_note" IS DISTINCT FROM OLD."processing_note"
       OR NEW."event_id" IS DISTINCT FROM OLD."event_id"
       OR NEW."retry_after" IS DISTINCT FROM OLD."retry_after") THEN
    RAISE EXCEPTION 'webhook_deliveries processing outcome is final' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."processing_attempts" < OLD."processing_attempts" THEN
    RAISE EXCEPTION 'webhook_deliveries attempts only move forwards' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
