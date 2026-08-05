/**
 * The view model behind /admin/conflicts/ and /admin/conflicts/[id]/.
 *
 * A conflict is the publication gate refusing to guess. When two captured
 * sources disagree about the same attribute, ./publication.ts withholds both
 * sides — picking a winner would be the application taking an editorial
 * position no person has taken. This module builds the screen where a person
 * takes it.
 *
 * It decides nothing. Every rule about what a resolution may do lives in
 * `resolveConflict`, and this module's only structural contribution is
 * `stateToken`: the digest that function re-derives inside its transaction, so
 * a decision taken against evidence that has since moved is refused rather than
 * applied to evidence the reviewer never read. Recomputing that digest by hand
 * here would create a second definition of "unchanged", and one of the two
 * would eventually be wrong — so `conflictStateToken` is imported, not
 * reimplemented.
 *
 * As with ../profile/publish-review.ts, the decisions live here rather than in
 * the route: the route is a server component this repository's Node test
 * environment cannot render, and "what did the reviewer see before deciding"
 * must not be a question answerable only by reading JSX.
 *
 * One thing it carries that no public surface may: `sourceExcerpt`. Comparing a
 * statement against the exact words that are supposed to support it is the
 * whole of the reviewer's job. The private R2 storage key is not carried, for
 * the same reason it never enters a profile document — it is not evidence a
 * person can follow.
 */
import { sql, sqlOne } from '../db'
import { formatClaimValue } from '../profile/document'
import {
  claimStaleness,
  conflictStateToken,
  type ReviewState,
  type Staleness,
} from './publication'

// ---------------------------------------------------------------------------
// Records — what a read hands to the pure layer
// ---------------------------------------------------------------------------

export type ConflictClaimRecord = {
  id: string
  attribute: string
  statement: string
  valueText: string | null
  valueNumber: string | null
  valueBoolean: boolean | null
  unit: string | null
  sourceExcerpt: string
  reviewState: ReviewState
  withdrawnAt: Date | null
  withdrawnReason: string | null
  /** Part of the state digest, so an edit between reading and deciding is caught. */
  updatedAt: Date
  verifiedAt: Date
  expiresAt: Date
  sourceUrl: string
  sourceTitle: string | null
  sourcePublisher: string | null
  sourceCapturedAt: Date
  sourceContentSha256: string
}

export type ConflictReviewPlatform = {
  id: string
  slug: string
  name: string
  status: string
}

export type ConflictReviewRecord = {
  conflictId: string
  detectedAt: Date
  resolvedAt: Date | null
  resolvedByEmail: string | null
  resolution: string | null
  platform: ConflictReviewPlatform
  /** The claim at `claim_conflicts.claim_a_id`. `withdraw_a` withdraws this one. */
  claimA: ConflictClaimRecord
  /** The claim at `claim_conflicts.claim_b_id`. `withdraw_b` withdraws this one. */
  claimB: ConflictClaimRecord
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export type ConflictSide = 'a' | 'b'

export type ConflictReviewSource = {
  url: string
  /** null when the URL is not one this screen may render as a link. */
  host: string | null
  title: string | null
  publisher: string | null
  capturedLabel: string
  contentSha256: string
}

export type ConflictReviewClaim = {
  id: string
  side: ConflictSide
  attribute: string
  statement: string
  value: string | null
  sourceExcerpt: string
  reviewState: ReviewState
  withdrawnLabel: string | null
  withdrawnReason: string | null
  verifiedLabel: string
  expiresLabel: string
  freshness: Staleness
  source: ConflictReviewSource
}

export type ConflictResolvedBy = {
  atLabel: string
  byEmail: string | null
  resolution: string | null
}

export type ConflictReview = {
  conflictId: string
  attribute: string
  detectedLabel: string
  platform: ConflictReviewPlatform
  claimA: ConflictReviewClaim
  claimB: ConflictReviewClaim
  /** Null while the conflict is open. */
  resolved: ConflictResolvedBy | null
  /**
   * The digest `resolveConflict` re-derives. Rendered into the form so a
   * decision belongs to the evidence it was made against.
   */
  stateToken: string
  decidable: boolean
}

function formatDate(value: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(value)
}

/**
 * The host a link points at, or null when the URL is not one this screen may
 * render as a link. Same rule, and same reasoning, as ../profile/publish-review.ts:
 * the reviewer is the one reader guaranteed to follow every link on the page.
 */
function linkableHost(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

function toReviewClaim(
  record: ConflictClaimRecord,
  side: ConflictSide,
  now: Date,
): ConflictReviewClaim {
  return {
    id: record.id,
    side,
    attribute: record.attribute,
    statement: record.statement,
    value: formatClaimValue(record),
    sourceExcerpt: record.sourceExcerpt,
    reviewState: record.reviewState,
    withdrawnLabel: record.withdrawnAt ? formatDate(record.withdrawnAt) : null,
    withdrawnReason: record.withdrawnReason,
    verifiedLabel: formatDate(record.verifiedAt),
    expiresLabel: formatDate(record.expiresAt),
    freshness: claimStaleness({ expiresAt: record.expiresAt }, now),
    source: {
      url: record.sourceUrl,
      host: linkableHost(record.sourceUrl),
      title: record.sourceTitle,
      publisher: record.sourcePublisher,
      capturedLabel: formatDate(record.sourceCapturedAt),
      contentSha256: record.sourceContentSha256,
    },
  }
}

/**
 * Turns a conflict and its two claims into the screen. Pure, so every rule
 * above is testable without Postgres.
 *
 * Deliberately absent: any indication of which side ought to win. A reviewer
 * shown a suggested answer reviews the suggestion rather than the evidence, and
 * the suggestion would be exactly the editorial position the publication gate
 * refuses to take on its own.
 */
export function toConflictReview(
  record: ConflictReviewRecord,
  now: Date = new Date(),
): ConflictReview {
  const claimA = toReviewClaim(record.claimA, 'a', now)
  const claimB = toReviewClaim(record.claimB, 'b', now)

  return {
    conflictId: record.conflictId,
    // Detection pairs claims that share an attribute, so both sides carry the
    // same one; side A is named as the single source of it rather than a
    // separately stored copy that could disagree.
    attribute: record.claimA.attribute,
    detectedLabel: formatDate(record.detectedAt),
    platform: record.platform,
    claimA,
    claimB,
    resolved: record.resolvedAt
      ? {
          atLabel: formatDate(record.resolvedAt),
          byEmail: record.resolvedByEmail,
          resolution: record.resolution,
        }
      : null,
    stateToken: conflictStateToken({
      conflictId: record.conflictId,
      resolvedAt: record.resolvedAt,
      claims: [record.claimA, record.claimB].map((claim) => ({
        id: claim.id,
        reviewState: claim.reviewState,
        withdrawnAt: claim.withdrawnAt,
        updatedAt: claim.updatedAt,
      })),
    }),
    decidable: record.resolvedAt === null,
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export type OpenConflictListItem = {
  conflictId: string
  attribute: string
  detectedLabel: string
  platformName: string
  platformSlug: string
  claimAStatement: string
  claimBStatement: string
}

type ConflictListRow = {
  id: string
  detected_at: Date
  attribute: string
  platform_name: string
  platform_slug: string
  claim_a_statement: string
  claim_b_statement: string
}

/**
 * Open conflicts, oldest first.
 *
 * Oldest first because an unresolved conflict withholds both of its claims from
 * every public surface, so the one that has been open longest is the one
 * suppressing evidence for the longest — not the one that is most recent news.
 *
 * Errors are not caught. The operator is the person who can fix a database, and
 * a queue that renders as empty during an outage says "nothing to decide" when
 * the truth is "nothing could be read".
 */
export async function listOpenConflicts(limit = 100): Promise<OpenConflictListItem[]> {
  const rows = await sql<ConflictListRow>(
    `SELECT
       cc.id, cc.detected_at,
       a.attribute AS attribute,
       p.name AS platform_name, p.slug AS platform_slug,
       a.statement AS claim_a_statement,
       b.statement AS claim_b_statement
     FROM claim_conflicts cc
     JOIN claims a ON a.id = cc.claim_a_id
     JOIN claims b ON b.id = cc.claim_b_id
     JOIN platforms p ON p.id = a.platform_id
    WHERE cc.resolved_at IS NULL
    ORDER BY cc.detected_at ASC
    LIMIT $1`,
    [limit],
  )

  return rows.map((row) => ({
    conflictId: row.id,
    attribute: row.attribute,
    detectedLabel: formatDate(row.detected_at),
    platformName: row.platform_name,
    platformSlug: row.platform_slug,
    claimAStatement: row.claim_a_statement,
    claimBStatement: row.claim_b_statement,
  }))
}

type ConflictClaimRow = {
  id: string
  attribute: string
  statement: string
  value_text: string | null
  value_number: string | null
  value_boolean: boolean | null
  unit: string | null
  source_excerpt: string
  review_state: ReviewState
  withdrawn_at: Date | null
  withdrawn_reason: string | null
  updated_at: Date
  verified_at: Date
  expires_at: Date
  source_url: string
  source_title: string | null
  source_publisher: string | null
  source_captured_at: Date
  source_content_sha256: string
}

function toClaimRecord(row: ConflictClaimRow): ConflictClaimRecord {
  return {
    id: row.id,
    attribute: row.attribute,
    statement: row.statement,
    valueText: row.value_text,
    valueNumber: row.value_number,
    valueBoolean: row.value_boolean,
    unit: row.unit,
    sourceExcerpt: row.source_excerpt,
    reviewState: row.review_state,
    withdrawnAt: row.withdrawn_at,
    withdrawnReason: row.withdrawn_reason,
    updatedAt: row.updated_at,
    verifiedAt: row.verified_at,
    expiresAt: row.expires_at,
    sourceUrl: row.source_url,
    sourceTitle: row.source_title,
    sourcePublisher: row.source_publisher,
    sourceCapturedAt: row.source_captured_at,
    sourceContentSha256: row.source_content_sha256,
  }
}

const CLAIM_COLUMNS = `
       c.id, c.attribute, c.statement, c.value_text, c.value_number,
       c.value_boolean, c.unit, c.source_excerpt, c.review_state,
       c.withdrawn_at, c.withdrawn_reason, c.updated_at,
       c.verified_at, c.expires_at,
       s.url AS source_url, s.title AS source_title,
       s.publisher AS source_publisher, s.captured_at AS source_captured_at,
       s.content_sha256 AS source_content_sha256`

/**
 * One conflict with both sides of its evidence, or null when there is no such
 * conflict.
 *
 * The two claims are fetched by id from the conflict row rather than by any id
 * in the request, which is the same rule `resolveConflict` enforces for the
 * write: a request cannot cause a claim unrelated to the conflict to be shown
 * as one of its sides.
 */
export async function loadConflictReview(
  conflictId: string,
  now: Date = new Date(),
): Promise<ConflictReview | null> {
  const conflict = await sqlOne<{
    id: string
    claim_a_id: string
    claim_b_id: string
    detected_at: Date
    resolved_at: Date | null
    resolution: string | null
    resolved_by_email: string | null
  }>(
    `SELECT cc.id, cc.claim_a_id, cc.claim_b_id, cc.detected_at,
            cc.resolved_at, cc.resolution, u.email AS resolved_by_email
       FROM claim_conflicts cc
       LEFT JOIN users u ON u.id = cc.resolved_by
      WHERE cc.id = $1`,
    [conflictId],
  )

  if (!conflict) return null

  const [claimRows, platformRows] = await Promise.all([
    sql<ConflictClaimRow>(
      `SELECT ${CLAIM_COLUMNS}
         FROM claims c
         JOIN sources s ON s.id = c.source_id
        WHERE c.id = ANY($1::uuid[])`,
      [[conflict.claim_a_id, conflict.claim_b_id]],
    ),
    sql<{ id: string; slug: string; name: string; status: string }>(
      `SELECT p.id, p.slug, p.name, p.status
         FROM platforms p
         JOIN claims c ON c.platform_id = p.id
        WHERE c.id = $1`,
      [conflict.claim_a_id],
    ),
  ])

  const rowA = claimRows.find((row) => row.id === conflict.claim_a_id)
  const rowB = claimRows.find((row) => row.id === conflict.claim_b_id)
  const platform = platformRows[0]

  // A conflict missing a side, or a platform, is not something a person can
  // decide — and half a comparison is worse than none, because it looks like a
  // whole one. `resolveConflict` refuses the same case for the same reason.
  if (!rowA || !rowB || !platform) return null

  return toConflictReview(
    {
      conflictId: conflict.id,
      detectedAt: conflict.detected_at,
      resolvedAt: conflict.resolved_at,
      resolvedByEmail: conflict.resolved_by_email,
      resolution: conflict.resolution,
      platform,
      claimA: toClaimRecord(rowA),
      claimB: toClaimRecord(rowB),
    },
    now,
  )
}
