/**
 * What a visitor may ask for after the finder has answered them.
 *
 * Two intents, deliberately kept apart:
 *
 *   - `requestRecommendationSummary` emails the shortlist they were already
 *     shown. It is assembled from the stored session plus claims that are
 *     publishable *right now* — never from a model, never from the finder
 *     re-running, never from a claim that has since been withdrawn.
 *   - `requestImplementationAssistance` records that they would like help
 *     implementing it. It promises nothing: /setup/ says the service is not
 *     selling yet, and this module must not contradict that page.
 *
 * Neither accepts a session UUID on its own. A recommendation session is
 * created by an anonymous GET, so there is no account to check ownership
 * against; ownership is proved instead with a 256-bit token issued alongside
 * the session and held only by the browser that ran the finder. A UUID is a
 * name, not a secret — anything that acted on one alone would let a stranger
 * mail someone else's shortlist, or attach a contact request to a session that
 * was never theirs.
 *
 * Nothing here calls a model API, and nothing here may report delivery that
 * the provider did not confirm.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { notifyOwnerOfAssistanceRequest } from '../consultations/requests'
import { sql, sqlOne } from '../db'
import { sendEmail } from '../email/emailit'
import { checkRateLimit, subscribe } from '../email/subscriptions'
import { publishableClaims } from '../evidence/publication'
import { buildRecommendationSummary, type SummaryEvidence } from './summary-content'
import type { RecommendationResult } from './score'

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

/**
 * Versioned so that what a person agreed to can be reconstructed from the row
 * years later, instead of being inferred from whatever the checkbox says
 * today. Changing the wording means minting a new version, not editing these.
 */
export const SUMMARY_CONSENT_VERSION = 'summary-delivery-2026-08'
export const ASSISTANCE_CONSENT_VERSION = 'implementation-contact-2026-08'
export const MARKETING_CONSENT_VERSION = 'newsletter-2026-08'

// ---------------------------------------------------------------------------
// Shared validation and ownership
// ---------------------------------------------------------------------------

const Uuid = z.string().uuid()
const AccessToken = z.string().regex(/^[0-9a-f]{64}$/)
const Email = z.string().trim().min(3).max(320).email()

/** One submission window per client per intent: generous for a person, tight for a script. */
const REQUEST_LIMIT = 5
const REQUEST_WINDOW_SECONDS = 60 * 60

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

type SessionRow = {
  id: string
  rubric_version: string
  answers: unknown
  result: RecommendationResult
  created_at: Date
}

/**
 * Loads a session only for a caller that can present its token.
 *
 * Matching is on the token's hash, so the raw token never reaches the
 * database — the same rule the newsletter tokens follow. The query requires the
 * id *and* the hash *and* an unexpired capability, so a guessed or enumerated
 * UUID matches nothing.
 */
async function loadOwnedSession(
  sessionId: string,
  accessToken: string,
): Promise<SessionRow | null> {
  if (!Uuid.safeParse(sessionId).success) return null
  if (!AccessToken.safeParse(accessToken).success) return null

  return sqlOne<SessionRow>(
    `SELECT id, rubric_version, answers, result, created_at
       FROM recommendation_sessions
      WHERE id = $1
        AND access_token_sha256 = $2
        AND access_expires_at > now()`,
    [sessionId, sha256Hex(accessToken)],
  )
}

/**
 * Cheap rejections that must happen before any I/O: a filled honeypot (only a
 * script fills a field a person cannot see) and the rate limit.
 *
 * A honeypot hit is reported as `invalid`, not as a fake success. Telling a
 * caller "sent" when nothing was sent is a false statement about our own
 * behaviour, and this site does not make those even to a bot.
 */
type Gate = { ok: true } | { ok: false; code: 'invalid' | 'rate_limited' }

async function gate(honeypot: string, clientKey: string, bucket: string): Promise<Gate> {
  if (honeypot.trim() !== '') return { ok: false, code: 'invalid' }
  const allowed = await checkRateLimit(
    `${bucket}:${clientKey}`,
    REQUEST_LIMIT,
    REQUEST_WINDOW_SECONDS,
  )
  return allowed ? { ok: true } : { ok: false, code: 'rate_limited' }
}

// ---------------------------------------------------------------------------
// Emailed summary
// ---------------------------------------------------------------------------

const SummaryRequestSchema = z.object({
  sessionId: z.string(),
  accessToken: z.string(),
  email: Email,
  summaryConsent: z.boolean(),
  marketingOptIn: z.boolean(),
  honeypot: z.string().max(500),
  clientKey: z.string().max(200),
})
export type SummaryRequestInput = z.input<typeof SummaryRequestSchema>

export type SummaryRequestOutcome =
  | { ok: true; code: 'sent' | 'already_sent' }
  | {
      ok: false
      code:
        | 'invalid'
        | 'rate_limited'
        | 'not_authorised'
        | 'consent_required'
        | 'provider_failed'
        | 'provider_not_configured'
    }

/**
 * Emails a visitor the shortlist they were already shown.
 *
 * The order of the checks is the design: honeypot and rate limit before any
 * query, consent before any read of the session, ownership before anything is
 * written, and the provider last — so a refusal at any stage leaves no row, no
 * message, and nothing for a caller to learn from.
 */
export async function requestRecommendationSummary(
  rawInput: SummaryRequestInput,
): Promise<SummaryRequestOutcome> {
  const parsed = SummaryRequestSchema.safeParse(rawInput)
  if (!parsed.success) return { ok: false, code: 'invalid' }
  const input = parsed.data

  if (!input.summaryConsent) return { ok: false, code: 'consent_required' }

  const gated = await gate(input.honeypot, input.clientKey, 'recommendation_summary')
  if (!gated.ok) return { ok: false, code: gated.code }

  const session = await loadOwnedSession(input.sessionId, input.accessToken)
  if (!session) return { ok: false, code: 'not_authorised' }

  const email = input.email.toLowerCase()
  const consentAt = new Date()

  // ON CONFLICT DO UPDATE rather than DO NOTHING so the row always comes back:
  // a repeat submission must be able to read the original row (and therefore
  // reuse its id in the dedupe key) instead of silently inserting nothing and
  // then having nothing to act on. The update touches only `updated_at`, so a
  // retry cannot rewrite the consent that was originally recorded.
  const request = await sqlOne<{ id: string; status: string }>(
    `INSERT INTO recommendation_summary_requests
       (session_id, email, summary_consent_version, summary_consent_at,
        marketing_opt_in, marketing_consent_version, marketing_consent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (session_id, lower(email))
       DO UPDATE SET updated_at = now()
     RETURNING id, status`,
    [
      session.id,
      email,
      SUMMARY_CONSENT_VERSION,
      consentAt,
      input.marketingOptIn,
      input.marketingOptIn ? MARKETING_CONSENT_VERSION : null,
      input.marketingOptIn ? consentAt : null,
    ],
  )
  if (!request) throw new Error('recommendation_summary_requests insert returned no row')

  // Marketing is a separate list with its own double opt-in. It is reached
  // only through this branch, so an unchecked box cannot subscribe anyone by
  // way of the summary they actually asked for.
  if (input.marketingOptIn) {
    await subscribe(email, '/quiz/')
  }

  if (request.status === 'sent') return { ok: true, code: 'already_sent' }

  // Evidence is re-read at send time and the gate is applied again. A claim
  // that has expired, been withdrawn, or fallen into an open conflict since
  // the session was scored is simply absent here, and the summary names the
  // factor as withheld rather than repeating what the claim used to say.
  const claims = await publishableClaims()
  const evidence = new Map<string, SummaryEvidence>(
    claims.map((claim) => [
      claim.id,
      {
        claimId: claim.id,
        statement: claim.statement,
        sourceUrl: claim.sourceUrl,
        verifiedAt: claim.verifiedAt,
      },
    ]),
  )

  const summary = buildRecommendationSummary({
    sessionId: session.id,
    sessionCreatedAt: session.created_at,
    rubricVersion: session.rubric_version,
    result: session.result,
    publishableEvidence: evidence,
    generatedAt: new Date(),
  })

  const sent = await sendEmail({
    to: email,
    subject: summary.subject,
    text: summary.text,
    html: summary.html,
    template: 'recommendation_summary',
    // Fixed for the life of the request row, which is what makes a retry a
    // no-op at the adapter instead of a second message.
    dedupeKey: `recommendation_summary:${request.id}`,
  })

  if (sent.ok) {
    await sql(
      `UPDATE recommendation_summary_requests
          SET status = 'sent', email_send_id = $2, error = NULL, updated_at = now()
        WHERE id = $1`,
      [request.id, sent.emailSendId],
    )
    return { ok: true, code: sent.code === 'deduped' ? 'already_sent' : 'sent' }
  }

  if (sent.code === 'not_configured') {
    await sql(
      `UPDATE recommendation_summary_requests
          SET status = 'not_configured', email_send_id = $2, updated_at = now()
        WHERE id = $1`,
      [request.id, sent.emailSendId],
    )
    return { ok: false, code: 'provider_not_configured' }
  }

  await sql(
    `UPDATE recommendation_summary_requests
        SET status = 'failed', email_send_id = $2, error = $3, updated_at = now()
      WHERE id = $1`,
    [
      request.id,
      sent.emailSendId,
      sent.code === 'rejected' ? `HTTP ${sent.status}: ${sent.error}` : sent.error,
    ],
  )
  return { ok: false, code: 'provider_failed' }
}

// ---------------------------------------------------------------------------
// Implementation assistance
// ---------------------------------------------------------------------------

const AssistanceRequestSchema = z.object({
  sessionId: z.string(),
  accessToken: z.string(),
  email: Email,
  contactConsent: z.boolean(),
  notes: z.string().trim().max(2000).optional(),
  honeypot: z.string().max(500),
  clientKey: z.string().max(200),
})
export type AssistanceRequestInput = z.input<typeof AssistanceRequestSchema>

export type AssistanceRequestOutcome =
  | { ok: true; code: 'received' }
  | {
      ok: false
      code: 'invalid' | 'rate_limited' | 'not_authorised' | 'consent_required'
    }

/**
 * Records that a visitor would like help implementing the recommendation.
 *
 * Its own consent, deliberately: agreeing to be emailed one summary is not
 * agreeing to be contacted about a service, and reusing that permission here
 * would be helping ourselves to something nobody granted.
 *
 * The acknowledgement promises nothing. /setup/ states plainly that the
 * service is not selling yet, and an email implying a purchase, a booking, or
 * a guaranteed reply would make this site contradict its own page — which is
 * the failure mode the whole evidence model exists to prevent.
 */
export async function requestImplementationAssistance(
  rawInput: AssistanceRequestInput,
): Promise<AssistanceRequestOutcome> {
  const parsed = AssistanceRequestSchema.safeParse(rawInput)
  if (!parsed.success) return { ok: false, code: 'invalid' }
  const input = parsed.data

  if (!input.contactConsent) return { ok: false, code: 'consent_required' }

  const gated = await gate(input.honeypot, input.clientKey, 'implementation_assistance')
  if (!gated.ok) return { ok: false, code: gated.code }

  const session = await loadOwnedSession(input.sessionId, input.accessToken)
  if (!session) return { ok: false, code: 'not_authorised' }

  const email = input.email.toLowerCase()

  // `owner_alert_state = 'pending'` is written by the INSERT, not by the alert
  // that follows it. The row must record that an alert is OWED from the moment
  // it exists: if this request dies before `notifyOwnerOfAssistanceRequest`
  // runs — a killed invocation, a deploy mid-request — 'pending' is what the
  // operator queue reads to know somebody is waiting. The default is
  // 'not_requested' precisely so that only rows created here claim the debt.
  //
  // The conflict branch still touches only `updated_at`. A repeat submission
  // must not reset an alert that has already been sent (or exhausted its
  // attempts) back to owed, which would mail the owner about the same request
  // a second time.
  const request = await sqlOne<{ id: string; status: string }>(
    `INSERT INTO consultation_requests
       (session_id, email, channel, intent, notes, contact_consent_version, contact_consent_at,
        owner_alert_state)
     VALUES ($1, $2, 'email', $3, $4, $5, $6, 'pending')
     ON CONFLICT (session_id, lower(email))
       WHERE intent = 'implementation_assistance' AND session_id IS NOT NULL
       DO UPDATE SET updated_at = now()
     RETURNING id, status`,
    [
      session.id,
      email,
      'implementation_assistance',
      input.notes ?? null,
      ASSISTANCE_CONSENT_VERSION,
      new Date(),
    ],
  )
  if (!request) throw new Error('consultation_requests insert returned no row')

  await sendEmail({
    to: email,
    subject: 'We have your note about implementation help',
    text:
      'You asked about help implementing the shortlist the finder gave you, and that request ' +
      'is now recorded against your session.\n\n' +
      'To be straight with you about what this is: the setup service is not open yet, there ' +
      'is nothing to pay for, and nothing has been reserved or scheduled. We cannot promise ' +
      'when — or whether — someone will be in touch about it.\n\n' +
      'You will not be added to any mailing list because of this note. If you would rather we ' +
      'did not hold it at all, reply and say so and it will be removed.',
    template: 'implementation_assistance_ack',
    dedupeKey: `implementation_assistance_ack:${request.id}`,
  })

  // Telling the owner is a separate message to a separate person, deliberately
  // sent after the visitor's acknowledgement rather than instead of it: the
  // visitor is owed confirmation that their request landed whether or not the
  // owner's alert gets through.
  //
  // Awaited, not fired and forgotten. A promise left running when a serverless
  // invocation returns is a promise that gets killed, which is exactly how a
  // request ends up committed and unannounced — the defect this alert exists to
  // remove. It never throws, and its outcome is recorded on the request row.
  //
  // Its outcome deliberately does NOT change what the visitor is told. Their
  // request IS received — it is committed, and the operator queue shows it as
  // owed an alert regardless — so reporting a failure here would be a false
  // statement about their submission, and would invite them to submit again and
  // create a second record of the same request.
  const alert = await notifyOwnerOfAssistanceRequest(request.id)
  if (!alert.ok) {
    console.error('[assistance] owner was not alerted', {
      requestId: request.id,
      code: alert.code,
    })
  }

  return { ok: true, code: 'received' }
}
