-- Durable record of every verified GitHub webhook delivery (except ping),
-- written before the receiver answers. GitHub keeps X-GitHub-Delivery when it
-- redelivers, so (workspace, repository, delivery_id) identifies a delivery:
-- a redelivery only bumps receive_count / last_received_at.
CREATE TABLE "webhook_deliveries" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "delivery_id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "action" TEXT,
    -- The exact signed bytes, so the payload can be re-verified and re-parsed.
    "payload" BYTEA NOT NULL,
    "payload_sha256" TEXT NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receive_count" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_workspace_id_repository_id_delivery_id_key" ON "webhook_deliveries"("workspace_id", "repository_id", "delivery_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_workspace_id_repository_id_received_at_i_idx" ON "webhook_deliveries"("workspace_id", "repository_id", "received_at", "id");

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_workspace_id_repository_id_fkey" FOREIGN KEY ("workspace_id", "repository_id") REFERENCES "repository_connections"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- Rules Prisma cannot express; they mirror the receiver's header checks.
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_id_format" CHECK ("id" ~ '^dlv_[a-z0-9_]{1,64}$');
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_delivery_id_format" CHECK ("delivery_id" ~ '^[A-Za-z0-9-]{1,100}$');
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event_format" CHECK ("event" ~ '^[a-z_]{1,64}$' AND "event" <> 'ping');
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_action_length" CHECK ("action" IS NULL OR char_length("action") BETWEEN 1 AND 100);
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_payload_size" CHECK (octet_length("payload") BETWEEN 1 AND 5242880);
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_payload_sha256_format" CHECK ("payload_sha256" ~ '^[0-9a-f]{64}$');
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_receive_count_positive" CHECK ("receive_count" >= 1);
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_received_order" CHECK ("last_received_at" >= "received_at");

-- What was received never changes; only the redelivery counters move, forwards.
CREATE FUNCTION "webhook_deliveries_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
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
  RETURN NEW;
END;
$$;

CREATE TRIGGER "webhook_deliveries_guard"
  BEFORE UPDATE ON "webhook_deliveries"
  FOR EACH ROW EXECUTE FUNCTION "webhook_deliveries_guard_update"();
