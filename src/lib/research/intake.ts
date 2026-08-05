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
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { sqlOne, transaction } from '../db'
import { maxReportBytes } from '../env'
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
  actorId: string
  actorEmail: string
  /** The exact bytes the operator submitted. Stored unmodified. */
  body: Buffer | Uint8Array
}

export interface IntakeOutcome {
  reportId: string
  jobId: string
  /** True when this run had already submitted these exact bytes. Nothing was rewritten. */
  duplicate: boolean
  contentSha256: string
  originalStorageKey: string
  normalizedStorageKey: string
  citationCount: number
  /** False when the report is missing its terminal marker — a truncation signal. */
  completenessMarkerPresent: boolean
}

interface PlatformRow {
  id: string
  slug: string
  name: string
}

interface ExistingReportRow {
  id: string
  job_id: string
  content_sha256: string
  original_storage_key: string
  normalized_storage_key: string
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
  const limit = maxReportBytes()
  if (body.byteLength > limit) {
    throw new IntakeError(
      'too_large',
      `The report is ${body.byteLength} bytes, over the ${limit}-byte cap for a ` +
        'submission that travels through the request body. Direct-to-storage upload ' +
        'for large reports is not built yet.',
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

  // --- 5. Same run, same bytes: return the existing import. ----------------
  const existing = await sqlOne<ExistingReportRow>(
    `SELECT id, job_id, content_sha256, original_storage_key, normalized_storage_key
       FROM research_reports
      WHERE research_run_id = $1 AND content_sha256 = $2`,
    [value.researchRunId, contentSha256],
  )
  if (existing) {
    return {
      reportId: existing.id,
      jobId: existing.job_id,
      duplicate: true,
      contentSha256: existing.content_sha256,
      originalStorageKey: existing.original_storage_key,
      normalizedStorageKey: existing.normalized_storage_key,
      citationCount: citations.length,
      completenessMarkerPresent,
    }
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
      // 'claim_extraction' is a literal rather than a parameter so the kind this
      // path can create is readable here and cannot be widened by a caller.
      const { rows: jobRows } = await client.query<{ id: string }>(
        `INSERT INTO jobs (kind, platform_id, priority, created_by)
         VALUES ('claim_extraction', $1, 100, $2)
         RETURNING id`,
        [platform.id, value.actorId],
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

      const { rows: reportRows } = await client.query<{ id: string }>(
        `INSERT INTO research_reports
           (job_id, platform_id, research_run_id, prompt_version, report_date,
            processing_mode, original_storage_key, normalized_storage_key,
            content_sha256, content_type, byte_size, original_filename,
            reference_url, citation_urls, completeness_marker_present,
            intake_state, created_by)
         VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17)
         RETURNING id`,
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
          // captured source per claim.
          'pending',
          value.actorId,
        ],
      )
      const reportId = reportRows[0]?.id
      if (!reportId) {
        throw new IntakeError('commit_failed', 'The report insert returned no row.')
      }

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
          }),
        ],
      )

      return {
        reportId,
        jobId,
        duplicate: false,
        contentSha256,
        originalStorageKey,
        normalizedStorageKey,
        citationCount: citations.length,
        completenessMarkerPresent,
      }
    })
  } catch (error) {
    if (error instanceof IntakeError) throw error
    throw new IntakeError(
      'commit_failed',
      error instanceof Error
        ? `The report was not recorded: ${error.message}`
        : 'The report was not recorded.',
      { cause: error },
    )
  }
}
