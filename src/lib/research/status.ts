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
  /**
   * When this report stopped being the one that may advance for its run, or
   * null while it still is (0012, SPEC.md §8.3).
   *
   * Required rather than optional so that adding it forced every caller to say
   * what it knows. A report is replaced by an operator action taken elsewhere,
   * possibly while this one has a packet outstanding, and a caller that
   * defaulted it to "not replaced" would be offering buttons the core refuses.
   */
  supersededAt: Date | null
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

/**
 * Intake states in which a report's identity, not its progress, is what stops
 * it. `ingestResearchResult` refuses both by name, and the one-current-report
 * index in 0012 excludes both.
 */
const IDENTITY_INERT_STATES = new Set(['quarantined', 'rejected'])

/** States from which `leaseReportForProcessing` will claim a report. */
const LEASABLE_INTAKE_STATES = new Set(['pending', 'repair_required'])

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
  // state that wants work, its identity must not have been settled against it,
  // the job must be claimable, and attempts must be left. `superseded_at IS
  // NULL` is in the lease statement itself — a replaced report keeps a pending
  // job, because nothing cancels it, so the job row alone would say yes.
  const canPrepare =
    LEASABLE_INTAKE_STATES.has(input.intakeState) &&
    input.supersededAt === null &&
    input.attempts < input.maxAttempts &&
    (input.jobStatus === 'pending' || (input.jobStatus === 'leased' && !leaseLive))

  // The ingestion predicate: a live packet, a job that still accepts results,
  // and a report whose identity still permits one. Quarantine and replacement
  // both happen to reports that are already in flight with a packet outstanding,
  // which is exactly when this flag is read.
  const canSubmit =
    packetLive &&
    !TERMINAL_JOB_STATUSES.has(input.jobStatus) &&
    !IDENTITY_INERT_STATES.has(input.intakeState) &&
    input.supersededAt === null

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
// Identity (SPEC.md §8.3, migration 0012)
// ---------------------------------------------------------------------------

/**
 * A report's standing for its research run, which is a different question from
 * how far it has got.
 *
 * Progress and identity are two dimensions and neither substitutes for the
 * other: a report can be `accepted` — a result was ingested, and that remains
 * true — and superseded an hour later by a corrected one, at which point nothing
 * derived from it may advance. Collapsing the two into one badge would have to
 * pick a winner, and whichever it picked would hide the other.
 */
export type IdentityResolution = 'current' | 'quarantined' | 'rejected' | 'superseded'

export interface IdentityInput {
  intakeState: string
  quarantineReason: string | null
  identityWarnings: string[]
  supersededByReportId: string | null
  supersededAt: Date | null
  replacesReportId: string | null
  researchRunId: string
  contentSha256: string
  packetSha256: string | null
}

/**
 * What an operator is shown about a report's identity.
 *
 * Everything on it is a string, a boolean, a date, or a list of strings, and
 * the digests are abbreviated on the way in. That is not incidental: this
 * object is what a component spreads onto a page, and the value of it being
 * built by hand — rather than a row being passed through — is that a column
 * added to `research_reports` later cannot arrive on a screen without someone
 * writing a line here to put it there.
 */
export interface ReportIdentity {
  resolution: IdentityResolution
  /** Short headline for the screen. */
  label: string
  /** What this standing means for the report, in a sentence an operator can act on. */
  detail: string
  /** True when identity alone stops this report advancing. */
  blocked: boolean
  /** Why it is blocked, in the words the refusal will use. Null when it is not. */
  blockedReason: string | null
  /**
   * The report-state half of the lease predicate in processing.ts: a leasable
   * intake state and no supersession. The job half — attempts, status, lease —
   * is `ReportProgress.canPrepare`, which folds this in.
   */
  eligibleForProcessing: boolean
  /**
   * Whether a result or claim derived from this report may be ingested,
   * imported, approved or published. Restates the lineage guards in
   * processing.ts, review.ts and publication.ts, which refuse quarantined,
   * rejected and superseded reports alike.
   */
  eligibleForReview: boolean
  quarantineReason: string | null
  warnings: string[]
  supersededByReportId: string | null
  supersededAt: Date | null
  replacesReportId: string | null
  researchRunId: string
  contentDigestShort: string
  packetDigestShort: string | null
}

/** How much of a digest is enough to compare two by eye. Matches intake.ts. */
const DIGEST_PREFIX = 12

/** How much of a UUID the screens already show. */
const ID_PREFIX = 8

/**
 * A digest, shortened for display.
 *
 * A content hash is not a secret, but a full one is 64 characters of noise that
 * an operator reads by its first few either way, and keeping whole hashes off
 * rendered pages means the "no 64-hex in an anonymous response" check in the
 * browser suite stays a statement about leakage rather than about layout.
 */
export function abbreviateDigest(digest: string | null): string | null {
  if (!digest) return null
  if (digest.length <= DIGEST_PREFIX) return digest
  return digest.slice(0, DIGEST_PREFIX) + '…'
}

/** A report id, shortened to the prefix the admin screens already use. */
export function abbreviateId(id: string | null): string | null {
  if (!id) return null
  if (id.length <= ID_PREFIX) return id
  return id.slice(0, ID_PREFIX) + '…'
}

function day(value: Date | null): string {
  return value ? new Date(value).toISOString().slice(0, 10) : 'an earlier date'
}

export interface IdentitySummary {
  resolution: IdentityResolution
  label: string
  detail: string
  blocked: boolean
}

/**
 * A report's standing, from the two columns that decide it.
 *
 * Split out from the full view model so the review queue can say "held" beside
 * a row without reading the prose that explains it: the queue's job is to say
 * which rows need reading, not to be read instead of them. Both callers get the
 * same answer from the same function, which is the point — a queue that
 * disagreed with the screen it links to would be worse than a queue that said
 * nothing.
 *
 * Precedence follows the order the core asks the same questions in
 * (processing.ts: quarantined, then rejected, then superseded), so the headline
 * an operator reads is the one the refusal will cite.
 */
export function summariseReportIdentity(input: {
  intakeState: string
  supersededAt: Date | null
}): IdentitySummary {
  const resolution: IdentityResolution =
    input.intakeState === 'quarantined'
      ? 'quarantined'
      : input.intakeState === 'rejected'
        ? 'rejected'
        : input.supersededAt !== null
          ? 'superseded'
          : 'current'

  return {
    resolution,
    ...IDENTITY_LABELS[resolution],
    blocked: resolution !== 'current',
  }
}

/**
 * Reads the identity columns and says what they mean.
 *
 * Precedence follows the order the core asks the same questions in — quarantine,
 * then rejection, then supersession — so the headline an operator reads is the
 * one the refusal will cite when they try to act. Nothing is hidden by that
 * ordering: the lineage pointers are returned whatever the resolution, so a
 * report that is both held and replaced shows both.
 *
 * It decides nothing. It reads, and it says what it read.
 */
export function describeReportIdentity(input: IdentityInput): ReportIdentity {
  const { resolution, label, detail, blocked } = summariseReportIdentity(input)

  const supersessionSentence =
    `Report ${abbreviateId(input.supersededByReportId) ?? 'unknown'} replaced this one for ` +
    `this research run on ${day(input.supersededAt)}. This report is retained in full as ` +
    'evidence — its bytes, its digest and any claims already derived from it are intact — ' +
    'but it no longer advances, and nothing sourced to it may be approved or published.'

  const blockedReason =
    resolution === 'quarantined'
      ? (input.quarantineReason ??
        'Held for identity review; no reason was recorded. Nothing will be extracted ' +
          'from this report until the hold is resolved.')
      : resolution === 'rejected'
        ? 'This report was rejected at intake. It accepts no result, and nothing may be ' +
          'derived from it.'
        : resolution === 'superseded'
          ? supersessionSentence
          : null

  return {
    resolution,
    label,
    detail,
    blocked,
    blockedReason,
    eligibleForProcessing:
      resolution === 'current' && LEASABLE_INTAKE_STATES.has(input.intakeState),
    eligibleForReview: resolution === 'current',
    quarantineReason: input.quarantineReason,
    warnings: [...input.identityWarnings],
    supersededByReportId: input.supersededByReportId,
    supersededAt: input.supersededAt,
    replacesReportId: input.replacesReportId,
    researchRunId: input.researchRunId,
    contentDigestShort: abbreviateDigest(input.contentSha256) ?? '—',
    packetDigestShort: abbreviateDigest(input.packetSha256),
  }
}

/**
 * The two halves of "may this be processed", said separately.
 *
 * `ReportIdentity.eligibleForProcessing` is deliberately only the report-state
 * half of the lease predicate — identity and intake state — and answering an
 * unqualified "may be processed?" from it puts a Yes on the screen for a
 * dead-lettered report whose header, one line above, says it will never be
 * retried. An operator who reads that either believes it and waits for
 * extraction that is not coming, or stops believing the panel.
 *
 * So the screen asks two questions instead of one, and this is the only place
 * their wording is decided. The first is about the report and does not change
 * when the job does; the second folds the job half in — attempts, status, lease
 * — and is exactly `ReportProgress.canPrepare`, the flag the Prepare control is
 * rendered from. The two can never contradict each other because neither claims
 * the other's ground.
 */
export interface ProcessingEligibility {
  /** True when identity and intake state alone do not rule out extraction. */
  identityPermits: boolean
  /** The identity half, in a sentence. Never says preparation will happen. */
  identityAnswer: string
  /** True when a packet can be prepared right now: identity AND job. */
  preparable: boolean
  /** The whole answer, naming what stops it when something does. */
  preparationAnswer: string
}

/**
 * Why a report that identity permits still cannot be prepared.
 *
 * Every branch restates a term of the `canPrepare` predicate above, in the
 * order the operator would meet them: the phase that outranks everything
 * (`dead_letter`), then attempts, then a live lease. The fallback covers job
 * statuses that are not claimable at all — `submitted`, `succeeded`,
 * `cancelled` — without naming them, because which one it is is on the Job
 * panel and does not change what may be done.
 */
function preparationObstacle(
  identity: Pick<ReportIdentity, 'eligibleForProcessing' | 'blocked'>,
  progress: Pick<ReportProgress, 'phase' | 'attemptsRemaining' | 'leaseLive'>,
): string {
  if (!identity.eligibleForProcessing) {
    return identity.blocked
      ? 'its identity blocks it'
      : 'its intake state is not one a worker can lease'
  }
  if (progress.phase === 'dead_letter') {
    return 'the job is dead-lettered and will not be retried automatically'
  }
  if (progress.attemptsRemaining <= 0) return 'no attempts remain on this job'
  if (progress.leaseLive) return 'a worker holds the lease'
  return 'the job is not claimable in its current state'
}

export function describeProcessingEligibility(
  identity: Pick<ReportIdentity, 'eligibleForProcessing' | 'blocked'>,
  progress: Pick<ReportProgress, 'phase' | 'attemptsRemaining' | 'leaseLive' | 'canPrepare'>,
): ProcessingEligibility {
  return {
    identityPermits: identity.eligibleForProcessing,
    identityAnswer: identity.eligibleForProcessing
      ? 'Its identity and intake state do not prevent extraction.'
      : 'No — nothing will be extracted from it.',
    preparable: progress.canPrepare,
    preparationAnswer: progress.canPrepare
      ? 'Yes — the job can be leased and a packet prepared now.'
      : `No — ${preparationObstacle(identity, progress)}.`,
  }
}

const IDENTITY_LABELS: Record<IdentityResolution, { label: string; detail: string }> = {
  current: {
    label: 'Current report for this run',
    detail:
      'This is the one report advancing for its research run. Its identity raises no ' +
      'question that would hold it.',
  },
  quarantined: {
    label: 'Held for identity review',
    detail:
      'These bytes were already on file under another identity, so which report this is ' +
      'has to be settled by a person. Nothing will be extracted from it, no result will ' +
      'be accepted for it, and no claim sourced to it may be approved or published.',
  },
  rejected: {
    label: 'Rejected at intake',
    detail:
      'This report was refused when it arrived and was never eligible for processing. ' +
      'It is kept as a record of what was submitted.',
  },
  superseded: {
    label: 'Replaced by a later report',
    detail:
      'A newer report for this research run took over. This one keeps everything it had ' +
      'and stops advancing: it is still evidence, and it is no longer the evidence that ' +
      'may be acted on.',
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

  // Identity (0012). Read here rather than on a second query because "may I act
  // on this" is asked at the same moment as "where is this", and two reads
  // could disagree.
  quarantineReason: string | null
  identityWarnings: string[]
  supersededByReportId: string | null
  supersededAt: Date | null
  replacesReportId: string | null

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
  quarantine_reason: string | null
  identity_warnings: unknown
  superseded_by_report_id: string | null
  superseded_at: Date | null
  replaces_report_id: string | null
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
            r.quarantine_reason, r.identity_warnings,
            r.superseded_by_report_id, r.superseded_at, r.replaces_report_id,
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
    quarantineReason: row.quarantine_reason,
    identityWarnings: strings(row.identity_warnings),
    supersededByReportId: row.superseded_by_report_id,
    supersededAt: row.superseded_at,
    replacesReportId: row.replaces_report_id,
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
  /**
   * Carried on the list, not only the detail screen, for two reasons: a
   * replaced report that reads like every other row in the queue is one an
   * operator opens to find out, and `describeReportProgress` needs it to decide
   * the same flags here as it does there.
   *
   * The reason a report is held is deliberately not carried. It is prose, and
   * prose belongs on the screen that has room for it — the queue's job is to
   * say which rows need reading, not to be read instead of them.
   */
  supersededAt: Date | null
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
  superseded_at: Date | null
  created_at: Date
}

/** Recent reports, newest first. Enough to route to the status screen, no more. */
export async function listResearchReports(limit = 15): Promise<ResearchReportListItem[]> {
  const rows = await sql<ListRow>(
    `SELECT r.id, p.slug AS platform_slug, r.processing_mode,
            to_char(r.report_date, 'YYYY-MM-DD') AS report_date,
            r.intake_state, j.status AS job_status, j.attempts, j.max_attempts,
            j.lease_expires_at, r.packet_sha256, r.packet_prepared_at,
            r.superseded_at, r.created_at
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
    supersededAt: row.superseded_at,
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
