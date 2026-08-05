/**
 * Double opt-in newsletter subscriptions and consultation requests.
 *
 * Schema: migrations/0004_site.sql (`newsletter_subscribers`,
 * `consultation_requests`, `rate_limits`).
 *
 * Token handling follows the same rule as session tokens elsewhere in this
 * project: the raw token is emailed to the visitor once and never stored.
 * Only its SHA-256 hash lives in the database, so a read of
 * `newsletter_subscribers` (a backup, a compromised read replica, an
 * operator with SELECT access) yields nothing that can confirm or
 * unsubscribe anyone. Confirming or unsubscribing requires hashing the
 * presented token and matching the hash — the same shape as a bcrypt-style
 * credential check, except a token is high-entropy random data rather than a
 * password, so a fast hash (SHA-256) is appropriate and a slow one would only
 * add latency without adding security.
 */
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { sql, sqlOne } from '../db'
import { rateLimitSalt } from '../env'
import { siteUrl } from '../site'
import { sendEmail } from './emailit'

const CONFIRM_TOKEN_TTL_MS = 48 * 60 * 60 * 1000

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function newRawToken(): string {
  // 32 random bytes (256 bits) hex-encoded — far beyond brute-force range,
  // and hex keeps the token safe to place directly in a URL query string.
  return randomBytes(32).toString('hex')
}

function confirmUrl(rawToken: string): string {
  return `${siteUrl()}/api/newsletter/confirm/?token=${rawToken}`
}

function unsubscribeUrl(rawToken: string): string {
  return `${siteUrl()}/api/newsletter/unsubscribe/?token=${rawToken}`
}

// ---------------------------------------------------------------------------
// Subscribe
// ---------------------------------------------------------------------------

const Email = z.string().trim().min(3).max(320).email()

export type SubscribeResult = { ok: true } | { ok: false; error: string }

/**
 * Starts (or restarts) double opt-in for an address. The response is
 * intentionally the same shape whether the address is brand new, already
 * pending, or already confirmed — a caller cannot use the response to learn
 * whether an address is already on the list. Only a genuinely new or
 * not-yet-confirmed address gets a new confirm token and a new email;
 * re-subscribing an already-confirmed address sends nothing, both to avoid
 * spamming a stranger who was not the one who typed that address in, and
 * because the invariant "one confirm email per not-yet-confirmed address"
 * only needs the pending case handled.
 */
export async function subscribe(
  rawEmail: string,
  sourcePath?: string,
): Promise<SubscribeResult> {
  const parsed = Email.safeParse(rawEmail)
  if (!parsed.success) {
    return { ok: false, error: 'Enter a valid email address.' }
  }
  const email = parsed.data.toLowerCase()

  const existing = await sqlOne<{ id: string; status: string }>(
    `SELECT id, status FROM newsletter_subscribers WHERE lower(email) = lower($1)`,
    [email],
  )

  if (existing && existing.status !== 'pending' && existing.status !== 'unsubscribed') {
    // Already confirmed (or bounced) — same generic success response, no email sent.
    return { ok: true }
  }

  const rawConfirmToken = newRawToken()
  const rawUnsubscribeToken = newRawToken()
  const confirmTokenHash = sha256Hex(rawConfirmToken)
  const unsubscribeTokenHash = sha256Hex(rawUnsubscribeToken)
  const confirmExpiresAt = new Date(Date.now() + CONFIRM_TOKEN_TTL_MS)

  let subscriberId: string
  if (existing) {
    // Re-subscribing an unconfirmed or previously-unsubscribed address
    // re-issues both tokens on the SAME row rather than inserting a
    // duplicate — the unique index on lower(email) would reject a duplicate
    // insert anyway, but updating in place avoids relying on that
    // constraint to catch a race, and correctly revokes any old, possibly
    // leaked, unsubscribe link.
    await sql(
      `UPDATE newsletter_subscribers
          SET status = 'pending',
              confirm_token_sha256 = $2,
              confirm_expires_at = $3,
              unsubscribe_token_sha256 = $4,
              unsubscribed_at = NULL,
              updated_at = now()
        WHERE id = $1`,
      [existing.id, confirmTokenHash, confirmExpiresAt, unsubscribeTokenHash],
    )
    subscriberId = existing.id
  } else {
    const row = await sqlOne<{ id: string }>(
      `INSERT INTO newsletter_subscribers
         (email, status, confirm_token_sha256, confirm_expires_at, unsubscribe_token_sha256, source_path)
       VALUES ($1, 'pending', $2, $3, $4, $5)
       RETURNING id`,
      [email, confirmTokenHash, confirmExpiresAt, unsubscribeTokenHash, sourcePath ?? null],
    )
    if (!row) throw new Error('newsletter_subscribers insert returned no row')
    subscriberId = row.id
  }

  await sendEmail({
    to: email,
    subject: 'Confirm your PersonalAgents.com subscription',
    text:
      `Confirm your subscription: ${confirmUrl(rawConfirmToken)}\n\n` +
      `If you did not request this, ignore this email and nothing further will happen — ` +
      `or use this link to make sure: ${unsubscribeUrl(rawUnsubscribeToken)}`,
    template: 'newsletter_confirm',
    // The token changes on every re-issue, so this key naturally changes
    // with it — a re-sent confirm email is not deduped against the last one.
    dedupeKey: `newsletter_confirm:${subscriberId}:${confirmTokenHash}`,
  })

  return { ok: true }
}

// ---------------------------------------------------------------------------
// Confirm
// ---------------------------------------------------------------------------

export type ConfirmResult = { ok: true } | { ok: false; error: 'invalid_or_expired' }

/**
 * Confirms a pending subscription. Idempotent: confirming an
 * already-confirmed row is a success no-op rather than an error, because a
 * visitor opening the link twice (a slow retry, a link-preview crawler
 * fetching it once before the visitor clicks it, two tabs) is ordinary
 * behaviour, not a replay attack to guard against.
 */
export async function confirm(rawToken: string): Promise<ConfirmResult> {
  const tokenHash = sha256Hex(rawToken)
  const row = await sqlOne<{ id: string; confirmed_at: Date | null }>(
    `SELECT id, confirmed_at
       FROM newsletter_subscribers
      WHERE confirm_token_sha256 = $1
        AND confirm_expires_at > now()
        AND status <> 'unsubscribed'`,
    [tokenHash],
  )
  if (!row) return { ok: false, error: 'invalid_or_expired' }

  if (!row.confirmed_at) {
    await sql(
      `UPDATE newsletter_subscribers
          SET status = 'confirmed', confirmed_at = now(), updated_at = now()
        WHERE id = $1`,
      [row.id],
    )
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Unsubscribe
// ---------------------------------------------------------------------------

export type UnsubscribeResult = { ok: true } | { ok: false; error: 'invalid' }

/**
 * Unsubscribes by token. Safe to expose as a plain GET link in an email
 * footer (no confirmation click-through required for unsubscribe, unlike
 * confirm): the operation is idempotent, so a mail client's link-prescanning
 * or a visitor clicking twice both land on the same 'unsubscribed' state.
 * There is no action a repeat request can take that a single request could
 * not already take, which is exactly what makes a GET acceptable here.
 */
export async function unsubscribe(rawToken: string): Promise<UnsubscribeResult> {
  const tokenHash = sha256Hex(rawToken)
  const row = await sqlOne<{ id: string }>(
    `UPDATE newsletter_subscribers
        SET status = 'unsubscribed',
            unsubscribed_at = COALESCE(unsubscribed_at, now()),
            updated_at = now()
      WHERE unsubscribe_token_sha256 = $1
      RETURNING id`,
    [tokenHash],
  )
  if (!row) return { ok: false, error: 'invalid' }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

/**
 * Fixed-window rate limiter backed by `rate_limits`, keyed by a salted hash
 * of the caller-supplied identifier — never the raw identifier (an IP, an
 * IP-plus-action string), because a rate-limit table that stores raw IPs is,
 * for any practical purpose, a visitor log. Postgres-backed rather than
 * in-memory: a serverless deployment runs many short-lived instances that
 * share no memory, so an in-memory counter would reset (and stop limiting
 * anything) on every cold start.
 *
 * `key` is expected to already encode which action is being limited (for
 * example `newsletter_subscribe:<client-id>`), so two different actions from
 * the same visitor get independent windows without this function needing a
 * separate "bucket" parameter — the action prefix is part of what gets
 * hashed and stored as the identifier.
 *
 * Returns `true` when the call is within `limit` for the current window,
 * `false` once it is exceeded.
 */
export async function checkRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  const identifier = sha256Hex(`${rateLimitSalt()}:${key}`)
  const windowMs = windowSeconds * 1000
  const windowStart = new Date(Math.floor(Date.now() / windowMs) * windowMs)

  const row = await sqlOne<{ count: number }>(
    `INSERT INTO rate_limits (bucket, identifier, window_start, count)
     VALUES ('default', $1, $2, 1)
     ON CONFLICT (bucket, identifier, window_start)
     DO UPDATE SET count = rate_limits.count + 1
     RETURNING count`,
    [identifier, windowStart],
  )
  return (row?.count ?? Number.POSITIVE_INFINITY) <= limit
}

// ---------------------------------------------------------------------------
// Consultation requests
// ---------------------------------------------------------------------------

const ConsultationInput = z.object({
  email: Email,
  name: z.string().trim().max(200).optional(),
  channel: z.enum(['email', 'voice']),
  notes: z.string().trim().max(2000).optional(),
  sessionId: z.string().uuid().optional(),
})
export type ConsultationInput = z.input<typeof ConsultationInput>
export type ConsultationResult = { ok: true } | { ok: false; error: string }

/**
 * Records a consultation request and sends a plain acknowledgement. The
 * acknowledgement copy deliberately promises nothing about turnaround time —
 * this module has no way to guarantee one, and a specific promise here would
 * be exactly the kind of unsupported statement the rest of the site is built
 * to avoid.
 */
export async function requestConsultation(
  rawInput: ConsultationInput,
): Promise<ConsultationResult> {
  const parsed = ConsultationInput.safeParse(rawInput)
  if (!parsed.success) {
    return { ok: false, error: 'Check the form and try again.' }
  }
  const input = parsed.data
  const email = input.email.toLowerCase()

  const row = await sqlOne<{ id: string }>(
    `INSERT INTO consultation_requests (session_id, email, name, channel, notes)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [input.sessionId ?? null, email, input.name ?? null, input.channel, input.notes ?? null],
  )
  if (!row) throw new Error('consultation_requests insert returned no row')

  await sendEmail({
    to: email,
    subject: 'We received your request',
    text: 'We received your consultation request and will follow up by email.',
    template: 'consultation_ack',
    dedupeKey: `consultation_ack:${row.id}`,
  })

  return { ok: true }
}
