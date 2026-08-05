/**
 * The publication gate.
 *
 * This module is the single place that decides what may appear on a public
 * page, in a recommendation catalog, in an Emailit summary, or in a voice
 * brief. The rule comes directly from
 * IMPLEMENTATION-AMENDMENT-2026-08-05.md rule 9: unapproved, unsupported,
 * rejected, stale-critical, or conflicting claims cannot enter any of those
 * surfaces.
 *
 * The enforcement lives in SQL (`publishableClaims`), because a caller that
 * fetches claims some other way must not be able to reconstruct the rule
 * incorrectly, or skip a clause by accident. `isPublishable` is a pure
 * predicate that restates the same rule for testing; it exists so the rule
 * itself has a name and a test suite, not so it can be applied instead of the
 * SQL. If the two ever disagree, the SQL is authoritative and the predicate is
 * the bug — the predicate never touches the database and can drift only
 * through a code change that a reviewer failed to catch.
 *
 * One condition named in the original rule is deliberately absent from both:
 * "the claim's source is not a model_output source". migrations/0002_evidence.sql
 * constrains `sources.source_type` with
 * `CHECK (source_type IN ('vendor_doc', 'vendor_pricing', 'vendor_terms',
 * 'third_party', 'regulatory', 'manual_note'))` — 'model_output' is not one of
 * the allowed values, so a source with that type cannot exist in the database
 * at all. A WHERE clause excluding it would be dead code asserting a fact the
 * schema already guarantees. tests/unit/publication.test.ts asserts this
 * directly against the migration text, so a future edit that reintroduces
 * 'model_output' as an allowed source_type fails the build instead of
 * silently reopening this hole.
 */
import { sql, sqlOne, transaction } from '../db'

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export type ReviewState = 'pending' | 'approved' | 'rejected' | 'needs_info'
export type PlatformStatus = 'draft' | 'in_review' | 'published' | 'withdrawn'

/**
 * Provenance a public surface needs in order to cite what it shows. A claim
 * without these fields is not something a reader can verify, and an
 * unverifiable statement is exactly what this module exists to keep off the
 * site.
 */
export type SourceProvenance = {
  sourceUrl: string
  sourceTitle: string | null
  sourcePublisher: string | null
  sourceCapturedAt: Date
  sourceStorageKey: string
  sourceContentSha256: string
}

export type PublishableClaim = SourceProvenance & {
  id: string
  platformId: string
  attribute: string
  valueText: string | null
  /**
   * `pg` returns NUMERIC columns as strings so precision is never silently
   * lost to floating point. Callers that need to compare or display the
   * number convert deliberately at the point of use.
   */
  valueNumber: string | null
  valueBoolean: boolean | null
  unit: string | null
  statement: string
  sourceExcerpt: string
  verifiedAt: Date
  expiresAt: Date
}

type PublishableClaimRow = {
  id: string
  platform_id: string
  attribute: string
  value_text: string | null
  value_number: string | null
  value_boolean: boolean | null
  unit: string | null
  statement: string
  source_excerpt: string
  verified_at: Date
  expires_at: Date
  source_url: string
  source_title: string | null
  source_publisher: string | null
  source_captured_at: Date
  source_storage_key: string
  source_content_sha256: string
}

function toPublishableClaim(row: PublishableClaimRow): PublishableClaim {
  return {
    id: row.id,
    platformId: row.platform_id,
    attribute: row.attribute,
    valueText: row.value_text,
    valueNumber: row.value_number,
    valueBoolean: row.value_boolean,
    unit: row.unit,
    statement: row.statement,
    sourceExcerpt: row.source_excerpt,
    verifiedAt: row.verified_at,
    expiresAt: row.expires_at,
    sourceUrl: row.source_url,
    sourceTitle: row.source_title,
    sourcePublisher: row.source_publisher,
    sourceCapturedAt: row.source_captured_at,
    sourceStorageKey: row.source_storage_key,
    sourceContentSha256: row.source_content_sha256,
  }
}

// ---------------------------------------------------------------------------
// The gate — SQL
// ---------------------------------------------------------------------------

/**
 * The WHERE clause that defines "publishable", shared by `publishableClaims`
 * and `publicationSummary` so the rule is written down exactly once. Every
 * caller of either function gets the same claims, because there is only one
 * place that could disagree with itself.
 *
 * `c` is the claims row alias, `p` is platforms. Callers must join both under
 * those aliases before splicing this in.
 */
const PUBLISHABLE_WHERE = `
      c.review_state = 'approved'
  AND c.withdrawn_at IS NULL
  AND c.expires_at > now()
  AND p.status = 'published'
  AND p.withdrawn_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM claim_conflicts cc
     WHERE cc.resolved_at IS NULL
       AND (cc.claim_a_id = c.id OR cc.claim_b_id = c.id)
  )`

/**
 * Returns every claim that may legally appear on a public page, in the
 * recommendation catalog, in an Emailit summary, or in a voice brief, with
 * the source provenance a citation needs.
 *
 * Every condition is expressed in this one query so that no caller can
 * accidentally use a partial version of the rule. A stale claim is withheld
 * outright rather than shown with a "may be out of date" warning: the site
 * says nothing rather than something it cannot stand behind. Likewise, while
 * a conflict between two claims is open, both sides are withheld — picking a
 * winner would be the application taking an editorial position that no human
 * reviewer has actually taken.
 */
export async function publishableClaims(
  platformId?: string,
): Promise<PublishableClaim[]> {
  const rows = await sql<PublishableClaimRow>(
    `SELECT
       c.id, c.platform_id, c.attribute, c.value_text, c.value_number,
       c.value_boolean, c.unit, c.statement, c.source_excerpt,
       c.verified_at, c.expires_at,
       s.url AS source_url, s.title AS source_title, s.publisher AS source_publisher,
       s.captured_at AS source_captured_at, s.storage_key AS source_storage_key,
       s.content_sha256 AS source_content_sha256
     FROM claims c
     JOIN platforms p ON p.id = c.platform_id
     JOIN sources s ON s.id = c.source_id
    WHERE ${PUBLISHABLE_WHERE}
      AND ($1::uuid IS NULL OR c.platform_id = $1::uuid)
    ORDER BY c.platform_id, c.attribute`,
    [platformId ?? null],
  )
  return rows.map(toPublishableClaim)
}

// ---------------------------------------------------------------------------
// The gate — pure predicate (tested statement of the same rule)
// ---------------------------------------------------------------------------

/**
 * The in-memory shape `isPublishable` checks. Field names are deliberately
 * distinct from the SQL column names so a reviewer cannot mistake this for a
 * row type that could be passed straight through to a query.
 */
export type ClaimPublicationCheck = {
  reviewState: ReviewState
  claimWithdrawnAt: Date | null
  expiresAt: Date
  platformStatus: PlatformStatus
  platformWithdrawnAt: Date | null
  /** True if the claim is on either side of an unresolved row in claim_conflicts. */
  hasOpenConflict: boolean
}

/**
 * Pure restatement of `PUBLISHABLE_WHERE`. See the module comment: if this and
 * the SQL ever disagree, the SQL wins and this function is the bug. Its job is
 * to give the rule a name and a fast, database-free test suite, not to be an
 * alternate enforcement path.
 */
export function isPublishable(
  claim: ClaimPublicationCheck,
  now: Date = new Date(),
): boolean {
  return (
    claim.reviewState === 'approved' &&
    claim.claimWithdrawnAt === null &&
    claim.expiresAt.getTime() > now.getTime() &&
    claim.platformStatus === 'published' &&
    claim.platformWithdrawnAt === null &&
    !claim.hasOpenConflict
  )
}

// ---------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------

export type Staleness = 'fresh' | 'expiring' | 'expired'

const EXPIRING_WINDOW_MS = 14 * 24 * 60 * 60 * 1000

/**
 * Classifies a claim's proximity to expiry, to schedule re-verification. This
 * is never used to soften what is displayed: an `expired` claim is withheld by
 * `isPublishable`/`publishableClaims` exactly as if it had never been
 * approved, regardless of what this function returns.
 */
export function claimStaleness(
  claim: { expiresAt: Date },
  now: Date = new Date(),
): Staleness {
  const msUntilExpiry = claim.expiresAt.getTime() - now.getTime()
  if (msUntilExpiry <= 0) return 'expired'
  if (msUntilExpiry <= EXPIRING_WINDOW_MS) return 'expiring'
  return 'fresh'
}

// ---------------------------------------------------------------------------
// Conflict detection
// ---------------------------------------------------------------------------

type ConflictCandidate = {
  id: string
  attribute: string
  value_text: string | null
  value_number: string | null
  value_boolean: boolean | null
  unit: string | null
}

/**
 * True when two claims for the same attribute assert incompatible facts.
 *
 * Only one machine-comparable field is expected to be populated per attribute,
 * so the first field both claims share is the one compared. A number is
 * compared together with its unit: '20' USD/month and '20' USD/year are not
 * the same fact, so a unit mismatch is a conflict even when the numeric value
 * is identical. Text is compared case- and whitespace-insensitively so that
 * 'Yes' and ' yes ' are recognised as agreement rather than flagged as noise.
 */
function valuesDisagree(a: ConflictCandidate, b: ConflictCandidate): boolean {
  if (a.value_boolean !== null && b.value_boolean !== null) {
    return a.value_boolean !== b.value_boolean
  }
  if (a.value_number !== null && b.value_number !== null) {
    if ((a.unit ?? null) !== (b.unit ?? null)) return true
    return Number(a.value_number) !== Number(b.value_number)
  }
  if (a.value_text !== null && b.value_text !== null) {
    return a.value_text.trim().toLowerCase() !== b.value_text.trim().toLowerCase()
  }
  // Nothing comparable is present on both sides, so there is nothing to
  // disagree about — this is not itself a data-quality problem this function
  // is responsible for catching.
  return false
}

/**
 * Finds pairs of approved, unexpired, non-withdrawn claims for the platform
 * that share an attribute but disagree on value, and opens a `claim_conflicts`
 * row for each pair not already open.
 *
 * Idempotent by construction: `claim_conflicts_pair_key` is a partial unique
 * index on `(least(a,b), greatest(a,b)) WHERE resolved_at IS NULL`, so a
 * second run over the same data hits that constraint and `ON CONFLICT DO
 * NOTHING` makes it a no-op rather than an error. This lets detection run on
 * every claim approval without needing to first check what is already open.
 */
export async function detectConflicts(
  platformId: string,
): Promise<{ created: number }> {
  const claims = await sql<ConflictCandidate>(
    `SELECT id, attribute, value_text, value_number, value_boolean, unit
       FROM claims
      WHERE platform_id = $1
        AND review_state = 'approved'
        AND withdrawn_at IS NULL
        AND expires_at > now()`,
    [platformId],
  )

  const byAttribute = new Map<string, ConflictCandidate[]>()
  for (const claim of claims) {
    const list = byAttribute.get(claim.attribute) ?? []
    list.push(claim)
    byAttribute.set(claim.attribute, list)
  }

  let created = 0

  for (const list of byAttribute.values()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i]
        const b = list[j]
        if (!a || !b) continue
        if (!valuesDisagree(a, b)) continue

        const inserted = await sqlOne<{ id: string }>(
          `INSERT INTO claim_conflicts (claim_a_id, claim_b_id)
           VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid))
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [a.id, b.id],
        )
        if (!inserted) continue

        created += 1
        await sql(
          `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
           VALUES ('system', NULL, 'claim_conflict.detected', 'claim_conflict', $1, $2::jsonb)`,
          [
            inserted.id,
            JSON.stringify({
              platformId,
              attribute: a.attribute,
              claimAId: a.id,
              claimBId: b.id,
            }),
          ],
        )
      }
    }
  }

  return { created }
}

// ---------------------------------------------------------------------------
// Conflict resolution
// ---------------------------------------------------------------------------

export type ResolveConflictInput = {
  conflictId: string
  resolvedBy: string
  resolution: string
  /** One of the conflict's two claims, if the resolution is to withdraw it. */
  withdrawClaimId?: string
}

/**
 * Closes an open conflict, optionally withdrawing the losing claim.
 *
 * A withdrawn claim is never deleted: `withdrawn_at`/`withdrawn_reason` are
 * set so the claim, its review history, and its source remain in the record
 * for audit — deleting it would erase the evidence that a conflict, and a
 * decision about it, ever existed. Everything happens in one transaction so a
 * reader never observes a conflict marked resolved while the losing claim is
 * still live, or vice versa.
 */
export async function resolveConflict(
  input: ResolveConflictInput,
): Promise<void> {
  await transaction(async (client) => {
    const { rows } = await client.query<{
      id: string
      claim_a_id: string
      claim_b_id: string
      resolved_at: Date | null
    }>(
      `SELECT id, claim_a_id, claim_b_id, resolved_at
         FROM claim_conflicts
        WHERE id = $1
        FOR UPDATE`,
      [input.conflictId],
    )
    const conflict = rows[0]
    if (!conflict) {
      throw new Error(`Conflict ${input.conflictId} not found.`)
    }
    if (conflict.resolved_at) {
      throw new Error(`Conflict ${input.conflictId} is already resolved.`)
    }
    if (
      input.withdrawClaimId &&
      input.withdrawClaimId !== conflict.claim_a_id &&
      input.withdrawClaimId !== conflict.claim_b_id
    ) {
      throw new Error(
        `Claim ${input.withdrawClaimId} is not part of conflict ${input.conflictId}.`,
      )
    }

    if (input.withdrawClaimId) {
      await client.query(
        `UPDATE claims
            SET withdrawn_at = now(), withdrawn_reason = $2, updated_at = now()
          WHERE id = $1`,
        [input.withdrawClaimId, input.resolution],
      )
    }

    await client.query(
      `UPDATE claim_conflicts
          SET resolved_at = now(), resolved_by = $2, resolution = $3
        WHERE id = $1`,
      [input.conflictId, input.resolvedBy, input.resolution],
    )

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'claim_conflict.resolved', 'claim_conflict', $2, $3::jsonb)`,
      [
        input.resolvedBy,
        input.conflictId,
        JSON.stringify({
          resolution: input.resolution,
          withdrawnClaimId: input.withdrawClaimId ?? null,
        }),
      ],
    )
  })
}

// ---------------------------------------------------------------------------
// Admin dashboard summary
// ---------------------------------------------------------------------------

export type PublicationSummary = {
  publishable: number
  pendingReview: number
  expired: number
  withdrawn: number
  openConflicts: number
}

/**
 * Counts by state, for the admin dashboard. `publishable` reuses the exact
 * same WHERE clause as `publishableClaims` so the dashboard number and the
 * live gate can never drift apart.
 */
export async function publicationSummary(): Promise<PublicationSummary> {
  const row = await sqlOne<{
    publishable: string
    pending_review: string
    expired: string
    withdrawn: string
    open_conflicts: string
  }>(
    `SELECT
       (SELECT count(*)
          FROM claims c
          JOIN platforms p ON p.id = c.platform_id
         WHERE ${PUBLISHABLE_WHERE}) AS publishable,
       (SELECT count(*) FROM claims WHERE review_state = 'pending') AS pending_review,
       (SELECT count(*) FROM claims
         WHERE withdrawn_at IS NULL AND expires_at <= now()) AS expired,
       (SELECT count(*) FROM claims WHERE withdrawn_at IS NOT NULL) AS withdrawn,
       (SELECT count(*) FROM claim_conflicts WHERE resolved_at IS NULL) AS open_conflicts`,
  )

  return {
    publishable: Number(row?.publishable ?? 0),
    pendingReview: Number(row?.pending_review ?? 0),
    expired: Number(row?.expired ?? 0),
    withdrawn: Number(row?.withdrawn ?? 0),
    openConflicts: Number(row?.open_conflicts ?? 0),
  }
}
