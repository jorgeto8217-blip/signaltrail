-- Incidents and the repositories they cover. An incident's candidate evidence
-- is the events of its repositories from lookback_minutes before started_at
-- until resolved_at (open-ended while unresolved).
CREATE TABLE "incidents" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT,
    "severity" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "mitigated_at" TIMESTAMPTZ(3),
    "resolved_at" TIMESTAMPTZ(3),
    "lookback_minutes" INTEGER NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "incident_repositories" (
    "workspace_id" TEXT NOT NULL,
    "incident_id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,

    CONSTRAINT "incident_repositories_pkey" PRIMARY KEY ("workspace_id","incident_id","repository_id")
);

-- CreateIndex
CREATE INDEX "incidents_workspace_id_started_at_id_idx" ON "incidents"("workspace_id", "started_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "incidents_workspace_id_id_key" ON "incidents"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "incident_repositories_workspace_id_repository_id_idx" ON "incident_repositories"("workspace_id", "repository_id");

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "incident_repositories" ADD CONSTRAINT "incident_repositories_workspace_id_incident_id_fkey" FOREIGN KEY ("workspace_id", "incident_id") REFERENCES "incidents"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A connection that an incident covers is evidence scope and cannot be deleted.
ALTER TABLE "incident_repositories" ADD CONSTRAINT "incident_repositories_workspace_id_repository_id_fkey" FOREIGN KEY ("workspace_id", "repository_id") REFERENCES "repository_connections"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- Rules Prisma cannot express; they mirror src/incidents/lifecycle.ts and the API's validation.
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_id_format" CHECK ("id" ~ '^inc_[a-z0-9_]{1,64}$');
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_title_length" CHECK (char_length("title") BETWEEN 1 AND 200 AND "title" = btrim("title"));
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_summary_length" CHECK ("summary" IS NULL OR char_length("summary") BETWEEN 1 AND 4000);
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_severity_values" CHECK ("severity" IN ('sev1', 'sev2', 'sev3', 'sev4'));
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_status_values" CHECK ("status" IN ('open', 'mitigated', 'resolved'));
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_lookback_range" CHECK ("lookback_minutes" BETWEEN 0 AND 10080);
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_version_positive" CHECK ("version" >= 1);
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_status_times" CHECK (
  ("status" = 'open' AND "mitigated_at" IS NULL AND "resolved_at" IS NULL)
  OR ("status" = 'mitigated' AND "mitigated_at" IS NOT NULL AND "resolved_at" IS NULL)
  OR ("status" = 'resolved' AND "mitigated_at" IS NOT NULL AND "resolved_at" IS NOT NULL)
);
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_time_order" CHECK (
  ("mitigated_at" IS NULL OR "mitigated_at" >= "started_at")
  AND ("resolved_at" IS NULL OR "resolved_at" >= "mitigated_at")
);

-- Identity and start never change; every change bumps the version by exactly one.
CREATE FUNCTION "incidents_guard_update"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."workspace_id" IS DISTINCT FROM OLD."workspace_id"
     OR NEW."started_at" IS DISTINCT FROM OLD."started_at"
     OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'incident identity and start time are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."version" <> OLD."version" + 1 THEN
    RAISE EXCEPTION 'incident version must go up by one per change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "incidents_guard"
  BEFORE UPDATE ON "incidents"
  FOR EACH ROW EXECUTE FUNCTION "incidents_guard_update"();
