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
 * Two deadlines, not one, and the difference matters. `upload_expires_at` is
 * when the signed URL stops working; `finalize_expires_at` is that plus a
 * bounded grace, and it is what the claim, the per-operator cap and the sweep
 * all use. They were one instant until an independent review pointed out the
 * consequence: an upload that used its whole window — the large slow transfer
 * this path exists for — reached finalize with the row already expired, and
 * correct, complete bytes were refused and stranded. Letting the claim outlive
 * the URL costs nothing in trust, because point 3 above holds regardless of when
 * finalize runs, and once the URL is dead the staging key cannot be written
 * again — so a late finalize is verifying frozen bytes.
 *
 * What this module deliberately does NOT do: decide anything. Once the bytes
 * are proven to be what was reserved, they go into `intakeResearchReport()` —
 * the same function the paste path calls — so the four identity rules of §8.3
 * (duplicate, quarantine, in-flight, replacement) decide this path exactly as
 * they decide that one. A report that arrived through storage is not a second
 * kind of report, and nothing here processes, extracts, approves, or publishes.
 *
 * What the signature does and does not pin, stated exactly, because two earlier
 * comments in this file said otherwise: the presigned URL signs `content-length`
 * and `host`. It does NOT sign `content-type` — the AWS presigner marks that
 * header unsignable, so the holder of the URL may PUT any media type. That is
 * why `finalizeReportUpload` re-reads the stored object's type and refuses,
 * unconditionally, anything that is not exactly what was reserved: the media
 * type is a checked fact here, never a pinned one.
 *
 * OPERATIONS PREREQUISITES (server-only; not applied by this repository, and
 * gated behind `directUploadReady()` so the feature is off until they exist):
 *
 *   1. Bucket CORS on RESEARCH_REPORT_BUCKET. Required policy, exactly:
 *        AllowedOrigins: the admin origin (e.g. https://personalagents.com)
 *        AllowedMethods: ["PUT"]
 *        AllowedHeaders: ["content-type", "content-length"]
 *        MaxAgeSeconds:  3600
 *      A browser PUT from the admin origin to the bucket host is cross-origin
 *      and carries `Content-Type`, so it preflights. Without this policy the
 *      fetch fails before a byte leaves the machine.
 *   2. An R2 lifecycle rule on the `uploads/` prefix expiring objects after a
 *      short window (1 day is ample; a reservation lives at most 15 minutes).
 *      `StorageAdapter` has no delete verb by design — the objects it holds are
 *      evidence — so without this rule every abandoned staging object is
 *      permanent and nothing in this application can remove it.
 *
 * Neither can be created from here: both need the R2 token that Phase 0 records
 * as blocked. `R2_DIRECT_UPLOAD_READY` is the owner's assertion that both are
 * done, and it defaults to false.
 */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql, sqlOne, transaction } from '../db'
import {
  directUploadReadiness,
  finalizeGraceSeconds,
  finalizeStaleSeconds,
  maxActiveReservationsPerOperator,
  maxDirectUploadReportBytes,
  maxReservationsPerWindow,
  reservationRateWindowSeconds,
  uploadReservationTtlSeconds,
} from '../env'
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
  /** The bucket's CORS policy and `uploads/` lifecycle rule have not been provisioned. */
  | 'not_ready'
  /**
   * The owner switched the feature on, but this BUILD did not grant the browser
   * the storage origin — so a signed URL would be refused by the CSP the same
   * build ships. Distinct from `not_ready` because the operator action is
   * different: redeploy, not provision a bucket.
   */
  | 'rebuild_required'
  /** This operator already holds too many open reservations, or made too many recently. */
  | 'rate_limited'
  /** No reservation with that id. */
  | 'not_found'
  /** The reservation belongs to a different operator. */
  | 'not_owner'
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
   * What the browser says it is about to upload. The size IS pinned into the
   * signature (content-length is signed); the media type is NOT (see the module
   * header). Both are re-verified against the stored object at finalize, so a
   * lie here cannot become a record — it can only fail to finalize.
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
  /**
   * When the signed URL stops working. The bytes have to be in the bucket by
   * this instant; after it, no write to the staging key is possible.
   */
  uploadExpiresAt: Date
  /**
   * When the reservation stops being claimable. Later than `uploadExpiresAt` by
   * a bounded grace, so an upload that used its whole window still has somewhere
   * to land. Named separately because these are two different promises to the
   * operator and one value cannot honestly make both.
   */
  finalizeExpiresAt: Date
  /** The normalized media type the report will be recorded under. */
  contentType: string
}

interface PlatformRow {
  id: string
  slug: string
  name: string
}

/**
 * The one sentence to show an operator (and the one to put in a message) when
 * the feature is off. Named so the server action and the admin screen cannot
 * drift into saying different things about the same flag.
 */
export const DIRECT_UPLOAD_UNAVAILABLE_MESSAGE =
  'Direct-to-storage upload is switched off. It needs two things that live in ' +
  'Cloudflare and cannot be created from this application: a bucket CORS policy ' +
  'allowing PUT with Content-Type from the admin origin, and an R2 lifecycle rule ' +
  'expiring the uploads/ prefix. Until both exist, a signed URL would either be ' +
  'refused by the browser or leave a staging object nothing can delete. Use the ' +
  'paste/attach form above for a report small enough for it.'

/**
 * The other way this feature is unavailable, and it needs its own sentence.
 *
 * `R2_DIRECT_UPLOAD_READY` is read per request; the Content-Security-Policy that
 * has to name the bucket origin is baked when the site is built. Flip the flag
 * in the hosting UI without a rebuild and the server will happily sign a URL the
 * browser it just served is forbidden to call. The browser-side symptom of that
 * is a bare "Failed to fetch", which direct-upload.tsx deliberately does not
 * diagnose and which reads as a bucket CORS problem — so this message exists to
 * say the true cause before a signed URL is ever handed out, and to name the
 * one action that fixes it.
 */
export const DIRECT_UPLOAD_REBUILD_REQUIRED_MESSAGE =
  'Direct-to-storage upload is switched on in this deployment, but the running ' +
  'build did not grant it. The Content-Security-Policy is assembled when the site ' +
  'is built, so the browser this build serves is only allowed to send the upload ' +
  'to a storage origin that was present at build time — and this one has none. ' +
  'Nothing was signed. Operator action: rebuild and redeploy the site with ' +
  'R2_DIRECT_UPLOAD_READY, R2_ENDPOINT and RESEARCH_REPORT_BUCKET all set. This ' +
  'is a stale build, not a bucket problem: changing the bucket CORS policy will ' +
  'not fix it.'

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
  /** When the signed URL died. Read for messages only — never a claim condition. */
  upload_expires_at: Date
  /** The deadline the claim, the cap and the sweep all use. */
  finalize_expires_at: Date
  created_by: string | null
  /**
   * `report_date` rendered by Postgres, not by JavaScript.
   *
   * node-postgres parses a DATE column into a JS Date at LOCAL midnight, so
   * `toISOString().slice(0,10)` names the previous day on any server running
   * ahead of UTC. The date a report is recorded under must not depend on the
   * process timezone, so the SQL states the text and this column is what is read.
   */
  report_date_text: string
}

/** `RETURNING`/`SELECT` list that adds the timezone-safe date rendering. */
const RESERVATION_COLUMNS = `*, to_char(report_date, 'YYYY-MM-DD') AS report_date_text`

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
  // Before anything is parsed, because what this function hands out is a write
  // credential against the evidence bucket and the prerequisites for using one
  // safely are not in this repository. Fail-closed: unset means off.
  const readiness = directUploadReadiness()
  if (!readiness.ready) {
    throw readiness.reason === 'not_enabled'
      ? new UploadError('not_ready', DIRECT_UPLOAD_UNAVAILABLE_MESSAGE)
      : new UploadError('rebuild_required', DIRECT_UPLOAD_REBUILD_REQUIRED_MESSAGE)
  }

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

  // Two instants, because they are two different promises. The URL's lifetime
  // bounds how long a write credential against the evidence bucket exists; the
  // reservation's lifetime bounds how long this row may still be settled. Tying
  // them together — which this did until an independent review found the
  // consequence — refuses an upload that used its whole window and strands bytes
  // that are correct, complete, and already verifiable. Finalize re-derives every
  // fact from the stored object, and after `uploadExpiresAt` that object can no
  // longer be written, so the grace verifies frozen bytes rather than trusting
  // anything new.
  const uploadExpiresAt = new Date(now.getTime() + ttlSeconds * 1000)
  const finalizeExpiresAt = new Date(uploadExpiresAt.getTime() + finalizeGraceSeconds() * 1000)

  // Housekeeping on a real code path. The sweep has no scheduler on this
  // platform, and a lifecycle documented in three places and executed nowhere
  // is worse than an absent one — so reserving is where reservations get closed
  // out. Bounded, and never allowed to fail a reserve: it is tidying, not a
  // precondition.
  try {
    await sweepUploadReservations()
  } catch (error) {
    console.error('[research upload] reservation sweep failed', error)
  }

  // The cap, the rate window, and the insert are one transaction so two
  // concurrent reserves cannot both read a count under the cap and both insert.
  // The advisory lock is per operator, so one operator's burst never serialises
  // anyone else's work.
  const activeCap = maxActiveReservationsPerOperator()
  const windowCap = maxReservationsPerWindow()
  const windowSeconds = reservationRateWindowSeconds()

  const reservation = await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `research_upload_reservations:${value.actorId}`,
    ])

    const counted = await client.query<{ active: string; recent: string }>(
      `SELECT
         count(*) FILTER (
           WHERE state IN ('pending', 'finalizing') AND finalize_expires_at > now()
         ) AS active,
         count(*) FILTER (
           WHERE created_at > now() - ($2::int * interval '1 second')
         ) AS recent
       FROM research_upload_reservations
       WHERE created_by = $1`,
      [value.actorId, windowSeconds],
    )
    const active = Number(counted.rows[0]?.active ?? 0)
    const recent = Number(counted.rows[0]?.recent ?? 0)

    if (active >= activeCap) {
      throw new UploadError(
        'rate_limited',
        `You already hold ${active} open upload reservation(s), which is the limit of ` +
          `${activeCap}. Each one is a live write credential against the evidence bucket ` +
          'whose staging object this application cannot delete. Finish or let those ' +
          'expire before reserving another.',
      )
    }
    if (recent >= windowCap) {
      throw new UploadError(
        'rate_limited',
        `You have reserved ${recent} upload(s) in the last ${Math.round(windowSeconds / 60)} ` +
          `minutes, which is the limit of ${windowCap}. Nothing was signed.`,
      )
    }

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO research_upload_reservations
         (storage_key, platform_id, research_run_id, prompt_version, report_date,
          processing_mode, content_type, byte_size, declared_sha256, original_filename,
          reference_url, operator_citation_urls, notes, replace_previous,
          upload_expires_at, finalize_expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17)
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
        uploadExpiresAt,
        finalizeExpiresAt,
        value.actorId,
      ],
    )
    return inserted.rows[0] ?? null
  })

  if (!reservation) {
    throw new UploadError('commit_failed', 'The upload reservation was not recorded.')
  }

  let signed
  try {
    // The URL's TTL is the UPLOAD window only. The finalize grace is a property
    // of the row, never of the signature: extending the signature would extend
    // how long the bucket is writable, which is the opposite of what the grace
    // is for.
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

  // The marker says the build granted an origin; this says the URL just signed
  // is that origin. They are different claims — R2_ENDPOINT and the bucket are
  // read at runtime by the storage adapter, so a build made against one account
  // and a process pointed at another produce a URL the delivered policy does not
  // name. Checked here rather than trusted, because the cost of being wrong is a
  // credential the browser cannot use and an error that reads as a bucket fault.
  let signedOrigin: string | null
  try {
    signedOrigin = new URL(signed.url).origin
  } catch {
    signedOrigin = null
  }
  if (signedOrigin !== readiness.origin) {
    await settleFailure(
      reservation.id,
      'The signed upload origin is not the one this build granted the browser.',
    )
    throw new UploadError('rebuild_required', DIRECT_UPLOAD_REBUILD_REQUIRED_MESSAGE)
  }

  return {
    reservationId: reservation.id,
    storageKey,
    url: signed.url,
    requiredHeaders: signed.requiredHeaders,
    uploadExpiresAt,
    finalizeExpiresAt,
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
  //
  // `created_by = $2` is what keeps one upload attributed to one person. Without
  // it, any principal `requireOperator()` admits could finalize a reservation
  // somebody else authorised, and the report would name the finalizer while the
  // write credential was issued to the reserver — two halves of one upload
  // attributed to two people, with nothing in the log recording that they
  // diverged. In a system whose premise is that provenance is reconstructable
  // from the log, that is not an edge case to tolerate.
  const claimed = await sqlOne<ReservationRow>(
    `UPDATE research_upload_reservations
        SET state = 'finalizing', finalize_started_at = now(), updated_at = now()
      WHERE id = $1 AND created_by = $2 AND state = 'pending'
        AND finalize_expires_at > now()
      RETURNING ${RESERVATION_COLUMNS}`,
    [reservationId, actorId],
  )

  if (!claimed) {
    throw await unclaimableError(reservationId, actorId)
  }

  const declaredBytes = Number(claimed.byte_size)
  const storage = getReportStorage()

  // Set the moment intake commits. After that point the report, its job, its
  // job_input and its audit_log row exist, and calling settleFailure() would
  // write a row asserting this upload failed while the report it produced sits
  // in the database unreferenced. Past this line the only honest outcomes are
  // 'finalized' or a raised error that leaves the row alone for reconciliation.
  let committed: IntakeOutcome | undefined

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

    // Unconditional, and in this order, because the next step reads the whole
    // object into memory. `head.byteSize` is the ONLY bound that exists before
    // that read — `declaredBytes` is a number off our own row, so re-testing it
    // bounds nothing about the object. A head that omits ContentLength is
    // therefore a refusal, not a skipped check: an unmeasured object is one this
    // function has no way to read safely.
    const hardLimit = maxDirectUploadReportBytes()
    if (head.byteSize === undefined) {
      throw new UploadError(
        'object_mismatch',
        'Private storage did not state the uploaded object\'s size, so there is no bound ' +
          'on what reading it would cost. Nothing was recorded.',
      )
    }
    if (head.byteSize !== declaredBytes) {
      throw new UploadError(
        'object_mismatch',
        `The uploaded object is ${head.byteSize} bytes, but ${declaredBytes} bytes were ` +
          'reserved. Nothing was recorded.',
      )
    }
    if (head.byteSize > hardLimit) {
      throw new UploadError(
        'too_large',
        `The uploaded object is ${head.byteSize} bytes, over the current ${hardLimit}-byte ` +
          'cap. Nothing was recorded.',
      )
    }

    // NOT pinned by the signature — the presigner marks content-type unsignable,
    // so the holder of the URL could have PUT anything (see the module header).
    // This check is the only thing that makes the stored media type the reserved
    // one, so it is unconditional: an object whose type storage will not state
    // is refused rather than assumed correct.
    const storedType = (head.contentType?.split(';')[0] ?? '').trim().toLowerCase()
    if (storedType !== claimed.content_type) {
      throw new UploadError(
        'object_mismatch',
        `The uploaded object is stored as "${storedType || '(no media type stated)'}", but ` +
          `"${claimed.content_type}" was reserved. The signed URL does not pin the media ` +
          'type, so this is checked here and nothing was recorded.',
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

    // A view over the bytes the adapter already materialised, not a second copy
    // of them. `Buffer.from(uint8array)` allocates and copies, which on a
    // 32 MB report doubles peak resident memory on a serverless function for no
    // benefit — nothing else holds a reference to `object.body`.
    const body = Buffer.isBuffer(object.body)
      ? object.body
      : Buffer.from(object.body.buffer, object.body.byteOffset, object.body.byteLength)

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
      reportDate: claimed.report_date_text ?? toIsoDate(claimed.report_date),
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
      reservationId,
      actorId,
      actorEmail,
      body,
    })
    committed = outcome

    // --- 4. Settle, or reconcile. ------------------------------------------
    //
    // Intake has decided. So this statement's job is no longer "close a
    // finalizing row" — it is "make this row say what is true", from whatever
    // state it is in. A sweep may have flipped it to 'failed' while intake was
    // running (the sweep cannot abort a live finalize; it can only guess that
    // one is dead). Reconciling out of that guess is exactly the recovery the
    // sweep's hedged wording promises, and it is why the sweep never sets a
    // report_id: a row it settled is recognisable here as recoverable.
    //
    // WHICH truth depends on the disposition, and that is the whole point of
    // `settlementFor` — see it for why 'finalized' is not always the honest
    // answer.
    const settlement = settlementFor(outcome)
    const settled = await sqlOne<{ id: string }>(
      `UPDATE research_upload_reservations
          SET state = $2,
              disposition = $3,
              report_id = $4,
              resolved_report_id = $5,
              discard_reason = $6,
              failure_reason = NULL,
              settled_at = now(),
              updated_at = now()
        WHERE id = $1
          AND (state = 'finalizing' OR (state IN ('failed', 'expired') AND report_id IS NULL))
        RETURNING id`,
      [
        reservationId,
        settlement.state,
        outcome.disposition,
        settlement.reportId,
        settlement.resolvedReportId,
        settlement.discardReason,
      ],
    )
    if (!settled) {
      // Only reachable when the row already names a report — nothing to fix,
      // and nothing that may be overwritten. Whatever intake decided stands
      // either way; say so rather than implying the bytes were lost.
      throw new UploadError(
        'commit_failed',
        (settlement.state === 'discarded'
          ? 'These bytes were discarded by intake and nothing new was recorded, but the ' +
            'upload reservation could not be closed. '
          : `The report was recorded as ${outcome.reportId.slice(0, 8)}…, but the upload ` +
            'reservation could not be closed. ') +
          'Do not re-upload — check the run first.',
      )
    }

    return { ...outcome, reservationId, stagingKey: claimed.storage_key }
  } catch (error) {
    // Before intake commits, a reservation left in 'finalizing' is fail-closed
    // already — no other finalize can claim it — but it is not readable as an
    // outcome, so every exit states why.
    //
    // After intake commits, marking it failed would be a false statement: the
    // report, its job, and its audit_log row exist. The row stays as it is and
    // the error is raised; the reconciling UPDATE above is what closes it if the
    // finalize is retried.
    if (!committed) {
      await settleFailure(reservationId, failureReasonFor(error))
    }
    throw error
  }
}

interface Settlement {
  state: 'finalized' | 'discarded'
  /** The report THIS upload produced. NULL unless it produced one. */
  reportId: string | null
  /** The report these bytes resolved to without producing it. */
  resolvedReportId: string | null
  discardReason: string | null
}

/**
 * How this reservation ends, given what intake decided.
 *
 * 'finalized' is not always the honest answer, and settling every disposition
 * that way — which this used to do — wrote a row that contradicted the message
 * the same code had just shown the operator:
 *
 *   * `in_flight` means the run already had work outstanding, so these bytes
 *     were NOT queued and were discarded, and intake returned the PRE-EXISTING
 *     report. That report's bytes are by definition not this reservation's
 *     `declared_sha256` — the exact-duplicate rule matches first when they are —
 *     so pointing `report_id` at it claimed this upload produced a report it did
 *     not, and made "which upload produced report X" answer with two
 *     reservations, one of which contributed nothing. It settles 'discarded',
 *     naming no report it produced and keeping the resolution under a name that
 *     cannot be misread.
 *   * `duplicate` may finalize against that same report, because there the
 *     bytes really are identical: intake matched on the checksum this function
 *     already proved the stored object hashes to.
 *   * `create`, `replace` and `quarantine` finalize against the report intake
 *     actually created — including quarantine, where the report exists and is
 *     held for identity review rather than not existing.
 */
function settlementFor(outcome: IntakeOutcome): Settlement {
  if (outcome.disposition === 'in_flight') {
    return {
      state: 'discarded',
      reportId: null,
      resolvedReportId: outcome.reportId,
      discardReason:
        'Nothing was recorded from this upload: the run still had work outstanding on job ' +
        `${outcome.jobId.slice(0, 8)}…, so intake returned the report already on file ` +
        `(${outcome.reportId.slice(0, 8)}…) instead of queuing a second one. These bytes ` +
        'were different from that report\'s and were discarded. Not a failure — the upload ' +
        'itself was verified against everything it declared.',
    }
  }
  return {
    state: 'finalized',
    reportId: outcome.reportId,
    resolvedReportId: null,
    discardReason: null,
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
async function unclaimableError(reservationId: string, actorId: string): Promise<UploadError> {
  const row = await sqlOne<{
    state: string
    upload_expires_at: Date
    finalize_expires_at: Date
    report_id: string | null
    resolved_report_id: string | null
    created_by: string | null
  }>(
    `SELECT state, upload_expires_at, finalize_expires_at, report_id, resolved_report_id,
            created_by
       FROM research_upload_reservations WHERE id = $1`,
    [reservationId],
  )

  if (!row) {
    return new UploadError('not_found', 'That upload reservation does not exist.')
  }

  // Checked before state, because who this belongs to is the more fundamental
  // refusal: a different operator's reservation is not this operator's to close
  // whatever state it is in. The other operator is not named — an operator who
  // does not own this row has no claim on knowing who does.
  if (row.created_by !== actorId) {
    return new UploadError(
      'not_owner',
      'That upload was reserved by a different operator, so it is not yours to finalize. ' +
        'The signed URL was issued to them and the report has to be recorded under the ' +
        'identity that authorised the write. Reserve your own upload.',
    )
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
    case 'discarded':
      return new UploadError(
        'not_claimable',
        'This upload was already settled: intake discarded the bytes' +
          (row.resolved_report_id
            ? ` because the run already had report ${row.resolved_report_id.slice(0, 8)}… on file`
            : '') +
          '. Nothing was recorded then and nothing is recorded now.',
      )
    case 'failed':
      return new UploadError(
        'not_claimable',
        'This upload already failed and cannot be retried. Reserve a new upload.',
      )
    case 'expired':
    default:
      // 'expired' is the sweep's verdict; the default is a still-'pending' row
      // the UPDATE rejected on `finalize_expires_at`. Both are the same fact to
      // the operator, and both name the deadline that actually applied — which
      // is NOT the one the signed URL had, so saying "the reservation expired"
      // without that distinction would send someone looking at the wrong bound.
      return new UploadError(
        'not_claimable',
        'This upload reservation passed its finalization deadline before it was ' +
          `finalized. The signed URL stopped working at ${isoOrUnknown(row.upload_expires_at)} ` +
          `and the reservation could still have been finalized until ` +
          `${isoOrUnknown(row.finalize_expires_at)}. Reserve a new upload and send the ` +
          'file again.',
      )
  }
}

/** A timestamp for an operator-facing sentence, without inventing one that is absent. */
function isoOrUnknown(value: Date | string | null | undefined): string {
  if (!value) return '(not recorded)'
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? '(not recorded)' : date.toISOString()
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
 * Called from `reserveReportUpload`, not from a scheduler: this platform has no
 * cron for the app (Phase 0 records host scheduling as PARTIAL), and a lifecycle
 * documented in three places and executed nowhere is worse than an absent one.
 * Both statements are bounded so a long-neglected table cannot turn one
 * operator's reserve into an unbounded write.
 *
 * On the stale-'finalizing' scan, note what this does NOT claim. The sweep
 * cannot abort a finalize that is still running, so it cannot know that a slow
 * one is dead — it can only observe that none has reported back. So it states a
 * hedge rather than a fact, and it deliberately leaves `report_id` NULL, which
 * is what makes the row recognisable to `finalizeReportUpload` as recoverable:
 * a finalize that commits after being swept reconciles this row to 'finalized'
 * rather than leaving a committed report described by a row that says its
 * upload failed.
 *
 * This removes nothing from storage. `StorageAdapter` has no delete verb by
 * design (the objects it holds are evidence), so the orphaned staging objects
 * are removed by an R2 lifecycle rule on the `uploads/` prefix.
 * NAMED PREREQUISITE: that lifecycle rule does not exist yet and needs the R2
 * token that is still blocked — which is why `directUploadReady()` gates the
 * whole path.
 */
const SWEEP_BATCH = 200

export async function sweepUploadReservations(): Promise<SweepOutcome> {
  // On `finalize_expires_at`, not `upload_expires_at`. A row whose signed URL has
  // died but whose finalize grace is still open is not over — expiring it here
  // would re-create, from the housekeeping side, exactly the defect the two
  // columns exist to fix.
  const expired = await sql<{ id: string }>(
    `UPDATE research_upload_reservations
        SET state = 'expired', settled_at = now(), updated_at = now()
      WHERE id IN (
        SELECT id FROM research_upload_reservations
         WHERE state = 'pending' AND finalize_expires_at <= now()
         ORDER BY finalize_expires_at
         LIMIT ${SWEEP_BATCH}
      )
      RETURNING id`,
  )

  const abandoned = await sql<{ id: string }>(
    `UPDATE research_upload_reservations
        SET state = 'failed',
            failure_reason = 'Finalization has not reported an outcome within the allowed '
                             || 'window. Whether it is dead is not known from here; if it '
                             || 'later completes, this reservation is reconciled to finalized.',
            settled_at = now(),
            updated_at = now()
      WHERE id IN (
        SELECT id FROM research_upload_reservations
         WHERE state = 'finalizing'
           AND finalize_started_at <= now() - ($1::int * interval '1 second')
         ORDER BY finalize_started_at
         LIMIT ${SWEEP_BATCH}
      )
      RETURNING id`,
    [finalizeStaleSeconds()],
  )

  return { expired: expired.length, abandoned: abandoned.length }
}
