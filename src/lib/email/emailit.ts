/**
 * Emailit.com transactional email adapter.
 *
 * Sends over the Emailit HTTPS API v2 (`POST https://api.emailit.com/v2/emails/send`,
 * `Authorization: Bearer <EMAILIT_API_KEY>`) using only the built-in `fetch`.
 * There is no approved SDK for Emailit (see docs/DEPENDENCY-DECISIONS.md — "no
 * email or voice provider SDK"), so this is a hand-written client over its
 * documented HTTPS contract, matching the pattern `src/lib/auth-adapter.ts`
 * uses for NextAuth.
 *
 * Every call is recorded in `email_sends` (migrations/0004_site.sql) before
 * the provider is contacted. The table's unique `dedupe_key` is what makes a
 * retried call idempotent: a caller that invokes `sendEmail` twice with the
 * same key (a cron re-run after a crash, a double form submit that races past
 * client-side debouncing) gets the first call's recorded outcome back instead
 * of a second message reaching the recipient.
 *
 * This module makes no model-provider API call and imports nothing from
 * model-runtime — it only ever sends the text/HTML it is given.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { sql, sqlOne } from '../db'

const EMAILIT_SEND_URL = 'https://api.emailit.com/v2/emails/send'
const REQUEST_TIMEOUT_MS = 10_000
/** Retries only cover a transient provider/network failure, never a rejected request. */
const MAX_RETRIES = 2

const SendEmailInput = z.object({
  to: z.string().trim().min(3).max(320).email(),
  subject: z.string().trim().min(1).max(500),
  text: z.string().trim().min(1),
  html: z.string().trim().min(1).optional(),
  /** email_sends.template — a short name for what kind of message this is. */
  template: z.string().trim().min(1).max(100),
  /** Makes a retry of the same logical send a no-op instead of a duplicate message. */
  dedupeKey: z.string().trim().min(1).max(200),
})
export type SendEmailInput = z.input<typeof SendEmailInput>

export type SendEmailResult =
  | { ok: true; code: 'sent'; emailSendId: string; providerMessageId: string | null }
  | { ok: true; code: 'deduped'; emailSendId: string }
  | { ok: false; code: 'not_configured'; emailSendId: string }
  | { ok: false; code: 'rejected'; emailSendId: string; status: number; error: string }
  | { ok: false; code: 'failed'; emailSendId: string; error: string }

interface EmailSendRow {
  id: string
  status: 'queued' | 'sent' | 'failed' | 'suppressed'
  provider_message_id: string | null
  error: string | null
}

/**
 * Turns an already-recorded `email_sends` row into the result `sendEmail`
 * would have returned the first time, without touching the network. This is
 * the entire idempotency mechanism: any second call with the same
 * `dedupeKey` lands here instead of past the provider request below.
 */
function outcomeFromRow(row: EmailSendRow): SendEmailResult {
  switch (row.status) {
    case 'sent':
      return { ok: true, code: 'deduped', emailSendId: row.id }
    case 'suppressed':
      return { ok: false, code: 'not_configured', emailSendId: row.id }
    case 'queued':
    default:
      // A row stuck in 'queued' means an earlier call crashed between the
      // insert and the provider request completing. That is an operational
      // problem to alert on, not something a later call should paper over by
      // silently sending a second message — so it reports as failed rather
      // than retrying from here.
      return {
        ok: false,
        code: 'failed',
        emailSendId: row.id,
        error: row.error ?? 'a previous attempt with this dedupe key did not complete',
      }
  }
}

function isRetryableStatus(status: number): boolean {
  return status >= 500
}

/**
 * Sends one transactional email, or returns the prior outcome if `dedupeKey`
 * has already been recorded. Never throws for a delivery failure — every
 * outcome, including "the provider is unreachable" and "no API key is
 * configured", is a normal return value so a caller (a server action, a
 * queue worker) can decide what to show the visitor without a try/catch
 * around routine provider flakiness.
 */
export async function sendEmail(rawInput: SendEmailInput): Promise<SendEmailResult> {
  const input = SendEmailInput.parse(rawInput)
  const to = input.to.toLowerCase()

  const existing = await sqlOne<EmailSendRow>(
    `SELECT id, status, provider_message_id, error FROM email_sends WHERE dedupe_key = $1`,
    [input.dedupeKey],
  )
  if (existing) return outcomeFromRow(existing)

  // The row is written before the provider is contacted, and the unique
  // index on dedupe_key is what a second, concurrent caller with the same
  // key collides against — ON CONFLICT DO NOTHING makes that collision a
  // no-op insert instead of an error, and the SELECT below picks up whichever
  // row won the race.
  const inserted = await sqlOne<{ id: string }>(
    `INSERT INTO email_sends (to_email, template, dedupe_key, status)
     VALUES ($1, $2, $3, 'queued')
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    [to, input.template, input.dedupeKey],
  )

  let emailSendId: string
  if (inserted) {
    emailSendId = inserted.id
  } else {
    const row = await sqlOne<EmailSendRow>(
      `SELECT id, status, provider_message_id, error FROM email_sends WHERE dedupe_key = $1`,
      [input.dedupeKey],
    )
    if (!row) {
      // Only reachable if the row was deleted between the failed insert and
      // this re-read, which nothing in this schema does.
      throw new Error('email_sends row missing after a dedupe_key insert race')
    }
    return outcomeFromRow(row)
  }

  const apiKey = process.env.EMAILIT_API_KEY
  const from = process.env.EMAIL_FROM
  if (!apiKey || !from) {
    // A preview deploy without provider credentials records the intent
    // ("suppressed") instead of either crashing the request or silently
    // pretending the email went out.
    await sql(`UPDATE email_sends SET status = 'suppressed' WHERE id = $1`, [emailSendId])
    return { ok: false, code: 'not_configured', emailSendId }
  }

  let lastError = 'unknown error'
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(EMAILIT_SEND_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          from,
          to,
          subject: input.subject,
          text: input.text,
          ...(input.html ? { html: input.html } : {}),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })

      if (response.ok) {
        const body = (await response.json().catch(() => ({}))) as { id?: string }
        const providerMessageId = body.id ?? null
        await sql(
          `UPDATE email_sends SET status = 'sent', provider_message_id = $2, sent_at = now() WHERE id = $1`,
          [emailSendId, providerMessageId],
        )
        return { ok: true, code: 'sent', emailSendId, providerMessageId }
      }

      const errorText = (await response.text().catch(() => response.statusText)).slice(0, 2000)

      // A 4xx means the request itself is wrong — a rejected address, a bad
      // payload, a revoked key. Retrying resends the identical bad request,
      // which does nothing but get the account rate-limited, so 4xx is
      // recorded and returned immediately without another attempt.
      if (!isRetryableStatus(response.status)) {
        await sql(`UPDATE email_sends SET status = 'failed', error = $2 WHERE id = $1`, [
          emailSendId,
          errorText,
        ])
        return { ok: false, code: 'rejected', emailSendId, status: response.status, error: errorText }
      }

      lastError = `HTTP ${response.status}: ${errorText}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }

  await sql(`UPDATE email_sends SET status = 'failed', error = $2 WHERE id = $1`, [
    emailSendId,
    lastError.slice(0, 2000),
  ])
  return { ok: false, code: 'failed', emailSendId, error: lastError }
}

/**
 * Verifies an Emailit webhook request signature: HMAC-SHA256 of the raw
 * request body, hex-encoded, keyed by the shared webhook secret configured
 * with the provider.
 *
 * Uses `timingSafeEqual` rather than `===` because comparing two hex strings
 * with `===` is a timing oracle: a mismatch on the first differing character
 * returns faster than one on the last, which lets an attacker recover a
 * valid signature one byte at a time by measuring response latency across
 * many requests. `timingSafeEqual` takes the same amount of time regardless
 * of where — or whether — the buffers differ.
 *
 * `timingSafeEqual` throws if its two buffers are different lengths, and a
 * naive caller could let that throw escape into "signature verification
 * crashed, so treat the request as unverified but let it through anyway" —
 * exactly the failure this function exists to prevent. A malformed or
 * truncated signature header is therefore checked for length up front and
 * treated as a plain "does not match" rather than allowed to throw.
 */
export function verifyWebhookSignature(
  payload: string,
  signatureHeader: string | null,
  secret: string,
): boolean {
  if (!signatureHeader) return false

  const expected = createHmac('sha256', secret).update(payload).digest('hex')
  const expectedBuffer = Buffer.from(expected, 'hex')
  const givenBuffer = Buffer.from(signatureHeader, 'hex')

  if (expectedBuffer.length !== givenBuffer.length) return false
  return timingSafeEqual(expectedBuffer, givenBuffer)
}
