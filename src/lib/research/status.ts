/**
 * What state one Deep Research report is in, and what may be done to it next.
 *
 * A report's progress is not stored in one column. It is spread across the
 * report's `intake_state`, the job's status and attempt count, whether a lease
 * is still live, and whether a prepared packet is still inside its freshness
 * window. Reading those five things and deciding what they mean is the kind of
 * derivation that gets written twice — once in the page, once in the action —
 * and then drifts, so it lives here once and is pure.
 *
 * The `canPrepare` and `canSubmit` flags mirror, deliberately and exactly, the
 * guards in ./processing.ts. They are not a second opinion: an operator offered
 * a button that the core then refuses learns to distrust the screen, and an
 * operator NOT offered a button they are entitled to press files a bug. Both
 * flags are asserted against the core's own conditions in the tests.
 *
 * Nothing here decides anything. It reads, and it says what it read.
 */
import { z } from 'zod'
import { sql, sqlOne } from '../db'
import { PACKET_MAX_AGE_MS } from './processing'
import { ResearchPacket, packetDigest } from './packet'

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

/**
 * The states a report can be in, from an operator's point of view.
 *
 * Note what is deliberately split: `processing` and `lease_expired` are the same
 * database row with a different clock reading, and conflating them would leave a
 * report that a dead worker abandoned looking permanently busy. Same for
 * `awaiting_result` and `packet_expired`.
 */
export type ReportPhase =
  | 'pending'
  | 'processing'
  | 'lease_expired'
  | 'awaiting_result'
  | 'packet_expired'
  | 'accepted'
  | 'repair_required'
  | 'dead_letter'
  | 'attempts_exhausted'
  | 'quarantined'
  | 'rejected'
  | 'closed'

export interface ProgressInput {
  intakeState: string
  jobStatus: string
  attempts: number
  maxAttempts: number
  leaseExpiresAt: Date | null
  packetSha256: string | null
  packetPreparedAt: Date | null
}

export interface ReportProgress {
  phase: ReportPhase
  /** Short label for the screen. */
  label: string
  /** What this state means and what happens next, in a sentence an operator can act on. */
  detail: string
  attemptsUsed: number
  attemptsRemaining: number
  leaseExpiresAt: Date | null
  leaseLive: boolean
  /** When the outstanding packet stops being answerable. Null when none is outstanding. */
  packetExpiresAt: Date | null
  packetLive: boolean
  /** True when `leaseReportForProcessing` would be able to claim this report. */
  canPrepare: boolean
  /** True when `ingestResearchResult` would get past its packet guards. */
  canSubmit: boolean
}

const TERMINAL_JOB_STATUSES = new Set(['succeeded', 'cancelled'])

export function describeReportProgress(
  input: ProgressInput,
  now: Date = new Date(),
): ReportProgress {
  const attemptsRemaining = Math.max(0, input.maxAttempts - input.attempts)
  const leaseLive =
    input.jobStatus === 'leased' &&
    input.leaseExpiresAt !== null &&
    input.leaseExpiresAt.getTime() > now.getTime()

  const packetExpiresAt =
    input.packetSha256 && input.packetPreparedAt
      ? new Date(input.packetPreparedAt.getTime() + PACKET_MAX_AGE_MS)
      : null
  const packetLive = packetExpiresAt !== null && packetExpiresAt.getTime() > now.getTime()

  // The lease predicate from processing.ts, restated: the report must be in a
  // state that wants work, the job must be claimable, and attempts must be left.
  const canPrepare =
    (input.intakeState === 'pending' || input.intakeState === 'repair_required') &&
    input.attempts < input.maxAttempts &&
    (input.jobStatus === 'pending' || (input.jobStatus === 'leased' && !leaseLive))

  // The ingestion predicate: a live packet, and a job that still accepts results.
  const canSubmit = packetLive && !TERMINAL_JOB_STATUSES.has(input.jobStatus)

  const base = {
    attemptsUsed: input.attempts,
    attemptsRemaining,
    leaseExpiresAt: input.leaseExpiresAt,
    leaseLive,
    packetExpiresAt,
    packetLive,
    canPrepare,
    canSubmit,
  }

  const phase = derivePhase(input, { leaseLive, packetLive, attemptsRemaining })

  return { phase, ...LABELS[phase], ...base }
}

function derivePhase(
  input: ProgressInput,
  computed: { leaseLive: boolean; packetLive: boolean; attemptsRemaining: number },
): ReportPhase {
  // Report state first. `intake_state` is what ingestion moved the report to,
  // and it outranks the job row: a job left at `submitted` after an accepted
  // result is bookkeeping, not the answer to "what happened to this report".
  if (input.intakeState === 'accepted') return 'accepted'
  if (input.intakeState === 'quarantined') return 'quarantined'
  if (input.intakeState === 'rejected') return 'rejected'

  // A dead-lettered job outranks `repair_required`: the report still needs
  // repair, but nothing will pick it up again, which is the more urgent fact.
  if (input.jobStatus === 'dead_letter') return 'dead_letter'
  if (input.intakeState === 'repair_required') return 'repair_required'
  if (TERMINAL_JOB_STATUSES.has(input.jobStatus)) return 'closed'

  if (input.packetSha256 && input.packetPreparedAt) {
    return computed.packetLive ? 'awaiting_result' : 'packet_expired'
  }

  if (input.jobStatus === 'leased') return computed.leaseLive ? 'processing' : 'lease_expired'
  if (computed.attemptsRemaining <= 0) return 'attempts_exhausted'
  return 'pending'
}

const LABELS: Record<ReportPhase, { label: string; detail: string }> = {
  pending: {
    label: 'Pending',
    detail:
      'Queued for extraction. Nothing has been prepared yet, so there is nothing to answer.',
  },
  processing: {
    label: 'Processing',
    detail:
      'A worker holds the lease on this report. Wait for the lease to lapse before preparing it again.',
  },
  lease_expired: {
    label: 'Lease expired',
    detail:
      'A worker took this report and did not finish. The lease has lapsed, so it can be prepared again.',
  },
  awaiting_result: {
    label: 'Packet ready — awaiting result',
    detail:
      'A packet is outstanding. Submitting a result answering it is the next step; nothing is approved by submitting.',
  },
  packet_expired: {
    label: 'Packet expired',
    detail:
      'The outstanding packet is past its freshness window, so its captured snapshots can no longer be assumed to match their pages. Prepare it again.',
  },
  accepted: {
    label: 'Result ingested',
    detail:
      'A result was stored and the report moved to accepted. The findings are unapproved and unpublished: each claim is still reviewed one at a time.',
  },
  repair_required: {
    label: 'Repair required',
    detail:
      'A result came back that could not be accepted in full. The exceptions below say why; the job is queued to be prepared again.',
  },
  dead_letter: {
    label: 'Dead letter',
    detail:
      'This job used every attempt without producing an acceptable result. It will not be retried automatically — a person has to look at it.',
  },
  attempts_exhausted: {
    label: 'Attempts exhausted',
    detail:
      'No attempts remain on this job, so it cannot be leased again in its current form.',
  },
  quarantined: {
    label: 'Quarantined',
    detail: 'This report was held out of processing. Nothing will be extracted from it.',
  },
  rejected: {
    label: 'Rejected',
    detail: 'This report was rejected at intake and will not be processed.',
  },
  closed: {
    label: 'Closed',
    detail: 'The job is finished and accepts no further results.',
  },
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The fields worth showing about a report.
 *
 * Note what is absent, and stays absent: the storage keys, the report text, the
 * reference URL, and the worker identity. The status screen answers "where is
 * this and what may I do next", and none of those are needed to answer it. The
 * report body reaches an operator through the packet, which is a separate,
 * deliberate handover — not a side effect of opening a status page.
 */
export interface ResearchReportStatus {
  id: string
  jobId: string
  platformId: string
  platformSlug: string
  platformName: string
  researchRunId: string
  promptVersion: string
  reportDate: string
  processingMode: 'hermes_job' | 'manual'
  contentSha256: string
  normalizedSha256: string | null
  byteSize: number
  completenessMarkerPresent: boolean
  citationCount: number
  intakeState: string
  extractionStatus: string | null
  failureReason: string | null
  packetVersion: string | null
  packetSha256: string | null
  packetPreparedAt: Date | null
  packetWarnings: string[]
  ingestionWarnings: string[]
  ingestionExceptions: string[]
  createdAt: Date
  updatedAt: Date

  jobStatus: string
  attempts: number
  maxAttempts: number
  leaseExpiresAt: Date | null
  runAfter: Date
  lastError: string | null

  results: {
    id: string
    version: number
    submittedVia: string
    submittedBy: string
    accepted: boolean
    rejectionReason: string | null
    createdAt: Date
  }[]
}

/** A jsonb column that should hold strings. Anything else reads as empty. */
const StringList = z.array(z.string()).catch([])

function strings(value: unknown): string[] {
  return StringList.parse(value ?? [])
}

interface StatusRow {
  id: string
  job_id: string
  platform_id: string
  platform_slug: string
  platform_name: string
  research_run_id: string
  prompt_version: string
  report_date: string
  processing_mode: 'hermes_job' | 'manual'
  content_sha256: string
  normalized_sha256: string | null
  byte_size: string | number
  completeness_marker_present: boolean
  citation_count: string | number
  intake_state: string
  extraction_status: string | null
  failure_reason: string | null
  packet_version: string | null
  packet_sha256: string | null
  packet_prepared_at: Date | null
  packet_warnings: unknown
  ingestion_warnings: unknown
  ingestion_exceptions: unknown
  created_at: Date
  updated_at: Date
  job_status: string
  attempts: number
  max_attempts: number
  lease_expires_at: Date | null
  run_after: Date
  last_error: string | null
}

interface ResultRow {
  id: string
  version: number
  submitted_via: string
  submitted_by: string
  accepted: boolean
  rejection_reason: string | null
  created_at: Date
}

/** Reads one report with everything the status screen needs. Null when absent. */
export async function readResearchReportStatus(
  reportId: string,
): Promise<ResearchReportStatus | null> {
  const row = await sqlOne<StatusRow>(
    `SELECT r.id, r.job_id, r.platform_id,
            p.slug AS platform_slug, p.name AS platform_name,
            r.research_run_id, r.prompt_version,
            to_char(r.report_date, 'YYYY-MM-DD') AS report_date,
            r.processing_mode, r.content_sha256, r.normalized_sha256, r.byte_size,
            r.completeness_marker_present,
            jsonb_array_length(r.citation_urls) AS citation_count,
            r.intake_state, r.extraction_status, r.failure_reason,
            r.packet_version, r.packet_sha256, r.packet_prepared_at,
            r.packet_warnings, r.ingestion_warnings, r.ingestion_exceptions,
            r.created_at, r.updated_at,
            j.status AS job_status, j.attempts, j.max_attempts,
            j.lease_expires_at, j.run_after, j.last_error
       FROM research_reports r
       JOIN platforms p ON p.id = r.platform_id
       JOIN jobs j ON j.id = r.job_id
      WHERE r.id = $1`,
    [reportId],
  )

  if (!row) return null

  const results = await sql<ResultRow>(
    `SELECT id, version, submitted_via, submitted_by, accepted, rejection_reason, created_at
       FROM job_results WHERE job_id = $1 ORDER BY version DESC LIMIT 20`,
    [row.job_id],
  )

  return {
    id: row.id,
    jobId: row.job_id,
    platformId: row.platform_id,
    platformSlug: row.platform_slug,
    platformName: row.platform_name,
    researchRunId: row.research_run_id,
    promptVersion: row.prompt_version,
    reportDate: row.report_date,
    processingMode: row.processing_mode,
    contentSha256: row.content_sha256,
    normalizedSha256: row.normalized_sha256,
    byteSize: Number(row.byte_size),
    completenessMarkerPresent: row.completeness_marker_present,
    citationCount: Number(row.citation_count),
    intakeState: row.intake_state,
    extractionStatus: row.extraction_status,
    failureReason: row.failure_reason,
    packetVersion: row.packet_version,
    packetSha256: row.packet_sha256,
    packetPreparedAt: row.packet_prepared_at,
    packetWarnings: strings(row.packet_warnings),
    ingestionWarnings: strings(row.ingestion_warnings),
    ingestionExceptions: strings(row.ingestion_exceptions),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    jobStatus: row.job_status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leaseExpiresAt: row.lease_expires_at,
    runAfter: row.run_after,
    lastError: row.last_error,
    results: results.map((result) => ({
      id: result.id,
      version: result.version,
      submittedVia: result.submitted_via,
      submittedBy: result.submitted_by,
      accepted: result.accepted,
      rejectionReason: result.rejection_reason,
      createdAt: result.created_at,
    })),
  }
}

export interface ResearchReportListItem {
  id: string
  platformSlug: string
  processingMode: string
  reportDate: string
  intakeState: string
  jobStatus: string
  attempts: number
  maxAttempts: number
  leaseExpiresAt: Date | null
  packetSha256: string | null
  packetPreparedAt: Date | null
  createdAt: Date
}

interface ListRow {
  id: string
  platform_slug: string
  processing_mode: string
  report_date: string
  intake_state: string
  job_status: string
  attempts: number
  max_attempts: number
  lease_expires_at: Date | null
  packet_sha256: string | null
  packet_prepared_at: Date | null
  created_at: Date
}

/** Recent reports, newest first. Enough to route to the status screen, no more. */
export async function listResearchReports(limit = 15): Promise<ResearchReportListItem[]> {
  const rows = await sql<ListRow>(
    `SELECT r.id, p.slug AS platform_slug, r.processing_mode,
            to_char(r.report_date, 'YYYY-MM-DD') AS report_date,
            r.intake_state, j.status AS job_status, j.attempts, j.max_attempts,
            j.lease_expires_at, r.packet_sha256, r.packet_prepared_at, r.created_at
       FROM research_reports r
       JOIN platforms p ON p.id = r.platform_id
       JOIN jobs j ON j.id = r.job_id
      ORDER BY r.created_at DESC
      LIMIT $1`,
    [Math.min(Math.max(limit, 1), 100)],
  )

  return rows.map((row) => ({
    id: row.id,
    platformSlug: row.platform_slug,
    processingMode: row.processing_mode,
    reportDate: row.report_date,
    intakeState: row.intake_state,
    jobStatus: row.job_status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leaseExpiresAt: row.lease_expires_at,
    packetSha256: row.packet_sha256,
    packetPreparedAt: row.packet_prepared_at,
    createdAt: row.created_at,
  }))
}

/**
 * Reads back the packet a report is currently waiting on.
 *
 * Returns null unless the stored packet parses AND its digest matches the one
 * recorded on the report. That is the same check ingestion makes, for the same
 * reason: handing an operator a packet whose digest will be rejected on
 * submission wastes an extraction run.
 */
export async function readOutstandingPacket(args: {
  jobId: string
  packetSha256: string
}): Promise<ResearchPacket | null> {
  const row = await sqlOne<{ payload: unknown }>(
    `SELECT payload FROM job_inputs WHERE job_id = $1 ORDER BY version DESC LIMIT 1`,
    [args.jobId],
  )
  if (!row) return null

  const stored = row.payload as { kind?: string; packet?: unknown } | null
  if (!stored || stored.kind !== 'research_packet') return null

  const parsed = ResearchPacket.safeParse(stored.packet)
  if (!parsed.success) return null
  if (packetDigest(parsed.data) !== args.packetSha256) return null

  return parsed.data
}
