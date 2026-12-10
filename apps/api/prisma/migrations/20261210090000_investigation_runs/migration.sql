-- Investigator runs: the bounded evidence pack an investigator received, the
-- report it returned, and who asked for it. Kept as evidence of what was
-- suggested and why, so rows are never changed or deleted on their own.
CREATE TABLE "investigation_runs" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "incident_id" TEXT NOT NULL,
    "incident_version" INTEGER NOT NULL,
    "investigator" TEXT NOT NULL,
    "investigator_version" INTEGER NOT NULL,
    "evidence_digest" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "report" JSONB NOT NULL,
    "requested_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investigation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "investigation_runs_workspace_id_incident_id_created_at_id_idx" ON "investigation_runs"("workspace_id", "incident_id", "created_at", "id");

-- One run per incident version, investigator (+ version) and evidence: repeats reuse it.
CREATE UNIQUE INDEX "investigation_runs_workspace_id_incident_id_incident_versio_key" ON "investigation_runs"("workspace_id", "incident_id", "incident_version", "investigator", "investigator_version", "evidence_digest");

-- AddForeignKey
ALTER TABLE "investigation_runs" ADD CONSTRAINT "investigation_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The incident must be in the same workspace (composite key).
ALTER TABLE "investigation_runs" ADD CONSTRAINT "investigation_runs_workspace_id_incident_id_fkey" FOREIGN KEY ("workspace_id", "incident_id") REFERENCES "incidents"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "investigation_runs" ADD CONSTRAINT "investigation_runs_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Rules Prisma cannot express; they mirror the API.
ALTER TABLE "investigation_runs" ADD CONSTRAINT "investigation_runs_id_format" CHECK ("id" ~ '^inv_[a-z0-9_]{1,64}$');
ALTER TABLE "investigation_runs" ADD CONSTRAINT "investigation_runs_incident_version_positive" CHECK ("incident_version" >= 1);
ALTER TABLE "investigation_runs" ADD CONSTRAINT "investigation_runs_investigator_format" CHECK ("investigator" ~ '^[a-z][a-z0-9_-]{0,39}$' AND "investigator_version" >= 1);
ALTER TABLE "investigation_runs" ADD CONSTRAINT "investigation_runs_digest_format" CHECK ("evidence_digest" ~ '^[0-9a-f]{64}$');
ALTER TABLE "investigation_runs" ADD CONSTRAINT "investigation_runs_json_shape" CHECK (
  jsonb_typeof("evidence") = 'object' AND jsonb_typeof("evidence"->'items') = 'array'
  AND jsonb_typeof("report") = 'object' AND jsonb_typeof("report"->'findings') = 'array'
);

-- Append-only: a stored run is never edited. Deletes happen only through the
-- incident or workspace cascade.
CREATE FUNCTION "investigation_runs_refuse_update"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'investigation runs are append-only' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "investigation_runs_append_only"
  BEFORE UPDATE ON "investigation_runs"
  FOR EACH ROW EXECUTE FUNCTION "investigation_runs_refuse_update"();
