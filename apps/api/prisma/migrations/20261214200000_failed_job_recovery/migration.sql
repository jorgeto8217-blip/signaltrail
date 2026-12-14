-- Failed-job recovery. A webhook delivery or outbox message that failed (bad
-- payload, retries ran out, consumer down for too long) can be put back in the
-- queue by a maintainer once the cause is fixed. Attempts keep counting
-- forwards; the retry budget restarts from `attempt_base`. Requeues are
-- recorded (count, when, who) and bounded.
ALTER TABLE "webhook_deliveries"
    ADD COLUMN "attempt_base" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "requeue_count" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "requeued_at" TIMESTAMPTZ(3),
    ADD COLUMN "requeued_by_id" TEXT;

ALTER TABLE "outbox_messages"
    ADD COLUMN "attempt_base" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "requeue_count" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "requeued_at" TIMESTAMPTZ(3),
    ADD COLUMN "requeued_by_id" TEXT;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_requeued_by_id_fkey" FOREIGN KEY ("requeued_by_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_requeued_by_id_fkey" FOREIGN KEY ("requeued_by_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_attempt_base_range"
  CHECK ("attempt_base" BETWEEN 0 AND "processing_attempts");
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_requeue_count_range"
  CHECK ("requeue_count" BETWEEN 0 AND 20);
-- A requeued job says when and by whom; one never requeued says neither.
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_requeue_recorded"
  CHECK (("requeue_count" = 0) = ("requeued_at" IS NULL) AND ("requeued_at" IS NULL) = ("requeued_by_id" IS NULL));

ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_attempt_base_range"
  CHECK ("attempt_base" BETWEEN 0 AND "attempts");
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_requeue_count_range"
  CHECK ("requeue_count" BETWEEN 0 AND 20);
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_requeue_recorded"
  CHECK (("requeue_count" = 0) = ("requeued_at" IS NULL) AND ("requeued_at" IS NULL) = ("requeued_by_id" IS NULL));
-- The 100-attempt bound now applies per retry budget; with at most 20
-- requeues a message still has a hard upper bound.
ALTER TABLE "outbox_messages" DROP CONSTRAINT "outbox_messages_attempts_range";
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_attempts_range"
  CHECK ("attempts" - "attempt_base" BETWEEN 0 AND 100 AND "attempts" <= 2100);

-- Settled outcomes stay final with one exception: failed → pending by a
-- requeue, which keeps the attempts, moves the budget base to them and counts
-- the requeue. Recovery fields change only then.
CREATE OR REPLACE FUNCTION "webhook_deliveries_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  requeue boolean := OLD."processing_status" = 'failed' AND NEW."processing_status" = 'pending';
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
  IF requeue THEN
    IF NEW."processing_attempts" IS DISTINCT FROM OLD."processing_attempts"
       OR NEW."attempt_base" IS DISTINCT FROM OLD."processing_attempts"
       OR NEW."requeue_count" IS DISTINCT FROM OLD."requeue_count" + 1
       OR NEW."requeued_at" IS NULL OR NEW."requeued_by_id" IS NULL
       OR NEW."retry_after" IS NOT NULL THEN
      RAISE EXCEPTION 'webhook_deliveries requeue must keep attempts and record itself' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."attempt_base" IS DISTINCT FROM OLD."attempt_base"
     OR NEW."requeue_count" IS DISTINCT FROM OLD."requeue_count"
     OR NEW."requeued_at" IS DISTINCT FROM OLD."requeued_at"
     OR NEW."requeued_by_id" IS DISTINCT FROM OLD."requeued_by_id" THEN
    RAISE EXCEPTION 'webhook_deliveries recovery fields change only on a requeue' USING ERRCODE = 'restrict_violation';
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

CREATE OR REPLACE FUNCTION "outbox_messages_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  requeue boolean := OLD."status" = 'failed' AND NEW."status" = 'pending';
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."workspace_id" IS DISTINCT FROM OLD."workspace_id"
     OR NEW."topic" IS DISTINCT FROM OLD."topic"
     OR NEW."subject_id" IS DISTINCT FROM OLD."subject_id"
     OR NEW."payload" IS DISTINCT FROM OLD."payload"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'outbox message content is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."attempts" < OLD."attempts" THEN
    RAISE EXCEPTION 'outbox attempts only move forwards' USING ERRCODE = 'restrict_violation';
  END IF;
  IF requeue THEN
    IF NEW."attempts" IS DISTINCT FROM OLD."attempts"
       OR NEW."attempt_base" IS DISTINCT FROM OLD."attempts"
       OR NEW."requeue_count" IS DISTINCT FROM OLD."requeue_count" + 1
       OR NEW."requeued_at" IS NULL OR NEW."requeued_by_id" IS NULL
       OR NEW."claimed_until" IS NOT NULL THEN
      RAISE EXCEPTION 'outbox requeue must keep attempts and record itself' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."attempt_base" IS DISTINCT FROM OLD."attempt_base"
     OR NEW."requeue_count" IS DISTINCT FROM OLD."requeue_count"
     OR NEW."requeued_at" IS DISTINCT FROM OLD."requeued_at"
     OR NEW."requeued_by_id" IS DISTINCT FROM OLD."requeued_by_id" THEN
    RAISE EXCEPTION 'outbox recovery fields change only on a requeue' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."status" <> 'pending' AND (
       NEW."status" IS DISTINCT FROM OLD."status"
       OR NEW."attempts" IS DISTINCT FROM OLD."attempts"
       OR NEW."published_at" IS DISTINCT FROM OLD."published_at"
       OR NEW."last_error" IS DISTINCT FROM OLD."last_error"
       OR NEW."available_at" IS DISTINCT FROM OLD."available_at") THEN
    RAISE EXCEPTION 'outbox message outcome is final' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
