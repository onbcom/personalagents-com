-- 0014 upload reservations: an honest terminal outcome, and two separate deadlines
--
-- Forward-only. 0013 is committed and is not rewritten; everything below is an
-- alteration of what it created, for two defects an independent review of the
-- direct-upload path found in the code that uses it.
--
-- ---------------------------------------------------------------------------
-- 1. 'discarded' — a reservation that ended without producing a report
-- ---------------------------------------------------------------------------
--
-- 0013 assumed a finalize either fails or produces the report it points at:
-- "A finalized reservation points at the `research_reports` row that intake
-- created". That is false for one of intake's four identity dispositions.
--
-- When intake resolves `in_flight` — this run still has work outstanding, so
-- these bytes were NOT queued and were discarded — it returns the PRE-EXISTING
-- report, whose `content_sha256` is by definition different from this
-- reservation's `declared_sha256` (the exact-duplicate rule would have matched
-- first otherwise). Settling that as 'finalized' with `report_id` set made the
-- row assert that an upload succeeded which the operator had just been told was
-- discarded, and made "which upload produced report X" answer with two
-- reservations for one report, one of which contributed no bytes.
--
-- So there is now a terminal state for exactly that: nothing was recorded, and
-- the reservation names no report it produced. It is not 'failed' — nothing went
-- wrong, the operator did nothing incorrectly, and there is no fault to review;
-- calling it a failure would be the same class of untrue statement in the other
-- direction. `discard_reason` is separate from `failure_reason` for that reason:
-- one column may never be read as the other.
--
-- Which report the bytes RESOLVED to is still worth keeping — it is what the
-- operator has to go look at — so it is kept under a name that cannot be
-- misread as authorship: `resolved_report_id`, never `report_id`.
--
-- Which disposition settled a reservation is now recorded too. It was
-- previously reconstructable only from the audit log, and the whole point of
-- this table is that the provenance of an upload is readable from the upload's
-- own row.
--
-- ---------------------------------------------------------------------------
-- 2. `upload_expires_at` vs `finalize_expires_at` — one instant was doing two jobs
-- ---------------------------------------------------------------------------
--
-- 0013's `expires_at` was both the moment the presigned URL stopped working and
-- the moment the reservation stopped being claimable, because the same TTL was
-- passed to both. The consequence was that an upload which used its window —
-- the 32 MB export on a slow link that is the entire reason this feature exists
-- — arrived at finalize with the row already expired, and correct, complete,
-- fully verified bytes sitting in the bucket were refused and stranded as an
-- orphaned staging object.
--
-- The in-code justification for tying them together ("a reservation that
-- outlived its URL could never be finalized honestly") does not hold: finalize
-- re-derives size, media type and SHA-256 from the STORED OBJECT and trusts
-- nothing the client says. A dead URL makes a late finalize strictly safer, not
-- less honest, because no further write to the staging key is possible.
--
-- So they are now two columns. The signed URL's lifetime is `upload_expires_at`
-- and is unchanged; `finalize_expires_at` is that plus a bounded grace, and it
-- is the deadline the claim, the per-operator cap and the sweep all use. The
-- rename is deliberate: no query should be able to reach for "the" expiry and
-- silently get the wrong one.
--
-- NAMED PREREQUISITE, restated here because this is the artifact a DBA reads
-- and 0013 named only one of the two: the direct-upload path stays off
-- (`R2_DIRECT_UPLOAD_READY` defaults false) until BOTH Cloudflare-side
-- prerequisites exist — a bucket CORS policy on RESEARCH_REPORT_BUCKET allowing
-- PUT from the admin origin, and an R2 lifecycle rule expiring the `uploads/`
-- prefix. Neither can be created from this repository; both need the R2 token
-- Phase 0 records as blocked.

-- ---------------------------------------------------------------------------
-- Two deadlines
-- ---------------------------------------------------------------------------

ALTER TABLE research_upload_reservations
  RENAME COLUMN expires_at TO finalize_expires_at;

ALTER TABLE research_upload_reservations
  ADD COLUMN upload_expires_at TIMESTAMPTZ;

-- Rows written under 0013 had one instant serving both roles, so that instant is
-- the truthful value for both columns. Backfilled rather than defaulted, so the
-- column can be NOT NULL without a default that later rows would inherit.
UPDATE research_upload_reservations
   SET upload_expires_at = finalize_expires_at
 WHERE upload_expires_at IS NULL;

ALTER TABLE research_upload_reservations
  ALTER COLUMN upload_expires_at SET NOT NULL;

-- The grace is allowed to be zero (0013's rows) but never negative: a URL that
-- outlived the reservation would be a live write credential against a row
-- nothing can close.
ALTER TABLE research_upload_reservations
  ADD CONSTRAINT research_upload_reservations_upload_before_finalize
    CHECK (upload_expires_at <= finalize_expires_at);

-- ---------------------------------------------------------------------------
-- A non-success terminal outcome
-- ---------------------------------------------------------------------------

ALTER TABLE research_upload_reservations
  DROP CONSTRAINT research_upload_reservations_state_check;

ALTER TABLE research_upload_reservations
  ADD CONSTRAINT research_upload_reservations_state_check
    CHECK (state IN ('pending', 'finalizing', 'finalized', 'failed', 'expired', 'discarded'));

-- 'discarded' is terminal, so it settles like the others.
ALTER TABLE research_upload_reservations
  DROP CONSTRAINT research_upload_reservations_settled_paired;

ALTER TABLE research_upload_reservations
  ADD CONSTRAINT research_upload_reservations_settled_paired
    CHECK (
      (state IN ('finalized', 'failed', 'expired', 'discarded')) = (settled_at IS NOT NULL)
    );

ALTER TABLE research_upload_reservations
  -- Which of intake's four identity rules settled this upload. Set only by
  -- finalize, which is the only thing that runs intake for a reservation.
  ADD COLUMN disposition TEXT
    CHECK (disposition IN ('create', 'duplicate', 'in_flight', 'quarantine', 'replace')),

  -- The report these bytes RESOLVED to without producing it. Deliberately not
  -- `report_id`: that column means "the report this upload created", and the
  -- whole defect this migration exists to fix was a row claiming exactly that.
  ADD COLUMN resolved_report_id UUID REFERENCES research_reports (id) ON DELETE RESTRICT,

  -- Why nothing was recorded, when nothing went wrong. Separate from
  -- `failure_reason` so a discard can never be read as a fault, and so the
  -- failure-has-a-reason constraint keeps meaning what it meant.
  ADD COLUMN discard_reason TEXT;

ALTER TABLE research_upload_reservations
  -- A discard that named a report would re-introduce the defect; one with no
  -- stated reason would not be reviewable, for the same reason a failure with
  -- no reason is not (0013) and a quarantine with no reason is not (0012).
  ADD CONSTRAINT research_upload_reservations_discarded_shape
    CHECK (
      state <> 'discarded'
      OR (report_id IS NULL AND disposition IS NOT NULL AND discard_reason IS NOT NULL)
    ),

  -- And the three new columns may only appear where they mean something: a
  -- pending or failed reservation carrying a disposition, a resolved report, or
  -- a discard reason would be describing an outcome it does not have.
  ADD CONSTRAINT research_upload_reservations_discard_reason_only_when_discarded
    CHECK (discard_reason IS NULL OR state = 'discarded'),

  ADD CONSTRAINT research_upload_reservations_resolved_only_when_discarded
    CHECK (resolved_report_id IS NULL OR state = 'discarded'),

  ADD CONSTRAINT research_upload_reservations_disposition_only_when_settled
    CHECK (disposition IS NULL OR state IN ('finalized', 'discarded'));

-- Answers "which upload resolved to this report" without conflating it with
-- "which upload produced it", which is the `report_id` FK.
CREATE INDEX research_upload_reservations_resolved_idx
  ON research_upload_reservations (resolved_report_id)
  WHERE resolved_report_id IS NOT NULL;

-- Grants are unchanged from 0013: no DELETE, and no grant at all for
-- hermes_worker. New columns inherit the table-level grants.
