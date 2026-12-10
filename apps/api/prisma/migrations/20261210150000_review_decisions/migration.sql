-- Review decisions: a maintainer accepts or rejects one suggested check of an
-- investigation run. One decision per check, never changed afterwards.
CREATE TABLE "review_decisions" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "incident_id" TEXT NOT NULL,
    "investigation_run_id" TEXT NOT NULL,
    "check_id" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "note" TEXT,
    "incident_version" INTEGER NOT NULL,
    "decided_by_id" TEXT NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_decisions_pkey" PRIMARY KEY ("id")
);

-- One decision per suggested check of a run.
CREATE UNIQUE INDEX "review_decisions_workspace_id_investigation_run_id_check_id_key" ON "review_decisions"("workspace_id", "investigation_run_id", "check_id");

-- Target of the composite key below: a run of this incident in this workspace.
CREATE UNIQUE INDEX "investigation_runs_workspace_id_incident_id_id_key" ON "investigation_runs"("workspace_id", "incident_id", "id");

-- AddForeignKey
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The run must belong to the same workspace and incident (composite key).
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_workspace_id_incident_id_investigation_ru_fkey" FOREIGN KEY ("workspace_id", "incident_id", "investigation_run_id") REFERENCES "investigation_runs"("workspace_id", "incident_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rules Prisma cannot express; they mirror the API.
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_id_format" CHECK ("id" ~ '^rvw_[a-z0-9_]{1,64}$');
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_check_id_format" CHECK ("check_id" ~ '^[A-Za-z0-9_-]{1,32}$');
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_decision_value" CHECK ("decision" IN ('accepted', 'rejected'));
-- A rejection says why; a note is never blank or longer than 1000 characters.
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_note_rules" CHECK (
  ("note" IS NULL OR (length(btrim("note")) BETWEEN 1 AND 1000))
  AND ("decision" <> 'rejected' OR "note" IS NOT NULL)
);
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_incident_version_positive" CHECK ("incident_version" >= 1);

-- Decisions are made on the run's incident version, and are never edited.
-- Deletes happen only through the run, incident or workspace cascade.
CREATE FUNCTION "review_decisions_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'review decisions are final' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM investigation_runs r
    WHERE r.workspace_id = NEW.workspace_id AND r.incident_id = NEW.incident_id
      AND r.id = NEW.investigation_run_id AND r.incident_version = NEW.incident_version
  ) THEN
    RAISE EXCEPTION 'a review decision must carry its run''s incident version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "review_decisions_guard"
  BEFORE INSERT OR UPDATE ON "review_decisions"
  FOR EACH ROW EXECUTE FUNCTION "review_decisions_guard"();
