-- 0002 evidence
--
-- The core of the product: platforms, captured sources, and atomic claims.
--
-- The rule this schema exists to enforce is that a public statement cannot exist
-- without an approved claim, and a claim cannot exist without a captured source.
-- That is expressed as NOT NULL foreign keys rather than as application logic,
-- because application logic can be bypassed by the next feature.

CREATE TABLE platforms (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  vendor       TEXT,
  homepage_url TEXT,
  -- Publication is explicit and defaults to off. A newly created platform is
  -- never visible until something deliberately publishes it.
  status       TEXT NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'in_review', 'published', 'withdrawn')),
  published_at TIMESTAMPTZ,
  withdrawn_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX platforms_status_idx ON platforms (status);

-- A captured source. Immutable by convention and by grant: the application role
-- may INSERT and SELECT but not UPDATE (see 0005_roles.sql). A link is not
-- evidence — the captured object in R2 is.
CREATE TABLE sources (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_id    UUID REFERENCES platforms (id) ON DELETE RESTRICT,
  url            TEXT NOT NULL,
  title          TEXT,
  publisher      TEXT,
  -- 'vendor_doc' carries more weight than 'third_party'; 'model_output' is
  -- explicitly NOT evidence and may never support a published claim.
  source_type    TEXT NOT NULL
                   CHECK (source_type IN ('vendor_doc', 'vendor_pricing', 'vendor_terms',
                                          'third_party', 'regulatory', 'manual_note')),
  -- R2 object key of the captured snapshot, plus its digest. Both required:
  -- a capture with no digest cannot be shown to be the thing that was read.
  storage_key    TEXT NOT NULL,
  content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  content_type   TEXT NOT NULL,
  byte_size      BIGINT NOT NULL CHECK (byte_size > 0),
  captured_at    TIMESTAMPTZ NOT NULL,
  captured_by    UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX sources_platform_idx ON sources (platform_id);
CREATE UNIQUE INDEX sources_storage_key_key ON sources (storage_key);

-- An atomic claim: one fact, one source, one review decision, one expiry.
CREATE TABLE claims (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_id     UUID NOT NULL REFERENCES platforms (id) ON DELETE CASCADE,
  -- The claim is REQUIRED to point at a captured source. There is deliberately no
  -- nullable path here: an unsourced claim cannot be represented in this schema.
  source_id       UUID NOT NULL REFERENCES sources (id) ON DELETE RESTRICT,

  -- Machine-comparable form, used by the recommendation rubric.
  attribute       TEXT NOT NULL,
  value_text      TEXT,
  value_number    NUMERIC,
  value_boolean   BOOLEAN,
  unit            TEXT,

  -- Human-readable form, used on public pages verbatim.
  statement       TEXT NOT NULL,
  -- The exact text in the source that supports the statement.
  source_excerpt  TEXT NOT NULL,

  review_state    TEXT NOT NULL DEFAULT 'pending'
                    CHECK (review_state IN ('pending', 'approved', 'rejected', 'needs_info')),
  reviewed_by     UUID REFERENCES users (id) ON DELETE SET NULL,
  reviewed_at     TIMESTAMPTZ,
  review_note     TEXT,

  verified_at     TIMESTAMPTZ NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,

  withdrawn_at    TIMESTAMPTZ,
  withdrawn_reason TEXT,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- A claim always expires after it was verified. Guarantees the staleness check
  -- has a meaningful window rather than an accidental zero one.
  CONSTRAINT claims_expiry_after_verification CHECK (expires_at > verified_at),
  -- An approved claim must record who approved it and when. Prevents a code path
  -- from flipping state without attribution.
  CONSTRAINT claims_approval_attributed CHECK (
    review_state <> 'approved' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
  )
);

CREATE INDEX claims_platform_idx ON claims (platform_id);
CREATE INDEX claims_review_state_idx ON claims (review_state);
CREATE INDEX claims_expires_at_idx ON claims (expires_at);
CREATE INDEX claims_attribute_idx ON claims (attribute);

-- Two approved claims that contradict each other. While a conflict is open, both
-- are withheld from publication: the site says nothing rather than picking one.
CREATE TABLE claim_conflicts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_a_id    UUID NOT NULL REFERENCES claims (id) ON DELETE CASCADE,
  claim_b_id    UUID NOT NULL REFERENCES claims (id) ON DELETE CASCADE,
  detected_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at   TIMESTAMPTZ,
  resolved_by   UUID REFERENCES users (id) ON DELETE SET NULL,
  resolution    TEXT,
  CONSTRAINT claim_conflicts_distinct CHECK (claim_a_id <> claim_b_id)
);

CREATE UNIQUE INDEX claim_conflicts_pair_key
  ON claim_conflicts (least(claim_a_id, claim_b_id), greatest(claim_a_id, claim_b_id))
  WHERE resolved_at IS NULL;

-- Append-only audit trail. No UPDATE or DELETE grant is issued for this table to
-- any application role (see 0005_roles.sql).
CREATE TABLE audit_log (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_type  TEXT NOT NULL CHECK (actor_type IN ('user', 'worker', 'system')),
  actor_id    TEXT,
  action      TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id   TEXT,
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id);
CREATE INDEX audit_log_occurred_at_idx ON audit_log (occurred_at DESC);
