-- 0003 jobs
--
-- The database-backed asynchronous job queue that replaces a model-provider API.
--
-- IMPLEMENTATION-AMENDMENT-2026-08-05.md forbids calling a separately billed model
-- API from this application. Research work is instead expressed as a durable job
-- row: the application enqueues, the Hermes CEO profile leases the job under a
-- scoped database role, performs the work outside this codebase, and submits a
-- structured result that is validated before it is trusted.
--
-- Consequences that shape this schema:
--   * There is no synchronous request path to a model. Everything is a job.
--   * The worker is a separate principal with its own database role, so a
--     compromised web process cannot forge a completed result and a compromised
--     worker cannot read application secrets.
--   * Results are versioned and immutable, so a bad result can be superseded and
--     still be inspected afterwards.

CREATE TABLE jobs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  kind           TEXT NOT NULL
                   CHECK (kind IN ('deep_research', 'claim_extraction',
                                   'source_capture', 'claim_recheck')),
  platform_id    UUID REFERENCES platforms (id) ON DELETE CASCADE,

  status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'leased', 'submitted',
                                     'succeeded', 'failed', 'dead_letter',
                                     'cancelled')),

  priority       INTEGER NOT NULL DEFAULT 100,

  -- Leasing. A lease is a soft lock with an expiry, so a worker that dies does
  -- not strand the job: the lease lapses and another worker may take it.
  leased_by      TEXT,
  leased_at      TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,

  attempts       INTEGER NOT NULL DEFAULT 0,
  max_attempts   INTEGER NOT NULL DEFAULT 3,
  run_after      TIMESTAMPTZ NOT NULL DEFAULT now(),

  last_error     TEXT,

  created_by     UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at   TIMESTAMPTZ,

  -- A lease is only meaningful with a holder and an expiry. Without this a
  -- half-written lease would look like an available job to one query and a held
  -- job to another.
  CONSTRAINT jobs_lease_complete CHECK (
    (leased_by IS NULL AND leased_at IS NULL AND lease_expires_at IS NULL)
    OR (leased_by IS NOT NULL AND leased_at IS NOT NULL AND lease_expires_at IS NOT NULL)
  )
);

-- Supports the claim query: pending/lapsed work, highest priority, oldest first.
CREATE INDEX jobs_claimable_idx
  ON jobs (priority, run_after)
  WHERE status IN ('pending', 'leased');

CREATE INDEX jobs_status_idx ON jobs (status);
CREATE INDEX jobs_platform_idx ON jobs (platform_id);

-- Immutable job input. Versioned so a job can be re-issued with a corrected
-- brief without destroying the brief that produced an earlier result.
CREATE TABLE job_inputs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id       UUID NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  -- The prompt/brief handed to the operator, and any R2 keys of attached material.
  payload      JSONB NOT NULL,
  materials_prefix TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (job_id, version)
);

-- Immutable job result. `payload` is stored only after Zod validation at the
-- application boundary; `schema_version` records which shape it was validated
-- against so an old result stays interpretable after the schema moves on.
CREATE TABLE job_results (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id         UUID NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  version        INTEGER NOT NULL,
  schema_version TEXT NOT NULL,
  -- 'hermes_job' = submitted by the leased worker.
  -- 'manual'     = pasted in by an operator through the fallback intake.
  submitted_via  TEXT NOT NULL CHECK (submitted_via IN ('hermes_job', 'manual')),
  submitted_by   TEXT NOT NULL,
  payload        JSONB NOT NULL,
  -- Digest of the canonical payload, so a stored result can be shown to be the
  -- one that was validated.
  payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  accepted       BOOLEAN NOT NULL DEFAULT false,
  rejection_reason TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (job_id, version)
);

CREATE INDEX job_results_job_idx ON job_results (job_id);

-- Idempotency keys for any mutating external-facing endpoint. A retried request
-- with the same key returns the first response instead of acting twice.
CREATE TABLE idempotency_keys (
  key            TEXT PRIMARY KEY,
  scope          TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  response_status INTEGER,
  response_body  JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL
);

CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);
