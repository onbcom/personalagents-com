/**
 * VoiceGenie.ai voice adapter — feature-flagged OFF.
 *
 * Replaces the previous Oravoice adapter. SPEC.md rev 2.3 selects VoiceGenie.ai
 * for the V1 consultation, and IMPLEMENTATION-AMENDMENT-2026-08-05.md rule 7
 * names it a required provider with no substitutions.
 *
 * `voiceEnabled()` (src/lib/env.ts) requires an explicit
 * `NEXT_PUBLIC_VOICE_ENABLED === 'true'` opt-in AND all three VoiceGenie
 * credentials present. Every exported network function checks it FIRST, before
 * building a request body, before touching `fetch` — the check does not live
 * only in a caller or a UI toggle, because a call site that forgets its own
 * check would otherwise reach the network anyway. This file's job is that
 * "voice is off" is actually true regardless of what calls it, not just true
 * by convention. Ship the code path complete; keep it off.
 *
 * Called over the documented VoiceGenie HTTPS contract using only the built-in
 * `fetch` — no SDK dependency (see docs/DEPENDENCY-DECISIONS.md). This module
 * makes no model-provider API call.
 *
 * Three provider differences from the Oravoice adapter are load-bearing, not
 * cosmetic, and each is the reason a piece of code below looks the way it does:
 *
 *   1. AUTH IS IN THE BODY. VoiceGenie authenticates "via HTTPS payload":
 *      `apiKey` and `workspaceId` are JSON fields, not an Authorization
 *      header. `authHeaderIsNotUsed` is asserted in the tests so a future
 *      refactor cannot quietly reintroduce a bearer header that VoiceGenie
 *      would ignore while the key sat in a log-prone place.
 *
 *   2. THERE IS NO CALL ID. VoiceGenie's documented retrieval endpoint
 *      (`callAnalysisOrStatus`) is keyed by `campaignId` + `customerNumber`,
 *      not by a call identifier, and the success-response schema is not
 *      documented. So `startOutboundCall` returns the correlation pair it will
 *      actually need later rather than inventing a `providerCallId` field
 *      from an undocumented response body.
 *
 *   3. THE WEBHOOK IS UNSIGNED. See `parseVoiceGenieWebhook`.
 *
 * Facts are NOT shipped in the call payload. Under SPEC §14.3/§14.4 the
 * assistant speaks only from the approved, versioned knowledge release loaded
 * into VoiceGenie's knowledge base ahead of the call ("closed-book"), so
 * `buildVoiceBrief` builds that release, and the per-call payload carries only
 * dynamic-personalisation variables. Sending facts as call metadata would be a
 * second, unreviewed path for a statement to reach a caller.
 *
 * `buildVoiceBrief` accepts only `PublishableClaim[]` — the exact output type
 * of `publishableClaims()` in src/lib/evidence/publication.ts, which is the
 * one function that applies the full publication gate (approved, unexpired,
 * unwithdrawn, non-conflicting, platform published). An unapproved, expired,
 * withdrawn, or conflicting claim reaching a voice brief and being spoken to a
 * caller by an AI agent is the same violation as that same claim reaching a
 * public page — IMPLEMENTATION-AMENDMENT-2026-08-05.md rule 9 ("no unsupported
 * public statement, ever") draws no distinction between spoken and written
 * output. Requiring `PublishableClaim[]` as the input type means a caller
 * cannot pass an unfiltered claim row here without a type error at the call
 * site pointing at exactly what was skipped.
 */
import { z } from 'zod'
import { voiceEnabled } from '../env'
import type { PublishableClaim } from '../evidence/publication'

const VOICEGENIE_API_BASE = 'https://core-saas.voicegenie.ai/api/v1/publicRestApiActions'
const PLACE_CALL_URL = `${VOICEGENIE_API_BASE}/placeCall`
const CALL_ANALYSIS_URL = `${VOICEGENIE_API_BASE}/callAnalysisOrStatus`
const REQUEST_TIMEOUT_MS = 10_000

/**
 * VoiceGenie rejects a number containing "spaces, hyphens, braces or any other
 * chars" and requires a leading country code with `+`. Validating here means a
 * malformed number costs zero provider calls and cannot be misread later as a
 * provider-side rejection.
 */
const BARE_E164 = /^\+[1-9]\d{6,14}$/

// ---------------------------------------------------------------------------
// Knowledge release (brief) construction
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
 * Builds the approved knowledge content for one platform, strictly from claims
 * that have already cleared `publishableClaims()`. See the module comment:
 * this is the enforcement point that keeps an unapproved claim out of anything
 * the assistant can say.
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
// Provider-neutral post-call intake
// ---------------------------------------------------------------------------

/**
 * What the rest of the application is allowed to see of a completed call.
 *
 * SPEC §14.10 requires "a VoiceProviderAdapter so VoiceGenie.ai-specific
 * payloads do not leak into recommendation logic". This type is that boundary:
 * VoiceGenie's PascalCase fields stop here, and the deterministic
 * recommendation path downstream consumes only these names.
 *
 * Everything in it is CALLER-SUPPLIED INPUT, never evidence. Nothing here may
 * become a published claim without going through the normal intake → claim →
 * source → approval pipeline.
 */
export type VoiceConsultationIntake = {
  phoneNumber: string | null
  transcript: string | null
  durationSeconds: number | null
  informationGathered: string | null
  answers: { question: string; answer: string }[]
}

/**
 * The documented post-call payload. VoiceGenie's docs give field names and
 * purposes but not formal types, so every field is optional and the numeric
 * duration is accepted as either a number or a numeric string. Unknown extra
 * keys are allowed through the schema and then dropped by normalisation —
 * a provider adding a field must not turn into a runtime rejection.
 */
const VoiceGeniePayload = z.looseObject({
  Transcript: z.string().optional(),
  PhoneNumber: z.string().optional(),
  CustomerSpecificData: z.unknown().optional(),
  Duration: z.union([z.number(), z.string()]).optional(),
  InformationGathered: z.string().optional(),
  AnswersToQuestion: z.record(z.string(), z.unknown()).optional(),
})

function toDurationSeconds(raw: number | string | undefined): number | null {
  if (raw === undefined) return null
  const parsed = typeof raw === 'number' ? raw : Number.parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Answers arrive as an object of question key → answer. Non-string answers are
 * DROPPED rather than stringified: an answer that is not text is a payload we
 * do not understand, and `String({})` would silently feed "[object Object]"
 * into the recommendation input as though a caller had said it.
 */
function toAnswers(raw: Record<string, unknown> | undefined): { question: string; answer: string }[] {
  if (!raw) return []
  return Object.entries(raw)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([question, answer]) => ({ question, answer }))
}

function normalise(payload: z.infer<typeof VoiceGeniePayload>): VoiceConsultationIntake {
  return {
    phoneNumber: payload.PhoneNumber ?? null,
    transcript: payload.Transcript ?? null,
    durationSeconds: toDurationSeconds(payload.Duration),
    informationGathered: payload.InformationGathered ?? null,
    answers: toAnswers(payload.AnswersToQuestion),
  }
}

export type ParseWebhookResult =
  | { ok: true; intake: VoiceConsultationIntake }
  | { ok: false; code: 'invalid_payload' }

/**
 * Parses a VoiceGenie post-call webhook body into provider-neutral intake.
 *
 * THIS FUNCTION DOES NOT AUTHENTICATE THE REQUEST, AND IT CANNOT.
 *
 * The Oravoice adapter this replaces verified an HMAC-SHA256 signature against
 * `ORAVOICE_WEBHOOK_SECRET`. VoiceGenie documents no equivalent: its published
 * webhook page specifies the payload and the POST method only — no signature
 * header, algorithm, shared secret, timestamp, or replay window — and SPEC
 * Appendix D accordingly defines no `VOICEGENIE_WEBHOOK_SECRET`. Writing a
 * `verifyVoiceGenieWebhookSignature` here would mean inventing a vendor
 * protocol and shipping a function whose name asserts a guarantee it does not
 * provide, which is worse than having none.
 *
 * So the caller must treat the result as anonymous, unauthenticated input from
 * the public internet: rate-limit it, never let it mutate claims or evidence,
 * and prefer `getCallAnalysis()` — an authenticated request PersonalAgents.com
 * initiates — as the trusted retrieval path. This gap is a named Phase 0
 * blocker, not a resolved design.
 */
export function parseVoiceGenieWebhook(payload: unknown): ParseWebhookResult {
  const parsed = VoiceGeniePayload.safeParse(payload)
  if (!parsed.success) return { ok: false, code: 'invalid_payload' }
  return { ok: true, intake: normalise(parsed.data) }
}

// ---------------------------------------------------------------------------
// Outbound calls
// ---------------------------------------------------------------------------

export type StartCallInput = {
  toE164: string
  brief: VoiceBrief
}

export type StartCallResult =
  | { ok: false; code: 'voice_disabled' }
  | { ok: false; code: 'invalid_number' }
  | { ok: true; code: 'started'; campaignId: string; customerNumber: string }
  | { ok: false; code: 'rejected'; status: number; error: string }
  | { ok: false; code: 'failed'; error: string }

/** Credentials live in the body for every VoiceGenie endpoint. */
function credentials(): { apiKey: string; workspaceId: string; campaignId: string } {
  // voiceEnabled() already proved these three are set.
  return {
    apiKey: process.env.VOICEGENIE_API_KEY as string,
    workspaceId: process.env.VOICEGENIE_WORKSPACE_ID as string,
    campaignId: process.env.VOICEGENIE_CAMPAIGN_ID as string,
  }
}

async function readError(response: { text: () => Promise<string>; statusText: string }): Promise<string> {
  return (await response.text().catch(() => response.statusText)).slice(0, 2000)
}

/**
 * Places an outbound VoiceGenie call. Returns `{ ok: false, code:
 * 'voice_disabled' }` — making no network request at all — unless
 * `voiceEnabled()` is true. This is the one function in the codebase that
 * would place a phone call, so it is the one place this check is not optional.
 *
 * Returns the `campaignId`/`customerNumber` pair rather than a call id because
 * that pair is what `getCallAnalysis()` needs; see module comment note 2.
 */
export async function startOutboundCall(input: StartCallInput): Promise<StartCallResult> {
  if (!voiceEnabled()) return { ok: false, code: 'voice_disabled' }
  if (!BARE_E164.test(input.toE164)) return { ok: false, code: 'invalid_number' }

  const { apiKey, workspaceId, campaignId } = credentials()

  try {
    const response = await fetch(PLACE_CALL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiKey,
        workspaceId,
        campaignId,
        customerNumber: input.toE164,
        // Dynamic-personalisation variables only — never spoken facts.
        customerInformation: { platformId: input.brief.platformId },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    if (response.ok) {
      return { ok: true, code: 'started', campaignId, customerNumber: input.toE164 }
    }

    const error = await readError(response)
    if (response.status >= 500) return { ok: false, code: 'failed', error }
    return { ok: false, code: 'rejected', status: response.status, error }
  } catch (error) {
    return { ok: false, code: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// Post-call retrieval
// ---------------------------------------------------------------------------

export type GetCallAnalysisInput = {
  customerNumber: string
  /** VoiceGenie's documented actions for this endpoint. */
  action?: 'analysis' | 'status'
}

export type GetCallAnalysisResult =
  | { ok: false; code: 'voice_disabled' }
  | { ok: true; code: 'retrieved'; intake: VoiceConsultationIntake }
  | { ok: false; code: 'unreadable' }
  | { ok: false; code: 'rejected'; status: number; error: string }
  | { ok: false; code: 'failed'; error: string }

/**
 * Retrieves post-call analysis or status for one caller.
 *
 * This is the authenticated pull that SPEC §14.10 names alongside the webhook,
 * and — because PersonalAgents.com initiates it and VoiceGenie authenticates
 * it — it is the trustworthy half of that pair. Prefer it over the unsigned
 * webhook wherever the deterministic recommendation depends on the answers.
 */
export async function getCallAnalysis(input: GetCallAnalysisInput): Promise<GetCallAnalysisResult> {
  if (!voiceEnabled()) return { ok: false, code: 'voice_disabled' }

  const { apiKey, workspaceId, campaignId } = credentials()

  try {
    const response = await fetch(CALL_ANALYSIS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiKey,
        workspaceId,
        campaignId,
        customerNumber: input.customerNumber,
        action: input.action ?? 'analysis',
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    if (!response.ok) {
      const error = await readError(response)
      if (response.status >= 500) return { ok: false, code: 'failed', error }
      return { ok: false, code: 'rejected', status: response.status, error }
    }

    const body = await response.json().catch(() => undefined)
    const parsed = VoiceGeniePayload.safeParse(body)
    if (!parsed.success) return { ok: false, code: 'unreadable' }

    return { ok: true, code: 'retrieved', intake: normalise(parsed.data) }
  } catch (error) {
    return { ok: false, code: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}
