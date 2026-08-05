-- 0008 research processing
--
-- What a report accumulates while it is being processed: the digest of the text
-- that was actually retrieved, the packet that was handed over, and the warnings
-- and exceptions raised when a result came back.
--
-- All of it lives on `research_reports` rather than in a new table because none
-- of it is independently meaningful — a packet digest with no report is nothing,
-- and a warning with no report is unactionable. The packet itself is NOT stored
-- here: it goes to `job_inputs` as a new version, which is the only place the
-- `hermes_worker` role can read it (0005_roles.sql). That is the whole handoff.
-- There is no Hermes API, and nothing in this migration implies one.
--
-- No new state is added to `intake_state`: 'accepted' and 'repair_required' were
-- already the two outcomes 0007 named, and processing is what decides between
-- them.

ALTER TABLE research_reports
  -- The digest of the normalized text as retrieved from storage, recorded the
  -- first time a packet is prepared. A later preparation that retrieves
  -- different bytes is refused rather than silently packaged: the stored object
  -- is supposed to be immutable, so disagreement here means something is wrong
  -- that a person has to look at.
  ADD COLUMN normalized_sha256    TEXT
    CHECK (normalized_sha256 IS NULL OR normalized_sha256 ~ '^[0-9a-f]{64}$'),

  -- Which packet is currently outstanding for this report. A submitted result
  -- carries this digest back, so a result answering a superseded packet is
  -- recognisable rather than merged in.
  ADD COLUMN packet_version       TEXT,
  ADD COLUMN packet_sha256        TEXT
    CHECK (packet_sha256 IS NULL OR packet_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN packet_prepared_at   TIMESTAMPTZ,

  -- Retained, not summarised. A truncated report, a missing completeness
  -- marker, or a citation with no snapshot behind it stays attached to the
  -- record after the packet is gone, because that is what a reviewer needs to
  -- know when reading the findings months later.
  ADD COLUMN packet_warnings      JSONB,
  ADD COLUMN ingestion_warnings   JSONB,
  -- Why a result was sent back for repair. Kept alongside the warnings so
  -- "this was refused" and "this was merely flagged" cannot be confused.
  ADD COLUMN ingestion_exceptions JSONB;

-- A packet is outstanding when it has been prepared and no result has resolved
-- it. This index supports the operator view of that queue.
CREATE INDEX research_reports_packet_prepared_idx
  ON research_reports (packet_prepared_at DESC)
  WHERE packet_sha256 IS NOT NULL;

-- Grants are unchanged: 0007 already granted SELECT, INSERT, UPDATE on this
-- table to app_user and SELECT, UPDATE to hermes_worker, and column-level
-- grants are deliberately not used — the immutability that matters (the object
-- keys and the content checksum) is a property nothing has a reason to rewrite,
-- not a permission.
