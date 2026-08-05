-- 0011 voice consultations
--
-- What is kept of a completed voice consultation, and what may be done with it.
--
-- A call is the least trustworthy input this system has: it comes from a
-- third-party provider, it is mostly free text, and the person on the other end
-- never saw a form. This table is therefore deliberately NOT an evidence table.
-- Nothing recorded here can become a claim, a source, or anything a public page
-- or a spoken release can quote — there is no foreign key from claims or
-- sources to this table, and no path in the application that reads a row here
-- and writes one there. What a caller said is caller-supplied input, kept
-- privately, forever separate from the research record.
--
-- The shape is provider-neutral on purpose (SPEC §14.10): `provider` is a slug,
-- `provider_reference` is an opaque correlation handle, and `raw_intake` holds
-- the already-normalised VoiceConsultationIntake — never a vendor's PascalCase
-- payload. Swapping VoiceGenie for another provider changes what writes these
-- columns, not what they mean.
--
-- INGESTION IS AUTHENTICATED, ALWAYS. `ingest_source` admits exactly two
-- values: an operator pasting a payload into the admin surface, and a pull that
-- PersonalAgents.com initiates and the provider authenticates. There is no
-- 'webhook' member, because VoiceGenie documents no signature for its post-call
-- webhook (see src/lib/voice/voicegenie.ts) and an unsigned public POST is
-- anonymous internet traffic. Adding that member would be the one-line diff
-- that lets a stranger create consultation records; it is absent so that diff
-- has to be written deliberately and reviewed.

CREATE TABLE voice_consultations (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  schema_version          TEXT NOT NULL,

  -- Provider-neutral identity of where this came from.
  provider                TEXT NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]*$'),
  provider_reference      TEXT NOT NULL CHECK (length(provider_reference) BETWEEN 1 AND 200),
  ingest_source           TEXT NOT NULL
                            CHECK (ingest_source IN ('manual_import', 'authenticated_pull')),

  -- The exact approved knowledge release the call was answered under, plus the
  -- digest of its content. A real foreign key, for the same reason
  -- voice_knowledge_releases.rubric_version is one: an operator reading this
  -- row must be able to follow it back to the precise document whose questions
  -- the caller was asked, not to whatever is approved today. The digest is
  -- stored alongside so a mismatch between the two is detectable without
  -- re-reading the release.
  release_id              UUID NOT NULL REFERENCES voice_knowledge_releases (id) ON DELETE RESTRICT,
  release_content_sha256  TEXT NOT NULL CHECK (release_content_sha256 ~ '^[0-9a-f]{64}$'),
  rubric_version          TEXT NOT NULL REFERENCES rubric_versions (version) ON DELETE RESTRICT,

  captured_at             TIMESTAMPTZ NOT NULL,

  -- ---------------------------------------------------------------------
  -- Consent: four separate decisions
  -- ---------------------------------------------------------------------
  --
  -- Being recorded is not agreeing to be emailed; agreeing to one summary is
  -- not agreeing to be contacted about a service; and none of those is
  -- agreeing to marketing. Each decision carries its own version and its own
  -- timestamp so that what a person agreed to — in the words used at the time —
  -- is reconstructable from the row rather than inferred from the current
  -- script. The CHECK constraints make "granted with no version or time" and
  -- "withheld but stamped" both unrepresentable, so a consent this system
  -- cannot defend cannot be stored in the first place.

  recording_consent           BOOLEAN NOT NULL DEFAULT false,
  recording_consent_version   TEXT,
  recording_consent_at        TIMESTAMPTZ,

  summary_consent             BOOLEAN NOT NULL DEFAULT false,
  summary_consent_version     TEXT,
  summary_consent_at          TIMESTAMPTZ,

  contact_consent             BOOLEAN NOT NULL DEFAULT false,
  contact_consent_version     TEXT,
  contact_consent_at          TIMESTAMPTZ,

  marketing_consent           BOOLEAN NOT NULL DEFAULT false,
  marketing_consent_version   TEXT,
  marketing_consent_at        TIMESTAMPTZ,

  CONSTRAINT voice_consultations_recording_consent_attributed CHECK (
    (recording_consent AND recording_consent_version IS NOT NULL AND recording_consent_at IS NOT NULL)
    OR (NOT recording_consent AND recording_consent_version IS NULL AND recording_consent_at IS NULL)
  ),
  CONSTRAINT voice_consultations_summary_consent_attributed CHECK (
    (summary_consent AND summary_consent_version IS NOT NULL AND summary_consent_at IS NOT NULL)
    OR (NOT summary_consent AND summary_consent_version IS NULL AND summary_consent_at IS NULL)
  ),
  CONSTRAINT voice_consultations_contact_consent_attributed CHECK (
    (contact_consent AND contact_consent_version IS NOT NULL AND contact_consent_at IS NOT NULL)
    OR (NOT contact_consent AND contact_consent_version IS NULL AND contact_consent_at IS NULL)
  ),
  CONSTRAINT voice_consultations_marketing_consent_attributed CHECK (
    (marketing_consent AND marketing_consent_version IS NOT NULL AND marketing_consent_at IS NOT NULL)
    OR (NOT marketing_consent AND marketing_consent_version IS NULL AND marketing_consent_at IS NULL)
  ),

  -- ---------------------------------------------------------------------
  -- What was kept, and for how long
  -- ---------------------------------------------------------------------
  --
  -- The provider-neutral intake exactly as normalised — including the
  -- transcript, when one was consented to. Private: no public read path
  -- selects this column, and the grants below give it to no role that serves
  -- public pages. It is retained rather than mined; `retention_status` and
  -- `retention_expires_at` make "how long may we still hold this" a property of
  -- the row instead of a policy document nobody enforces.
  raw_intake              JSONB NOT NULL,
  retention_status        TEXT NOT NULL DEFAULT 'retained'
                            CHECK (retention_status IN ('retained', 'redacted', 'purged')),
  retention_expires_at    TIMESTAMPTZ NOT NULL,

  -- Only answers that exactly matched a canonical question key and an allowed
  -- importance value from the release above. Free text never lands here; see
  -- src/lib/voice/consultation-intake.ts.
  normalized_answers      JSONB NOT NULL,

  -- Anything an operator should know that did not stop processing (an
  -- unusable address, a provider that could not be reached). Surfaced in the
  -- admin detail view rather than only in a log.
  warnings                JSONB NOT NULL DEFAULT '[]'::jsonb,

  status                  TEXT NOT NULL DEFAULT 'recorded'
                            CHECK (status IN ('recorded', 'recommended', 'failed')),

  -- The deterministic recommendation this call produced, by reference. The
  -- ranking itself is NOT duplicated here: it lives in recommendation_sessions
  -- exactly as a web finder result does, which is what makes a voice
  -- recommendation replayable by, and identical in kind to, the web one — and
  -- what keeps this table structurally unable to hold a second, divergent
  -- answer.
  recommendation_session_id UUID REFERENCES recommendation_sessions (id) ON DELETE SET NULL,

  -- Present only when a summary was consented to and the address validated.
  email                   TEXT,
  email_state             TEXT NOT NULL DEFAULT 'not_requested'
                            CHECK (email_state IN ('not_requested', 'pending', 'sent',
                                                   'failed', 'not_configured')),
  email_send_id           UUID REFERENCES email_sends (id) ON DELETE SET NULL,

  -- An address may only be held where a consent to use it was recorded.
  CONSTRAINT voice_consultations_email_requires_consent CHECK (
    email IS NULL OR summary_consent OR contact_consent
  ),

  created_by              UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotency, in the schema rather than by convention. Re-importing the same
-- call — an operator pasting twice, a pull that repeats after a crash —
-- collides here, so the service re-reads the original row instead of running a
-- second recommendation or sending a second email.
CREATE UNIQUE INDEX voice_consultations_provider_reference_key
  ON voice_consultations (provider, provider_reference);

CREATE INDEX voice_consultations_captured_idx ON voice_consultations (captured_at DESC);
CREATE INDEX voice_consultations_retention_idx
  ON voice_consultations (retention_expires_at)
  WHERE retention_status = 'retained';

-- ---------------------------------------------------------------------------
-- Immutability of what was captured
-- ---------------------------------------------------------------------------
--
-- The same argument as voice_knowledge_releases (0010): a GRANT cannot express
-- "these columns are frozen once written while these others may still move",
-- and the application legitimately needs UPDATE to attach a recommendation
-- session, record an email outcome, and later redact. So provenance, consent,
-- and the captured answers are frozen by trigger. Redaction is the one
-- exception, and a narrow one: raw_intake may change only in the direction of
-- less data — when retention_status leaves 'retained'. A record of what someone
-- said cannot be edited into a record of something else.

CREATE OR REPLACE FUNCTION voice_consultations_freeze_capture()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.schema_version          IS DISTINCT FROM OLD.schema_version
     OR NEW.provider                IS DISTINCT FROM OLD.provider
     OR NEW.provider_reference      IS DISTINCT FROM OLD.provider_reference
     OR NEW.ingest_source           IS DISTINCT FROM OLD.ingest_source
     OR NEW.release_id              IS DISTINCT FROM OLD.release_id
     OR NEW.release_content_sha256  IS DISTINCT FROM OLD.release_content_sha256
     OR NEW.rubric_version          IS DISTINCT FROM OLD.rubric_version
     OR NEW.captured_at             IS DISTINCT FROM OLD.captured_at
     OR NEW.normalized_answers      IS DISTINCT FROM OLD.normalized_answers
     OR NEW.recording_consent       IS DISTINCT FROM OLD.recording_consent
     OR NEW.recording_consent_version IS DISTINCT FROM OLD.recording_consent_version
     OR NEW.recording_consent_at    IS DISTINCT FROM OLD.recording_consent_at
     OR NEW.summary_consent         IS DISTINCT FROM OLD.summary_consent
     OR NEW.summary_consent_version IS DISTINCT FROM OLD.summary_consent_version
     OR NEW.summary_consent_at      IS DISTINCT FROM OLD.summary_consent_at
     OR NEW.contact_consent         IS DISTINCT FROM OLD.contact_consent
     OR NEW.contact_consent_version IS DISTINCT FROM OLD.contact_consent_version
     OR NEW.contact_consent_at      IS DISTINCT FROM OLD.contact_consent_at
     OR NEW.marketing_consent       IS DISTINCT FROM OLD.marketing_consent
     OR NEW.marketing_consent_version IS DISTINCT FROM OLD.marketing_consent_version
     OR NEW.marketing_consent_at    IS DISTINCT FROM OLD.marketing_consent_at
     OR NEW.created_by              IS DISTINCT FROM OLD.created_by
     OR NEW.created_at              IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION
      'voice_consultations capture and consent are immutable once written (row %); only recommendation, email, retention and status columns may change',
      OLD.id;
  END IF;

  IF NEW.raw_intake IS DISTINCT FROM OLD.raw_intake
     AND NEW.retention_status = 'retained'
  THEN
    RAISE EXCEPTION
      'voice_consultations.raw_intake may only change as part of redaction (row %)',
      OLD.id;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER voice_consultations_freeze_capture
  BEFORE UPDATE ON voice_consultations
  FOR EACH ROW
  EXECUTE FUNCTION voice_consultations_freeze_capture();

-- ---------------------------------------------------------------------------
-- Grants (extending 0005_roles.sql)
-- ---------------------------------------------------------------------------
--
-- app_user records a consultation, attaches its recommendation session, and
-- records what the email provider actually did. It gets no DELETE: retention is
-- expressed by redaction, and a record that can be silently deleted is not a
-- record of consent.
--
-- hermes_worker and publication_compiler get NOTHING. Neither has any business
-- reading a caller's transcript or phone number, and the compiler in particular
-- must remain structurally unable to see a sentence a caller said while it is
-- deciding what may be published. backup_reader's SELECT comes from the default
-- privileges in 0005 and is what makes the record restorable.

GRANT SELECT, INSERT, UPDATE ON voice_consultations TO app_user;
