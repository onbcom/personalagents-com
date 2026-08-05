/**
 * Deep Research processing: from a stored report to a result a person can read.
 *
 * Intake (./intake.ts) ends with a report in R2 and a `claim_extraction` job
 * waiting. This module is the two halves of what happens next:
 *
 *   1. **Preparation.** Lease the job, retrieve the normalized text, put a
 *      captured snapshot behind every cited URL, build the versioned packet
 *      (./packet.ts), and write it where it can be read.
 *   2. **Ingestion.** Take a structured result back, check it against the packet
 *      it claims to answer, and move the report to `accepted` or
 *      `repair_required` in the same transaction that stores the result.
 *
 * Three properties are load-bearing, and each one is why some part of the code
 * below is more careful than it looks like it needs to be.
 *
 * **The handoff calls nothing.** There is no Hermes API here and none is
 * invented. The packet is written to `job_inputs` as a new version, which the
 * Hermes CEO profile can SELECT under its own database role, and it is rendered
 * for an operator to copy. Both paths are asynchronous; neither calls a metered
 * model API (IMPLEMENTATION-AMENDMENT-2026-08-05.md).
 *
 * **A finding is only ingestible if a snapshot stands behind its URL.** This is
 * "no unsupported public statement, ever" enforced at the cheapest point — before
 * a finding becomes a claim. A result citing a URL that was never captured goes
 * to repair, in full, rather than being partially imported.
 *
 * **Ingestion is one transaction.** The result row and the report/job transition
 * commit together. `submitJobResult()` is deliberately not reused: it opens its
 * own transaction, so calling it here would make the result separately
 * committable from the transition it is supposed to be atomic with — and a
 * stored result whose report never moved is work that looks done and is not.
 *
 * Nothing here approves or publishes anything. Every result row is written with
 * `accepted` left at its false default; an operator flips it one at a time from
 * the review screen, and each claim is still approved individually after that.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { sqlOne, transaction } from '../db'
import { jobLeaseSeconds, hermesWorkerId } from '../env'
import { getReportStorage } from '../storage'
import { captureSource, type FetchableSourceType } from '../evidence/capture'
import { payloadDigest } from '../model-runtime/canonical'
import { parseResearchResult, type ResearchResult } from '../model-runtime/schemas'
import {
  MAX_PACKET_CITATIONS,
  RESEARCH_PACKET_VERSION,
  ResearchPacket,
  buildResearchPacket,
  packetDigest,
  type PacketCitation,
} from './packet'

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/**
 * How many URLs one preparation will fetch.
 *
 * Below the packet's own citation cap so the budget bites before the packet
 * silently drops anything, and low enough that one report cannot turn into a
 * hundred outbound requests. Citations past the budget are marked
 * `skipped_over_limit` — visible in the packet, not dropped.
 */
export const MAX_CAPTURES_PER_REPORT = 40

/**
 * How long a prepared packet stays answerable.
 *
 * A result arriving after this was produced against research whose captured
 * snapshots may no longer match the live pages, and nothing downstream would
 * notice. Three days is longer than any manual run should take and short enough
 * that a forgotten packet expires rather than being answered next month.
 */
export const PACKET_MAX_AGE_MS = 72 * 60 * 60 * 1000

/** Bumped when the submission envelope changes incompatibly. */
export const RESEARCH_SUBMISSION_VERSION = 'research-submission/1'

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ProcessingErrorCode =
  | 'not_found'
  | 'invalid_state'
  | 'storage_failed'
  | 'report_tampered'
  | 'invalid_submission'
  | 'invalid_result'
  | 'identity_mismatch'
  | 'stale_packet'
  | 'packet_mismatch'
  | 'commit_failed'

export class ProcessingError extends Error {
  readonly code: ProcessingErrorCode
  /** Field-level detail, rendered to the operator by the admin action. */
  readonly detail?: string[]
  override readonly cause?: unknown

  constructor(
    code: ProcessingErrorCode,
    message: string,
    options?: { detail?: string[]; cause?: unknown },
  ) {
    super(message)
    this.name = 'ProcessingError'
    this.code = code
    this.detail = options?.detail
    this.cause = options?.cause
  }
}

// ---------------------------------------------------------------------------
// Leasing
// ---------------------------------------------------------------------------

export interface LeasedReport {
  jobId: string
  reportId: string
  attempt: number
  maxAttempts: number
  leaseExpiresAt: Date | null
  platformId: string
  platformSlug: string
  platformName: string
  platformHomepageUrl: string | null
  researchRunId: string
  promptVersion: string
  reportDate: string
  processingMode: 'hermes_job' | 'manual'
  normalizedStorageKey: string
  contentSha256: string
  /** Null until the first preparation records what it retrieved. */
  normalizedSha256: string | null
  completenessMarkerPresent: boolean
  citationUrls: { url: string; origin: 'extracted' | 'operator' }[]
}

interface LeaseRow {
  job_id: string
  report_id: string
  attempts: number
  max_attempts: number
  lease_expires_at: Date | null
  platform_id: string
  platform_slug: string
  platform_name: string
  homepage_url: string | null
  research_run_id: string
  prompt_version: string
  report_date: string
  processing_mode: 'hermes_job' | 'manual'
  normalized_storage_key: string
  content_sha256: string
  normalized_sha256: string | null
  completeness_marker_present: boolean
  citation_urls: unknown
}

const CitationInventory = z
  .array(
    z
      .object({
        url: z.string().min(1),
        origin: z.enum(['extracted', 'operator']),
      })
      .strict(),
  )
  .default([])

/**
 * Claims the next report whose extraction job is available, or one named report.
 *
 * The whole decision is one UPDATE. Two workers polling at the same instant
 * serialise on the row lock rather than racing, and `SKIP LOCKED` lets the loser
 * move to the next row instead of blocking. A read-then-write lease would pass
 * every single-worker test and hand the same report to both.
 *
 * The lease is bounded twice: by an expiry, so a worker that dies does not
 * strand the report, and by `attempts < max_attempts`, so a report that fails
 * repeatedly stops consuming attempts and becomes something a person looks at.
 */
export async function leaseReportForProcessing(
  options: { workerId?: string; reportId?: string } = {},
): Promise<LeasedReport | null> {
  const workerId = options.workerId ?? hermesWorkerId()

  const row = await sqlOne<LeaseRow>(
    `UPDATE jobs
        SET status           = 'leased',
            leased_by        = $1,
            leased_at        = now(),
            lease_expires_at = now() + make_interval(secs => $2::double precision),
            attempts         = attempts + 1,
            updated_at       = now()
       FROM research_reports r
       JOIN platforms p ON p.id = r.platform_id
      WHERE jobs.id = (
              SELECT j.id
                FROM jobs j
                JOIN research_reports rr ON rr.job_id = j.id
               WHERE j.kind = 'claim_extraction'
                 AND j.run_after <= now()
                 AND j.attempts < j.max_attempts
                 AND (
                       j.status = 'pending'
                       OR (j.status = 'leased' AND j.lease_expires_at < now())
                     )
                 AND rr.intake_state IN ('pending', 'repair_required')
                 -- A replaced report is not the one that may advance for its
                 -- run (SPEC.md §8.3). Its job may still be 'pending' — nothing
                 -- cancels it, because the row stays intact as evidence — so
                 -- this predicate, not the job status, is what keeps a worker
                 -- off it. Quarantined reports are already outside the
                 -- allow-list above.
                 AND rr.superseded_at IS NULL
                 AND ($3::uuid IS NULL OR rr.id = $3::uuid)
               ORDER BY j.priority ASC, j.run_after ASC
               LIMIT 1
               FOR UPDATE OF j SKIP LOCKED
            )
        AND r.job_id = jobs.id
      RETURNING jobs.id AS job_id, jobs.attempts, jobs.max_attempts,
                jobs.lease_expires_at,
                r.id AS report_id, r.platform_id, r.research_run_id,
                r.prompt_version,
                to_char(r.report_date, 'YYYY-MM-DD') AS report_date,
                r.processing_mode, r.normalized_storage_key, r.content_sha256,
                r.normalized_sha256, r.completeness_marker_present,
                r.citation_urls,
                p.slug AS platform_slug, p.name AS platform_name, p.homepage_url`,
    [workerId, jobLeaseSeconds(), options.reportId ?? null],
  )

  if (!row) return null

  const citations = CitationInventory.safeParse(row.citation_urls)
  if (!citations.success) {
    // The inventory is written by intake under a NOT NULL array constraint, so
    // an unparseable one means the row was written by something else. Refusing
    // is the only honest response: a packet built from a citation list this code
    // cannot read is a packet whose sourcing rules were never applied.
    throw new ProcessingError(
      'invalid_state',
      `Report ${row.report_id} has a citation inventory that does not match its schema.`,
      { detail: citations.error.issues.map((issue) => issue.message) },
    )
  }

  return {
    jobId: row.job_id,
    reportId: row.report_id,
    attempt: row.attempts,
    maxAttempts: row.max_attempts,
    leaseExpiresAt: row.lease_expires_at,
    platformId: row.platform_id,
    platformSlug: row.platform_slug,
    platformName: row.platform_name,
    platformHomepageUrl: row.homepage_url,
    researchRunId: row.research_run_id,
    promptVersion: row.prompt_version,
    reportDate: row.report_date,
    processingMode: row.processing_mode,
    normalizedStorageKey: row.normalized_storage_key,
    contentSha256: row.content_sha256,
    normalizedSha256: row.normalized_sha256,
    completenessMarkerPresent: row.completeness_marker_present,
    citationUrls: citations.data,
  }
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

interface ExistingSourceRow {
  id: string
  storage_key: string
  content_sha256: string
}

/**
 * Guesses a source type from the URL's relationship to the platform's homepage.
 *
 * Deliberately coarse. The precise type of a page is a judgement a reviewer
 * makes when reading the finding; all this needs to do is avoid labelling a
 * third-party blog as vendor documentation, which would overstate the evidence.
 */
function sourceTypeFor(url: string, homepageUrl: string | null): FetchableSourceType {
  if (!homepageUrl) return 'third_party'
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    const vendor = new URL(homepageUrl).hostname.toLowerCase().replace(/^www\./, '')
    if (host === vendor || host.endsWith(`.${vendor}`)) {
      const path = new URL(url).pathname.toLowerCase()
      if (path.includes('pricing') || path.includes('plans')) return 'vendor_pricing'
      if (path.includes('terms') || path.includes('legal') || path.includes('privacy')) {
        return 'vendor_terms'
      }
      return 'vendor_doc'
    }
  } catch {
    // An unparseable URL is not a vendor page; captureSource refuses it anyway.
  }
  return 'third_party'
}

/**
 * Puts a snapshot behind every cited URL, within budget.
 *
 * A failure to capture one URL is not a failure of the run. The citation is
 * recorded as uncaptured with the reason, the packet warns about it, and
 * ingestion refuses any finding sourced to it — which is a better outcome than
 * abandoning a report because one page returned a 503.
 */
async function captureCitations(leased: LeasedReport): Promise<PacketCitation[]> {
  const citations: PacketCitation[] = []
  let budget = MAX_CAPTURES_PER_REPORT

  for (const citation of leased.citationUrls) {
    if (budget <= 0) {
      citations.push({
        url: citation.url,
        origin: citation.origin,
        status: 'skipped_over_limit',
        sourceId: null,
        storageKey: null,
        contentSha256: null,
        failure: null,
      })
      continue
    }

    // A snapshot that already exists is not re-fetched: the bytes on file are
    // the evidence, and re-fetching would only spend a request to get a second
    // copy of the same page — or a different one, which would quietly change
    // what a previously-approved claim rests on.
    const existing = await sqlOne<ExistingSourceRow>(
      `SELECT id, storage_key, content_sha256
         FROM sources
        WHERE url = $1
        ORDER BY captured_at DESC
        LIMIT 1`,
      [citation.url],
    )

    if (existing) {
      citations.push({
        url: citation.url,
        origin: citation.origin,
        status: 'already_captured',
        sourceId: existing.id,
        storageKey: existing.storage_key,
        contentSha256: existing.content_sha256,
        failure: null,
      })
      continue
    }

    budget -= 1
    try {
      const source = await captureSource({
        url: citation.url,
        sourceType: sourceTypeFor(citation.url, leased.platformHomepageUrl),
        platformId: leased.platformId,
        actorType: 'system',
      })
      citations.push({
        url: citation.url,
        origin: citation.origin,
        status: 'captured',
        sourceId: source.id,
        storageKey: source.storage_key,
        contentSha256: source.content_sha256,
        failure: null,
      })
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code: unknown }).code)
          : 'capture_failed'
      const message = error instanceof Error ? error.message : 'Unknown capture failure.'
      citations.push({
        url: citation.url,
        origin: citation.origin,
        status: 'not_captured',
        sourceId: null,
        storageKey: null,
        contentSha256: null,
        failure: `${code}: ${message}`.slice(0, 500),
      })
    }
  }

  return citations
}

// ---------------------------------------------------------------------------
// Preparation
// ---------------------------------------------------------------------------

export interface PreparedPacket {
  reportId: string
  jobId: string
  packet: ResearchPacket
  packetSha256: string
  /** The exact JSON a reader fills in and submits back. */
  submissionTemplate: string
}

/**
 * The envelope a result travels in.
 *
 * The result alone cannot be checked: it says nothing about which report or
 * which packet it answers, so an honest result submitted against the wrong job
 * would look identical to a correct one. The envelope carries that identity, and
 * ingestion refuses any mismatch.
 */
export function buildSubmissionTemplate(args: {
  packetSha256: string
  jobId: string
  reportId: string
  resultTemplate: string
}): string {
  return JSON.stringify(
    {
      submissionVersion: RESEARCH_SUBMISSION_VERSION,
      packetVersion: RESEARCH_PACKET_VERSION,
      packetSha256: args.packetSha256,
      jobId: args.jobId,
      reportId: args.reportId,
      result: JSON.parse(args.resultTemplate),
    },
    null,
    2,
  )
}

/**
 * Builds and hands over the packet for one leased report.
 *
 * The network work — retrieval and capture — happens before the transaction, so
 * a slow page cannot hold a database transaction open for the length of an HTTP
 * timeout. What is transactional is the handoff itself: the packet row and the
 * report's record of it commit together, because a report claiming a packet
 * digest that no `job_inputs` row matches is unanswerable.
 */
export async function prepareReportPacket(leased: LeasedReport): Promise<PreparedPacket> {
  // --- 1. Retrieve and digest. --------------------------------------------
  let bytes: Uint8Array
  let contentLength: number
  try {
    const object = await getReportStorage().getObject(leased.normalizedStorageKey)
    bytes = object.body
    contentLength = object.byteSize
  } catch (error) {
    throw new ProcessingError(
      'storage_failed',
      error instanceof Error
        ? `The stored report could not be retrieved: ${error.message}`
        : 'The stored report could not be retrieved.',
      { cause: error },
    )
  }

  const buffer = Buffer.from(bytes)
  const normalizedSha256 = createHash('sha256').update(buffer).digest('hex')

  // The stored object is supposed to be immutable. If a second preparation
  // retrieves different bytes than the first recorded, something rewrote
  // evidence — which is a question for a person, not a condition to work around.
  if (leased.normalizedSha256 && leased.normalizedSha256 !== normalizedSha256) {
    throw new ProcessingError(
      'report_tampered',
      `The stored report for ${leased.reportId} no longer matches the digest recorded ` +
        `when it was last prepared (expected ${leased.normalizedSha256}, retrieved ` +
        `${normalizedSha256}). Nothing has been prepared.`,
    )
  }

  const normalizedText = buffer.toString('utf8')

  // --- 2. Put a snapshot behind every cited URL. ---------------------------
  const citations = await captureCitations(leased)

  // --- 3. Build the packet. ------------------------------------------------
  const packet = buildResearchPacket({
    jobId: leased.jobId,
    reportId: leased.reportId,
    platformId: leased.platformId,
    platformSlug: leased.platformSlug,
    platformName: leased.platformName,
    researchRunId: leased.researchRunId,
    promptVersion: leased.promptVersion,
    reportDate: leased.reportDate,
    processingMode: leased.processingMode,
    contentSha256: leased.contentSha256,
    normalizedSha256,
    normalizedText,
    byteSize: contentLength,
    completenessMarkerPresent: leased.completenessMarkerPresent,
    citations,
    citationsConsidered: leased.citationUrls.length,
    attempt: leased.attempt,
    maxAttempts: leased.maxAttempts,
    leaseExpiresAt: leased.leaseExpiresAt,
  })
  const sha256 = packetDigest(packet)

  const submissionTemplate = buildSubmissionTemplate({
    packetSha256: sha256,
    jobId: leased.jobId,
    reportId: leased.reportId,
    resultTemplate: packet.returnTemplate,
  })

  // --- 4. Hand it over. One transaction, no outbound call. -----------------
  try {
    await transaction(async (client) => {
      const { rows: versionRows } = await client.query<{ next: number }>(
        `SELECT COALESCE(max(version), 0) + 1 AS next FROM job_inputs WHERE job_id = $1`,
        [leased.jobId],
      )
      const version = versionRows[0]?.next ?? 2

      // A new version rather than an update: the brief that produced an earlier
      // result must stay readable after a re-preparation, or a result that
      // looked wrong becomes impossible to explain.
      await client.query(
        `INSERT INTO job_inputs (job_id, version, payload, materials_prefix)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [
          leased.jobId,
          version,
          JSON.stringify({ kind: 'research_packet', packetSha256: sha256, packet }),
          leased.normalizedStorageKey,
        ],
      )

      await client.query(
        `UPDATE research_reports
            SET normalized_sha256  = $2,
                packet_version     = $3,
                packet_sha256      = $4,
                packet_prepared_at = now(),
                packet_warnings    = $5::jsonb,
                extraction_status  = 'packet_prepared',
                updated_at         = now()
          WHERE id = $1`,
        [
          leased.reportId,
          normalizedSha256,
          RESEARCH_PACKET_VERSION,
          sha256,
          JSON.stringify(packet.warnings),
        ],
      )

      await client.query(
        `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
         VALUES ('system', NULL, 'research_report.packet_prepared', 'research_report', $1, $2::jsonb)`,
        [
          leased.reportId,
          JSON.stringify({
            jobId: leased.jobId,
            packetSha256: sha256,
            packetVersion: RESEARCH_PACKET_VERSION,
            inputVersion: version,
            attempt: leased.attempt,
            citations: packet.citations.length,
            captured: packet.citations.filter(
              (c) => c.status === 'captured' || c.status === 'already_captured',
            ).length,
            warnings: packet.warnings.length,
          }),
        ],
      )
    })
  } catch (error) {
    throw new ProcessingError(
      'commit_failed',
      error instanceof Error
        ? `The packet was not handed over: ${error.message}`
        : 'The packet was not handed over.',
      { cause: error },
    )
  }

  return {
    reportId: leased.reportId,
    jobId: leased.jobId,
    packet,
    packetSha256: sha256,
    submissionTemplate,
  }
}

/** Leases the next available report and prepares its packet, or returns null. */
export async function prepareNextReportPacket(
  options: { workerId?: string; reportId?: string } = {},
): Promise<PreparedPacket | null> {
  const leased = await leaseReportForProcessing(options)
  if (!leased) return null
  return prepareReportPacket(leased)
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

/**
 * The submission envelope. Parsed, never cast: it arrives from the Hermes worker
 * or from an operator's paste box, and both are untrusted in the same way a form
 * post is.
 */
const ResearchSubmission = z
  .object({
    submissionVersion: z.literal(RESEARCH_SUBMISSION_VERSION),
    packetVersion: z.literal(RESEARCH_PACKET_VERSION),
    packetSha256: z.string().regex(/^[0-9a-f]{64}$/),
    jobId: z.string().uuid(),
    reportId: z.string().uuid(),
    /** Validated separately, so its field errors are reported as its own. */
    result: z.unknown(),
  })
  .strict()

export type IngestOutcomeState = 'accepted' | 'repair_required'

export interface IngestOutcome {
  reportId: string
  jobId: string
  resultId: string
  version: number
  payloadSha256: string
  outcome: IngestOutcomeState
  /** True when this exact payload had already been submitted. Nothing was written. */
  duplicate: boolean
  /** Retained on the report: conditions a reviewer must know about. */
  warnings: string[]
  /** Why the result was sent back. Empty when it was accepted. */
  exceptions: string[]
}

interface IngestJobRow {
  id: string
  status: string
  attempts: number
  max_attempts: number
}

interface IngestReportRow {
  id: string
  job_id: string
  intake_state: string
  superseded_at: Date | string | null
  quarantine_reason: string | null
  platform_slug: string | null
  packet_sha256: string | null
  packet_prepared_at: Date | string | null
}

/** Compares two URLs ignoring only the difference a trailing slash makes. */
function sameUrl(a: string, b: string): boolean {
  const strip = (value: string) => value.trim().replace(/\/+$/, '')
  return strip(a) === strip(b) || strip(a).toLowerCase() === strip(b).toLowerCase()
}

/**
 * Checks a result against the packet it answers.
 *
 * Returns the reasons it cannot be accepted rather than the first one: an
 * operator who fixes one unsourced finding and resubmits, only to be told about
 * the next, will stop reading the messages.
 */
function findExceptions(result: ResearchResult, packet: ResearchPacket): string[] {
  const exceptions: string[] = []

  if (result.platformSlug !== packet.platform.slug) {
    exceptions.push(
      `The result is for platform "${result.platformSlug}" but this report is about ` +
        `"${packet.platform.slug}". Nothing was merged.`,
    )
  }

  const captured = packet.citations.filter(
    (citation) => citation.status === 'captured' || citation.status === 'already_captured',
  )

  for (const [index, finding] of result.findings.entries()) {
    const match = captured.find((citation) => sameUrl(citation.url, finding.sourceUrl))
    if (!match) {
      exceptions.push(
        `Finding ${index + 1} (${finding.attribute}) is sourced to ${finding.sourceUrl}, ` +
          'which has no captured snapshot in this packet. A claim cannot rest on a URL ' +
          'nobody stored, so the whole result is held for repair.',
      )
    }
  }

  return exceptions
}

/**
 * Stores one submitted result and moves the report and its job with it.
 *
 * Everything from the row lock to the audit entry happens in a single
 * transaction. `submitJobResult()` is not called: it opens its own, and the
 * point of this path is that the result and the transition cannot be separated.
 */
export async function ingestResearchResult(args: {
  submission: unknown
  submittedVia: 'hermes_job' | 'manual'
  submittedBy: string
}): Promise<IngestOutcome> {
  // --- 1. Envelope, then result. Nothing has been read or written yet. -----
  const envelope = ResearchSubmission.safeParse(args.submission)
  if (!envelope.success) {
    throw new ProcessingError(
      'invalid_submission',
      'The submission envelope is not valid. It must name the packet, job, and ' +
        'report it answers.',
      {
        detail: envelope.error.issues.map(
          (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
        ),
      },
    )
  }

  const parsed = parseResearchResult(envelope.data.result)
  if (!parsed.ok) {
    throw new ProcessingError('invalid_result', 'The result does not satisfy the result schema.', {
      detail: parsed.issues,
    })
  }

  const value = parsed.value
  const digest = payloadDigest(value)

  // --- 2. One transaction. -------------------------------------------------
  return transaction(async (client) => {
    const { rows: jobRows } = await client.query<IngestJobRow>(
      `SELECT id, status, attempts, max_attempts FROM jobs WHERE id = $1 FOR UPDATE`,
      [envelope.data.jobId],
    )
    const job = jobRows[0]
    if (!job) {
      throw new ProcessingError('not_found', `Job ${envelope.data.jobId} does not exist.`)
    }
    if (job.status === 'succeeded' || job.status === 'cancelled') {
      throw new ProcessingError(
        'invalid_state',
        `Job ${job.id} is ${job.status} and accepts no further results.`,
      )
    }

    const { rows: reportRows } = await client.query<IngestReportRow>(
      `SELECT id, job_id, intake_state, superseded_at, quarantine_reason,
              packet_sha256, packet_prepared_at,
              (SELECT slug FROM platforms WHERE platforms.id = research_reports.platform_id)
                AS platform_slug
         FROM research_reports WHERE job_id = $1`,
      [envelope.data.jobId],
    )
    const report = reportRows[0]
    if (!report) {
      throw new ProcessingError('not_found', `Job ${job.id} has no research report.`)
    }
    if (report.id !== envelope.data.reportId) {
      throw new ProcessingError(
        'identity_mismatch',
        `The submission names report ${envelope.data.reportId}, but job ${job.id} carries ` +
          `report ${report.id}. Nothing was written.`,
      )
    }

    // Identity, re-checked at ingestion (SPEC.md §8.3). A report can be held or
    // replaced after its packet went out — quarantine is a decision made about
    // a report that is already in flight — and the result coming back is work
    // done against research that is now in question. Refusing here rather than
    // importing and withdrawing later keeps the doubt on this side of `claims`.
    if (report.intake_state === 'quarantined') {
      throw new ProcessingError(
        'invalid_state',
        `Report ${report.id} is quarantined for identity review and accepts no result. ` +
          (report.quarantine_reason ?? 'Resolve the hold before extracting from it.'),
      )
    }
    if (report.intake_state === 'rejected') {
      throw new ProcessingError(
        'invalid_state',
        `Report ${report.id} was rejected and accepts no result.`,
      )
    }
    if (report.superseded_at) {
      throw new ProcessingError(
        'invalid_state',
        `Report ${report.id} has been replaced by a newer report for this research run, ` +
          'so it is no longer the one that may advance. Redo the extraction against the ' +
          'current report. Nothing was written.',
      )
    }

    // The packet the report is currently waiting on, and how old it is. A result
    // answering a superseded or expired packet was produced against snapshots
    // that may no longer be the ones on file.
    if (!report.packet_sha256 || report.packet_sha256 !== envelope.data.packetSha256) {
      throw new ProcessingError(
        'stale_packet',
        report.packet_sha256
          ? 'This result answers a packet that is no longer the outstanding one for ' +
            'this report. Prepare the packet again and redo the extraction against it.'
          : 'No packet is outstanding for this report, so there is nothing for this ' +
            'result to answer. Prepare a packet first.',
      )
    }

    const preparedAt = report.packet_prepared_at
      ? new Date(report.packet_prepared_at).getTime()
      : null
    if (preparedAt === null || Date.now() - preparedAt > PACKET_MAX_AGE_MS) {
      throw new ProcessingError(
        'stale_packet',
        'The packet this result answers is older than the freshness window, so its ' +
          'captured snapshots can no longer be assumed to match the pages they came ' +
          'from. Prepare the packet again.',
      )
    }

    const { rows: inputRows } = await client.query<{ payload: unknown }>(
      `SELECT payload FROM job_inputs WHERE job_id = $1 ORDER BY version DESC LIMIT 1`,
      [envelope.data.jobId],
    )
    const stored = inputRows[0]?.payload as
      | { kind?: string; packet?: unknown }
      | undefined
    if (!stored || stored.kind !== 'research_packet') {
      throw new ProcessingError(
        'packet_mismatch',
        'The outstanding job input is not a research packet, so this result has nothing ' +
          'to be checked against.',
      )
    }

    const packetParsed = ResearchPacket.safeParse(stored.packet)
    if (!packetParsed.success || packetDigest(packetParsed.data) !== report.packet_sha256) {
      // The digest is what makes "this is the packet that was handed over" a
      // checkable statement. A mismatch means the stored packet is not the one
      // the report recorded, and neither can be trusted to validate the other.
      throw new ProcessingError(
        'packet_mismatch',
        'The stored packet does not match the digest recorded on the report. Prepare ' +
          'the packet again before submitting a result.',
      )
    }
    const packet = packetParsed.data

    // --- 3. Same payload twice is one submission. --------------------------
    const { rows: duplicateRows } = await client.query<{ id: string; version: number }>(
      `SELECT id, version FROM job_results WHERE job_id = $1 AND payload_sha256 = $2
        ORDER BY version DESC LIMIT 1`,
      [envelope.data.jobId, digest],
    )
    const existing = duplicateRows[0]
    if (existing) {
      return {
        reportId: report.id,
        jobId: job.id,
        resultId: existing.id,
        version: existing.version,
        payloadSha256: digest,
        outcome:
          report.intake_state === 'repair_required'
            ? ('repair_required' as const)
            : ('accepted' as const),
        duplicate: true,
        warnings: packet.warnings,
        exceptions: [],
      }
    }

    // --- 4. Check, store, and move — together. -----------------------------
    const exceptions = findExceptions(value, packet)
    const outcome: IngestOutcomeState = exceptions.length > 0 ? 'repair_required' : 'accepted'
    const warnings = packet.warnings

    const { rows: versionRows } = await client.query<{ next: number }>(
      `SELECT COALESCE(max(version), 0) + 1 AS next FROM job_results WHERE job_id = $1`,
      [envelope.data.jobId],
    )
    const version = versionRows[0]?.next ?? 1

    // `accepted` is absent from this column list on purpose: it defaults to
    // false, and only an operator flips it from the review screen. Storing a
    // result has never been the same thing as agreeing with it.
    const { rows: resultRows } = await client.query<{ id: string }>(
      `INSERT INTO job_results
         (job_id, version, schema_version, submitted_via, submitted_by,
          payload, payload_sha256, rejection_reason)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       RETURNING id`,
      [
        envelope.data.jobId,
        version,
        value.schemaVersion,
        args.submittedVia,
        args.submittedBy,
        JSON.stringify(value),
        digest,
        exceptions.length > 0 ? exceptions.join('\n').slice(0, 4000) : null,
      ],
    )
    const resultId = resultRows[0]?.id
    if (!resultId) {
      throw new ProcessingError('commit_failed', 'The result insert returned no row.')
    }

    await client.query(
      `UPDATE research_reports
          SET intake_state         = $2,
              extraction_status    = $3,
              failure_reason       = $4,
              ingestion_warnings   = $5::jsonb,
              ingestion_exceptions = $6::jsonb,
              updated_at           = now()
        WHERE id = $1`,
      [
        report.id,
        outcome,
        outcome === 'accepted' ? 'result_ingested' : 'repair_required',
        exceptions.length > 0 ? exceptions.join('\n').slice(0, 4000) : null,
        JSON.stringify(warnings),
        JSON.stringify(exceptions),
      ],
    )

    // An accepted result moves the job to `submitted` — which means "a human
    // owes this a read", not "this is done". A repair goes back to the queue
    // with backoff, or dead-letters on the last attempt so a permanently broken
    // extraction stops burning worker time and becomes visible instead.
    const nextStatus =
      outcome === 'accepted'
        ? 'submitted'
        : job.attempts >= job.max_attempts
          ? 'dead_letter'
          : 'pending'

    await client.query(
      `UPDATE jobs
          SET status = $2,
              leased_by = NULL, leased_at = NULL, lease_expires_at = NULL,
              last_error = $3,
              run_after = CASE WHEN $2 = 'pending'
                               THEN now() + make_interval(secs => least(power(4, attempts) * 30, 86400)::double precision)
                               ELSE run_after END,
              updated_at = now()
        WHERE id = $1`,
      [
        job.id,
        nextStatus,
        exceptions.length > 0 ? exceptions.join('\n').slice(0, 4000) : null,
      ],
    )

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ($1, $2, 'research_report.result_ingested', 'job_result', $3, $4::jsonb)`,
      [
        args.submittedVia === 'manual' ? 'user' : 'worker',
        args.submittedVia === 'manual' ? args.submittedBy : null,
        resultId,
        JSON.stringify({
          jobId: job.id,
          reportId: report.id,
          version,
          outcome,
          payloadSha256: digest,
          packetSha256: report.packet_sha256,
          findings: value.findings.length,
          unanswered: value.unanswered.length,
          warnings: warnings.length,
          exceptions: exceptions.length,
          submittedBy: args.submittedBy,
        }),
      ],
    )

    return {
      reportId: report.id,
      jobId: job.id,
      resultId,
      version,
      payloadSha256: digest,
      outcome,
      duplicate: false,
      warnings,
      exceptions,
    }
  })
}

export { MAX_PACKET_CITATIONS }
