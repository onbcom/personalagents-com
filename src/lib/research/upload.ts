/**
 * Direct-to-private-storage intake for a large Deep Research report (SPEC.md §8.3).
 *
 * The paste/attach path in `intake.ts` carries the bytes through a Netlify
 * request body, which is why it is capped at `maxReportBytes()`. A full Deep
 * Research export can exceed that, so §8.3 sends those bytes straight to the
 * private bucket through a short-lived signed URL and then has the server go
 * read them back.
 *
 * The whole design turns on one asymmetry: the browser is holding a credential
 * that can write to the evidence bucket, and the server is not watching it do
 * so. So this module is built as though the upload were hostile:
 *
 *   1. Every fact about the report — which platform, which run, which media
 *      type, how many bytes, which digest — is written down BEFORE the URL is
 *      signed, by an authenticated operator, into a reservation row. Finalize
 *      takes a reservation id and nothing else. There is no field a client can
 *      send at finalize time that changes what the bytes are recorded as.
 *   2. The signed key is a random staging key under `uploads/`, never the
 *      content-addressed key the report is stored under. Signing the canonical
 *      key would let bytes that do not hash to the declared digest occupy the
 *      slot a later honest report would use, and `putIfAbsent` would then skip
 *      the write and leave that report backed by someone else's bytes.
 *   3. The declared digest is a claim, checked against the bytes actually in
 *      the bucket, never a fact. R2 states an object's ETag, not its SHA-256,
 *      so the only way to know what was uploaded is to read it and hash it.
 *   4. Finalize is single-use and claimed by a conditional UPDATE, so two
 *      concurrent finalizes cannot both proceed.
 *
 * What this module deliberately does NOT do: decide anything. Once the bytes
 * are proven to be what was reserved, they go into `intakeResearchReport()` —
 * the same function the paste path calls — so the four identity rules of §8.3
 * (duplicate, quarantine, in-flight, replacement) decide this path exactly as
 * they decide that one. A report that arrived through storage is not a second
 * kind of report, and nothing here processes, extracts, approves, or publishes.
 */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql, sqlOne } from '../db'
import { maxDirectUploadReportBytes, finalizeStaleSeconds, uploadReservationTtlSeconds } from '../env'
import { getReportStorage } from '../storage'
import { ACCEPTED_CONTENT_TYPES, IntakeError, intakeResearchReport } from './intake'
import type { IntakeOutcome } from './intake'
import { DEEP_RESEARCH_PROMPT_VERSION } from './prompt'

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type UploadErrorCode =
  | 'invalid_input'
  | 'unsupported_content_type'
  | 'too_large'
  | 'unknown_platform'
  | 'storage_failed'
  /** No reservation with that id. */
  | 'not_found'
  /** The reservation exists but is not claimable: settled, expired, or in flight. */
  | 'not_claimable'
  /** Nothing was uploaded to the reserved key. */
  | 'object_missing'
  /** The stored object is not the size, type, or bytes that were reserved. */
  | 'object_mismatch'
  | 'commit_failed'

export class UploadError extends Error {
  readonly code: UploadErrorCode
  readonly detail?: string[]
  override readonly cause?: unknown

  constructor(
    code: UploadErrorCode,
    message: string,
    options?: { detail?: string[]; cause?: unknown },
  ) {
    super(message)
    this.name = 'UploadError'
    this.code = code
    this.detail = options?.detail
    this.cause = options?.cause
  }
}

// ---------------------------------------------------------------------------
// What may be reserved
// ---------------------------------------------------------------------------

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

/**
 * The manifest, plus the operator's completeness assertion.
 *
 * These are the same fields `IntakeInputSchema` validates, and they are
 * validated here for the same reason they are validated there — except for
 * `complete`, which is a precondition of reserving rather than a stored fact.
 * A reservation exists only because an operator ticked the box; there is no
 * column for it because there is nothing to restate at finalize time, and a
 * `complete` flag the finalize step could send would be exactly the kind of
 * after-the-fact assertion this table exists to refuse.
 */
const ReserveInputSchema = z.object({
  platformId: z.string().uuid(),
  researchRunId: z.string().uuid(),
  promptVersion: z.literal(DEEP_RESEARCH_PROMPT_VERSION),
  reportDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Report date must be YYYY-MM-DD.'),
  mode: z.enum(['hermes_job', 'manual']),
  declaredContentType: z.string().min(1).max(200),
  /**
   * What the browser says it is about to upload. Both are pinned into the
   * signature and both are re-verified against the stored object, so a lie here
   * cannot become a record — it can only fail to finalize.
   */
  byteSize: z.number().int().positive(),
  declaredSha256: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[0-9a-f]{64}$/, 'The digest must be 64 lowercase hex characters.'),
  originalFilename: z.string().trim().max(300).nullish(),
  referenceUrl: HttpUrl.nullish(),
  operatorCitationUrls: z.array(HttpUrl).max(200).default([]),
  notes: z.string().trim().max(8000).nullish(),
  complete: z.literal(true, {
    message: 'Confirm the report is complete before reserving an upload.',
  }),
  replacePrevious: z.boolean().default(false),
  actorId: z.string().uuid(),
  actorEmail: z.string().email().max(320),
})

/**
 * What a caller may hand in — deliberately loose, for the same reason
 * `IntakeInput` is loose. This is a trust boundary: every field arrives as
 * whatever the request contained, and the schema above is what narrows it.
 */
export type ReserveUploadInput = {
  platformId: string
  researchRunId: string
  promptVersion: string
  reportDate: string
  mode: string
  declaredContentType: string
  byteSize: number
  declaredSha256: string
  originalFilename?: string | null
  referenceUrl?: string | null
  operatorCitationUrls?: string[]
  notes?: string | null
  complete: boolean
  replacePrevious?: boolean
  actorId: string
  actorEmail: string
}

export interface ReservedUpload {
  reservationId: string
  /** The staging key that was signed. Never the key the report ends up under. */
  storageKey: string
  url: string
  /** Headers the PUT must send for the signature to validate. */
  requiredHeaders: Record<string, string>
  expiresAt: Date
  /** The normalized media type the report will be recorded under. */
  contentType: string
}

interface PlatformRow {
  id: string
  slug: string
  name: string
}

interface ReservationRow {
  id: string
  storage_key: string
  platform_id: string
  research_run_id: string
  prompt_version: string
  report_date: Date | string
  processing_mode: string
  content_type: string
  byte_size: string | number
  declared_sha256: string
  original_filename: string | null
  reference_url: string | null
  operator_citation_urls: unknown
  notes: string | null
  replace_previous: boolean
  state: string
  failure_reason: string | null
  report_id: string | null
  expires_at: Date
  created_by: string | null
}

/**
 * Names a staging object after nothing at all.
 *
 * Random, not content-addressed: the canonical key is derived from the digest
 * of the bytes, and signing a URL for it would let an upload whose bytes do not
 * hash to the declared digest occupy the key a later honest report with that
 * digest would be stored under. The operator's filename is kept out for the
 * same reason `buildReportKey` keeps it out — it is attacker-influenced text,
 * and a crafted name must not be able to reach a path.
 */
function buildStagingKey(now: Date, extension: string): string {
  const yyyy = now.getUTCFullYear().toString().padStart(4, '0')
  const mm = (now.getUTCMonth() + 1).toString().padStart(2, '0')
  return `uploads/${yyyy}/${mm}/${randomUUID()}.${extension}`
}

/** `DATE` comes back from pg as a Date or a string depending on driver settings. */
function toIsoDate(value: Date | string): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).slice(0, 10)
}

function toCitationUrls(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

// ---------------------------------------------------------------------------
// Reserve
// ---------------------------------------------------------------------------

/**
 * Records what is about to be uploaded, then signs a URL for exactly that.
 *
 * The row is written before the URL is signed, deliberately. A signed PUT URL
 * with no reservation behind it is a browser-facing credential with no audit
 * record — the one thing this table exists to make impossible. If signing then
 * fails, the reservation is marked failed and no URL was ever handed out.
 */
export async function reserveReportUpload(input: ReserveUploadInput): Promise<ReservedUpload> {
  const parsed = ReserveInputSchema.safeParse(input)
  if (!parsed.success) {
    throw new UploadError('invalid_input', 'The upload request is not valid.', {
      detail: parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
      ),
    })
  }
  const value = parsed.data

  // Normalized exactly as intake normalizes it, so the type pinned into the
  // signature, the type stored on the row, and the type the report is recorded
  // under are one value rather than three that agree by luck.
  const contentType = (value.declaredContentType.split(';')[0] ?? '').trim().toLowerCase()
  const extension = ACCEPTED_CONTENT_TYPES[contentType]
  if (!extension) {
    throw new UploadError(
      'unsupported_content_type',
      `"${contentType || '(none)'}" is not an accepted report format. ` +
        `Accepted: ${Object.keys(ACCEPTED_CONTENT_TYPES).join(', ')}. ` +
        'PDF intake needs the isolated citation extractor and is not available yet — ' +
        'export the report as Markdown.',
    )
  }

  const limit = maxDirectUploadReportBytes()
  if (value.byteSize > limit) {
    throw new UploadError(
      'too_large',
      `That file is ${value.byteSize} bytes, over the ${limit}-byte cap for a ` +
        'direct-to-storage upload. A Deep Research export this large is more likely ' +
        'the wrong file than a report. Nothing was signed.',
    )
  }

  // A read, not a write. Signing an upload against a platform that does not
  // exist would hand out a credential for a report that could never be recorded.
  const platform = await sqlOne<PlatformRow>(
    'SELECT id, slug, name FROM platforms WHERE id = $1',
    [value.platformId],
  )
  if (!platform) {
    throw new UploadError('unknown_platform', 'That platform does not exist. Nothing was signed.')
  }

  const now = new Date()
  const ttlSeconds = uploadReservationTtlSeconds()
  const storageKey = buildStagingKey(now, extension)

  // The row's own expiry is computed here rather than taken from the signature,
  // so it lands a moment BEFORE the URL's. A reservation that outlived its URL
  // could never be finalized honestly; one that expires first merely leaves an
  // orphaned staging object, which the bucket's lifecycle rule removes.
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000)

  const reservation = await sqlOne<{ id: string }>(
    `INSERT INTO research_upload_reservations
       (storage_key, platform_id, research_run_id, prompt_version, report_date,
        processing_mode, content_type, byte_size, declared_sha256, original_filename,
        reference_url, operator_citation_urls, notes, replace_previous, expires_at,
        created_by)
     VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16)
     RETURNING id`,
    [
      storageKey,
      platform.id,
      value.researchRunId,
      value.promptVersion,
      value.reportDate,
      value.mode,
      contentType,
      value.byteSize,
      value.declaredSha256,
      value.originalFilename ?? null,
      value.referenceUrl ?? null,
      JSON.stringify(value.operatorCitationUrls),
      value.notes ?? null,
      value.replacePrevious,
      expiresAt,
      value.actorId,
    ],
  )
  if (!reservation) {
    throw new UploadError('commit_failed', 'The upload reservation was not recorded.')
  }

  let signed
  try {
    signed = await getReportStorage().presignUpload({
      key: storageKey,
      contentType,
      byteSize: value.byteSize,
      expiresInSeconds: ttlSeconds,
    })
  } catch (error) {
    // No URL exists, so the reservation is over before it began. Recorded as a
    // stated failure rather than left pending: a reservation nobody can use and
    // nobody can explain is worse than one that says why it is dead.
    await settleFailure(reservation.id, 'The upload URL could not be signed.')
    throw new UploadError(
      'storage_failed',
      error instanceof Error
        ? `The upload could not be prepared: ${error.message}`
        : 'The upload could not be prepared.',
      { cause: error },
    )
  }

  return {
    reservationId: reservation.id,
    storageKey,
    url: signed.url,
    requiredHeaders: signed.requiredHeaders,
    expiresAt,
    contentType,
  }
}

// ---------------------------------------------------------------------------
// Finalize
// ---------------------------------------------------------------------------

export interface FinalizeUploadInput {
  reservationId: string
  actorId: string
  actorEmail: string
}

export interface FinalizeUploadOutcome extends IntakeOutcome {
  reservationId: string
  /** The staging object the bytes arrived on. Inert once finalize has re-stored them. */
  stagingKey: string
}

/**
 * Reads back what was uploaded, proves it is what was reserved, and hands it to
 * intake.
 *
 * Takes a reservation id and the operator's identity. Nothing else — every
 * other fact comes off the row that was written before the URL was signed.
 */
export async function finalizeReportUpload(
  input: FinalizeUploadInput,
): Promise<FinalizeUploadOutcome> {
  const parsed = z
    .object({
      reservationId: z.string().uuid(),
      actorId: z.string().uuid(),
      actorEmail: z.string().email().max(320),
    })
    .safeParse(input)
  if (!parsed.success) {
    throw new UploadError('invalid_input', 'That is not a valid reservation.')
  }
  const { reservationId, actorId, actorEmail } = parsed.data

  // Single-use, decided by the database. A read-then-write would let two
  // concurrent finalizes both see 'pending' and both go on to create a report
  // from the same bytes; this UPDATE can only succeed for one of them.
  const claimed = await sqlOne<ReservationRow>(
    `UPDATE research_upload_reservations
        SET state = 'finalizing', finalize_started_at = now(), updated_at = now()
      WHERE id = $1 AND state = 'pending' AND expires_at > now()
      RETURNING *`,
    [reservationId],
  )

  if (!claimed) {
    throw await unclaimableError(reservationId)
  }

  const declaredBytes = Number(claimed.byte_size)
  const storage = getReportStorage()

  try {
    // --- 1. Something was actually uploaded, and it is the right shape. -----
    let head
    try {
      head = await storage.headObject(claimed.storage_key)
    } catch (error) {
      throw new UploadError(
        'storage_failed',
        error instanceof Error
          ? `The uploaded object could not be read: ${error.message}`
          : 'The uploaded object could not be read.',
        { cause: error },
      )
    }

    if (!head.exists) {
      throw new UploadError(
        'object_missing',
        'Nothing was uploaded to the reserved location, so there is nothing to record. ' +
          'The upload may have been cancelled or rejected — start it again.',
      )
    }

    if (head.byteSize !== undefined && head.byteSize !== declaredBytes) {
      throw new UploadError(
        'object_mismatch',
        `The uploaded object is ${head.byteSize} bytes, but ${declaredBytes} bytes were ` +
          'reserved. Nothing was recorded.',
      )
    }

    // Pinned into the signature already, so a mismatch here means the pinning
    // did not hold — which is worth refusing loudly rather than trusting.
    if (head.contentType !== undefined) {
      const storedType = (head.contentType.split(';')[0] ?? '').trim().toLowerCase()
      if (storedType !== claimed.content_type) {
        throw new UploadError(
          'object_mismatch',
          `The uploaded object is stored as "${storedType}", but "${claimed.content_type}" ` +
            'was reserved. Nothing was recorded.',
        )
      }
    }

    // Defence in depth against a head that under-reports: the bytes are about
    // to be held in memory to be hashed, so the ceiling is checked again here
    // rather than assumed from the reserve-time check.
    const hardLimit = maxDirectUploadReportBytes()
    if (declaredBytes > hardLimit) {
      throw new UploadError(
        'too_large',
        `The reservation is for ${declaredBytes} bytes, over the current ${hardLimit}-byte ` +
          'cap. Nothing was recorded.',
      )
    }

    // --- 2. The bytes are the bytes that were declared. --------------------
    //
    // R2 states an ETag, not a SHA-256, and the presigned PUT carried no
    // metadata we wrote, so the object is read back and hashed here. This is
    // the step that makes the declared digest a checked claim rather than a
    // trusted one.
    let object
    try {
      object = await storage.getObject(claimed.storage_key)
    } catch (error) {
      throw new UploadError(
        'storage_failed',
        error instanceof Error
          ? `The uploaded report could not be read back: ${error.message}`
          : 'The uploaded report could not be read back.',
        { cause: error },
      )
    }

    const body = Buffer.from(object.body)

    if (body.byteLength !== declaredBytes) {
      throw new UploadError(
        'object_mismatch',
        `The uploaded report is ${body.byteLength} bytes, but ${declaredBytes} bytes were ` +
          'reserved. Nothing was recorded.',
      )
    }

    const actualSha256 = createHash('sha256').update(body).digest('hex')
    if (actualSha256 !== claimed.declared_sha256) {
      throw new UploadError(
        'object_mismatch',
        `The uploaded report hashes to ${actualSha256}, but ${claimed.declared_sha256} was ` +
          'declared before the upload. These are not the bytes that were authorised, so ' +
          'nothing was recorded.',
      )
    }

    // --- 3. The same intake as the paste path. -----------------------------
    //
    // Every identity rule in SPEC.md §8.3 is decided in there, under the same
    // lock, against the same candidates. A duplicate, an in-flight run, a
    // quarantine, or a replacement resolves here exactly as it would have if
    // the operator had pasted the report into the box.
    const outcome = await intakeResearchReport({
      platformId: claimed.platform_id,
      researchRunId: claimed.research_run_id,
      promptVersion: claimed.prompt_version,
      reportDate: toIsoDate(claimed.report_date),
      mode: claimed.processing_mode,
      declaredContentType: claimed.content_type,
      originalFilename: claimed.original_filename,
      referenceUrl: claimed.reference_url,
      operatorCitationUrls: toCitationUrls(claimed.operator_citation_urls),
      notes: claimed.notes,
      // Asserted by the operator at reserve time; a reservation does not exist
      // without it. There is no column for it precisely so that finalize cannot
      // be the place it is claimed.
      complete: true,
      replacePrevious: claimed.replace_previous,
      origin: 'direct_upload',
      actorId,
      actorEmail,
      body,
    })

    // --- 4. Settle. --------------------------------------------------------
    const settled = await sqlOne<{ id: string }>(
      `UPDATE research_upload_reservations
          SET state = 'finalized', report_id = $2, settled_at = now(), updated_at = now()
        WHERE id = $1 AND state = 'finalizing'
        RETURNING id`,
      [reservationId, outcome.reportId],
    )
    if (!settled) {
      // The report exists and is safe; only this row's record of how it arrived
      // is missing. Say so rather than implying the report was lost.
      throw new UploadError(
        'commit_failed',
        `The report was recorded as ${outcome.reportId.slice(0, 8)}…, but the upload ` +
          'reservation could not be closed. Do not re-upload — check the report first.',
      )
    }

    return { ...outcome, reservationId, stagingKey: claimed.storage_key }
  } catch (error) {
    // A reservation left in 'finalizing' is fail-closed already — no other
    // finalize can claim it — but it is not readable as an outcome. Every exit
    // from here states why.
    await settleFailure(reservationId, failureReasonFor(error))
    throw error
  }
}

/** Why a claim failed, said in one line the operator can act on. */
function failureReasonFor(error: unknown): string {
  if (error instanceof UploadError || error instanceof IntakeError) {
    return `${error.code}: ${error.message}`.slice(0, 2000)
  }
  if (error instanceof Error) return `unexpected: ${error.message}`.slice(0, 2000)
  return 'unexpected: the upload could not be finalized.'
}

/**
 * Marks a reservation failed without ever masking the error that caused it.
 *
 * A throw in here would replace a specific, actionable failure with a database
 * error about recording that failure, so it is logged and swallowed.
 */
async function settleFailure(reservationId: string, reason: string): Promise<void> {
  try {
    await sql(
      `UPDATE research_upload_reservations
          SET state = 'failed', failure_reason = $2, settled_at = now(), updated_at = now()
        WHERE id = $1 AND state IN ('pending', 'finalizing')`,
      [reservationId, reason],
    )
  } catch (error) {
    console.error('[research upload] could not record reservation failure', reservationId, error)
  }
}

/**
 * Explains a claim that returned no rows.
 *
 * The conditional UPDATE cannot say why it matched nothing, and "that upload
 * could not be finalized" is not something an operator can act on. This read
 * happens only on the failure path, so the happy path stays one statement.
 */
async function unclaimableError(reservationId: string): Promise<UploadError> {
  const row = await sqlOne<{ state: string; expires_at: Date; report_id: string | null }>(
    'SELECT state, expires_at, report_id FROM research_upload_reservations WHERE id = $1',
    [reservationId],
  )

  if (!row) {
    return new UploadError('not_found', 'That upload reservation does not exist.')
  }

  switch (row.state) {
    case 'finalized':
      return new UploadError(
        'not_claimable',
        'This upload was already recorded' +
          (row.report_id ? ` as report ${row.report_id.slice(0, 8)}…` : '') +
          '. It cannot be finalized twice — nothing was written again.',
      )
    case 'finalizing':
      return new UploadError(
        'not_claimable',
        'This upload is already being finalized. Wait for it to settle rather than ' +
          'starting it again.',
      )
    case 'failed':
      return new UploadError(
        'not_claimable',
        'This upload already failed and cannot be retried. Reserve a new upload.',
      )
    case 'expired':
      return new UploadError(
        'not_claimable',
        'This upload reservation expired before it was finalized. Reserve a new upload ' +
          'and send the file again.',
      )
    default:
      // Still pending, so the expiry is what the UPDATE rejected on.
      return new UploadError(
        'not_claimable',
        'This upload reservation expired before it was finalized. Reserve a new upload ' +
          'and send the file again.',
      )
  }
}

// ---------------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------------

export interface SweepOutcome {
  expired: number
  abandoned: number
}

/**
 * Closes reservations that time ran out on.
 *
 * Neither state is dangerous — an expired 'pending' row has a dead URL behind
 * it, and a stuck 'finalizing' row is unclaimable by anyone — but both are
 * unreadable as outcomes, and an operator looking at a run should be able to
 * see that an upload ended rather than that it merely stopped.
 *
 * This removes nothing from storage. `StorageAdapter` has no delete verb by
 * design (the objects it holds are evidence), so the orphaned staging objects
 * are removed by an R2 lifecycle rule on the `uploads/` prefix.
 * NAMED PREREQUISITE: that lifecycle rule does not exist yet and needs the R2
 * token that is still blocked.
 */
export async function sweepUploadReservations(): Promise<SweepOutcome> {
  const expired = await sql<{ id: string }>(
    `UPDATE research_upload_reservations
        SET state = 'expired', settled_at = now(), updated_at = now()
      WHERE state = 'pending' AND expires_at <= now()
      RETURNING id`,
  )

  const abandoned = await sql<{ id: string }>(
    `UPDATE research_upload_reservations
        SET state = 'failed',
            failure_reason = 'Finalization did not complete within the allowed window.',
            settled_at = now(),
            updated_at = now()
      WHERE state = 'finalizing'
        AND finalize_started_at <= now() - ($1::int * interval '1 second')
      RETURNING id`,
    [finalizeStaleSeconds()],
  )

  return { expired: expired.length, abandoned: abandoned.length }
}
