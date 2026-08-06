-- 0013 direct-to-private-storage upload reservations
--
-- SPEC.md §8.3: "The admin app issues a short-lived signed direct-to-private-
-- storage upload URL. After transfer, a finalize endpoint records the manifest
-- and enqueues parsing... Large files do not pass through a Netlify request
-- body." 0007 could only take a report through the request body, which is why
-- `intakeResearchReport` refused anything over MAX_REPORT_BYTES by name.
--
-- A reservation is the server's memory of what it signed. It exists because a
-- presigned PUT URL, once handed out, is the only thing standing between the
-- browser and the private bucket — so every fact the finalize step is not
-- willing to re-derive from the object itself has to have been written down
-- BEFORE the upload, by an authenticated operator, and cannot be restated
-- afterwards. Finalize takes a reservation id and nothing else: there is no
-- field a client can send at finalize time that changes which platform, run,
-- media type, or size the bytes are recorded as.
--
-- What this table is deliberately NOT:
--
--   * not a report — nothing here is readable as research, and no public
--     surface joins to it. A finalized reservation points at the
--     `research_reports` row that intake created; an unfinalized one points at
--     nothing at all;
--   * not a second intake path — finalize calls the same
--     `intakeResearchReport()` as the paste/upload form, so the four identity
--     rules of §8.3 (duplicate, quarantine, in-flight, replacement) decide this
--     path exactly as they decide that one;
--   * not a queue — no worker may read this table (no grant below), because a
--     reservation is a browser-facing credential's audit record, not work.
--
-- Staging objects, honestly: the reserved key is a random staging key under an
-- `uploads/` prefix, never the content-addressed key intake writes. It has to
-- be, because the canonical key is derived from the digest of the bytes, and
-- signing a URL for it would let an upload whose bytes do NOT hash to the
-- declared digest occupy the key a later, honest report with that digest would
-- be stored under — `putIfAbsent` would then skip the write and the report
-- would be backed by an attacker's bytes. So the staging object is a copy, and
-- once finalize has verified and re-stored it, it is inert: no row references
-- it, and nothing reads it.
--
-- `StorageAdapter` has no delete verb, by design (src/lib/storage/types.ts) —
-- the objects it holds are evidence. So this schema and `sweepUploadReservations`
-- bound and record the *reservation* lifecycle, and the staging objects
-- themselves are removed by an R2 lifecycle rule on the `uploads/` prefix.
-- NAMED PREREQUISITE: that lifecycle rule does not exist yet and cannot be
-- created from here — it needs the R2 token that is still blocked.

CREATE TABLE research_upload_reservations (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- The staging key that was signed. UNIQUE so one key can never be reserved
  -- twice: two reservations over one object would let a settled reservation's
  -- bytes be finalized again under a second identity.
  storage_key            TEXT NOT NULL UNIQUE,

  -- ---------------------------------------------------------------------
  -- The manifest, fixed at reservation time. Finalize reads these; it never
  -- accepts them again from a client.
  -- ---------------------------------------------------------------------
  platform_id            UUID NOT NULL REFERENCES platforms (id) ON DELETE RESTRICT,
  research_run_id        UUID NOT NULL,
  prompt_version         TEXT NOT NULL,
  report_date            DATE NOT NULL,
  processing_mode        TEXT NOT NULL
                           CHECK (processing_mode IN ('hermes_job', 'manual')),

  -- Normalized media type, from the same fixed table intake accepts. Stored
  -- rather than re-sniffed so the type pinned into the signature and the type
  -- the report is recorded under are one value.
  content_type           TEXT NOT NULL
                           CHECK (content_type IN ('text/markdown', 'text/html', 'text/plain')),

  -- Both pinned into the presigned request, and both re-verified against the
  -- stored object at finalize. The digest is what the operator SAYS the bytes
  -- are; it is a claim to be checked, never a fact to be trusted, which is why
  -- the column is named `declared_`.
  byte_size              BIGINT NOT NULL CHECK (byte_size > 0),
  declared_sha256        TEXT NOT NULL CHECK (declared_sha256 ~ '^[0-9a-f]{64}$'),

  original_filename      TEXT,
  reference_url          TEXT,
  operator_citation_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes                  TEXT,

  -- The operator's explicit replacement action (§8.3), decided before the
  -- upload rather than after it. A replacement is a version event someone
  -- chose; discovering at finalize time that one is needed means making a new
  -- reservation with the box ticked, not re-deciding over bytes already sent.
  replace_previous       BOOLEAN NOT NULL DEFAULT false,

  -- ---------------------------------------------------------------------
  -- Lifecycle. Single-use: 'pending' is the only state finalize can claim,
  -- and it is claimed by a conditional UPDATE, so two concurrent finalizes
  -- cannot both proceed.
  -- ---------------------------------------------------------------------
  state                  TEXT NOT NULL DEFAULT 'pending'
                           CHECK (state IN ('pending', 'finalizing', 'finalized',
                                            'failed', 'expired')),
  failure_reason         TEXT,

  -- Set only on a finalized reservation. RESTRICT so the report cannot be
  -- deleted out from under the record of how it arrived.
  report_id              UUID REFERENCES research_reports (id) ON DELETE RESTRICT,

  expires_at             TIMESTAMPTZ NOT NULL,
  finalize_started_at    TIMESTAMPTZ,
  settled_at             TIMESTAMPTZ,

  created_by             UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- A finalized reservation without a report would assert that an upload
  -- became a record while naming no record.
  CONSTRAINT research_upload_reservations_finalized_has_report
    CHECK (state <> 'finalized' OR report_id IS NOT NULL),

  -- And only a finalized one may name a report: a failed or expired
  -- reservation pointing at a report would read as though it had produced it.
  CONSTRAINT research_upload_reservations_report_only_when_finalized
    CHECK (report_id IS NULL OR state = 'finalized'),

  -- A failure with no stated reason is not reviewable, for the same reason
  -- quarantine without a reason is not (0012).
  CONSTRAINT research_upload_reservations_failure_has_reason
    CHECK (state <> 'failed' OR failure_reason IS NOT NULL),

  -- Settled exactly when terminal. Half of this would leave a reservation that
  -- is over according to one column and live according to another.
  CONSTRAINT research_upload_reservations_settled_paired
    CHECK ((state IN ('finalized', 'failed', 'expired')) = (settled_at IS NOT NULL)),

  CONSTRAINT research_upload_reservations_citations_array
    CHECK (jsonb_typeof(operator_citation_urls) = 'array')
);

-- Supports the sweep: the expiry scan and the stale-finalize scan are the only
-- two queries that read this table without an id.
CREATE INDEX research_upload_reservations_open_idx
  ON research_upload_reservations (state, expires_at)
  WHERE state IN ('pending', 'finalizing');

CREATE INDEX research_upload_reservations_run_idx
  ON research_upload_reservations (research_run_id, created_at DESC);

-- Grants, following 0005_roles.sql.
--
-- No DELETE: a reservation records that a signed upload URL was issued to a
-- named operator, which is exactly the kind of thing that must not be erasable
-- from the application. No grant at all for hermes_worker — a worker has no
-- business reading browser-upload credentials' audit records, and nothing in
-- the processing path needs to.
GRANT SELECT, INSERT, UPDATE ON research_upload_reservations TO app_user;
GRANT SELECT ON research_upload_reservations TO backup_reader;
