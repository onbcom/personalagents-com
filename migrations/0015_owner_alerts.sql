-- 0015 owner alerts: making an implementation-assistance request reach a person
--
-- Forward-only and purely additive. 0004 created `consultation_requests`, 0009
-- gave it the `implementation_assistance` intent and the consent under which the
-- address was given, and both are committed history that this file does not
-- rewrite. Every column below is new, every one has a default, and no existing
-- contact, consent, status or intent value is touched — a row written before
-- this feature existed keeps meaning exactly what it meant.
--
-- ---------------------------------------------------------------------------
-- What was actually broken
-- ---------------------------------------------------------------------------
--
-- `consultation_requests` had two writers and no readers. A visitor could ask
-- for help implementing their recommendation, receive an acknowledgement, and
-- have the row committed — and nobody would ever be told it existed.
-- `OWNER_ALERT_EMAIL` was declared in the environment and referenced by no
-- code. The request was durable and invisible, which is the worst of both: the
-- site had taken someone's contact details and their consent to be contacted,
-- and then quietly did nothing with them.
--
-- So this adds the state that says whether a human was told, and — the part
-- that matters more — the state that says when one was NOT. An alert that
-- cannot be delivered has to leave a row that admits it, because the failure
-- mode being fixed here is precisely a request that looks handled and is not.
--
-- ---------------------------------------------------------------------------
-- Why the state lives on the request rather than in a job table
-- ---------------------------------------------------------------------------
--
-- The alert is a property of the request: at most one owner alert is owed per
-- request, forever. Putting it in `jobs` would allow two rows to disagree about
-- whether the same request had been announced, and would make "has anyone been
-- told about this request" a join instead of a column. Keeping it here also
-- means the claiming UPDATE below is a single-row, single-statement operation,
-- which is what makes concurrent attempts safe without a transaction.
--
-- The default is 'not_requested', not 'pending'. Every row that exists when this
-- migration runs predates the alerting feature and was never owed an alert;
-- defaulting to 'pending' would manufacture a backlog of obligations that were
-- never incurred and mail the owner about months-old requests the moment the
-- feature went live.

ALTER TABLE consultation_requests
  ADD COLUMN owner_alert_state TEXT NOT NULL DEFAULT 'not_requested'
    CHECK (owner_alert_state IN ('not_requested', 'pending', 'sending', 'sent', 'failed', 'not_configured')),
  -- Counts attempts CONSUMED, incremented by the claim itself rather than after
  -- a send returns. An attempt that crashes mid-flight must still be counted, or
  -- the bound it exists to enforce is not a bound.
  ADD COLUMN owner_alert_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (owner_alert_attempts >= 0),
  -- Points at the `email_sends` row (0004), so what the provider was actually
  -- told and what it actually answered stays reconstructable from the request.
  -- ON DELETE SET NULL: losing the send log must not take the request with it.
  ADD COLUMN owner_alert_email_send_id UUID
    REFERENCES email_sends (id) ON DELETE SET NULL,
  -- The last failure, in the provider's own words, bounded. This is operator
  -- diagnostics and is never shown to a visitor.
  ADD COLUMN owner_alert_error TEXT,
  -- Doubles as the lease timestamp: it is what lets a later attempt tell a send
  -- that is genuinely in flight from one whose process died holding 'sending'.
  ADD COLUMN owner_alert_last_attempt_at TIMESTAMPTZ;

-- ---------------------------------------------------------------------------
-- The operator queue
-- ---------------------------------------------------------------------------
--
-- /admin/requests/ reads assistance requests newest-first, and the states an
-- operator has to act on ('failed', 'not_configured') are the rare ones. A
-- partial index on the assistance intent keeps that read off a full scan of a
-- table that also holds voice consultation rows, and keeps voice rows out of
-- the index entirely.

CREATE INDEX consultation_requests_owner_alert_idx
  ON consultation_requests (owner_alert_state, created_at DESC)
  WHERE intent = 'implementation_assistance';

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
--
-- Nothing new is needed: 0005_roles.sql already grants app_user SELECT, INSERT
-- and UPDATE on this table, and new columns inherit the table-level grant. The
-- worker and the publication compiler are still given nothing here — neither has
-- any reason to read a visitor's email address, so neither can.
