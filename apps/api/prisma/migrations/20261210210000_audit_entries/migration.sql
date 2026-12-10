-- Audit entries: an incident's review history (investigation runs requested,
-- decisions on suggested checks, refused review attempts). Append-only.
CREATE TABLE "audit_entries" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "incident_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "investigation_run_id" TEXT,
    "check_id" TEXT,
    "details" JSONB NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_entries_workspace_id_incident_id_occurred_at_id_idx" ON "audit_entries"("workspace_id", "incident_id", "occurred_at", "id");

-- AddForeignKey
ALTER TABLE "audit_entries" ADD CONSTRAINT "audit_entries_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The incident must be in the same workspace (composite key).
ALTER TABLE "audit_entries" ADD CONSTRAINT "audit_entries_workspace_id_incident_id_fkey" FOREIGN KEY ("workspace_id", "incident_id") REFERENCES "incidents"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_entries" ADD CONSTRAINT "audit_entries_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rules Prisma cannot express; they mirror the API.
ALTER TABLE "audit_entries" ADD CONSTRAINT "audit_entries_id_format" CHECK ("id" ~ '^aud_[a-z0-9_]{1,64}$');
ALTER TABLE "audit_entries" ADD CONSTRAINT "audit_entries_action_value" CHECK (
  "action" IN ('investigation.created', 'review.accepted', 'review.rejected', 'review.refused')
);
-- Every action names its run; review actions also name the check.
ALTER TABLE "audit_entries" ADD CONSTRAINT "audit_entries_subject" CHECK (
  "investigation_run_id" IS NOT NULL
  AND ("action" = 'investigation.created') = ("check_id" IS NULL)
  AND ("check_id" IS NULL OR "check_id" ~ '^[A-Za-z0-9_-]{1,32}$')
);
ALTER TABLE "audit_entries" ADD CONSTRAINT "audit_entries_details_object" CHECK (jsonb_typeof("details") = 'object');

-- Entries are never edited; the run must belong to the same workspace and
-- incident. Deletes happen only through the incident or workspace cascade.
CREATE FUNCTION "audit_entries_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'audit entries are append-only' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM investigation_runs r
    WHERE r.workspace_id = NEW.workspace_id AND r.incident_id = NEW.incident_id AND r.id = NEW.investigation_run_id
  ) THEN
    RAISE EXCEPTION 'an audit entry must name a run of its incident' USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "audit_entries_guard"
  BEFORE INSERT OR UPDATE ON "audit_entries"
  FOR EACH ROW EXECUTE FUNCTION "audit_entries_guard"();
