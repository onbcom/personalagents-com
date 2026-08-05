/**
 * The database side of a VoiceGenie knowledge release: generate a draft,
 * approve it, read it back, export it. migrations/0010_voice_knowledge.sql
 * defines the table this module owns; ./knowledge-release.ts defines the pure
 * document shape and every digest this module trusts.
 *
 * The lifecycle mirrors ../profile/revisions.ts on purpose — draft, human
 * approval, supersede, with digests re-derived against the live evidence gate
 * at the moment of approval rather than trusted from when the draft was built
 * — because it is the same safety property applied to a second surface that
 * speaks approved claims instead of rendering them:
 *
 *   generate (always 'draft')  →  a human approves it  →  supersede the
 *   previous approved release, atomically
 *
 * Three things this module deliberately never does, each enforced structurally
 * rather than by convention:
 *
 *   1. It never calls VoiceGenie, or any other network endpoint. There is no
 *      `fetch` anywhere in this file. "Export" means returning bytes to an
 *      authenticated operator's browser; loading them into VoiceGenie is a
 *      manual step outside this codebase, by design (see the route handler in
 *      src/app/admin/voice/[id]/export/route.ts).
 *   2. It never inserts a release in any state but 'draft'. Only
 *      `approveVoiceKnowledgeRelease` can move a row to 'approved', and only
 *      after a human calls it with the exact digest they reviewed.
 *   3. It never lets a rubric that has no `rubric_versions` row back a
 *      release. `voice_knowledge_releases.rubric_version` is a foreign key
 *      (0010_voice_knowledge.sql); `activeRubric()`'s `source: 'default'` path
 *      exists precisely for the case where no such row exists yet
 *      (../recommendation/rubric.ts), and a release built from it would have
 *      nothing for that foreign key to reference. So generation refuses
 *      outright rather than inventing a placeholder rubric version string.
 */
import { sql, sqlOne, transaction } from '../db'
import { publishableClaims, type PublishableClaim } from '../evidence/publication'
import { activeRubric } from '../recommendation/rubric'
import {
  buildVoiceKnowledgeRelease,
  parseVoiceKnowledgeRelease,
  voiceKnowledgeContentSha256,
  voiceKnowledgeRubricSha256,
  voiceKnowledgeSourceSetSha256,
  type VoiceKnowledgePlatformIdentity,
  type VoiceKnowledgeRelease,
} from './knowledge-release'

export type VoiceKnowledgeErrorCode =
  | 'not_found'
  | 'no_rubric'
  | 'no_evidence'
  | 'invalid_state'
  | 'digest_mismatch'
  | 'drifted'
  | 'stale'
  | 'not_approved'
  | 'unparseable'

/** Mirrors `ProfileError` (../profile/revisions.ts): a named, catchable code. */
export class VoiceKnowledgeError extends Error {
  constructor(
    message: string,
    readonly code: VoiceKnowledgeErrorCode,
    readonly detail?: unknown,
  ) {
    super(message)
    this.name = 'VoiceKnowledgeError'
  }
}

export type VoiceKnowledgeReleaseState = 'draft' | 'approved' | 'superseded'

export type StoredVoiceKnowledgeRelease = {
  id: string
  version: number
  state: VoiceKnowledgeReleaseState
  release: VoiceKnowledgeRelease
  contentSha256: string
  sourceSetSha256: string
  rubricSha256: string
  rubricVersion: string
  claimIds: string[]
  createdAt: Date
  createdBy: string | null
  approvedAt: Date | null
  approvedBy: string | null
  approvalNote: string | null
  supersededAt: Date | null
  supersedesReleaseId: string | null
}

type ReleaseRow = {
  id: string
  version: number
  state: VoiceKnowledgeReleaseState
  content: unknown
  content_sha256: string
  source_set_sha256: string
  rubric_sha256: string
  rubric_version: string
  claim_ids: string[]
  created_at: Date
  created_by: string | null
  approved_at: Date | null
  approved_by: string | null
  approval_note: string | null
  superseded_at: Date | null
  supersedes_release_id: string | null
}

/** Parses a stored row's content, failing closed rather than returning it partially. */
function toStored(row: ReleaseRow): StoredVoiceKnowledgeRelease {
  const parsed = parseVoiceKnowledgeRelease(row.content)
  if (!parsed.ok) {
    throw new VoiceKnowledgeError(
      `Release ${row.id} (v${row.version}) failed schema validation on read.`,
      'unparseable',
      parsed.issues,
    )
  }
  return {
    id: row.id,
    version: row.version,
    state: row.state,
    release: parsed.value,
    contentSha256: row.content_sha256,
    sourceSetSha256: row.source_set_sha256,
    rubricSha256: row.rubric_sha256,
    rubricVersion: row.rubric_version,
    claimIds: row.claim_ids,
    createdAt: row.created_at,
    createdBy: row.created_by,
    approvedAt: row.approved_at,
    approvedBy: row.approved_by,
    approvalNote: row.approval_note,
    supersededAt: row.superseded_at,
    supersedesReleaseId: row.supersedes_release_id,
  }
}

/** Every platform identity any of `claims` may cite, keyed by id. */
async function platformIdentitiesFor(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  claims: readonly PublishableClaim[],
): Promise<VoiceKnowledgePlatformIdentity[]> {
  const ids = [...new Set(claims.map((claim) => claim.platformId))]
  if (ids.length === 0) return []
  const { rows } = await client.query(
    `SELECT id, slug, name FROM platforms WHERE id = ANY($1::uuid[])`,
    [ids],
  )
  return rows as VoiceKnowledgePlatformIdentity[]
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

export type GenerateVoiceKnowledgeReleaseOutcome = {
  releaseId: string
  version: number
  release: VoiceKnowledgeRelease
  contentSha256: string
  /** True when identical content already existed and that row was returned instead. */
  reused: boolean
}

/**
 * Builds and stores a new draft release from every currently publishable claim
 * and the active rubric. Never returns anything but a draft; approval is a
 * separate, human-gated step. Makes no network request.
 */
export async function generateVoiceKnowledgeRelease(args: {
  actorId: string
}): Promise<GenerateVoiceKnowledgeReleaseOutcome> {
  return transaction(async (client) => {
    const claims = await publishableClaims()
    if (claims.length === 0) {
      throw new VoiceKnowledgeError(
        'There are no publishable claims right now; there is nothing for Persia to know.',
        'no_evidence',
      )
    }

    const rubric = await activeRubric()
    if (rubric.source !== 'db') {
      throw new VoiceKnowledgeError(
        'No rubric has been seeded into rubric_versions yet, so a release cannot be bound to ' +
          'one — voice_knowledge_releases.rubric_version is a foreign key to a real row, and the ' +
          'built-in default rubric is not persisted.',
        'no_rubric',
      )
    }

    const platforms = await platformIdentitiesFor(client, claims)
    const release = buildVoiceKnowledgeRelease({
      claims,
      platforms,
      rubric: { version: rubric.version, definition: rubric.definition },
    })

    const contentSha256 = voiceKnowledgeContentSha256(release)
    const sourceSetSha256 = voiceKnowledgeSourceSetSha256(claims)
    const rubricSha256 = voiceKnowledgeRubricSha256(rubric.definition)
    const claimIds = release.facts.map((fact) => fact.claimId)

    const { rows: inserted } = await client.query(
      `INSERT INTO voice_knowledge_releases
         (version, schema_version, generator_version, content,
          content_sha256, source_set_sha256, rubric_sha256, rubric_version,
          claim_ids, state, created_by)
       VALUES (
         (SELECT COALESCE(MAX(version), 0) + 1 FROM voice_knowledge_releases),
         $1, $2, $3::jsonb, $4, $5, $6, $7, $8::uuid[], 'draft', $9
       )
       ON CONFLICT (content_sha256) WHERE state <> 'superseded' DO NOTHING
       RETURNING id, version`,
      [
        release.schemaVersion,
        release.generatorVersion,
        JSON.stringify(release),
        contentSha256,
        sourceSetSha256,
        rubricSha256,
        rubric.version,
        claimIds,
        args.actorId,
      ],
    )

    const insertedRow = (inserted as { id: string; version: number }[])[0]
    if (insertedRow) {
      await client.query(
        `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
         VALUES ('user', $1, 'voice_knowledge_release.generated', 'voice_knowledge_release', $2, $3::jsonb)`,
        [
          args.actorId,
          insertedRow.id,
          JSON.stringify({
            version: insertedRow.version,
            contentSha256,
            claimCount: claimIds.length,
            rubricVersion: rubric.version,
          }),
        ],
      )
      return {
        releaseId: insertedRow.id,
        version: insertedRow.version,
        release,
        contentSha256,
        reused: false,
      }
    }

    // Identical content already exists as a live (non-superseded) release —
    // return that row rather than a duplicate. Its own builtAt is returned,
    // not the one just computed, because that row — not this attempt — is
    // what is actually stored.
    const { rows: existingRows } = await client.query(
      `SELECT id, version, content FROM voice_knowledge_releases
        WHERE content_sha256 = $1 AND state <> 'superseded'`,
      [contentSha256],
    )
    const existing = (existingRows as { id: string; version: number; content: unknown }[])[0]
    if (!existing) {
      throw new VoiceKnowledgeError(
        'Generation collided with an existing release but that release could not be re-read.',
        'not_found',
      )
    }
    const parsed = parseVoiceKnowledgeRelease(existing.content)
    if (!parsed.ok) {
      throw new VoiceKnowledgeError(
        `The existing release ${existing.id} failed schema validation on read.`,
        'unparseable',
        parsed.issues,
      )
    }
    return {
      releaseId: existing.id,
      version: existing.version,
      release: parsed.value,
      contentSha256,
      reused: true,
    }
  })
}

// ---------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------

/**
 * Approves a draft release and makes it the one an operator may export.
 *
 * Every refusal happens before the first write, mirroring
 * `publishProfileRevision`: an operator approved a specific digest, so the
 * digest they named is checked first (`digest_mismatch`); then the stored
 * content's own facts are checked against the current time (`stale`) — cheap,
 * and defense in depth matching the same redundant check
 * `buildVoiceKnowledgeRelease` performs at generation; only then is the
 * release rebuilt from the *live* publication gate and rubric, with every one
 * of its three digests compared against what was stored (`drifted`) — a claim
 * withdrawn, re-verified, or newly conflicting since generation, or a rubric
 * edited in the meantime, fails here rather than shipping evidence that moved.
 */
export async function approveVoiceKnowledgeRelease(args: {
  releaseId: string
  approverId: string
  expectedContentSha256: string
  note?: string
}): Promise<{ releaseId: string; version: number; supersededReleaseId: string | null }> {
  return transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, version, state, content, content_sha256, source_set_sha256, rubric_sha256,
              rubric_version, claim_ids
         FROM voice_knowledge_releases
        WHERE id = $1
        FOR UPDATE`,
      [args.releaseId],
    )
    const row = (rows as ReleaseRow[])[0]
    if (!row) {
      throw new VoiceKnowledgeError(`Release ${args.releaseId} not found.`, 'not_found')
    }
    if (row.state !== 'draft') {
      throw new VoiceKnowledgeError(
        `Release ${args.releaseId} is ${row.state}; only a draft can be approved.`,
        'invalid_state',
      )
    }
    if (row.content_sha256 !== args.expectedContentSha256) {
      throw new VoiceKnowledgeError(
        'The content you approved does not match what is stored. Reload the release and read ' +
          'it again before approving.',
        'digest_mismatch',
      )
    }

    const stored = parseVoiceKnowledgeRelease(row.content)
    if (!stored.ok) {
      throw new VoiceKnowledgeError(
        `Release ${args.releaseId} failed schema validation and cannot be approved.`,
        'unparseable',
        stored.issues,
      )
    }

    // Checked before the live rebuild below, not after: this reads only the
    // digest-matched content already in hand, so a release that has simply
    // aged past its own re-verification date since it was drafted is refused
    // immediately rather than after a second round trip to re-derive evidence
    // that would only confirm the same thing. buildVoiceKnowledgeRelease
    // applies this identical rule at generation time; re-asserting it here is
    // defense in depth against a bug in that filter, not the primary path —
    // see the module comment.
    const approvalTime = Date.now()
    if (stored.value.facts.some((fact) => new Date(fact.expiresAt).getTime() <= approvalTime)) {
      throw new VoiceKnowledgeError(
        'A fact in this release has passed its re-verification date. Generate a new draft rather ' +
          'than approving stale evidence.',
        'stale',
      )
    }

    const liveClaims = await publishableClaims()
    const liveRubric = await activeRubric()
    if (liveRubric.source !== 'db') {
      throw new VoiceKnowledgeError(
        'No active rubric row exists right now, so drift cannot be checked against one.',
        'no_rubric',
      )
    }

    const platforms = await platformIdentitiesFor(client, liveClaims)
    const rebuilt = buildVoiceKnowledgeRelease({
      claims: liveClaims,
      platforms,
      rubric: { version: liveRubric.version, definition: liveRubric.definition },
      now: new Date(),
    })

    const rebuiltContentSha256 = voiceKnowledgeContentSha256(rebuilt)
    const rebuiltSourceSetSha256 = voiceKnowledgeSourceSetSha256(liveClaims)
    const rebuiltRubricSha256 = voiceKnowledgeRubricSha256(liveRubric.definition)

    if (
      rebuiltContentSha256 !== row.content_sha256 ||
      rebuiltSourceSetSha256 !== row.source_set_sha256 ||
      rebuiltRubricSha256 !== row.rubric_sha256
    ) {
      throw new VoiceKnowledgeError(
        'The evidence or rubric behind this release changed since it was built. Generate a new ' +
          'draft and review the diff before approving.',
        'drifted',
        {
          content: rebuiltContentSha256 !== row.content_sha256,
          sourceSet: rebuiltSourceSetSha256 !== row.source_set_sha256,
          rubric: rebuiltRubricSha256 !== row.rubric_sha256,
        },
      )
    }

    const { rows: approvedRows } = await client.query(
      `SELECT id FROM voice_knowledge_releases WHERE state = 'approved' FOR UPDATE`,
    )
    const outgoingId = (approvedRows as { id: string }[])[0]?.id ?? null

    if (outgoingId) {
      await client.query(
        `UPDATE voice_knowledge_releases
            SET state = 'superseded', superseded_at = now()
          WHERE id = $1 AND state = 'approved'`,
        [outgoingId],
      )
      await client.query(
        `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
         VALUES ('user', $1, 'voice_knowledge_release.superseded', 'voice_knowledge_release', $2, $3::jsonb)`,
        [args.approverId, outgoingId, JSON.stringify({ supersededBy: args.releaseId })],
      )
    }

    const { rows: approvedNow } = await client.query(
      `UPDATE voice_knowledge_releases
          SET state = 'approved',
              approved_by = $2,
              approved_at = now(),
              approval_note = $3,
              supersedes_release_id = $4
        WHERE id = $1 AND state = 'draft'
        RETURNING id, version`,
      [args.releaseId, args.approverId, args.note ?? null, outgoingId],
    )
    const approved = (approvedNow as { id: string; version: number }[])[0]
    if (!approved) {
      throw new VoiceKnowledgeError(
        `Release ${args.releaseId} was no longer a draft when approval ran.`,
        'invalid_state',
      )
    }

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'voice_knowledge_release.approved', 'voice_knowledge_release', $2, $3::jsonb)`,
      [
        args.approverId,
        args.releaseId,
        JSON.stringify({
          version: approved.version,
          contentSha256: row.content_sha256,
          supersededReleaseId: outgoingId,
          note: args.note ?? null,
        }),
      ],
    )

    return { releaseId: args.releaseId, version: approved.version, supersededReleaseId: outgoingId }
  })
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** The single currently-approved release, or null. Fails closed on a stored row that no longer parses. */
export async function currentApprovedRelease(): Promise<StoredVoiceKnowledgeRelease | null> {
  const row = await sqlOne<ReleaseRow>(
    `SELECT id, version, state, content, content_sha256, source_set_sha256, rubric_sha256,
            rubric_version, claim_ids, created_at, created_by, approved_at, approved_by,
            approval_note, superseded_at, supersedes_release_id
       FROM voice_knowledge_releases
      WHERE state = 'approved'`,
  )
  if (!row) return null
  try {
    return toStored(row)
  } catch (error) {
    console.error('[voice-knowledge] approved release failed validation on read', error)
    return null
  }
}

/** One release by id, or null (not found, or its stored content no longer parses). */
export async function readVoiceKnowledgeRelease(id: string): Promise<StoredVoiceKnowledgeRelease | null> {
  const row = await sqlOne<ReleaseRow>(
    `SELECT id, version, state, content, content_sha256, source_set_sha256, rubric_sha256,
            rubric_version, claim_ids, created_at, created_by, approved_at, approved_by,
            approval_note, superseded_at, supersedes_release_id
       FROM voice_knowledge_releases
      WHERE id = $1`,
    [id],
  )
  if (!row) return null
  try {
    return toStored(row)
  } catch (error) {
    console.error('[voice-knowledge] release failed validation on read', error)
    return null
  }
}

export type VoiceKnowledgeReleaseSummary = {
  id: string
  version: number
  state: VoiceKnowledgeReleaseState
  contentSha256: string
  createdAt: Date
  approvedAt: Date | null
}

/** Every release, newest version first, for the admin list. Does not parse `content`. */
export async function listVoiceKnowledgeReleases(limit = 50): Promise<VoiceKnowledgeReleaseSummary[]> {
  const rows = await sql<{
    id: string
    version: number
    state: VoiceKnowledgeReleaseState
    content_sha256: string
    created_at: Date
    approved_at: Date | null
  }>(
    `SELECT id, version, state, content_sha256, created_at, approved_at
       FROM voice_knowledge_releases
      ORDER BY version DESC
      LIMIT $1`,
    [limit],
  )
  return rows.map((row) => ({
    id: row.id,
    version: row.version,
    state: row.state,
    contentSha256: row.content_sha256,
    createdAt: row.created_at,
    approvedAt: row.approved_at,
  }))
}

// ---------------------------------------------------------------------------
// Export — a file, never an upload
// ---------------------------------------------------------------------------

export type ExportedVoiceKnowledgeRelease = {
  releaseId: string
  version: number
  contentSha256: string
  release: VoiceKnowledgeRelease
}

/**
 * Returns the currently-approved release for an operator to download and
 * manually load into VoiceGenie. This function makes no network request and
 * never will: exporting a file and uploading it to a provider are different
 * actions, and this codebase performs only the first. Records an
 * `.exported` audit entry so every download is attributable.
 */
export async function exportApprovedRelease(args: {
  actorId: string
}): Promise<ExportedVoiceKnowledgeRelease> {
  const row = await sqlOne<{ id: string; version: number; content: unknown; content_sha256: string }>(
    `SELECT id, version, content, content_sha256
       FROM voice_knowledge_releases
      WHERE state = 'approved'`,
  )
  if (!row) {
    throw new VoiceKnowledgeError(
      'There is no approved release to export.',
      'not_approved',
    )
  }

  const parsed = parseVoiceKnowledgeRelease(row.content)
  if (!parsed.ok) {
    throw new VoiceKnowledgeError(
      `The approved release ${row.id} failed schema validation and cannot be exported.`,
      'unparseable',
      parsed.issues,
    )
  }

  await sql(
    `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
     VALUES ('user', $1, 'voice_knowledge_release.exported', 'voice_knowledge_release', $2, $3::jsonb)`,
    [args.actorId, row.id, JSON.stringify({ version: row.version, contentSha256: row.content_sha256 })],
  )

  return {
    releaseId: row.id,
    version: row.version,
    contentSha256: row.content_sha256,
    release: parsed.value,
  }
}
