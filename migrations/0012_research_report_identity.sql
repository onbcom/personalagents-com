-- 0012 research report identity and reconciliation
--
-- SPEC.md §8.3 states four intake identity rules. 0007 implemented only the
-- first of them, with the unique index on (research_run_id, content_sha256).
-- The other three had nowhere to be recorded:
--
--   * the same checksum arriving under a different run or platform is an
--     identity question for a human — the report must be held, and the reason
--     it was held has to survive on the row;
--   * the same run arriving with a different checksum is a replacement, which
--     means the previous report stops being the one that may advance while
--     remaining fully intact as evidence; and
--   * only one report per run may be advancing at a time.
--
-- 'quarantined' has been in the `intake_state` CHECK since 0007 and no code
-- path could write it, because a quarantined row with no stated reason is not
-- reviewable. `quarantine_reason` is what makes the state writable, and the
-- CHECK below is what makes it unskippable.
--
-- Nothing here deletes or rewrites evidence. Supersession is two nullable
-- pointers and a timestamp; the superseded report keeps its bytes, its digest,
-- its storage keys, its citations, and any claims already derived from it.

ALTER TABLE research_reports
  -- Set on the OLD report when a replacement for the same run is accepted.
  -- RESTRICT: the replacement cannot be deleted out from under the record of
  -- what it replaced.
  -- DEFERRABLE INITIALLY DEFERRED because the replacement must be recorded on
  -- the old row *before* the new row is inserted: the uniqueness rule below
  -- allows only one current report per run, so the old one has to step out of
  -- the index first. Deferring the reference is what lets those two statements
  -- run in that order and still commit as one consistent state.
  ADD COLUMN superseded_by_report_id UUID
    REFERENCES research_reports (id) ON DELETE RESTRICT
    DEFERRABLE INITIALLY DEFERRED,
  ADD COLUMN superseded_at          TIMESTAMPTZ,

  -- Set on the NEW report, naming what it replaced. Both directions are stored
  -- because both questions get asked: "is this one still current" is answered
  -- on the old row, and "what did this replace" on the new one.
  ADD COLUMN replaces_report_id     UUID
    REFERENCES research_reports (id) ON DELETE RESTRICT,

  -- Why a report is held for identity review. Required whenever the state is
  -- 'quarantined' (see the CHECK below).
  ADD COLUMN quarantine_reason      TEXT,

  -- Operator-facing notes raised while resolving this report's identity —
  -- which run the duplicate bytes were first seen under, which report this one
  -- replaced. Retained rather than summarised, for the same reason as
  -- `packet_warnings` in 0008.
  ADD COLUMN identity_warnings      JSONB;

-- A supersession is a pointer and a time, or it is neither. Half of one would
-- leave a report that is current according to one column and replaced
-- according to the other.
ALTER TABLE research_reports
  ADD CONSTRAINT research_reports_supersession_paired
    CHECK ((superseded_by_report_id IS NULL) = (superseded_at IS NULL));

-- A report cannot replace or supersede itself.
ALTER TABLE research_reports
  ADD CONSTRAINT research_reports_supersession_not_self
    CHECK (superseded_by_report_id IS DISTINCT FROM id
           AND replaces_report_id IS DISTINCT FROM id);

-- Quarantine without a stated reason is not reviewable, and an unreviewable
-- hold becomes a permanent one. Enforced in the schema rather than in the
-- application so no future write path can produce a silent hold.
ALTER TABLE research_reports
  ADD CONSTRAINT research_reports_quarantine_reason_present
    CHECK (intake_state <> 'quarantined' OR quarantine_reason IS NOT NULL);

-- Backfill, before the uniqueness rule below can be created.
--
-- Under 0007 a run could accumulate several reports with different checksums,
-- because nothing said it could not. Those rows are real research and are not
-- touched beyond being ordered: for each run, the newest report stays current
-- and every older one is marked as superseded by it. This is the same
-- resolution the application now applies at intake, applied once to history.
WITH ranked AS (
  SELECT id,
         research_run_id,
         first_value(id) OVER (
           PARTITION BY research_run_id
           ORDER BY created_at DESC, id DESC
         ) AS current_id
    FROM research_reports
)
UPDATE research_reports r
   SET superseded_by_report_id = ranked.current_id,
       superseded_at           = now(),
       identity_warnings       = COALESCE(r.identity_warnings, '[]'::jsonb)
                                 || to_jsonb(ARRAY[
                                      'Superseded by the newest report for this research run '
                                      || 'when the one-current-report-per-run rule was introduced.'
                                    ]),
       updated_at              = now()
  FROM ranked
 WHERE ranked.id = r.id
   AND ranked.current_id <> r.id
   AND r.superseded_at IS NULL;

-- One report per research run may be advancing at any time.
--
-- This is the arbiter for the replacement rule, not a pre-check: two operators
-- submitting replacements for the same run concurrently both pass any SELECT
-- and only one can pass this. Quarantined and rejected reports are outside the
-- index because they are, by definition, not advancing — a held duplicate must
-- not block the run's real report from existing.
CREATE UNIQUE INDEX research_reports_current_run_key
  ON research_reports (research_run_id)
  WHERE superseded_at IS NULL
    AND intake_state NOT IN ('quarantined', 'rejected');

-- Supports "what replaced this" / "what is held" reads on the admin screens.
CREATE INDEX research_reports_superseded_by_idx
  ON research_reports (superseded_by_report_id)
  WHERE superseded_by_report_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Claim lineage
-- ---------------------------------------------------------------------------

-- Which report a claim was derived from.
--
-- 0002 deliberately gave `claims` no link to the job that produced it: a claim
-- stands on its captured source, not on its provenance. That remains true for
-- what a claim *asserts*. It is not sufficient for what a claim is *allowed to
-- do*: if a report is quarantined as a suspicious duplicate, statements
-- already imported from it must stop reaching public surfaces, and without a
-- link there is no way to find them.
--
-- Nullable, and NULL means "no report lineage recorded" rather than "clean":
-- claims imported before this migration have no recoverable link, and the
-- publication gate treats an absent link as no reason to withhold. RESTRICT so
-- a report cannot be deleted out from under the claims that cite it.
ALTER TABLE claims
  ADD COLUMN research_report_id UUID
    REFERENCES research_reports (id) ON DELETE RESTRICT;

-- Supports the publication gate's lineage check and "what came from this
-- report" on the admin screens.
CREATE INDEX claims_research_report_idx
  ON claims (research_report_id)
  WHERE research_report_id IS NOT NULL;
