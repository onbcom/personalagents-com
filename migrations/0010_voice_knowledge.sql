-- 0010 voice knowledge
--
-- Immutable, approval-gated VoiceGenie knowledge releases for "Persia" (SPEC.md
-- rev 2.3 §14.3/§14.4/§14.5/§14.8). A release is generated locally, reviewed and
-- approved by an authenticated operator, and exported as a file for later
-- MANUAL loading into VoiceGenie's knowledge base. This table records that
-- lifecycle; it does not, and must never, cause an upload — nothing here is
-- read by any network-calling code path.
--
-- The shape mirrors profile_revisions (0006_profiles.sql) on purpose: draft ->
-- approved -> superseded is the same "human approval freezes evidence" pattern
-- as profile publication, applied to a second surface that speaks approved
-- claims instead of rendering them. Differences from that table are named
-- below where they occur.

CREATE TABLE voice_knowledge_releases (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Unlike a profile revision (one row per platform, keyed by platform_id), a
  -- knowledge release is the single site-wide document Persia loads for every
  -- call, so releases are ordered against each other by a monotonic version
  -- number rather than partitioned per platform. Assigned as
  -- (SELECT COALESCE(MAX(version), 0) + 1 ...) inside the same transaction
  -- that inserts the row, so two concurrent generations cannot both claim the
  -- next number — the UNIQUE constraint below turns that race into a
  -- serialization failure instead of a silent duplicate.
  version             INTEGER NOT NULL UNIQUE,

  schema_version      TEXT NOT NULL,
  generator_version   TEXT NOT NULL,

  -- The full release, as data: identity, policy, facts, questions. Everything
  -- an export may contain is in here; there is no second source it consults.
  content             JSONB NOT NULL,

  -- Digests re-derived at approval against the live evidence gate. See
  -- src/lib/voice/knowledge-release.ts for exactly what each covers and why
  -- content_sha256 excludes the builtAt timestamp.
  content_sha256      TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  source_set_sha256   TEXT NOT NULL CHECK (source_set_sha256 ~ '^[0-9a-f]{64}$'),
  rubric_sha256       TEXT NOT NULL CHECK (rubric_sha256 ~ '^[0-9a-f]{64}$'),

  -- The rubric this release's questions were sourced from. A real foreign key
  -- (not just a recorded string) because an operator reading a stored release
  -- must be able to follow it back to the exact rubric row that produced its
  -- questions — the same reason recommendation_sessions.rubric_version is a
  -- foreign key (0004_site.sql). This is also why generation refuses a rubric
  -- that did not come from a real rubric_versions row (source = 'default'):
  -- there would be nothing for this column to reference.
  rubric_version      TEXT NOT NULL REFERENCES rubric_versions (version) ON DELETE RESTRICT,

  -- The exact claim ids the release was built from, so "what evidence backs
  -- this release" is answerable without re-parsing the JSONB content.
  claim_ids           UUID[] NOT NULL,

  state               TEXT NOT NULL DEFAULT 'draft'
                        CHECK (state IN ('draft', 'approved', 'superseded')),

  created_by          UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),

  approved_by         UUID REFERENCES users (id) ON DELETE SET NULL,
  approved_at         TIMESTAMPTZ,
  approval_note       TEXT,

  superseded_at       TIMESTAMPTZ,
  supersedes_release_id UUID REFERENCES voice_knowledge_releases (id) ON DELETE RESTRICT,

  CONSTRAINT voice_knowledge_releases_approval_attributed CHECK (
    state = 'draft' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)
  ),
  CONSTRAINT voice_knowledge_releases_not_self_superseding CHECK (
    supersedes_release_id IS NULL OR supersedes_release_id <> id
  )
);

CREATE INDEX voice_knowledge_releases_created_idx
  ON voice_knowledge_releases (created_at DESC);

-- At most one approved release at a time — there is exactly one Persia
-- knowledge base, so "the approved release" must be unambiguous the same way
-- "the published revision" is for profile_revisions.
CREATE UNIQUE INDEX voice_knowledge_releases_one_approved
  ON voice_knowledge_releases (state)
  WHERE state = 'approved';

-- Regenerating from unchanged evidence must not pile up duplicate drafts.
-- Scoped to state <> 'superseded' (not just 'draft') so a content digest that
-- matches the currently *approved* release is also caught — there is no
-- reason to draft a release identical to the one already live.
CREATE UNIQUE INDEX voice_knowledge_releases_content_sha256_live
  ON voice_knowledge_releases (content_sha256)
  WHERE state <> 'superseded';

-- ---------------------------------------------------------------------------
-- Immutability, enforced in the database
-- ---------------------------------------------------------------------------
--
-- A GRANT can restrict *which columns* a role may write, but it cannot express
-- "these columns are frozen once written, but these other columns may still
-- change on the very same row" — GRANT UPDATE is table- or column-list scoped
-- to a role, not conditional on which row or which prior value. It also cannot
-- stop app_user, which legitimately needs UPDATE to advance state, from also
-- overwriting content or a digest in the same statement. So the freeze is a
-- BEFORE UPDATE trigger: it inspects OLD vs NEW itself and raises unless every
-- content-bearing column is unchanged, leaving only the lifecycle columns
-- (state, approved_by/at, approval_note, superseded_at, supersedes_release_id)
-- free to move. This is the same problem profile_revisions.sql solves by
-- convention (nothing in the application ever issues that UPDATE) — this table
-- makes the convention a constraint instead, because "nothing in the
-- application does it" is not a property a compromised or buggy app_user
-- connection can be trusted to uphold.

CREATE OR REPLACE FUNCTION voice_knowledge_releases_freeze_content()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.version           IS DISTINCT FROM OLD.version
     OR NEW.schema_version    IS DISTINCT FROM OLD.schema_version
     OR NEW.generator_version IS DISTINCT FROM OLD.generator_version
     OR NEW.content           IS DISTINCT FROM OLD.content
     OR NEW.content_sha256    IS DISTINCT FROM OLD.content_sha256
     OR NEW.source_set_sha256 IS DISTINCT FROM OLD.source_set_sha256
     OR NEW.rubric_sha256     IS DISTINCT FROM OLD.rubric_sha256
     OR NEW.rubric_version    IS DISTINCT FROM OLD.rubric_version
     OR NEW.claim_ids         IS DISTINCT FROM OLD.claim_ids
     OR NEW.created_by        IS DISTINCT FROM OLD.created_by
     OR NEW.created_at        IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION
      'voice_knowledge_releases content is immutable once written (row %); only state, approval, and supersede columns may change',
      OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER voice_knowledge_releases_freeze_content
  BEFORE UPDATE ON voice_knowledge_releases
  FOR EACH ROW
  EXECUTE FUNCTION voice_knowledge_releases_freeze_content();

-- ---------------------------------------------------------------------------
-- Audit trail
-- ---------------------------------------------------------------------------
--
-- Reuses the existing append-only audit_log table (0002_evidence.sql) rather
-- than inventing a second audit mechanism: audit_log already has exactly the
-- shape a release lifecycle needs (actor, action, entity, detail, append-only
-- by grant), and a second table would only exist to duplicate it under a
-- different name. Actions used: voice_knowledge_release.generated / .approved
-- / .superseded / .exported.

-- ---------------------------------------------------------------------------
-- Grants (extending 0005_roles.sql)
-- ---------------------------------------------------------------------------
--
-- app_user generates, reads, and advances state; it never gets DELETE — an
-- immutable record that can be deleted is not immutable. publication_compiler
-- gets read-only access for the same reason it can read profile_revisions: it
-- may need to reason about what is currently approved without being able to
-- change it. The worker gets nothing: it has no reason to read or write a
-- Persia release, and this table grants it none.

GRANT SELECT, INSERT, UPDATE ON voice_knowledge_releases TO app_user;
GRANT SELECT ON voice_knowledge_releases TO publication_compiler;

-- backup_reader inherits SELECT through the default privileges set in 0005.
