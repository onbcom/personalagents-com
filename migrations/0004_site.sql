-- 0004 site
--
-- Visitor-facing tables: the recommendation rubric, finder sessions, newsletter
-- subscriptions, and consultation requests.

-- A versioned, deterministic scoring rubric. The rubric is data, not code, so a
-- past recommendation can be replayed exactly as it was produced: the session
-- records which rubric version scored it.
CREATE TABLE rubric_versions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version     TEXT NOT NULL UNIQUE,
  definition  JSONB NOT NULL,
  active      BOOLEAN NOT NULL DEFAULT false,
  created_by  UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at  TIMESTAMPTZ
);

-- Exactly one rubric may be active at a time. Two active rubrics would make the
-- recommendation non-deterministic, which is the one property it must have.
CREATE UNIQUE INDEX rubric_versions_single_active
  ON rubric_versions ((active)) WHERE active;

CREATE TABLE recommendation_sessions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rubric_version TEXT NOT NULL REFERENCES rubric_versions (version) ON DELETE RESTRICT,
  -- The visitor's answers, and the resulting shortlist with its per-option
  -- reasoning. Both are stored so a recommendation can be explained later
  -- exactly as it was given.
  answers        JSONB NOT NULL,
  result         JSONB NOT NULL,
  -- 0 is a legitimate outcome: nothing verified fits. Capped at 3 by the service.
  option_count   INTEGER NOT NULL CHECK (option_count BETWEEN 0 AND 3),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX recommendation_sessions_created_idx
  ON recommendation_sessions (created_at DESC);

CREATE TABLE newsletter_subscribers (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email            TEXT NOT NULL,
  -- Double opt-in: a row exists from the moment the address is submitted, but
  -- nothing is sent until confirmed_at is set.
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'confirmed', 'unsubscribed', 'bounced')),
  confirm_token_sha256 TEXT CHECK (confirm_token_sha256 ~ '^[0-9a-f]{64}$'),
  confirm_expires_at TIMESTAMPTZ,
  confirmed_at     TIMESTAMPTZ,
  -- Unsubscribe tokens are stored hashed for the same reason session tokens are:
  -- a database read must not yield a working credential.
  unsubscribe_token_sha256 TEXT CHECK (unsubscribe_token_sha256 ~ '^[0-9a-f]{64}$'),
  unsubscribed_at  TIMESTAMPTZ,
  source_path      TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX newsletter_subscribers_email_lower_key
  ON newsletter_subscribers (lower(email));

CREATE TABLE consultation_requests (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id     UUID REFERENCES recommendation_sessions (id) ON DELETE SET NULL,
  email          TEXT NOT NULL,
  name           TEXT,
  channel        TEXT NOT NULL CHECK (channel IN ('email', 'voice')),
  status         TEXT NOT NULL DEFAULT 'received'
                   CHECK (status IN ('received', 'contacted', 'scheduled',
                                     'completed', 'declined')),
  notes          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX consultation_requests_status_idx ON consultation_requests (status);

-- Outbound email log. Every send is recorded before dispatch, so a provider
-- outage or a duplicate trigger is visible rather than silent.
CREATE TABLE email_sends (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  to_email       TEXT NOT NULL,
  template       TEXT NOT NULL,
  -- Deduplicates a retry of the same logical send.
  dedupe_key     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued', 'sent', 'failed', 'suppressed')),
  provider_message_id TEXT,
  error          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at        TIMESTAMPTZ
);

CREATE UNIQUE INDEX email_sends_dedupe_key ON email_sends (dedupe_key);

-- Simple durable rate limiting for unauthenticated endpoints. Postgres-backed
-- rather than in-memory, because serverless instances do not share memory and an
-- in-memory limiter on Netlify would be no limiter at all.
CREATE TABLE rate_limits (
  bucket      TEXT NOT NULL,
  identifier  TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, identifier, window_start)
);

CREATE INDEX rate_limits_window_idx ON rate_limits (window_start);
