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
import { recordVoiceConsultation, redactConsultation } from '@/lib/voice/consultations'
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

/**
 * Irreversibly clears what one consultation held about the caller.
 *
 * `requireOperator()` runs before a single field of the form is read, which is
 * the same ordering the admin pages use and for the same reason: a server
 * action is a POST endpoint, the page that rendered the button does not protect
 * it, and an unauthorised request must be turned away before it can name a
 * record — let alone one holding a transcript. The ordering is asserted in
 * tests/unit/voice-consultation-actions.test.ts rather than left to review.
 *
 * The explicit confirmation is checked here as well as marked `required` in the
 * markup, because a `required` attribute is a courtesy to a browser and not a
 * constraint on a POST. Redaction cannot be undone, so an unconfirmed request
 * is refused rather than interpreted as intent.
 *
 * Every outcome is reported as what it was. An already-redacted record says so
 * instead of claiming a redaction this click did not perform, and a refusal
 * carries its code — the same honesty rule the import above follows about never
 * reporting a delivery the provider did not confirm.
 */
export async function redactConsultationAction(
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

  const consultationId = form.get('consultationId')
  if (typeof consultationId !== 'string' || consultationId.trim() === '') {
    return { ok: false, message: 'No consultation was named, so nothing was redacted.' }
  }
  if (form.get('confirm') !== 'on') {
    return {
      ok: false,
      message: 'Redaction cannot be undone. Confirm it explicitly before it will run.',
    }
  }

  const outcome = await redactConsultation({ consultationId, actorId })

  revalidatePath('/admin/consultations/')
  revalidatePath(`/admin/consultations/${consultationId}/`)

  if (!outcome.ok) {
    return { ok: false, message: `Nothing was redacted (${outcome.code}): ${outcome.detail}` }
  }

  if (outcome.code === 'already_redacted') {
    return {
      ok: true,
      message:
        'This consultation was already redacted, so nothing changed. What remains is the ' +
        'consent, provenance and recommendation record.',
    }
  }

  const cleared =
    outcome.clearedFields.length > 0 ? outcome.clearedFields.join(', ') : 'nothing was being held'

  return {
    ok: true,
    message:
      `Redacted. Cleared: ${cleared}. The consent decisions, the provenance of the record and ` +
      'the recommendation session it produced are retained for accountability.',
  }
}
