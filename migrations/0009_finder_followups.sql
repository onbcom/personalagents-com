-- 0009 finder follow-ups
--
-- What a visitor may ask for once the finder has answered them: the shortlist
-- by email, and help implementing it. Both are optional, both are separate
-- decisions, and neither may be acted on by anyone who merely knows a session's
-- UUID.
--
-- The ownership token is the reason for the first two columns. A
-- recommendation session is created by an anonymous GET and has no account
-- behind it, so "is this your session?" cannot be answered from a login. It is
-- answered instead by a 256-bit token issued in the same INSERT that creates
-- the session and handed only to the browser that ran the finder. Only its
-- SHA-256 hash is stored, exactly as newsletter and unsubscribe tokens are
-- (0004_site.sql): a read of this table — a backup, a replica, an operator
-- with SELECT — yields nothing that can request anyone's summary.
--
-- No email address is added to `recommendation_sessions`. The session must stay
-- unable to identify a person (SPEC; 0004_site.sql). An address lives on the
-- follow-up row a visitor deliberately created, and nowhere else.

ALTER TABLE recommendation_sessions
  ADD COLUMN access_token_sha256 TEXT
    CHECK (access_token_sha256 IS NULL OR access_token_sha256 ~ '^[0-9a-f]{64}$'),
  -- Bounded lifetime: a capability that never expires is a capability that
  -- leaks eventually. A summary is useful for weeks, not forever.
  ADD COLUMN access_expires_at   TIMESTAMPTZ;

CREATE UNIQUE INDEX recommendation_sessions_access_token_key
  ON recommendation_sessions (access_token_sha256)
  WHERE access_token_sha256 IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Emailed summary requests
-- ---------------------------------------------------------------------------

CREATE TABLE recommendation_summary_requests (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id     UUID NOT NULL REFERENCES recommendation_sessions (id) ON DELETE CASCADE,
  email          TEXT NOT NULL,

  -- Consent to receive this one summary. Versioned so that what a person
  -- agreed to can be reconstructed later, rather than inferred from whatever
  -- the current wording happens to be.
  summary_consent_version TEXT NOT NULL,
  summary_consent_at      TIMESTAMPTZ NOT NULL,

  -- Marketing is a separate decision with its own version, and its absence is
  -- the default. A NULL here means the visitor did not opt in — it is not an
  -- unknown to be resolved optimistically later.
  marketing_opt_in         BOOLEAN NOT NULL DEFAULT false,
  marketing_consent_version TEXT,
  marketing_consent_at      TIMESTAMPTZ,

  -- 'pending' until the provider has answered. 'not_configured' is a distinct
  -- state from 'failed' because they need different responses: one is a
  -- deployment that has no credentials, the other is a provider that rejected
  -- or dropped a real attempt. Neither may ever be reported to a visitor as
  -- delivery.
  status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'sent', 'failed', 'not_configured')),
  email_send_id  UUID REFERENCES email_sends (id) ON DELETE SET NULL,
  error          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One request per session per address. This is what makes a retry idempotent
-- at the storage layer rather than by convention: a double submit collides here
-- and re-reads the original row (and therefore the original dedupe key), so the
-- Emailit adapter sees a repeat rather than a new message.
CREATE UNIQUE INDEX recommendation_summary_requests_session_email_key
  ON recommendation_summary_requests (session_id, lower(email));

CREATE INDEX recommendation_summary_requests_status_idx
  ON recommendation_summary_requests (status);

-- ---------------------------------------------------------------------------
-- Implementation assistance
-- ---------------------------------------------------------------------------
--
-- Reuses `consultation_requests` rather than adding a table: this is the same
-- record — someone asked to be contacted, with notes, and an operator works it
-- through the same statuses. What it needs that the table did not have is which
-- intent it is, and the consent under which the address was given.
--
-- The default keeps every existing row meaning exactly what it meant before.

ALTER TABLE consultation_requests
  ADD COLUMN intent TEXT NOT NULL DEFAULT 'consultation'
    CHECK (intent IN ('consultation', 'implementation_assistance')),
  ADD COLUMN contact_consent_version TEXT,
  ADD COLUMN contact_consent_at      TIMESTAMPTZ;

-- Idempotence for the assistance intent only, and only where a session is
-- known. Existing consultation rows are untouched by this index.
CREATE UNIQUE INDEX consultation_requests_assistance_key
  ON consultation_requests (session_id, lower(email))
  WHERE intent = 'implementation_assistance' AND session_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
--
-- `recommendation_sessions` deliberately keeps its INSERT-only grant from
-- 0005_roles.sql: the access token is issued in the INSERT that creates the
-- session, so nothing needs to update the row afterwards, and withholding
-- UPDATE means a bug cannot re-point an existing session at a new token.

GRANT SELECT, INSERT, UPDATE ON recommendation_summary_requests TO app_user;

-- The worker and the publication compiler are given nothing here. Neither has
-- any reason to read a visitor's email address, and so neither can.
