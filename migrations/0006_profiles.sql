-- 0006 profiles
--
-- Published profiles: the immutable revision, and the pointer that says which
-- one the public sees. SPEC.md rev 2.3 §10.5 and §11.6.
--
-- The separation is the point. `profile_revisions` is a write-once record of
-- what was published, built from a locked set of approved claims. It is never
-- edited and never deleted — a page that was wrong must remain readable in the
-- record, because the corrections page has to be able to say what was said and
-- when it stopped being said. `profile_active_revisions` is one small mutable
-- row per platform naming the revision currently served. Publishing is
-- therefore a pointer switch, not a content edit, and reversing a bad
-- publication is the same switch in the other direction.
--
-- Public delivery reads these two tables only. It never reads `claims`, so an
-- unapproved, expired, or conflicting claim has no path to a public page even
-- if the application logic that filters them were bypassed entirely.

CREATE TABLE profile_revisions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_id             UUID NOT NULL REFERENCES platforms (id) ON DELETE RESTRICT,

  -- The schema and the code that produced the document, so a document written
  -- by an older generator stays interpretable after both move on.
  schema_version          TEXT NOT NULL,
  generator_version       TEXT NOT NULL,

  -- The rendered public page, as data. Everything the public route may say
  -- about this platform is in here; there is no second source it consults.
  document                JSONB NOT NULL,

  -- The complete supporting claim set and its digest (§11.6). Publication
  -- re-derives the digest from the live publication gate and refuses to
  -- activate a revision whose evidence moved after it was built.
  claim_ids               UUID[] NOT NULL,
  claim_set_sha256        TEXT NOT NULL CHECK (claim_set_sha256 ~ '^[0-9a-f]{64}$'),

  state                   TEXT NOT NULL DEFAULT 'draft'
                            CHECK (state IN ('draft', 'published', 'superseded', 'rolled_back')),

  -- The revision this one replaced, so a rollback knows where to return to
  -- without reconstructing history from timestamps.
  supersedes_revision_id  UUID REFERENCES profile_revisions (id) ON DELETE RESTRICT,

  created_by              UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by             UUID REFERENCES users (id) ON DELETE SET NULL,
  published_at            TIMESTAMPTZ,
  superseded_at           TIMESTAMPTZ,

  -- Publication is a human act and must be attributable to the human who
  -- performed it. Enforced here so no code path can publish anonymously.
  CONSTRAINT profile_revisions_approval_attributed CHECK (
    state <> 'published' OR (approved_by IS NOT NULL AND published_at IS NOT NULL)
  ),
  CONSTRAINT profile_revisions_not_self_superseding CHECK (
    supersedes_revision_id IS NULL OR supersedes_revision_id <> id
  ),
  -- A revision with no claims behind it is an empty promise of evidence.
  CONSTRAINT profile_revisions_has_evidence CHECK (cardinality(claim_ids) > 0)
);

CREATE INDEX profile_revisions_platform_idx ON profile_revisions (platform_id, created_at DESC);

-- At most one published revision per platform. Two would make "the active
-- version" ambiguous, and an ambiguous active version is one that can be
-- resolved differently by two readers.
CREATE UNIQUE INDEX profile_revisions_one_published_per_platform
  ON profile_revisions (platform_id)
  WHERE state = 'published';

-- The active-version pointer. One row per platform, by primary key: the
-- "atomically switch a small durable pointer" of §11.6 is a single-row upsert,
-- so a reader either sees the old revision or the new one and never both.
CREATE TABLE profile_active_revisions (
  platform_id           UUID PRIMARY KEY REFERENCES platforms (id) ON DELETE RESTRICT,
  revision_id           UUID NOT NULL REFERENCES profile_revisions (id) ON DELETE RESTRICT,
  -- The rollback predecessor. Kept on the pointer as well as on the revision so
  -- a reversal needs one read, not a walk backwards through history.
  previous_revision_id  UUID REFERENCES profile_revisions (id) ON DELETE RESTRICT,
  activated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_by          UUID REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT profile_active_revisions_distinct CHECK (
    previous_revision_id IS NULL OR previous_revision_id <> revision_id
  )
);

-- ---------------------------------------------------------------------------
-- Grants (extending 0005_roles.sql)
-- ---------------------------------------------------------------------------
--
-- No role may DELETE a revision. An immutable record that can be deleted is not
-- immutable: rollback marks state, it never removes history.

GRANT SELECT, INSERT, UPDATE ON profile_revisions TO app_user;
GRANT SELECT, INSERT, UPDATE ON profile_active_revisions TO app_user;

-- The publication compiler reads evidence and writes revisions; it has no
-- reason to touch claims, and 0005 already denies it that.
GRANT SELECT, INSERT, UPDATE ON profile_revisions TO publication_compiler;
GRANT SELECT, INSERT, UPDATE ON profile_active_revisions TO publication_compiler;

-- backup_reader inherits SELECT through the default privileges set in 0005.
