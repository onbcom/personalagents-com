/**
 * Deep Research report intake.
 *
 * The operator runs the report by hand in their own ChatGPT subscription (see
 * `./prompt.ts`) and brings it back here. This module is the boundary that
 * turns those bytes into two durable facts: a private, immutable object in R2,
 * and a `research_reports` row whose processing job is waiting for someone to
 * do the work. It creates no claim, no source, and nothing public — a report
 * arriving here is unverified material, and SPEC.md's "no unsupported public
 * statement, ever" is upheld precisely because this path cannot publish.
 *
 * Two ordering rules shape the code below, both of them about failure:
 *
 *   1. **Every validation happens before any side effect.** Shape, mode,
 *      content type, size, encoding, active content, citations, and the
 *      platform's existence are all settled while nothing has been written. A
 *      rejection therefore leaves no object and no row.
 *   2. **The report and its job commit together or not at all.** They go in one
 *      transaction. `enqueueJob()` is deliberately not reused here: it opens its
 *      own transaction, so calling it would make the job and the report
 *      separately committable, and a report with no job is invisible work while
 *      a job with no report is an unrunnable one.
 *
 * On orphan objects, honestly: `StorageAdapter` has no delete verb, by design —
 * the objects it holds are evidence. So if the commit fails after the objects
 * are written, the objects remain. They are named by the digest of their own
 * bytes, so a retry writes to the same keys rather than accumulating copies, and
 * `headObject` skips the write entirely when they are already there. No row ever
 * points at an object that is missing, which is the direction that matters.
 */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql, sqlOne, transaction } from '../db'
import { maxDirectUploadReportBytes, maxReportBytes } from '../env'
import { getReportStorage } from '../storage'
import {
  containsActiveContent,
  extractCitationUrls,
  normalizeReportText,
} from './citations'
import { COMPLETENESS_MARKER, DEEP_RESEARCH_PROMPT_VERSION } from './prompt'

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type IntakeErrorCode =
  | 'invalid_input'
  | 'unsupported_content_type'
  | 'too_large'
  | 'not_utf8'
  | 'active_content'
  | 'no_citations'
  | 'unknown_platform'
  | 'storage_failed'
  | 'commit_failed'
  /** The same run and checksum are already recorded against another platform. */
  | 'identity_conflict'
  /** This run has a settled report with different bytes; replacing is deliberate. */
  | 'replacement_required'
  /** Another replacement for this run committed first. */
  | 'replacement_conflict'

export class IntakeError extends Error {
  readonly code: IntakeErrorCode
  /** Field-level detail, rendered to the operator by the admin action. */
  readonly detail?: string[]
  override readonly cause?: unknown

  constructor(
    code: IntakeErrorCode,
    message: string,
    options?: { detail?: string[]; cause?: unknown },
  ) {
    super(message)
    this.name = 'IntakeError'
    this.code = code
    this.detail = options?.detail
    this.cause = options?.cause
  }
}

// ---------------------------------------------------------------------------
// What may be submitted
// ---------------------------------------------------------------------------

/**
 * The accepted report formats and the file extension each is stored under.
 *
 * SPEC.md §8.3 also admits a text-extractable PDF, but only when its citations
 * survive extraction or arrive as a separate manifest. Extraction runs in an
 * isolated process that does not exist yet, so PDF is refused here by name
 * rather than accepted and half-imported: a stored PDF whose citations were
 * never read is a report that looks intaken and cannot advance.
 */
export const ACCEPTED_CONTENT_TYPES: Readonly<Record<string, string>> = {
  'text/markdown': 'md',
  'text/html': 'html',
  'text/plain': 'txt',
}

/** The two permitted processing modes. Mirrors `ModelRuntimeMode` in ../env. */
const ProcessingMode = z.enum(['hermes_job', 'manual'])
export type ProcessingMode = z.infer<typeof ProcessingMode>

const HttpUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    try {
      const { protocol } = new URL(value)
      return protocol === 'http:' || protocol === 'https:'
    } catch {
      return false
    }
  }, 'Must be an absolute http or https URL.')

const IntakeInputSchema = z.object({
  platformId: z.string().uuid(),
  /** Correlates this report with the prompt run that produced it. */
  researchRunId: z.string().uuid(),
  promptVersion: z.literal(DEEP_RESEARCH_PROMPT_VERSION),
  reportDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Report date must be YYYY-MM-DD.'),
  mode: ProcessingMode,
  declaredContentType: z.string().min(1).max(200),
  originalFilename: z.string().trim().max(300).nullish(),
  /**
   * A reference-only link to the ChatGPT conversation. SPEC.md §8.3: an
   * authenticated ChatGPT URL is never the durable report, which is why the
   * bytes are required and this is not.
   */
  referenceUrl: HttpUrl.nullish(),
  operatorCitationUrls: z.array(HttpUrl).max(200).default([]),
  notes: z.string().trim().max(8000).nullish(),
  /** The operator's explicit assertion that the report finished generating. */
  complete: z.literal(true, {
    message: 'Confirm the report is complete before submitting it.',
  }),
  /**
   * The operator's explicit replacement action (SPEC.md §8.3). Different bytes
   * under a run that already has a settled report are refused without it: a
   * second Deep Research run producing a different answer is a version event
   * someone decided on, not something intake should infer from a checksum.
   */
  replacePrevious: z.boolean().default(false),
  /**
   * Which admin path these bytes arrived on. It selects the size ceiling and
   * nothing else — every other rule below is identical for both paths, which is
   * the point: a report that went to storage directly is not a second kind of
   * report.
   *
   * The caller states the path, never the limit. Both paths are authenticated
   * operator paths, so which one is running is a fact the server knows; a
   * caller-supplied limit would be a caller-supplied permission.
   */
  origin: z.enum(['request_body', 'direct_upload']).default('request_body'),
  /**
   * The reservation these bytes arrived on, for `origin: 'direct_upload'`.
   *
   * Recorded in the audit detail and nowhere else. Without it the log says a
   * report was intaken but not that its bytes reached the bucket through a
   * browser-held write credential, which is the one fact about this path a
   * later reader would most need.
   */
  reservationId: z.string().uuid().nullish(),
  actorId: z.string().uuid(),
  actorEmail: z.string().email().max(320),
})

/**
 * What a caller may hand in.
 *
 * Deliberately loose — `mode` is `string`, not the union, and `promptVersion` is
 * not the literal. This is a trust boundary: the caller is an admin form, so
 * every field arrives as whatever the request contained, and the schema above is
 * what narrows it. Typing these fields as their post-validation shapes would
 * push the check onto the caller, which is exactly the wrong place for it.
 */
export type IntakeInput = {
  platformId: string
  researchRunId: string
  promptVersion: string
  reportDate: string
  mode: string
  declaredContentType: string
  originalFilename?: string | null
  referenceUrl?: string | null
  operatorCitationUrls?: string[]
  notes?: string | null
  complete: boolean
  replacePrevious?: boolean
  origin?: 'request_body' | 'direct_upload'
  reservationId?: string | null
  actorId: string
  actorEmail: string
  /** The exact bytes the operator submitted. Stored unmodified. */
  body: Buffer | Uint8Array
}

/**
 * What intake did with this submission — the same names `resolveReportIdentity`
 * decides in, deliberately, so an outcome can be read straight back to the rule
 * that produced it without a translation table in between.
 */
export type IntakeDisposition =
  | 'create'
  | 'duplicate'
  | 'in_flight'
  | 'quarantine'
  | 'replace'

export interface IntakeOutcome {
  reportId: string
  jobId: string
  disposition: IntakeDisposition
  /**
   * True when nothing new was written because this submission resolved to an
   * import that already existed — the same bytes again, or an upload arriving
   * while the run's work is still outstanding.
   */
  duplicate: boolean
  contentSha256: string
  originalStorageKey: string
  normalizedStorageKey: string
  citationCount: number
  /** False when the report is missing its terminal marker — a truncation signal. */
  completenessMarkerPresent: boolean
  /** The state the report carries now. 'quarantined' means held for identity review. */
  intakeState: string
  quarantineReason: string | null
  /** The report this submission replaced, when the operator replaced one. */
  supersededReportId: string | null
  identityWarnings: string[]
}

interface PlatformRow {
  id: string
  slug: string
  name: string
}

// ---------------------------------------------------------------------------
// Identity (SPEC.md §8.3)
// ---------------------------------------------------------------------------

/**
 * One report already on file that could bear on this submission's identity —
 * either it belongs to the same research run, or it has the same bytes.
 */
export interface IdentityCandidate {
  id: string
  jobId: string
  platformId: string
  researchRunId: string
  contentSha256: string
  intakeState: string
  supersededAt: Date | null
  jobStatus: string
  originalStorageKey: string
  normalizedStorageKey: string
}

export type IdentityDecision =
  | { kind: 'create' }
  | { kind: 'duplicate'; report: IdentityCandidate }
  | { kind: 'in_flight'; report: IdentityCandidate }
  | { kind: 'quarantine'; reason: string; warnings: string[]; firstSeen: IdentityCandidate }
  | { kind: 'replace'; supersedes: IdentityCandidate; warnings: string[] }
  | {
      kind: 'refuse'
      code: Extract<IntakeErrorCode, 'identity_conflict' | 'replacement_required'>
      message: string
    }

/**
 * A job that has not finished. An upload arriving now returns this job rather
 * than creating a second one (SPEC.md §8.3).
 *
 * `dead_letter` is deliberately absent: a job that exhausted its attempts is
 * waiting on a person, not on a worker, and a corrected report is exactly the
 * thing that person is likely to bring. Treating it as outstanding would leave
 * the run with no way forward.
 */
const IN_FLIGHT_JOB_STATUSES = new Set(['pending', 'leased', 'submitted'])

/** States in which a report is not the one advancing for its run. */
const INERT_INTAKE_STATES = new Set(['quarantined', 'rejected'])

/**
 * The four identity rules of SPEC.md §8.3, as one pure function.
 *
 * It is pure so that the hard part — which of several overlapping signals wins
 * — can be tested exhaustively without a database, and so the same function can
 * be run twice: once before anything is written, to avoid storing an object for
 * a submission that will be refused, and once inside the transaction against
 * rows held under `FOR UPDATE`, which is the answer that counts.
 *
 * Precedence is the whole design, and it is ordered by consequence:
 *
 *   1. **Exact identity** — the same run resubmitting the same bytes is one
 *      report, not two, whatever else is going on around it.
 *   2. **Quarantine** — bytes seen before under another run or platform are an
 *      identity question. Held before anything else is considered, because a
 *      report whose identity is in doubt must not be allowed to supersede a
 *      report whose identity is not.
 *   3. **Outstanding work** — returning the existing job, so a nervous operator
 *      pressing submit twice cannot put two workers on one run.
 *   4. **Replacement** — and only on an explicit action.
 */
export function resolveReportIdentity(input: {
  researchRunId: string
  platformId: string
  contentSha256: string
  replacePrevious: boolean
  candidates: readonly IdentityCandidate[]
}): IdentityDecision {
  const { researchRunId, platformId, contentSha256, candidates } = input

  // 1. Same run, same bytes. Unique in the schema, so at most one can match.
  const exact = candidates.find(
    (c) => c.researchRunId === researchRunId && c.contentSha256 === contentSha256,
  )
  if (exact) {
    if (exact.platformId !== platformId) {
      return {
        kind: 'refuse',
        code: 'identity_conflict',
        message:
          `Research run ${researchRunId} already has a report with this checksum, ` +
          'recorded against a different platform. One run cannot describe two ' +
          'platforms — check which platform this report is about, and use a new ' +
          'research run ID if it is a separate piece of research.',
      }
    }
    // Returned exactly as it stands. If it has since been superseded, it stays
    // superseded: resubmission is not a way to make an old report current again.
    return { kind: 'duplicate', report: exact }
  }

  // 2. Same bytes, different run or platform.
  const elsewhere = candidates.find((c) => c.contentSha256 === contentSha256)
  if (elsewhere) {
    const sameRun = elsewhere.researchRunId === researchRunId
    const reason =
      `These exact bytes (sha256 ${contentSha256.slice(0, 12)}…) are already on file as ` +
      `report ${elsewhere.id}, under research run ${elsewhere.researchRunId}` +
      (sameRun ? '' : ` and platform ${elsewhere.platformId}`) +
      '. One report submitted twice under two identities is either a mistaken ' +
      'run ID or a copied report, and both need a person to say which.'
    return {
      kind: 'quarantine',
      reason,
      warnings: [
        'Held for identity review: the same report bytes were already submitted under ' +
          `research run ${elsewhere.researchRunId} (report ${elsewhere.id}). Nothing will ` +
          'be extracted from this submission until the duplicate is resolved.',
      ],
      firstSeen: elsewhere,
    }
  }

  // 3 & 4. This run's current report, if it has one.
  const current = candidates.find(
    (c) =>
      c.researchRunId === researchRunId &&
      c.supersededAt === null &&
      !INERT_INTAKE_STATES.has(c.intakeState),
  )
  if (!current) return { kind: 'create' }

  if (IN_FLIGHT_JOB_STATUSES.has(current.jobStatus)) {
    return { kind: 'in_flight', report: current }
  }

  if (!input.replacePrevious) {
    return {
      kind: 'refuse',
      code: 'replacement_required',
      message:
        `Research run ${researchRunId} already has report ${current.id}, with different ` +
        'bytes. Replacing it is a deliberate version action: resubmit with "this ' +
        'replaces the previous report for this run" confirmed, or use a new research ' +
        'run ID if this is separate research. The existing report is not modified ' +
        'either way.',
    }
  }

  return {
    kind: 'replace',
    supersedes: current,
    warnings: [
      `Replaces report ${current.id} (sha256 ${current.contentSha256.slice(0, 12)}…) for ` +
        'this research run. That report is retained in full, marked superseded, and no ' +
        'longer advances.',
    ],
  }
}

interface CandidateRow {
  id: string
  job_id: string
  platform_id: string
  research_run_id: string
  content_sha256: string
  intake_state: string
  superseded_at: Date | string | null
  job_status: string
  original_storage_key: string
  normalized_storage_key: string
}

function toCandidate(row: CandidateRow): IdentityCandidate {
  return {
    id: row.id,
    jobId: row.job_id,
    platformId: row.platform_id,
    researchRunId: row.research_run_id,
    contentSha256: row.content_sha256,
    intakeState: row.intake_state,
    supersededAt: row.superseded_at ? new Date(row.superseded_at) : null,
    jobStatus: row.job_status,
    originalStorageKey: row.original_storage_key,
    normalizedStorageKey: row.normalized_storage_key,
  }
}

/**
 * Every report that could bear on this submission's identity: the run's own
 * history, plus anything already carrying these bytes.
 *
 * One query rather than three, so the rows are a single consistent picture
 * rather than three reads a concurrent commit could fall between. `FOR UPDATE
 * OF r` is appended inside the transaction; without it this is a plain read.
 */
const IDENTITY_CANDIDATES_SQL = `
  SELECT r.id, r.job_id, r.platform_id, r.research_run_id, r.content_sha256,
         r.intake_state, r.superseded_at,
         r.original_storage_key, r.normalized_storage_key,
         j.status AS job_status
    FROM research_reports r
    JOIN jobs j ON j.id = r.job_id
   WHERE r.research_run_id = $1 OR r.content_sha256 = $2
   ORDER BY r.created_at ASC`

/**
 * The two indexes that can refuse this insert, and what each one means.
 *
 * Both are the arbiter rather than the pre-check: the locked read above settles
 * everything it can see, but two transactions can hold different rows and still
 * collide at commit. When that happens the constraint name carries strictly
 * more information than re-deriving the answer would — it names exactly which
 * uniqueness rule the other transaction won.
 */
/** 0007: one report per (run, checksum). Violated ⇒ the same import raced us. */
const RUN_CHECKSUM_CONSTRAINT = 'research_reports_run_checksum_key'
/** 0012: one advancing report per run. Violated ⇒ our replacement lost. */
const CURRENT_RUN_CONSTRAINT = 'research_reports_current_run_key'

/** The Postgres unique-violation SQLSTATE. */
function uniqueViolationConstraint(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const candidate = error as { code?: unknown; constraint?: unknown }
  if (candidate.code !== '23505') return null
  return typeof candidate.constraint === 'string' ? candidate.constraint : ''
}

/**
 * The brief handed to whoever processes this report.
 *
 * Validated before the row exists, for the same reason `enqueueJob` validates
 * its own: a brief nobody can act on is not work, and leaving it in the queue
 * only burns a worker's attempts. It names object keys rather than embedding the
 * report, so the queue stays small and the report stays in one place.
 */
const ExtractionBrief = z
  .object({
    kind: z.literal('report_extraction'),
    promptVersion: z.literal(DEEP_RESEARCH_PROMPT_VERSION),
    processingMode: ProcessingMode,
    platformSlug: z.string().min(1),
    platformName: z.string().min(1),
    researchRunId: z.string().uuid(),
    reportDate: z.string(),
    originalStorageKey: z.string().min(1),
    normalizedStorageKey: z.string().min(1),
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
    contentType: z.string().min(1),
    byteSize: z.number().int().positive(),
    citationUrls: z.array(z.object({ url: HttpUrl, origin: z.enum(['extracted', 'operator']) })),
    completenessMarkerPresent: z.boolean(),
    notes: z.string().nullable(),
  })
  .strict()

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/**
 * Names an object after the digest of its own bytes.
 *
 * The operator's filename is never reflected into the key: it is
 * attacker-influenced text, and keeping it out means a crafted name cannot
 * collide with or overwrite an unrelated object. The filename is still recorded
 * on the row, where it is data rather than a path.
 */
function buildReportKey(date: Date, sha256: string, suffix: string): string {
  const yyyy = date.getUTCFullYear().toString().padStart(4, '0')
  const mm = (date.getUTCMonth() + 1).toString().padStart(2, '0')
  return `reports/${yyyy}/${mm}/${sha256}.${suffix}`
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new IntakeError(
      'not_utf8',
      'The report is not valid UTF-8 text. Export it as Markdown and try again.',
      { cause: error },
    )
  }
}

/** Writes an object unless bytes with that digest are already stored under that key. */
async function putIfAbsent(args: {
  key: string
  body: Buffer
  contentType: string
  sha256: string
  metadata: Record<string, string>
}): Promise<void> {
  const storage = getReportStorage()
  try {
    const head = await storage.headObject(args.key)
    if (head.exists) return
    await storage.putObject({
      key: args.key,
      body: args.body,
      contentType: args.contentType,
      sha256: args.sha256,
      metadata: args.metadata,
    })
  } catch (error) {
    throw new IntakeError(
      'storage_failed',
      error instanceof Error
        ? `The report could not be stored: ${error.message}`
        : 'The report could not be stored.',
      { cause: error },
    )
  }
}

// ---------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------

/**
 * Validates, stores, and records one Deep Research report.
 *
 * Returns the existing import unchanged when the same run resubmits the same
 * bytes (SPEC.md §8.3): the same report submitted twice is one report, not two,
 * and a retry after a dropped response must not create a second job.
 */
export async function intakeResearchReport(input: IntakeInput): Promise<IntakeOutcome> {
  // --- 1. Shape. Nothing has been read, resolved, or written yet. -----------
  const parsed = IntakeInputSchema.safeParse(input)
  if (!parsed.success) {
    throw new IntakeError('invalid_input', 'The submission is not valid.', {
      detail: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
      ),
    })
  }
  const value = parsed.data

  // --- 2. Format and size. -------------------------------------------------
  const contentType = (input.declaredContentType.split(';')[0] ?? '').trim().toLowerCase()
  const extension = ACCEPTED_CONTENT_TYPES[contentType]
  if (!extension) {
    throw new IntakeError(
      'unsupported_content_type',
      `"${contentType || '(none)'}" is not an accepted report format. ` +
        `Accepted: ${Object.keys(ACCEPTED_CONTENT_TYPES).join(', ')}. ` +
        'PDF intake needs the isolated citation extractor and is not available yet — ' +
        'export the report as Markdown.',
    )
  }

  const body = Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body)
  if (body.byteLength === 0) {
    throw new IntakeError('invalid_input', 'The report is empty.')
  }
  const direct = value.origin === 'direct_upload'
  const limit = direct ? maxDirectUploadReportBytes() : maxReportBytes()
  if (body.byteLength > limit) {
    throw new IntakeError(
      'too_large',
      direct
        ? `The report is ${body.byteLength} bytes, over the ${limit}-byte cap for a ` +
          'direct-to-storage upload. A Deep Research export this large is more likely ' +
          'the wrong file than a report.'
        : `The report is ${body.byteLength} bytes, over the ${limit}-byte cap for a ` +
          'submission that travels through the request body. Use the direct-to-storage ' +
          'upload for a report this size.',
    )
  }

  // --- 3. Content. ---------------------------------------------------------
  const text = decodeUtf8(body)
  if (containsActiveContent(text)) {
    throw new IntakeError(
      'active_content',
      'The report contains executable content (a script, iframe, or inline event ' +
        'handler). It has not been stored. Export the report as Markdown instead.',
    )
  }

  const extracted = extractCitationUrls(text, contentType)
  const citations: { url: string; origin: 'extracted' | 'operator' }[] = extracted.map((url) => ({
    url,
    origin: 'extracted',
  }))
  const seen = new Set(extracted)
  for (const url of value.operatorCitationUrls) {
    if (seen.has(url)) continue
    seen.add(url)
    citations.push({ url, origin: 'operator' })
  }

  if (citations.length === 0) {
    throw new IntakeError(
      'no_citations',
      'No citations were found in the report and none were supplied. A report whose ' +
        'citations did not survive export cannot advance (SPEC 8.3) — re-export it as ' +
        'Markdown with links preserved, or paste the citation URLs in below.',
    )
  }

  const completenessMarkerPresent = text.includes(COMPLETENESS_MARKER)

  // --- 4. The platform must exist. A read, not a write. --------------------
  const platform = await sqlOne<PlatformRow>(
    'SELECT id, slug, name FROM platforms WHERE id = $1',
    [value.platformId],
  )
  if (!platform) {
    throw new IntakeError('unknown_platform', 'That platform does not exist.')
  }

  const contentSha256 = createHash('sha256').update(body).digest('hex')

  // --- 5. Identity, before any side effect (SPEC.md §8.3). -----------------
  //
  // Run once here and once again under lock inside the transaction. This pass
  // exists only to avoid storing an object for a submission that is going to be
  // refused; the pass inside the transaction is the one that decides.
  const existingOutcome = (
    disposition: 'duplicate' | 'in_flight',
    report: IdentityCandidate,
  ): IntakeOutcome => ({
    reportId: report.id,
    jobId: report.jobId,
    disposition,
    duplicate: true,
    contentSha256: report.contentSha256,
    originalStorageKey: report.originalStorageKey,
    normalizedStorageKey: report.normalizedStorageKey,
    citationCount: citations.length,
    completenessMarkerPresent,
    intakeState: report.intakeState,
    quarantineReason: null,
    supersededReportId: null,
    identityWarnings:
      disposition === 'in_flight'
        ? [
            `Research run ${value.researchRunId} already has work outstanding on job ` +
              `${report.jobId}. This upload was not queued a second time.`,
          ]
        : [],
  })

  const preflightRows = await sql<CandidateRow>(IDENTITY_CANDIDATES_SQL, [
    value.researchRunId,
    contentSha256,
  ])
  const preflight = resolveReportIdentity({
    researchRunId: value.researchRunId,
    platformId: platform.id,
    contentSha256,
    replacePrevious: value.replacePrevious,
    candidates: preflightRows.map(toCandidate),
  })
  if (preflight.kind === 'refuse') {
    throw new IntakeError(preflight.code, preflight.message)
  }
  if (preflight.kind === 'duplicate' || preflight.kind === 'in_flight') {
    return existingOutcome(preflight.kind, preflight.report)
  }

  // --- 6. Store the objects. First side effect in the function. -----------
  const now = new Date()
  const originalStorageKey = buildReportKey(now, contentSha256, extension)
  const normalizedText = normalizeReportText(text, contentType)
  const normalizedBody = Buffer.from(normalizedText, 'utf8')
  const normalizedSha256 = createHash('sha256').update(normalizedBody).digest('hex')
  const normalizedStorageKey = buildReportKey(now, contentSha256, 'normalized.txt')

  const metadata = {
    'research-run-id': value.researchRunId,
    'platform-slug': platform.slug,
    'prompt-version': value.promptVersion,
  }

  await putIfAbsent({
    key: originalStorageKey,
    body,
    contentType,
    sha256: contentSha256,
    metadata,
  })
  await putIfAbsent({
    key: normalizedStorageKey,
    body: normalizedBody,
    contentType: 'text/plain',
    sha256: normalizedSha256,
    metadata: { ...metadata, 'derived-from': contentSha256 },
  })

  // --- 7. One transaction: job, its input, the report, the audit row. ------
  const brief = ExtractionBrief.parse({
    kind: 'report_extraction',
    promptVersion: value.promptVersion,
    processingMode: value.mode,
    platformSlug: platform.slug,
    platformName: platform.name,
    researchRunId: value.researchRunId,
    reportDate: value.reportDate,
    originalStorageKey,
    normalizedStorageKey,
    contentSha256,
    contentType,
    byteSize: body.byteLength,
    citationUrls: citations,
    completenessMarkerPresent,
    notes: value.notes ?? null,
  })

  try {
    return await transaction(async (client) => {
      // Serialise by checksum. Two runs uploading identical bytes at the same
      // moment would otherwise both read "these bytes are new" and both commit
      // un-quarantined; the row locks below cannot help, because there is no
      // row yet to lock. Hash collisions here cost only a little serialisation.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [contentSha256])

      const { rows: lockedRows } = await client.query<CandidateRow>(
        `${IDENTITY_CANDIDATES_SQL}
   FOR UPDATE OF r`,
        [value.researchRunId, contentSha256],
      )
      const decision = resolveReportIdentity({
        researchRunId: value.researchRunId,
        platformId: platform.id,
        contentSha256,
        replacePrevious: value.replacePrevious,
        candidates: lockedRows.map(toCandidate),
      })

      // The picture can have changed since the pre-flight pass — this is the
      // answer that counts, and it is allowed to disagree.
      if (decision.kind === 'refuse') {
        throw new IntakeError(decision.code, decision.message)
      }
      if (decision.kind === 'duplicate' || decision.kind === 'in_flight') {
        return existingOutcome(decision.kind, decision.report)
      }

      const quarantined = decision.kind === 'quarantine'
      const quarantineReason = decision.kind === 'quarantine' ? decision.reason : null
      const supersedes = decision.kind === 'replace' ? decision.supersedes : null
      const identityWarnings = decision.kind === 'create' ? [] : decision.warnings

      // The new report's id is chosen here rather than by the column default,
      // because the superseded row has to name it before it exists: the
      // one-current-report-per-run index is a plain unique index and so cannot
      // be deferred, which means the old report must step out of it before the
      // new one is inserted. `superseded_by_report_id` is the FK that is
      // deferred instead — see migrations/0012.
      const reportId = randomUUID()

      if (supersedes) {
        // Additive, and only these three columns. The superseded report keeps
        // its bytes, its digest, its storage keys, its citations, its state and
        // any claims already derived from it: it stops advancing, it does not
        // stop being evidence. `superseded_at IS NULL` in the WHERE makes a
        // second replacement racing this one affect no rows rather than
        // silently re-pointing the chain.
        const { rowCount } = await client.query(
          `UPDATE research_reports
              SET superseded_by_report_id = $2,
                  superseded_at           = now(),
                  updated_at              = now()
            WHERE id = $1 AND superseded_at IS NULL`,
          [supersedes.id, reportId],
        )
        // A definite zero, not a falsy one: `rowCount` is `number | null`, and a
        // driver that reports no count has told us nothing about whether we lost
        // the race. Zero rows means the old report was superseded by someone
        // else between the locked read and here. Anything else falls through to
        // the one-current-report-per-run index, which is the real arbiter.
        if (rowCount === 0) {
          throw new IntakeError(
            'replacement_conflict',
            `Report ${supersedes.id} was replaced by another submission while this one ` +
              'was being processed. Nothing was written. Reload the run and try again.',
          )
        }
      }

      // 'claim_extraction' is a literal rather than a parameter so the kind this
      // path can create is readable here and cannot be widened by a caller.
      //
      // A quarantined report's job is created already cancelled. Leasing filters
      // quarantined reports out on its own, but a held duplicate should not be
      // one predicate away from an extraction run, and 'cancelled' is terminal
      // for result ingestion too.
      const { rows: jobRows } = await client.query<{ id: string }>(
        `INSERT INTO jobs (kind, platform_id, priority, status, created_by)
         VALUES ('claim_extraction', $1, 100, $3, $2)
         RETURNING id`,
        [platform.id, value.actorId, quarantined ? 'cancelled' : 'pending'],
      )
      const jobId = jobRows[0]?.id
      if (!jobId) {
        throw new IntakeError('commit_failed', 'The processing job insert returned no row.')
      }

      await client.query(
        `INSERT INTO job_inputs (job_id, version, payload, materials_prefix)
         VALUES ($1, 1, $2::jsonb, $3)`,
        [jobId, JSON.stringify(brief), originalStorageKey],
      )

      await client.query(
        `INSERT INTO research_reports
           (id, job_id, platform_id, research_run_id, prompt_version, report_date,
            processing_mode, original_storage_key, normalized_storage_key,
            content_sha256, content_type, byte_size, original_filename,
            reference_url, citation_urls, completeness_marker_present,
            intake_state, quarantine_reason, replaces_report_id,
            identity_warnings, created_by)
         VALUES ($18,$1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,
                 $19,$20,$21::jsonb,$17)`,
        [
          jobId,
          platform.id,
          value.researchRunId,
          value.promptVersion,
          value.reportDate,
          value.mode,
          originalStorageKey,
          normalizedStorageKey,
          contentSha256,
          contentType,
          body.byteLength,
          value.originalFilename ?? null,
          value.referenceUrl ?? null,
          JSON.stringify(citations),
          completenessMarkerPresent,
          // 'pending' means a human owes this a read. Nothing about this row
          // makes anything publishable; the claims table still requires a
          // captured source per claim. 'quarantined' means not even that: the
          // report is held until someone resolves whose bytes these are.
          quarantined ? 'quarantined' : 'pending',
          value.actorId,
          reportId,
          quarantineReason,
          supersedes?.id ?? null,
          JSON.stringify(identityWarnings),
        ],
      )

      await client.query(
        `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
         VALUES ('user', $1, 'research_report.intaken', 'research_report', $2, $3::jsonb)`,
        [
          value.actorId,
          reportId,
          JSON.stringify({
            jobId,
            platformSlug: platform.slug,
            researchRunId: value.researchRunId,
            processingMode: value.mode,
            promptVersion: value.promptVersion,
            contentType,
            byteSize: body.byteLength,
            contentSha256,
            citationCount: citations.length,
            completenessMarkerPresent,
            submittedBy: value.actorEmail,
            // How the bytes arrived. `direct_upload` means they were written to
            // the bucket by a browser holding a signed URL rather than sent
            // through this request, and the reservation is the record of who
            // that credential was issued to — the same operator, enforced at
            // finalize. Without both, the log cannot tell the two paths apart.
            origin: value.origin,
            reservationId: value.reservationId ?? null,
            // The identity outcome is part of the record, not a side note: a
            // held report and a replaced one are both events someone will later
            // need to reconstruct from the log alone.
            disposition: decision.kind,
            intakeState: quarantined ? 'quarantined' : 'pending',
            quarantineReason,
            supersededReportId: supersedes?.id ?? null,
            identityWarnings,
          }),
        ],
      )

      return {
        reportId,
        jobId,
        disposition: decision.kind,
        duplicate: false,
        contentSha256,
        originalStorageKey,
        normalizedStorageKey,
        citationCount: citations.length,
        completenessMarkerPresent,
        intakeState: quarantined ? 'quarantined' : 'pending',
        quarantineReason,
        supersededReportId: supersedes?.id ?? null,
        identityWarnings,
      }
    })
  } catch (error) {
    if (error instanceof IntakeError) throw error

    // A unique violation here is not a failure to record — it is another
    // transaction having already recorded the thing this one was recording.
    // Which index refused it says which.
    const constraint = uniqueViolationConstraint(error)

    if (constraint === CURRENT_RUN_CONSTRAINT) {
      throw new IntakeError(
        'replacement_conflict',
        `Another submission became the current report for research run ` +
          `${value.researchRunId} while this one was being processed. Nothing was ` +
          'written. Reload the run and try again.',
        { cause: error },
      )
    }

    if (constraint === RUN_CHECKSUM_CONSTRAINT) {
      // The winner committed this run's report with these exact bytes, which is
      // the definition of the duplicate case — so answer as the duplicate path
      // would have, rather than reporting a failure for work that is now done.
      // Read under the same lock, so the row is settled rather than in flight.
      const settled = await transaction(async (client) => {
        const { rows } = await client.query<CandidateRow>(
          `${IDENTITY_CANDIDATES_SQL}
   FOR UPDATE OF r`,
          [value.researchRunId, contentSha256],
        )
        return rows.map(toCandidate).find((c) => c.researchRunId === value.researchRunId) ?? null
      })
      if (settled) return existingOutcome('duplicate', settled)
    }

    throw new IntakeError(
      'commit_failed',
      error instanceof Error
        ? `The report was not recorded: ${error.message}`
        : 'The report was not recorded.',
      { cause: error },
    )
  }
}
