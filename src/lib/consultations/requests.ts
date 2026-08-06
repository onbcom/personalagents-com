/**
 * Implementation-assistance requests, and the alert that tells a human one exists.
 *
 * `consultation_requests` had two writers and no readers. A visitor could ask
 * for help implementing their recommendation, get an acknowledgement, and have
 * the row committed — and nobody would ever be told. This module is the reader:
 * it announces a request to the owner, and it records what actually happened
 * when it could not.
 *
 * The rule the whole module is built around is the one the rest of this codebase
 * follows about email: never report a delivery the provider did not confirm. An
 * alert that fails leaves 'failed' and the provider's own words on the row; a
 * deployment with no owner address leaves 'not_configured'. Neither is allowed
 * to look like a request that has been handled, because a request that looks
 * handled and is not is the exact defect this exists to remove.
 *
 * The visitor's submission is already committed before anything here runs, and
 * nothing here may undo it or turn it into an error for them. Every failure is a
 * return value; the only thing a caller ever learns is which one.
 */
import { z } from 'zod'
import { sql, sqlOne } from '../db'
import { sendEmail } from '../email/emailit'
import { ownerAlertEmail } from '../env'

/**
 * How many times one request may ever be announced.
 *
 * Counted against attempts CONSUMED, not failures observed, so an attempt whose
 * process died mid-send still counts. Without that, a crash loop is unbounded
 * and the bound is decorative. Five is enough to ride out a provider outage of a
 * few minutes and small enough that a permanently misconfigured deployment stops
 * mailing rather than retrying forever.
 */
export const MAX_OWNER_ALERT_ATTEMPTS = 5

/**
 * How long a claim on an alert is honoured before another attempt may take it.
 *
 * `owner_alert_state = 'sending'` is a lease, and a lease with no expiry is a
 * deadlock: a serverless invocation killed between claiming and sending would
 * leave the row in-flight forever and the owner never told. Comfortably longer
 * than the adapter's own 10s timeout plus its two retries, so a live send is
 * never stolen from itself.
 */
const OWNER_ALERT_LEASE_SECONDS = 300

/** Provider errors are operator diagnostics, and are bounded before storage. */
const MAX_STORED_ERROR_CHARS = 2000

const Uuid = z.string().uuid()

export type OwnerAlertState =
  | 'not_requested'
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'not_configured'

export type OwnerAlertOutcome =
  | { ok: true; code: 'sent' | 'already_sent' }
  | {
      ok: false
      code:
        | 'not_configured'
        | 'provider_failed'
        | 'in_flight'
        | 'attempts_exhausted'
        | 'unknown_request'
        | 'error'
    }

/** The row the claiming UPDATE returns when this call won the claim. */
type ClaimedRow = {
  id: string
  email: string
  notes: string | null
  contact_consent_version: string | null
  contact_consent_at: Date | string | null
  created_at: Date | string
  owner_alert_attempts: number
}

/**
 * Claims the alert and moves the row in-flight in ONE statement.
 *
 * This is the whole concurrency design. A caller that read the state and then
 * wrote it would have a window between the two in which a second caller read the
 * same state — two invocations, two emails, one request. A conditional UPDATE
 * that returns the row makes winning the claim and observing that you won the
 * same event, so exactly one caller proceeds.
 *
 * The attempt counter is incremented HERE rather than after the send returns,
 * for the same reason the lease exists: an attempt that never comes back must
 * still have cost something.
 *
 * `intent = 'implementation_assistance'` is part of the predicate, not a check
 * performed afterwards, so this can never claim — or mail an alert about — a
 * voice consultation row sharing the table.
 */
const CLAIM_ALERT = `UPDATE consultation_requests
      SET owner_alert_state = 'sending',
          owner_alert_attempts = owner_alert_attempts + 1,
          owner_alert_last_attempt_at = now(),
          updated_at = now()
    WHERE id = $1
      AND intent = 'implementation_assistance'
      AND owner_alert_state <> 'sent'
      AND owner_alert_attempts < $2
      AND (owner_alert_state <> 'sending'
           OR owner_alert_last_attempt_at IS NULL
           OR owner_alert_last_attempt_at < now() - make_interval(secs => $3::double precision))
  RETURNING id, email, notes, contact_consent_version, contact_consent_at,
            created_at, owner_alert_attempts`

function isoOf(value: Date | string | null): string {
  if (!value) return 'unknown'
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? 'unknown' : date.toISOString()
}

/** Where an operator opens the request. Trailing slash is this site's canonical form. */
function adminRequestUrl(requestId: string): string {
  const base = (process.env.NEXT_PUBLIC_SITE_URL ?? 'https://personalagents.com').replace(
    /\/+$/,
    '',
  )
  return `${base}/admin/requests/${requestId}/`
}

/**
 * The alert itself: the minimum a person needs in order to act.
 *
 * What is deliberately absent is as designed as what is present. The visitor's
 * free-text notes are unbounded text they authored, which may hold anything they
 * happened to paste — an account number, a password, a third party's details —
 * and an inbox is not where that belongs, is not access-controlled, and cannot
 * be redacted later. The session id is absent for the same reason one step
 * removed: it names the answers they gave the finder. Both stay behind the admin
 * sign-in, and the alert carries a link to them rather than a copy of them.
 *
 * What IS here is what makes the alert actionable without opening anything:
 * which request, who to reply to, what they agreed to, and when.
 */
function buildOwnerAlert(row: ClaimedRow): { subject: string; text: string } {
  return {
    subject: 'Someone asked for help implementing their recommendation',
    text:
      'A visitor finished the finder and asked for help implementing what it recommended.\n\n' +
      `Request:  ${row.id}\n` +
      `Received: ${isoOf(row.created_at)}\n` +
      `Reply to: ${row.email}\n` +
      `Consent:  ${row.contact_consent_version ?? 'none recorded'} (recorded ${isoOf(
        row.contact_consent_at,
      )})\n` +
      `Notes:    ${row.notes ? 'attached to the request' : 'none'}\n\n` +
      `Open it: ${adminRequestUrl(row.id)}\n\n` +
      'This alert is short on purpose. Anything the visitor wrote, and the answers they gave\n' +
      'the finder, stay behind the admin sign-in instead of travelling to an inbox.\n\n' +
      'They have been promised nothing. The acknowledgement they received says the setup\n' +
      'service is not open, that nothing is scheduled, and that no reply is guaranteed — so\n' +
      'there is no deadline here, only a person waiting to hear whether anything is possible.',
  }
}

/**
 * The predicate every terminal write carries.
 *
 * A terminal write belongs to ONE attempt, and may only land while that attempt
 * is still the one in flight. Matching on the id alone would let an attempt that
 * stalled past the lease, was superseded, and only then returned overwrite a
 * newer attempt's outcome — recording 'failed' over a delivery the provider
 * actually confirmed, and offering an operator a retry for an alert already
 * sent. That is currently unreachable because the send is bounded well under the
 * lease by the adapter's own timeout, but the reachability argument rests on a
 * hosting limit rather than on anything in this module, so the guard is written
 * down instead of assumed.
 */
const CLAIMED_ATTEMPT_GUARD = `AND intent = 'implementation_assistance'
        AND owner_alert_state = 'sending'`

/**
 * Records that there was nowhere to send, without consuming an attempt.
 *
 * A missing owner address is a configuration fact, not a delivery failure, and
 * burning the bounded attempts on it would mean that fixing the configuration
 * left a request that could no longer be alerted.
 *
 * Runs BEFORE anything has established that the id names a row, which is why it
 * carries the intent predicate and reports whether it matched. Without the
 * predicate it would stamp alert state onto a voice consultation sharing the
 * table — a row that was never owed an alert, whose 'not_requested' default
 * exists to say exactly that. Without the answer, a caller would have to report
 * 'nothing was sent and the request is still waiting' about a request that does
 * not exist, which is the same untrue statement this module exists to prevent.
 */
async function recordNothingToSendTo(requestId: string): Promise<boolean> {
  const row = await sqlOne<{ id: string }>(
    `UPDATE consultation_requests
        SET owner_alert_state = 'not_configured',
            owner_alert_last_attempt_at = now(),
            updated_at = now()
      WHERE id = $1
        AND intent = 'implementation_assistance'
    RETURNING id`,
    [requestId],
  )
  return row !== null
}

/**
 * Records that the PROVIDER had no credentials, after an attempt was consumed.
 *
 * The same state as `recordNothingToSendTo` writes and a different fact: this
 * one happened downstream of a won claim, so the row is known to exist and the
 * attempt is already spent. Guarded like the other terminal writes.
 */
async function recordProviderNotConfigured(
  requestId: string,
  emailSendId: string | null,
  attempt: number,
): Promise<void> {
  await sql(
    `UPDATE consultation_requests
        SET owner_alert_state = 'not_configured',
            owner_alert_email_send_id = COALESCE($2, owner_alert_email_send_id),
            owner_alert_last_attempt_at = now(),
            updated_at = now()
      WHERE id = $1
        ${CLAIMED_ATTEMPT_GUARD}
        AND owner_alert_attempts = $3`,
    [requestId, emailSendId, attempt],
  )
}

/**
 * Explains a claim that did not land, by reading the state that refused it.
 *
 * Order matters: 'sent' and 'sending' describe what the row IS, and are answered
 * before the attempt bound, so a request that has already been announced is
 * never reported as exhausted.
 */
async function explainRefusedClaim(requestId: string): Promise<OwnerAlertOutcome> {
  const current = await sqlOne<{
    owner_alert_state: OwnerAlertState
    owner_alert_attempts: number
  }>(
    `SELECT owner_alert_state, owner_alert_attempts
       FROM consultation_requests
      WHERE id = $1
        AND intent = 'implementation_assistance'`,
    [requestId],
  )

  if (!current) return { ok: false, code: 'unknown_request' }
  if (current.owner_alert_state === 'sent') return { ok: true, code: 'already_sent' }
  if (current.owner_alert_state === 'sending') return { ok: false, code: 'in_flight' }
  if (current.owner_alert_attempts >= MAX_OWNER_ALERT_ATTEMPTS) {
    return { ok: false, code: 'attempts_exhausted' }
  }
  if (current.owner_alert_state === 'not_configured') return { ok: false, code: 'not_configured' }

  // Claimable state, refused claim: another caller took it between the UPDATE
  // and this read. Standing down is correct — that caller is sending.
  return { ok: false, code: 'in_flight' }
}

/**
 * Tells the owner that one implementation-assistance request exists.
 *
 * Safe to call more than once for the same request: the claim suppresses a
 * duplicate alert, and the per-attempt dedupe key means a retry of a genuinely
 * failed attempt is still able to send while a retry of the SAME attempt is a
 * no-op at the adapter.
 *
 * Never throws. The visitor's request is already committed, and an alerting
 * problem may not be allowed to surface as a failed submission.
 */
export async function notifyOwnerOfAssistanceRequest(
  requestId: string,
): Promise<OwnerAlertOutcome> {
  // Before any I/O: a name that is not an id names nothing, and there is no
  // query worth running to discover that.
  if (!Uuid.safeParse(requestId).success) return { ok: false, code: 'unknown_request' }

  try {
    const owner = ownerAlertEmail()
    if (!owner) {
      // Whether the request exists is a fact about the database; whether an
      // alert can be sent is a deployment setting. The second may not change
      // the answer to the first, so an id that names no assistance request is
      // reported as unknown here exactly as it is when an owner IS configured.
      const exists = await recordNothingToSendTo(requestId)
      return exists ? { ok: false, code: 'not_configured' } : { ok: false, code: 'unknown_request' }
    }

    const claimed = await sqlOne<ClaimedRow>(CLAIM_ALERT, [
      requestId,
      MAX_OWNER_ALERT_ATTEMPTS,
      OWNER_ALERT_LEASE_SECONDS,
    ])
    if (!claimed) return await explainRefusedClaim(requestId)

    const message = buildOwnerAlert(claimed)
    const sent = await sendEmail({
      to: owner,
      subject: message.subject,
      text: message.text,
      template: 'owner_assistance_alert',
      // Per ATTEMPT, not per request. A single key for the life of the request
      // would make the adapter treat the retry of a failed attempt as an
      // already-handled send and return 'deduped' forever, which would record
      // 'sent' for a message that never went out — a delivery the provider
      // never confirmed, written down as one it did.
      dedupeKey: `owner_alert:${requestId}:${claimed.owner_alert_attempts}`,
    })

    if (sent.ok) {
      await sql(
        `UPDATE consultation_requests
            SET owner_alert_state = 'sent',
                owner_alert_email_send_id = $2,
                owner_alert_error = NULL,
                updated_at = now()
          WHERE id = $1
            ${CLAIMED_ATTEMPT_GUARD}
            AND owner_alert_attempts = $3`,
        [requestId, sent.emailSendId, claimed.owner_alert_attempts],
      )
      // 'deduped' means this exact attempt's message was already accepted. The
      // owner has it; saying 'sent' again would claim a second notification.
      return { ok: true, code: sent.code === 'deduped' ? 'already_sent' : 'sent' }
    }

    if (sent.code === 'not_configured') {
      await recordProviderNotConfigured(requestId, sent.emailSendId, claimed.owner_alert_attempts)
      return { ok: false, code: 'not_configured' }
    }

    await sql(
      `UPDATE consultation_requests
          SET owner_alert_state = 'failed',
              owner_alert_email_send_id = $2,
              owner_alert_error = $3,
              updated_at = now()
        WHERE id = $1
          ${CLAIMED_ATTEMPT_GUARD}
          AND owner_alert_attempts = $4`,
      [
        requestId,
        sent.emailSendId,
        (sent.code === 'rejected' ? `HTTP ${sent.status}: ${sent.error}` : sent.error).slice(
          0,
          MAX_STORED_ERROR_CHARS,
        ),
        claimed.owner_alert_attempts,
      ],
    )
    return { ok: false, code: 'provider_failed' }
  } catch (error) {
    // Logged in full server-side; the caller learns only that alerting did not
    // complete, so a database credential or a provider hostname cannot travel
    // out through a return value.
    console.error('[owner-alert] alerting failed', error)
    return { ok: false, code: 'error' }
  }
}

// ---------------------------------------------------------------------------
// The operator queue
// ---------------------------------------------------------------------------

export type ImplementationRequest = {
  id: string
  sessionId: string | null
  email: string
  status: string
  notes: string | null
  contactConsentVersion: string | null
  contactConsentAt: Date | null
  createdAt: Date
  ownerAlertState: OwnerAlertState
  ownerAlertAttempts: number
  ownerAlertLastAttemptAt: Date | null
  ownerAlertError: string | null
}

type RequestDbRow = {
  id: string
  session_id: string | null
  email: string
  status: string
  notes: string | null
  contact_consent_version: string | null
  contact_consent_at: Date | null
  created_at: Date
  owner_alert_state: OwnerAlertState
  owner_alert_attempts: number
  owner_alert_last_attempt_at: Date | null
  owner_alert_error: string | null
}

const REQUEST_COLUMNS = `id, session_id, email, status, notes, contact_consent_version,
          contact_consent_at, created_at, owner_alert_state, owner_alert_attempts,
          owner_alert_last_attempt_at, owner_alert_error`

function toRequest(row: RequestDbRow): ImplementationRequest {
  return {
    id: row.id,
    sessionId: row.session_id,
    email: row.email,
    status: row.status,
    notes: row.notes,
    contactConsentVersion: row.contact_consent_version,
    contactConsentAt: row.contact_consent_at,
    createdAt: row.created_at,
    ownerAlertState: row.owner_alert_state,
    ownerAlertAttempts: row.owner_alert_attempts,
    ownerAlertLastAttemptAt: row.owner_alert_last_attempt_at,
    ownerAlertError: row.owner_alert_error,
  }
}

/** Keeps a caller — or a query string — from asking for the whole table. */
function boundedLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 50
  return Math.min(Math.max(Math.trunc(limit), 1), 200)
}

/**
 * The requests an operator has to work, newest first.
 *
 * A read failure is deliberately NOT swallowed into an empty array. An empty
 * queue and an unreadable queue look identical on screen, and the second one is
 * the one where somebody is waiting and nobody knows. The page catches this and
 * says the queue could not be read.
 */
export async function listImplementationRequests(limit = 50): Promise<ImplementationRequest[]> {
  const rows = await sql<RequestDbRow>(
    `SELECT ${REQUEST_COLUMNS}
       FROM consultation_requests
      WHERE intent = 'implementation_assistance'
      ORDER BY created_at DESC
      LIMIT $1`,
    [boundedLimit(limit)],
  )
  return rows.map(toRequest)
}

/** One request, or null. Same rule as the list: a read failure is not an absence. */
export async function getImplementationRequest(
  requestId: string,
): Promise<ImplementationRequest | null> {
  if (!Uuid.safeParse(requestId).success) return null

  const row = await sqlOne<RequestDbRow>(
    `SELECT ${REQUEST_COLUMNS}
       FROM consultation_requests
      WHERE id = $1
        AND intent = 'implementation_assistance'`,
    [requestId],
  )
  return row ? toRequest(row) : null
}
