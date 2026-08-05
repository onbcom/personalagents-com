/**
 * Review: the step where machine output becomes a claim, and only then.
 *
 * The path a fact takes is deliberately long:
 *
 *   job result (untrusted)
 *     → accepted by a reviewer            → claims, review_state 'pending'
 *       → each claim approved by a human  → review_state 'approved'
 *         → platform published            → eligible for the publication gate
 *
 * Nothing in this module publishes anything. It only moves things one step
 * along, and every step is attributed to a person in `audit_log`.
 *
 * One design decision is load-bearing: accepting a result requires every
 * finding's source URL to ALREADY exist as a captured `sources` row. A claim
 * cannot be created alongside a promise to capture the evidence later, because
 * "later" is where evidence goes missing. If a source is uncaptured, acceptance
 * fails with the list of URLs still to capture and nothing is written.
 */
import { sql, transaction } from '../db'
import { parseResearchResult, type ResultFinding } from '../model-runtime/schemas'

export class ReviewError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'not_found'
      | 'invalid_state'
      | 'invalid_payload'
      | 'uncaptured_source'
      | 'no_evidence',
    readonly detail?: unknown,
  ) {
    super(message)
    this.name = 'ReviewError'
  }
}

export type ClaimRow = {
  id: string
  platform_id: string
  source_id: string
  attribute: string
  statement: string
  review_state: 'pending' | 'approved' | 'rejected' | 'needs_info'
  verified_at: Date
  expires_at: Date
}

// ---------------------------------------------------------------------------
// Accepting a job result
// ---------------------------------------------------------------------------

export type AcceptResultOutcome = {
  resultId: string
  claimIds: string[]
  skipped: number
}

/**
 * Turns an accepted job result into pending claims.
 *
 * The payload is re-parsed here even though it was already validated on
 * submission. It has been through the database since then, and re-parsing costs
 * microseconds; trusting a stored blob because it was once valid is how a schema
 * change becomes a silent data corruption.
 */
export async function acceptJobResult(args: {
  resultId: string
  reviewerId: string
  note?: string
}): Promise<AcceptResultOutcome> {
  return transaction(async (client) => {
    const { rows: resultRows } = await client.query<{
      id: string
      job_id: string
      payload: unknown
      accepted: boolean
      platform_id: string | null
    }>(
      `SELECT r.id, r.job_id, r.payload, r.accepted, j.platform_id
         FROM job_results r
         JOIN jobs j ON j.id = r.job_id
        WHERE r.id = $1
        FOR UPDATE OF r`,
      [args.resultId],
    )

    const result = resultRows[0]
    if (!result) {
      throw new ReviewError(`Result ${args.resultId} not found.`, 'not_found')
    }
    if (result.accepted) {
      throw new ReviewError(
        `Result ${args.resultId} was already accepted; re-accepting would duplicate its claims.`,
        'invalid_state',
      )
    }

    const parsed = parseResearchResult(result.payload)
    if (!parsed.ok) {
      throw new ReviewError(
        'Stored result no longer satisfies the result schema.',
        'invalid_payload',
        parsed.issues,
      )
    }

    // The platform on the job wins over the one named in the payload. The
    // payload is operator-supplied text; the job row is what an operator
    // deliberately queued.
    const platformId = result.platform_id
    if (!platformId) {
      throw new ReviewError(
        `Job ${result.job_id} has no platform, so its findings have nothing to attach to.`,
        'invalid_state',
      )
    }

    // The report this result came from, and whether it is still one we can
    // stand behind (SPEC.md §8.3). Checked here because acceptance is the step
    // that turns machine output into claims: a held or replaced report must not
    // put statements into `claims` at all, rather than putting them there and
    // relying on the publication gate to keep withholding them forever.
    const { rows: reportRows } = await client.query<{
      id: string
      intake_state: string
      superseded_at: Date | null
      quarantine_reason: string | null
    }>(
      `SELECT id, intake_state, superseded_at, quarantine_reason
         FROM research_reports WHERE job_id = $1`,
      [result.job_id],
    )
    // NULL lineage is not an error: results predating migration 0012, and any
    // job that is not a report extraction, simply have no report to check.
    const report = reportRows[0] ?? null
    if (report?.intake_state === 'quarantined') {
      throw new ReviewError(
        `Report ${report.id} is quarantined for identity review; no claim may be imported ` +
          `from it. ${report.quarantine_reason ?? ''}`.trim(),
        'invalid_state',
      )
    }
    if (report?.intake_state === 'rejected') {
      throw new ReviewError(
        `Report ${report.id} was rejected; no claim may be imported from it.`,
        'invalid_state',
      )
    }
    if (report?.superseded_at) {
      throw new ReviewError(
        `Report ${report.id} has been replaced by a newer report for its research run, so ` +
          'its findings are no longer the ones to import. Accept the current report instead.',
        'invalid_state',
      )
    }

    const findings = parsed.value.findings
    if (findings.length === 0) {
      throw new ReviewError(
        'Result contains no findings; there is nothing to accept.',
        'no_evidence',
      )
    }

    // Resolve every source URL up front. Partially importing a result would
    // leave half a platform's facts in the record with no record of the half
    // that failed.
    const urls = [...new Set(findings.map((f) => f.sourceUrl))]
    const { rows: sourceRows } = await client.query<{ id: string; url: string }>(
      `SELECT id, url FROM sources WHERE url = ANY($1::text[]) AND platform_id = $2`,
      [urls, platformId],
    )

    const sourceByUrl = new Map(sourceRows.map((row) => [row.url, row.id]))
    const uncaptured = urls.filter((url) => !sourceByUrl.has(url))
    if (uncaptured.length > 0) {
      throw new ReviewError(
        `Cannot accept: ${uncaptured.length} source(s) have not been captured yet.`,
        'uncaptured_source',
        uncaptured,
      )
    }

    const claimIds: string[] = []
    for (const finding of findings) {
      const sourceId = sourceByUrl.get(finding.sourceUrl)
      if (!sourceId) continue

      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO claims
           (platform_id, source_id, attribute, value_text, value_number,
            value_boolean, unit, statement, source_excerpt,
            research_report_id,
            review_state, verified_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $11,
                 'pending', now(), now() + make_interval(days => $10::int))
         RETURNING id`,
        [
          platformId,
          sourceId,
          finding.attribute,
          finding.valueText ?? null,
          finding.valueNumber ?? null,
          finding.valueBoolean ?? null,
          finding.unit ?? null,
          finding.statement,
          finding.sourceExcerpt,
          finding.validForDays,
          // The lineage the publication gate reads. NULL where there is no
          // report — see above — which the gate treats as "nothing to withhold
          // for", not as a clean bill of health.
          report?.id ?? null,
        ],
      )
      const id = rows[0]?.id
      if (id) claimIds.push(id)
    }

    await client.query(
      `UPDATE job_results SET accepted = true, rejection_reason = NULL WHERE id = $1`,
      [args.resultId],
    )
    await client.query(
      `UPDATE jobs SET status = 'succeeded', completed_at = now(), updated_at = now()
        WHERE id = $1`,
      [result.job_id],
    )

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'result.accepted', 'job_result', $2, $3::jsonb)`,
      [
        args.reviewerId,
        args.resultId,
        JSON.stringify({
          jobId: result.job_id,
          claimsCreated: claimIds.length,
          note: args.note ?? null,
        }),
      ],
    )

    return {
      resultId: args.resultId,
      claimIds,
      skipped: findings.length - claimIds.length,
    }
  })
}

/**
 * Rejects a result.
 *
 * The row is kept. A rejected result is evidence about the research process and
 * deleting it would hide a pattern of bad output behind a clean queue.
 */
export async function rejectJobResult(args: {
  resultId: string
  reviewerId: string
  reason: string
}): Promise<void> {
  await transaction(async (client) => {
    const { rows } = await client.query<{ job_id: string }>(
      `UPDATE job_results
          SET accepted = false, rejection_reason = $2
        WHERE id = $1
        RETURNING job_id`,
      [args.resultId, args.reason],
    )
    const row = rows[0]
    if (!row) {
      throw new ReviewError(`Result ${args.resultId} not found.`, 'not_found')
    }

    // The job goes back to pending so the work can be redone, unless it has
    // already exhausted its attempts.
    await client.query(
      `UPDATE jobs
          SET status = CASE WHEN attempts >= max_attempts THEN 'dead_letter' ELSE 'pending' END,
              last_error = $2, run_after = now(), updated_at = now()
        WHERE id = $1`,
      [row.job_id, `result rejected: ${args.reason}`.slice(0, 4000)],
    )

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'result.rejected', 'job_result', $2, $3::jsonb)`,
      [args.reviewerId, args.resultId, JSON.stringify({ reason: args.reason })],
    )
  })
}

// ---------------------------------------------------------------------------
// Reviewing a claim
// ---------------------------------------------------------------------------

export type ClaimDecision = 'approved' | 'rejected' | 'needs_info'

/**
 * Records a human decision on a single claim.
 *
 * Approval is per claim, not per platform or per result. Reviewing 40 findings
 * one at a time is tedious by design: a bulk "approve all" button is precisely
 * the mechanism by which an unchecked statement reaches a public page.
 *
 * `reviewed_by` and `reviewed_at` are set in the same statement as the state, so
 * the CHECK constraint `claims_approval_attributed` cannot be satisfied by a
 * code path that forgot to attribute the decision.
 */
export async function reviewClaim(args: {
  claimId: string
  reviewerId: string
  decision: ClaimDecision
  note?: string
}): Promise<ClaimRow> {
  return transaction(async (client) => {
    // Approval is the one decision that makes a claim eligible for a public
    // page, so it is the one that re-checks report lineage (SPEC.md §8.3). A
    // report can be quarantined or replaced between import and review, and a
    // reviewer working down a queue has no way to know that. Rejecting and
    // asking for more information stay available: withholding a claim is not a
    // reason to stop a human recording what they think of it.
    if (args.decision === 'approved') {
      const { rows: lineageRows } = await client.query<{
        report_id: string
        intake_state: string
        superseded_at: Date | null
        quarantine_reason: string | null
      }>(
        `SELECT rr.id AS report_id, rr.intake_state, rr.superseded_at, rr.quarantine_reason
           FROM claims c
           JOIN research_reports rr ON rr.id = c.research_report_id
          WHERE c.id = $1`,
        [args.claimId],
      )
      // No row means no lineage recorded, which is not a reason to refuse.
      const lineage = lineageRows[0]
      if (lineage) {
        if (lineage.intake_state === 'quarantined' || lineage.intake_state === 'rejected') {
          throw new ReviewError(
            `Claim ${args.claimId} came from report ${lineage.report_id}, which is ` +
              `${lineage.intake_state} and cannot support an approved statement. ` +
              `${lineage.quarantine_reason ?? ''}`.trim(),
            'invalid_state',
          )
        }
        if (lineage.superseded_at) {
          throw new ReviewError(
            `Claim ${args.claimId} came from report ${lineage.report_id}, which has been ` +
              'replaced by a newer report for its research run. Approve the claims from ' +
              'the current report instead.',
            'invalid_state',
          )
        }
      }
    }

    const { rows } = await client.query<ClaimRow>(
      `UPDATE claims
          SET review_state = $2,
              reviewed_by  = $3,
              reviewed_at  = now(),
              review_note  = $4,
              updated_at   = now()
        WHERE id = $1
          AND withdrawn_at IS NULL
        RETURNING id, platform_id, source_id, attribute, statement,
                  review_state, verified_at, expires_at`,
      [args.claimId, args.decision, args.reviewerId, args.note ?? null],
    )

    const claim = rows[0]
    if (!claim) {
      throw new ReviewError(
        `Claim ${args.claimId} not found, or it has been withdrawn.`,
        'not_found',
      )
    }

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, $2, 'claim', $3, $4::jsonb)`,
      [
        args.reviewerId,
        `claim.${args.decision}`,
        args.claimId,
        JSON.stringify({ attribute: claim.attribute, note: args.note ?? null }),
      ],
    )

    return claim
  })
}

/**
 * Withdraws a claim.
 *
 * Withdrawal is not deletion. A statement that was published and later found to
 * be wrong must remain in the record, because the corrections page has to be
 * able to say what was said and when it stopped being said.
 */
export async function withdrawClaim(args: {
  claimId: string
  actorId: string
  reason: string
}): Promise<void> {
  await transaction(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `UPDATE claims
          SET withdrawn_at = now(), withdrawn_reason = $2, updated_at = now()
        WHERE id = $1 AND withdrawn_at IS NULL
        RETURNING id`,
      [args.claimId, args.reason],
    )
    if (!rows[0]) {
      throw new ReviewError(
        `Claim ${args.claimId} not found, or it is already withdrawn.`,
        'not_found',
      )
    }

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'claim.withdrawn', 'claim', $2, $3::jsonb)`,
      [args.actorId, args.claimId, JSON.stringify({ reason: args.reason })],
    )
  })
}

// ---------------------------------------------------------------------------
// Platform publication state
// ---------------------------------------------------------------------------

/**
 * Moves a platform's publication status.
 *
 * Publishing is refused unless the platform has at least one approved,
 * unexpired, unwithdrawn claim. A published platform page with nothing behind it
 * is an empty promise of evidence, which is worse than the page not existing.
 */
export async function setPlatformStatus(args: {
  platformId: string
  status: 'draft' | 'in_review' | 'published' | 'withdrawn'
  actorId: string
  reason?: string
}): Promise<void> {
  await transaction(async (client) => {
    if (args.status === 'published') {
      const { rows } = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM claims
          WHERE platform_id = $1
            AND review_state = 'approved'
            AND withdrawn_at IS NULL
            AND expires_at > now()`,
        [args.platformId],
      )
      if ((rows[0]?.n ?? '0') === '0') {
        throw new ReviewError(
          `Platform ${args.platformId} has no approved, current claims and cannot be published.`,
          'no_evidence',
        )
      }
    }

    const { rows } = await client.query<{ id: string }>(
      `UPDATE platforms
          SET status = $2,
              published_at = CASE WHEN $2 = 'published' THEN now() ELSE published_at END,
              withdrawn_at = CASE WHEN $2 = 'withdrawn' THEN now() ELSE NULL END,
              updated_at = now()
        WHERE id = $1
        RETURNING id`,
      [args.platformId, args.status],
    )
    if (!rows[0]) {
      throw new ReviewError(
        `Platform ${args.platformId} not found.`,
        'not_found',
      )
    }

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, $2, 'platform', $3, $4::jsonb)`,
      [
        args.actorId,
        `platform.${args.status}`,
        args.platformId,
        JSON.stringify({ reason: args.reason ?? null }),
      ],
    )
  })
}

// ---------------------------------------------------------------------------
// Review queue
// ---------------------------------------------------------------------------

export type PendingResult = {
  id: string
  job_id: string
  platform_slug: string | null
  submitted_via: 'hermes_job' | 'manual'
  submitted_by: string
  created_at: Date
  finding_count: number
}

export async function pendingResults(limit = 50): Promise<PendingResult[]> {
  return sql<PendingResult>(
    `SELECT r.id, r.job_id, p.slug AS platform_slug, r.submitted_via,
            r.submitted_by, r.created_at,
            COALESCE(jsonb_array_length(r.payload -> 'findings'), 0) AS finding_count
       FROM job_results r
       JOIN jobs j ON j.id = r.job_id
       LEFT JOIN platforms p ON p.id = j.platform_id
      WHERE r.accepted = false AND r.rejection_reason IS NULL
      ORDER BY r.created_at ASC
      LIMIT $1`,
    [Math.min(limit, 200)],
  )
}

export async function pendingClaims(limit = 100): Promise<
  (ClaimRow & { source_url: string; source_excerpt: string })[]
> {
  return sql<ClaimRow & { source_url: string; source_excerpt: string }>(
    `SELECT c.id, c.platform_id, c.source_id, c.attribute, c.statement,
            c.review_state, c.verified_at, c.expires_at,
            c.source_excerpt, s.url AS source_url
       FROM claims c
       JOIN sources s ON s.id = c.source_id
      WHERE c.review_state = 'pending' AND c.withdrawn_at IS NULL
      ORDER BY c.created_at ASC
      LIMIT $1`,
    [Math.min(limit, 500)],
  )
}

/** Re-exported for callers that build a review UI over findings. */
export type { ResultFinding }
