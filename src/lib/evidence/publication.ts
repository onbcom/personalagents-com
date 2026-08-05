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
import { createHash } from 'node:crypto'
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
  )
  -- Report lineage (SPEC.md §8.3). A claim whose report was later held for
  -- identity review, rejected, or replaced is withheld: the statement may be
  -- perfectly true, but the research it came from is no longer research this
  -- site can stand behind, and "no unsupported public statement, ever" is a
  -- rule about what we can defend rather than about what is probably right.
  --
  -- The comparison is written so a NULL lineage matches nothing and the claim
  -- passes. NULL means "no report link recorded" — claims imported before
  -- migration 0012 have no recoverable one — and treating absence as guilt
  -- would silently unpublish the entire back catalogue.
  AND NOT EXISTS (
    SELECT 1 FROM research_reports rr
     WHERE rr.id = c.research_report_id
       AND (rr.intake_state IN ('quarantined', 'rejected')
            OR rr.superseded_at IS NOT NULL)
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
  /**
   * True if the claim's research report is quarantined, rejected, or superseded.
   *
   * False both when the report is current and when there is no report link at
   * all — the SQL's `NOT EXISTS` treats those two cases identically, and so must
   * this. A claim with no recorded lineage is not thereby suspect.
   */
  sourceReportWithheld: boolean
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
    !claim.hasOpenConflict &&
    !claim.sourceReportWithheld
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

export class ConflictError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'already_resolved' | 'stale',
  ) {
    super(message)
    this.name = 'ConflictError'
  }
}

/**
 * What a resolution may decide.
 *
 * A choice names a *side* of the conflict, not a claim id. The side is turned
 * into a claim id inside the transaction, from the conflict row itself, so a
 * request cannot name a claim that has nothing to do with the conflict — that
 * class of mistake is unrepresentable rather than validated against.
 */
export type ConflictResolutionChoice = 'withdraw_a' | 'withdraw_b' | 'keep_both'

export type ConflictClaimState = {
  id: string
  reviewState: ReviewState
  withdrawnAt: Date | null
  updatedAt: Date
}

export type ConflictState = {
  conflictId: string
  resolvedAt: Date | null
  claims: ConflictClaimState[]
}

/**
 * A digest of everything about a conflict that an operator reads before
 * deciding it.
 *
 * The resolution screen renders this token into its form and
 * `resolveConflict` re-derives it inside the transaction. If the two differ,
 * the record moved between the page being read and the form being posted —
 * someone withdrew a claim, re-reviewed one, or resolved the conflict — and
 * the decision is refused. This is the same drift refusal that guards
 * publication in ../profile/revisions.ts, for the same reason: a judgement
 * belongs to the evidence it was made against, and applying it to different
 * evidence attributes to a person a decision they did not take.
 *
 * Claims are sorted by id so the token depends on the state and not on the
 * order two rows happened to come back in.
 */
export function conflictStateToken(state: ConflictState): string {
  const canonical = JSON.stringify({
    conflictId: state.conflictId,
    resolvedAt: state.resolvedAt?.toISOString() ?? null,
    claims: [...state.claims]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((claim) => [
        claim.id,
        claim.reviewState,
        claim.withdrawnAt?.toISOString() ?? null,
        claim.updatedAt.toISOString(),
      ]),
  })
  return createHash('sha256').update(canonical).digest('hex')
}

export type ResolveConflictInput = {
  conflictId: string
  /** The operator's user id — written to `claim_conflicts.resolved_by`. */
  resolvedBy: string
  /** The stated reason. Also becomes the withdrawal reason on a losing claim. */
  resolution: string
  choice: ConflictResolutionChoice
  /** `conflictStateToken` as rendered into the form the operator decided from. */
  expectedStateToken: string
}

export type ResolveConflictOutcome = {
  /** The claim this resolution withdrew, or null when both were kept. */
  withdrawnClaimId: string | null
}

/**
 * Closes an open conflict, optionally withdrawing the losing claim.
 *
 * Three things this deliberately does not do:
 *
 *   1. It does not approve the surviving claim. Closing a conflict says the
 *      disagreement has been dealt with; it is not a review decision. A claim
 *      that was pending before is still pending after, and reaches a public
 *      surface only by going through review like any other. Nothing here
 *      writes `review_state`.
 *   2. It does not publish. No platform status changes and no revision
 *      pointer moves. What closing a conflict changes is that the publication
 *      gate stops withholding the surviving claim — if, and only if, that
 *      claim was already approved and its platform already published.
 *   3. It does not delete. A withdrawn claim keeps its review history and its
 *      source, because erasing it would erase the evidence that a conflict,
 *      and a decision about it, ever existed.
 *
 * Everything happens in one transaction, and every refusal happens before the
 * first write, so a refused resolution leaves both claims and the publication
 * state exactly as they were.
 */
export async function resolveConflict(
  input: ResolveConflictInput,
): Promise<ResolveConflictOutcome> {
  return transaction(async (client) => {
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
      throw new ConflictError(`Conflict ${input.conflictId} not found.`, 'not_found')
    }
    if (conflict.resolved_at) {
      throw new ConflictError(
        `Conflict ${input.conflictId} is already resolved. Reload the page to see how it was decided.`,
        'already_resolved',
      )
    }

    // Both claims are locked as well as read: the drift check below is only
    // meaningful if nothing can change them between the check and the write.
    const { rows: claimRows } = await client.query<{
      id: string
      review_state: ReviewState
      withdrawn_at: Date | null
      updated_at: Date
    }>(
      `SELECT id, review_state, withdrawn_at, updated_at
         FROM claims
        WHERE id = ANY($1::uuid[])
        ORDER BY id
        FOR UPDATE`,
      [[conflict.claim_a_id, conflict.claim_b_id]],
    )

    if (claimRows.length !== 2) {
      throw new ConflictError(
        `One of the claims behind conflict ${input.conflictId} could not be found, so there is nothing to decide between.`,
        'not_found',
      )
    }

    const currentToken = conflictStateToken({
      conflictId: conflict.id,
      resolvedAt: conflict.resolved_at,
      claims: claimRows.map((row) => ({
        id: row.id,
        reviewState: row.review_state,
        withdrawnAt: row.withdrawn_at,
        updatedAt: row.updated_at,
      })),
    })

    if (currentToken !== input.expectedStateToken) {
      throw new ConflictError(
        'This conflict changed after the page you decided from was loaded — a claim was ' +
          'withdrawn, re-reviewed, or edited. Nothing has been written. Reload the page and ' +
          'read the current evidence before deciding.',
        'stale',
      )
    }

    const withdrawnClaimId =
      input.choice === 'withdraw_a'
        ? conflict.claim_a_id
        : input.choice === 'withdraw_b'
          ? conflict.claim_b_id
          : null

    if (withdrawnClaimId) {
      await client.query(
        `UPDATE claims
            SET withdrawn_at = now(), withdrawn_reason = $2, updated_at = now()
          WHERE id = $1`,
        [withdrawnClaimId, input.resolution],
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
          choice: input.choice,
          resolution: input.resolution,
          withdrawnClaimId,
          claimAId: conflict.claim_a_id,
          claimBId: conflict.claim_b_id,
          stateToken: input.expectedStateToken,
        }),
      ],
    )

    return { withdrawnClaimId }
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
