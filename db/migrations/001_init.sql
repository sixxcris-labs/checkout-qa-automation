-- 001_init.sql
-- Initial schema: jobs table + supporting indexes.
-- Postgres 16. Applied by scripts/migrate.mjs.

-- Migrations are tracked in this table.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Job status as a constrained text column. Kept as TEXT + CHECK rather than a
-- native ENUM so adding a status later is a cheap migration, not a type rewrite.
CREATE TABLE IF NOT EXISTS jobs (
  job_id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  correlation_id  UUID        NOT NULL,
  type            TEXT        NOT NULL
                    CHECK (type IN ('checkout_qa', 'fingerprint_qa')),
  status          TEXT        NOT NULL DEFAULT 'pending'
                    CHECK (status IN (
                      'pending', 'queued', 'running',
                      'awaiting_approval', 'success', 'failed', 'cancelled'
                    )),
  -- Original validated request payload.
  input           JSONB       NOT NULL,
  -- Artifact metadata (dir, screenshots, trace path). Null until the run starts.
  artifacts       JSONB,
  -- Append-only event log.
  events          JSONB       NOT NULL DEFAULT '[]'::jsonb,
  -- Set when status = 'failed'.
  error           TEXT,
  -- How many times this job has been attempted by a worker.
  attempt         INTEGER     NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ
);

-- List/filter jobs by status (dashboard "queued"/"running" views).
CREATE INDEX IF NOT EXISTS idx_jobs_status      ON jobs (status);
-- Trace every job for one request.
CREATE INDEX IF NOT EXISTS idx_jobs_correlation ON jobs (correlation_id);
-- Default dashboard ordering is newest-first.
CREATE INDEX IF NOT EXISTS idx_jobs_created_at  ON jobs (created_at DESC);

-- Keep updated_at fresh on every UPDATE.
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_jobs_updated_at ON jobs;
CREATE TRIGGER trg_jobs_updated_at
  BEFORE UPDATE ON jobs
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();
