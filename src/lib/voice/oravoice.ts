/**
 * Oravoice.ai voice adapter — feature-flagged OFF.
 *
 * `voiceEnabled()` (src/lib/env.ts) requires an explicit
 * `NEXT_PUBLIC_VOICE_ENABLED === 'true'` opt-in AND all three Oravoice
 * secrets present. Every exported function here checks it FIRST, before
 * building a request body, before touching `fetch` — the check does not live
 * only in a caller or a UI toggle, because a call site that forgets its own
 * check would otherwise reach the network anyway. This file's job is that
 * "voice is off" is actually true regardless of what calls it, not just true
 * by convention. Ship the code path complete; keep it off.
 *
 * Sends over the Oravoice HTTPS API using only the built-in `fetch` — no SDK
 * dependency (see docs/DEPENDENCY-DECISIONS.md). This module makes no
 * model-provider API call: it starts a call and passes it a brief built from
 * already-verified facts, it does not generate anything from a model.
 *
 * `buildVoiceBrief` accepts only `PublishableClaim[]` — the exact output type
 * of `publishableClaims()` in src/lib/evidence/publication.ts, which is the
 * one function that applies the full publication gate (approved, unexpired,
 * unwithdrawn, non-conflicting, platform published). An unapproved,
 * expired, withdrawn, or conflicting claim reaching a voice brief and being
 * spoken to a caller by an AI agent is the same violation as that same claim
 * reaching a public page — IMPLEMENTATION-AMENDMENT-2026-08-05.md rule 9
 * ("no unsupported public statement, ever") draws no distinction between
 * spoken and written output. Requiring `PublishableClaim[]` as the input type
 * means a caller cannot pass an unfiltered claim row here without a type
 * error at the call site pointing at exactly what was skipped.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { voiceEnabled } from '../env'
import type { PublishableClaim } from '../evidence/publication'

const ORAVOICE_CALLS_URL = 'https://api.oravoice.ai/v1/calls'
const REQUEST_TIMEOUT_MS = 10_000

// ---------------------------------------------------------------------------
// Brief construction
// ---------------------------------------------------------------------------

export type VoiceBriefFact = {
  attribute: string
  statement: string
  sourceUrl: string
}

export type VoiceBrief = {
  platformId: string
  facts: VoiceBriefFact[]
}

/**
 * Builds a spoken-call brief for one platform, strictly from claims that have
 * already cleared `publishableClaims()`. See the module comment: this is the
 * enforcement point that keeps an unapproved claim out of a voice call.
 */
export function buildVoiceBrief(
  platformId: string,
  claims: readonly PublishableClaim[],
): VoiceBrief {
  return {
    platformId,
    facts: claims
      .filter((claim) => claim.platformId === platformId)
      .map((claim) => ({
        attribute: claim.attribute,
        statement: claim.statement,
        sourceUrl: claim.sourceUrl,
      })),
  }
}

// ---------------------------------------------------------------------------
// Outbound calls
// ---------------------------------------------------------------------------

export type StartCallInput = {
  toE164: string
  brief: VoiceBrief
  /** Passed through as the provider's idempotency key, same purpose as email's dedupeKey. */
  dedupeKey: string
}

export type StartCallResult =
  | { ok: false; code: 'voice_disabled' }
  | { ok: true; code: 'started'; providerCallId: string }
  | { ok: false; code: 'rejected'; status: number; error: string }
  | { ok: false; code: 'failed'; error: string }

/**
 * Starts an outbound Oravoice call. Returns `{ ok: false, code:
 * 'voice_disabled' }` — making no network request at all — unless
 * `voiceEnabled()` is true. This is the one function in the codebase that
 * would place a phone call, so it is the one place this check is not
 * optional.
 */
export async function startOutboundCall(input: StartCallInput): Promise<StartCallResult> {
  if (!voiceEnabled()) return { ok: false, code: 'voice_disabled' }

  // voiceEnabled() already proved these three are set.
  const apiKey = process.env.ORAVOICE_API_KEY as string
  const agentId = process.env.ORAVOICE_AGENT_ID as string

  try {
    const response = await fetch(ORAVOICE_CALLS_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        agent_id: agentId,
        to: input.toE164,
        metadata: input.brief,
        idempotency_key: input.dedupeKey,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    if (response.ok) {
      const body = (await response.json().catch(() => ({}))) as { id?: string }
      return { ok: true, code: 'started', providerCallId: body.id ?? '' }
    }

    const errorText = (await response.text().catch(() => response.statusText)).slice(0, 2000)
    if (response.status >= 500) {
      return { ok: false, code: 'failed', error: errorText }
    }
    return { ok: false, code: 'rejected', status: response.status, error: errorText }
  } catch (error) {
    return { ok: false, code: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

/**
 * Verifies an Oravoice webhook request signature: HMAC-SHA256 of the raw
 * request body, hex-encoded, keyed by `ORAVOICE_WEBHOOK_SECRET`.
 *
 * Same constant-time rule as `verifyWebhookSignature` in
 * src/lib/email/emailit.ts: `timingSafeEqual` instead of `===` because a
 * plain string comparison leaks how many leading bytes matched through
 * response timing, and a wrong-length signature is treated as "does not
 * match" rather than left to throw, so a caller cannot accidentally let a
 * thrown error be mistaken for an unverified-but-accepted request.
 */
export function verifyOravoiceWebhookSignature(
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
