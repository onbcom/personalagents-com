'use server'

/**
 * The manual consultation import.
 *
 * This is the ONLY write path into `voice_consultations`, and that is a
 * deliberate design choice rather than a stage of one. VoiceGenie documents no
 * signature for its post-call webhook (see @/lib/voice/voicegenie.ts), so an
 * unsigned public POST is anonymous internet traffic and may not create a
 * record that carries someone's consent, their phone number, and a transcript
 * of what they said. Until an authenticated pull is wired up, an operator
 * pasting a payload they retrieved themselves is the honest way in: the actor
 * is known, the action is audited, and nothing on the public internet can
 * reach it.
 *
 * The action itself decides `ingestSource`. A payload that named its own
 * provenance could claim to be an authenticated pull when it was a paste, which
 * would make the one field that says how much to trust a record forgeable by
 * the record.
 *
 * Nothing here calls VoiceGenie, and nothing here calls a model. All it does is
 * bound and parse untrusted text and hand it to the recording service.
 */
import { revalidatePath } from 'next/cache'
import { requireOperator } from '@/lib/session'
import { recordVoiceConsultation } from '@/lib/voice/consultations'
import { MAX_IMPORT_BYTES } from './limits'

export type ActionState = { ok: boolean; message: string }

/**
 * Imports one completed consultation from a payload an operator retrieved from
 * the provider by hand.
 *
 * Every outcome is reported as what it actually was. A refusal names its code
 * so an operator can tell a stale release from a rejected answer, and a
 * recorded call that could not be emailed says so rather than implying
 * delivery — the same rule the rest of this codebase follows about never
 * reporting a send the provider did not confirm.
 */
export async function importVoiceConsultationAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  let actorId: string
  try {
    const operator = await requireOperator()
    actorId = operator.id
  } catch {
    return { ok: false, message: 'Not authorised.' }
  }

  const raw = form.get('payload')
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, message: 'Paste the consultation payload to import.' }
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_IMPORT_BYTES) {
    return {
      ok: false,
      message: `That payload is too large to import (limit ${MAX_IMPORT_BYTES} bytes).`,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, message: 'That is not readable JSON, so nothing was imported.' }
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, message: 'The payload must be a JSON object.' }
  }

  const payload = parsed as {
    provenance?: Record<string, unknown>
    consent?: unknown
    intake?: unknown
    email?: unknown
  }

  const outcome = await recordVoiceConsultation({
    actorId,
    provenance: {
      ...(payload.provenance ?? {}),
      // Decided here, never read from the payload — see the module comment.
      ingestSource: 'manual_import',
    },
    consent: payload.consent,
    intake: payload.intake as never,
    email: typeof payload.email === 'string' ? payload.email : null,
  })

  revalidatePath('/admin/consultations/')

  if (!outcome.ok) {
    return { ok: false, message: `Nothing was recorded (${outcome.code}): ${outcome.detail}` }
  }

  revalidatePath(`/admin/consultations/${outcome.consultationId}/`)

  const recommendation = outcome.recommendationSessionId
    ? `Recommendation session ${outcome.recommendationSessionId}.`
    : 'No recommendation session was produced.'
  const warnings = outcome.warnings.length > 0 ? ` Warnings: ${outcome.warnings.join(' ')}` : ''

  return {
    ok: true,
    message:
      `${outcome.code === 'already_recorded' ? 'This call was already recorded' : 'Recorded'} ` +
      `as ${outcome.consultationId}. ${recommendation} ` +
      `Summary email state: ${outcome.emailState}.${warnings}`,
  }
}
