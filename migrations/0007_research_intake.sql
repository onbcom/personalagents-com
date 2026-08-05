-- 0007 research intake
--
-- The record of a Deep Research report an operator submitted (SPEC.md §11.2).
--
-- The report is raw, unverified material. Nothing in this table is publishable,
-- and that is enforced by what is absent from it: there is no review state, no
-- approval column, and no path from here to `claims`. A claim still requires a
-- NOT NULL `source_id` pointing at a captured snapshot (0002_evidence.sql), so a
-- sentence cannot reach a public page because a report mentioned it.
--
-- Each row is bound to the processing job that will read it. The application
-- writes both in one transaction, so a report never exists as invisible work and
-- a job never exists with nothing to read.

CREATE TABLE research_reports (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- The pending processing job for this report. ON DELETE CASCADE, because a
  -- report whose job is gone has no way to advance.
  job_id                 UUID NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  -- RESTRICT, not CASCADE: deleting a platform must not silently discard the
  -- research that was done on it.
  platform_id            UUID NOT NULL REFERENCES platforms (id) ON DELETE RESTRICT,

  -- Correlates the report with the prompt run that produced it.
  research_run_id        UUID NOT NULL,
  prompt_version         TEXT NOT NULL,
  report_date            DATE NOT NULL,

  -- Which asynchronous path is expected to process this. There is deliberately
  -- no third value: no separately billed model API may be called
  -- (IMPLEMENTATION-AMENDMENT-2026-08-05.md), so an automatic mode is not
  -- representable here.
  processing_mode        TEXT NOT NULL
                           CHECK (processing_mode IN ('hermes_job', 'manual')),

  -- The immutable original as submitted, and the plain-text form derived from
  -- it. Both required: the original is what the operator is accountable for, the
  -- normalized text is what a parser reads, and conflating them would mean the
  -- stored bytes are not what was submitted.
  original_storage_key   TEXT NOT NULL,
  normalized_storage_key TEXT NOT NULL,
  content_sha256         TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  content_type           TEXT NOT NULL
                           CHECK (content_type IN ('text/markdown', 'text/html', 'text/plain')),
  byte_size              BIGINT NOT NULL CHECK (byte_size > 0),
  original_filename      TEXT,

  -- Reference only. SPEC.md §8.3: an authenticated ChatGPT URL is never treated
  -- as the durable report, which is why the object keys above are NOT NULL and
  -- this is not.
  reference_url          TEXT,

  -- The citation inventory: [{ "url": ..., "origin": "extracted" | "operator" }].
  -- A report with an empty inventory is refused at the application boundary, and
  -- the constraint below makes that unrepresentable rather than merely enforced.
  citation_urls          JSONB NOT NULL,

  -- False when the report is missing its terminal completeness marker — the
  -- truncation signal from SPEC.md §8.3. Recorded rather than acted on here;
  -- routing a truncated report to repair_required belongs to processing.
  completeness_marker_present BOOLEAN NOT NULL,

  intake_state           TEXT NOT NULL DEFAULT 'pending'
                           CHECK (intake_state IN ('pending', 'accepted', 'quarantined',
                                                   'repair_required', 'rejected')),
  extraction_status      TEXT,
  failure_reason         TEXT,

  created_by             UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- A report with no citations cannot be verified against anything, so it cannot
  -- be stored at all.
  CONSTRAINT research_reports_citations_present
    CHECK (jsonb_typeof(citation_urls) = 'array' AND jsonb_array_length(citation_urls) > 0),

  -- The original and its derived text are different objects.
  CONSTRAINT research_reports_distinct_keys
    CHECK (original_storage_key <> normalized_storage_key)
);

-- Same run plus same checksum is one import, not two. This index is what makes a
-- retried submission a no-op instead of a second job (SPEC.md §8.3), and it is
-- the arbiter rather than a pre-check SELECT because only a unique constraint can
-- settle a race between two concurrent submissions.
CREATE UNIQUE INDEX research_reports_run_checksum_key
  ON research_reports (research_run_id, content_sha256);

-- One report per processing job.
CREATE UNIQUE INDEX research_reports_job_key ON research_reports (job_id);

CREATE INDEX research_reports_platform_idx
  ON research_reports (platform_id, created_at DESC);
CREATE INDEX research_reports_intake_state_idx ON research_reports (intake_state);
-- Supports the cross-run duplicate check: the same bytes arriving under a
-- different run or platform is an identity question for a human, not a no-op.
CREATE INDEX research_reports_checksum_idx ON research_reports (content_sha256);

-- Grants, following 0005_roles.sql.
--
-- No DELETE for any role: a submitted report is part of the record of what was
-- researched, including when it turned out to be unusable. UPDATE is granted so
-- processing can record an extraction outcome; the immutable columns are the
-- object keys and the checksum, which nothing has a reason to rewrite.
GRANT SELECT, INSERT, UPDATE ON research_reports TO app_user;
-- The worker reads the report it was given and records what happened to it. It
-- cannot create one: intake is an authenticated operator action.
GRANT SELECT, UPDATE ON research_reports TO hermes_worker;
GRANT SELECT ON research_reports TO backup_reader;
