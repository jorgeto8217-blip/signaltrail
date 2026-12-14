-- Transactional outbox: a message is written in the same transaction as the
-- change it describes (today: a newly recorded timeline event), so a crash or
-- an unreachable queue after the commit cannot lose it. The relay claims due
-- messages with a lease, publishes them and records the result; publish
-- errors are retried with backoff a bounded number of times.
CREATE TABLE "outbox_messages" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "subject_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "available_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimed_until" TIMESTAMPTZ(3),
    "published_at" TIMESTAMPTZ(3),
    "last_error" TEXT,

    CONSTRAINT "outbox_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "outbox_messages_workspace_id_topic_subject_id_key" ON "outbox_messages"("workspace_id", "topic", "subject_id");

-- CreateIndex
CREATE INDEX "outbox_messages_status_available_at_created_at_id_idx" ON "outbox_messages"("status", "available_at", "created_at", "id");

-- CreateIndex
CREATE INDEX "outbox_messages_workspace_id_created_at_id_idx" ON "outbox_messages"("workspace_id", "created_at", "id");

-- AddForeignKey
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Rules Prisma cannot express; they mirror the relay.
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_id_format" CHECK ("id" ~ '^obx_[a-z0-9_]{1,64}$');
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_topic_value" CHECK ("topic" IN ('timeline.event_recorded'));
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_subject_format" CHECK ("subject_id" ~ '^[a-z]{2,5}_[a-z0-9_]{1,64}$');
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_payload_object" CHECK (jsonb_typeof("payload") = 'object');
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_status_value" CHECK ("status" IN ('pending', 'published', 'failed'));
-- Retries are bounded; no configuration may allow more than 100 attempts.
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_attempts_range" CHECK ("attempts" BETWEEN 0 AND 100);
-- Exactly the published messages record when; only pending ones can be claimed.
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_published_at_when_published" CHECK (("status" = 'published') = ("published_at" IS NOT NULL));
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_claim_only_when_pending" CHECK ("status" = 'pending' OR "claimed_until" IS NULL);
-- A failed message always says why; a published one was attempted.
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_error_when_failed" CHECK ("status" <> 'failed' OR "last_error" IS NOT NULL);
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_attempted_when_settled" CHECK ("status" = 'pending' OR "attempts" >= 1);
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_last_error_length" CHECK ("last_error" IS NULL OR char_length("last_error") BETWEEN 1 AND 500);

-- What a message says is fixed, attempts only move forwards and a settled
-- status is final.
CREATE FUNCTION "outbox_messages_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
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

CREATE TRIGGER "outbox_messages_guard_update"
  BEFORE UPDATE ON "outbox_messages"
  FOR EACH ROW EXECUTE FUNCTION "outbox_messages_guard_update"();
