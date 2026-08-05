/**
 * The durable half of post-call consultation processing.
 *
 * One completed call becomes one row in `voice_consultations`
 * (migrations/0011_voice_consultations.sql), one recommendation session
 * produced by the SAME deterministic service the web finder uses, and — only
 * where a summary was consented to and an address validated — one email built
 * by the SAME deterministic summary builder. Nothing about this path is
 * voice-specific except where the answers came from.
 *
 * That sameness is the point. A caller and a visitor who state the same
 * preferences get the same ranking, from the same code, recorded in the same
 * table, replayable months later from the same `recommendation_sessions` row.
 * This module holds no scoring of its own and stores no second copy of a
 * ranking, so it is structurally unable to give a caller a different answer
 * than the site would.
 *
 * Four rules this module keeps, each visible in the code below rather than
 * promised here:
 *
 *   1. IT NEVER CONTACTS A PROVIDER. There is no `fetch` in this file. The only
 *      network call anywhere downstream is Emailit's, through the existing
 *      adapter, and only when consent and a valid address are both present.
 *      VoiceGenie is never called; no model is ever called.
 *   2. IT NEVER CREATES EVIDENCE. No statement here writes to `claims`,
 *      `sources`, `claim_conflicts`, `platforms`, or any publication table. A
 *      caller's words are input, kept privately, and never promoted into
 *      something the site can quote.
 *   3. IT FAILS CLOSED. A call bound to a superseded release, a payload whose
 *      digest does not match, an answer naming a question the release does not
 *      publish, a consent set that is not fully stated — each is refused before
 *      the first write, so a refusal leaves no row and nothing to clean up.
 *   4. IT IS IDEMPOTENT. The unique `(provider, provider_reference)` index is
 *      the mechanism: a re-import collides, the original row is re-read, and no
 *      second recommendation is scored and no second email is sent.
 */
import { z } from 'zod'
import { sql, sqlOne, transaction } from '../db'
import { sendEmail } from '../email/emailit'
import { publishableClaims } from '../evidence/publication'
import { loadScoreableClaims, persistRecommendationSession } from '../recommendation'
import { activeRubric } from '../recommendation/rubric'
import { computeRecommendation } from '../recommendation/score'
import {
  buildRecommendationSummary,
  type SummaryEvidence,
} from '../recommendation/summary-content'
import {
  VOICE_CONSULTATION_SCHEMA_VERSION,
  checkReleaseBinding,
  consultationProvenanceSchema,
  intakeForStorage,
  normalizeConsultationAnswers,
  parseConsultationConsent,
  retentionExpiresAt,
  type ConsultationConsent,
} from './consultation-intake'
import { currentApprovedRelease } from './knowledge'
import type { VoiceConsultationIntake } from './voicegenie'

// ---------------------------------------------------------------------------
// Input and outcome
// ---------------------------------------------------------------------------

/**
 * The provider-neutral intake, re-validated here. `recordVoiceConsultation` is
 * reachable from an operator paste, so its input is untrusted even though the
 * type says `VoiceConsultationIntake` — a type is a compile-time claim, and
 * this is a runtime boundary.
 */
const intakeSchema = z
  .object({
    phoneNumber: z.string().max(50).nullable(),
    transcript: z.string().max(200_000).nullable(),
    durationSeconds: z.number().finite().nonnegative().nullable(),
    informationGathered: z.string().max(50_000).nullable(),
    answers: z
      .array(z.object({ question: z.string().max(200), answer: z.string().max(200) }).strict())
      .max(200),
  })
  .strict()

const emailSchema = z.string().trim().min(3).max(320).email()

export type EmailState = 'not_requested' | 'pending' | 'sent' | 'failed' | 'not_configured'

export type RecordVoiceConsultationInput = {
  actorId: string
  provenance: unknown
  consent: unknown
  intake: VoiceConsultationIntake
  /** Only used where summary consent was granted; validated before any use. */
  email?: string | null
}

export type RecordVoiceConsultationOutcome =
  | {
      ok: true
      code: 'recorded' | 'already_recorded'
      consultationId: string
      recommendationSessionId: string | null
      emailState: EmailState
      warnings: string[]
    }
  | {
      ok: false
      code:
        | 'invalid_provenance'
        | 'invalid_intake'
        | 'consent_malformed'
        | 'consent_unattributed'
        | 'no_approved_release'
        | 'stale_release'
        | 'digest_mismatch'
        | 'no_rubric'
        | 'stale_rubric'
        | 'no_answers'
        | 'unknown_key'
        | 'unknown_value'
        | 'duplicate_key'
        | 'ambiguous_answer'
        | 'write_failed'
      detail: string
    }

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

/**
 * Records one completed consultation and produces its recommendation.
 *
 * The order of the checks is the design, exactly as it is in
 * ../recommendation/followups.ts: every refusal that can be decided from the
 * payload and the approved release happens before the first write, so a
 * rejected call leaves nothing behind. Only once the call is provably bound to
 * the currently approved release, and its answers provably map to that
 * release's own questions, does anything get stored.
 */
export async function recordVoiceConsultation(
  args: RecordVoiceConsultationInput,
): Promise<RecordVoiceConsultationOutcome> {
  const provenance = consultationProvenanceSchema.safeParse(args.provenance)
  if (!provenance.success) {
    return {
      ok: false,
      code: 'invalid_provenance',
      detail: 'Provenance must state the provider, reference, ingest source, release and capture time.',
    }
  }

  const intakeParsed = intakeSchema.safeParse(args.intake)
  if (!intakeParsed.success) {
    return { ok: false, code: 'invalid_intake', detail: 'The intake payload is not readable.' }
  }
  const intake = intakeParsed.data

  const consentParsed = parseConsultationConsent(args.consent)
  if (!consentParsed.ok) {
    return { ok: false, code: consentParsed.code, detail: consentParsed.detail }
  }
  const consent = consentParsed.consent

  const approved = await currentApprovedRelease()
  const binding = checkReleaseBinding({
    approved: approved
      ? {
          id: approved.id,
          contentSha256: approved.contentSha256,
          rubricVersion: approved.rubricVersion,
        }
      : null,
    provenance: {
      releaseId: provenance.data.releaseId,
      releaseContentSha256: provenance.data.releaseContentSha256,
    },
  })
  if (!binding.ok || !approved) {
    return {
      ok: false,
      code: binding.ok ? 'no_approved_release' : binding.code,
      detail:
        'This call was not answered under the knowledge release that is approved now, so its ' +
        'answers cannot be scored against it.',
    }
  }

  const normalized = normalizeConsultationAnswers(approved.release, intake.answers, {
    transcript: intake.transcript,
    informationGathered: intake.informationGathered,
  })
  if (!normalized.ok) {
    return { ok: false, code: normalized.code, detail: normalized.detail }
  }

  // The rubric is re-checked against the release rather than trusted from it: a
  // rubric edited between the call and this import changes what the questions
  // meant, and scoring old answers under a new rubric would produce a ranking
  // nobody was actually asked for.
  const rubric = await activeRubric()
  if (rubric.source !== 'db') {
    return {
      ok: false,
      code: 'no_rubric',
      detail: 'No rubric row is active, so a recommendation session cannot reference one.',
    }
  }
  if (rubric.version !== approved.rubricVersion) {
    return {
      ok: false,
      code: 'stale_rubric',
      detail:
        `The active rubric (${rubric.version}) is not the one this release was built from ` +
        `(${approved.rubricVersion}).`,
    }
  }

  const warnings: string[] = []

  // What may be written down at all, decided from the recording consent before
  // the first write rather than by a cleanup job afterwards. A transcript that
  // is stored and later deleted was still stored; see ./consultation-intake.ts.
  const storable = intakeForStorage(intake, consent)
  if (storable.suppressed.length > 0) {
    warnings.push(
      'Recording and transcription consent was declined, so this record holds only the ' +
        `confirmed answers — ${storable.suppressed.join(', ')} were not stored.`,
    )
  }

  // Consent first, then validity. An address is only looked at when there is a
  // recorded permission to use it, so an unconsented address never even reaches
  // the validator.
  let recipient: string | null = null
  if (consent.summary.granted) {
    const parsedEmail = emailSchema.safeParse(args.email ?? '')
    if (parsedEmail.success) {
      recipient = parsedEmail.data.toLowerCase()
    } else {
      warnings.push(
        'A summary was consented to but no usable email address was captured, so nothing was sent.',
      )
    }
  }

  const capturedAt = new Date(provenance.data.capturedAt)

  let inserted: { id: string } | null
  try {
    inserted = await sqlOne<{ id: string }>(
      `INSERT INTO voice_consultations
         (schema_version, provider, provider_reference, ingest_source,
          release_id, release_content_sha256, rubric_version, captured_at,
          recording_consent, recording_consent_version, recording_consent_at,
          summary_consent, summary_consent_version, summary_consent_at,
          contact_consent, contact_consent_version, contact_consent_at,
          marketing_consent, marketing_consent_version, marketing_consent_at,
          raw_intake, retention_status, retention_expires_at,
          normalized_answers, warnings, status, email, email_state, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
               $21::jsonb, 'retained', $22, $23::jsonb, $24::jsonb, 'recorded', $25,
               $26, $27)
       ON CONFLICT (provider, provider_reference) DO NOTHING
       RETURNING id`,
      [
        VOICE_CONSULTATION_SCHEMA_VERSION,
        provenance.data.provider,
        provenance.data.providerReference,
        provenance.data.ingestSource,
        provenance.data.releaseId,
        provenance.data.releaseContentSha256,
        rubric.version,
        capturedAt,
        ...consentParams(consent),
        JSON.stringify(storable.intake),
        retentionExpiresAt(capturedAt),
        JSON.stringify(normalized.answers),
        JSON.stringify(warnings),
        recipient,
        recipient ? 'pending' : 'not_requested',
        args.actorId,
      ],
    )
  } catch (error) {
    console.error('[voice-consultation] insert failed', error)
    return { ok: false, code: 'write_failed', detail: 'The consultation could not be recorded.' }
  }

  if (!inserted) {
    // The unique (provider, provider_reference) index rejected this as a
    // repeat. The original row is authoritative: it already has whatever
    // recommendation and email outcome the first import produced, and neither
    // is redone here.
    const existing = await sqlOne<{
      id: string
      recommendation_session_id: string | null
      email_state: EmailState
    }>(
      `SELECT id, recommendation_session_id, email_state
         FROM voice_consultations
        WHERE provider = $1 AND provider_reference = $2`,
      [provenance.data.provider, provenance.data.providerReference],
    )
    if (!existing) {
      return {
        ok: false,
        code: 'write_failed',
        detail: 'The consultation collided with an existing record that could not be re-read.',
      }
    }
    return {
      ok: true,
      code: 'already_recorded',
      consultationId: existing.id,
      recommendationSessionId: existing.recommendation_session_id,
      emailState: existing.email_state,
      warnings: [],
    }
  }

  const consultationId = inserted.id

  // ---- the shared deterministic recommendation, unchanged -----------------
  let recommendationSessionId: string | null = null
  let result: Awaited<ReturnType<typeof computeRecommendation>> | null = null
  try {
    const claims = await loadScoreableClaims()
    result = computeRecommendation(claims, rubric.definition, normalized.answers)
    const session = await persistRecommendationSession({
      rubricVersion: rubric.version,
      answers: normalized.answers,
      result,
    })
    recommendationSessionId = session.sessionId
    await sql(
      `UPDATE voice_consultations
          SET recommendation_session_id = $2, status = 'recommended', updated_at = now()
        WHERE id = $1`,
      [consultationId, recommendationSessionId],
    )
  } catch (error) {
    console.error('[voice-consultation] recommendation failed', error)
    warnings.push('The recommendation could not be produced for this call.')
    await sql(
      `UPDATE voice_consultations SET status = 'failed', warnings = $2::jsonb, updated_at = now()
        WHERE id = $1`,
      [consultationId, JSON.stringify(warnings)],
    ).catch(() => undefined)
  }

  // ---- the summary, only where consent and an address both exist ----------
  let emailState: EmailState = recipient ? 'pending' : 'not_requested'
  if (recipient && recommendationSessionId && result) {
    emailState = await sendConsultationSummary({
      consultationId,
      recipient,
      sessionId: recommendationSessionId,
      capturedAt,
      rubricVersion: rubric.version,
      result,
    })
  } else if (recipient) {
    emailState = 'not_requested'
    warnings.push('No recommendation was produced, so no summary could be sent.')
  }

  await sql(
    `UPDATE voice_consultations SET email_state = $2, warnings = $3::jsonb, updated_at = now()
      WHERE id = $1`,
    [consultationId, emailState, JSON.stringify(warnings)],
  ).catch((error: unknown) => {
    console.error('[voice-consultation] outcome update failed', error)
  })

  await sql(
    `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
     VALUES ('user', $1, 'voice_consultation.recorded', 'voice_consultation', $2, $3::jsonb)`,
    [
      args.actorId,
      consultationId,
      JSON.stringify({
        provider: provenance.data.provider,
        ingestSource: provenance.data.ingestSource,
        releaseId: provenance.data.releaseId,
        rubricVersion: rubric.version,
        answerCount: Object.keys(normalized.answers).length,
        recommendationSessionId,
        emailState,
      }),
    ],
  ).catch((error: unknown) => {
    console.error('[voice-consultation] audit write failed', error)
  })

  return {
    ok: true,
    code: 'recorded',
    consultationId,
    recommendationSessionId,
    emailState,
    warnings,
  }
}

/** The twelve consent parameters, in the column order of the INSERT above. */
function consentParams(consent: ConsultationConsent): unknown[] {
  return [
    consent.recording.granted,
    consent.recording.version,
    consent.recording.at,
    consent.summary.granted,
    consent.summary.version,
    consent.summary.at,
    consent.contact.granted,
    consent.contact.version,
    consent.contact.at,
    consent.marketing.granted,
    consent.marketing.version,
    consent.marketing.at,
  ]
}

/**
 * Sends the deterministic summary and reports what the provider actually did.
 *
 * Reuses `buildRecommendationSummary` verbatim, which means a caller receives
 * the same document a web visitor would, quoting only claims that are
 * publishable at send time. The dedupe key is fixed to the consultation, so a
 * retried import can never become a second message even if the row-level guard
 * above were somehow bypassed.
 *
 * `not_configured` and `failed` are returned as themselves. A deployment
 * without provider credentials and a provider that rejected a real attempt are
 * different facts, and neither may ever be recorded as delivery.
 */
async function sendConsultationSummary(args: {
  consultationId: string
  recipient: string
  sessionId: string
  capturedAt: Date
  rubricVersion: string
  result: Awaited<ReturnType<typeof computeRecommendation>>
}): Promise<EmailState> {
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
    sessionId: args.sessionId,
    sessionCreatedAt: args.capturedAt,
    rubricVersion: args.rubricVersion,
    result: args.result,
    publishableEvidence: evidence,
    generatedAt: new Date(),
  })

  const sent = await sendEmail({
    to: args.recipient,
    subject: summary.subject,
    text: summary.text,
    html: summary.html,
    template: 'voice_consultation_summary',
    dedupeKey: `voice_consultation_summary:${args.consultationId}`,
  })

  if (sent.ok) {
    await sql(`UPDATE voice_consultations SET email_send_id = $2 WHERE id = $1`, [
      args.consultationId,
      sent.emailSendId,
    ]).catch(() => undefined)
    return 'sent'
  }
  if (sent.code === 'not_configured') return 'not_configured'
  return 'failed'
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

export type RedactConsultationOutcome =
  | {
      ok: true
      code: 'redacted' | 'already_redacted'
      consultationId: string
      /** Names of the fields this call actually cleared; never their contents. */
      clearedFields: string[]
    }
  | {
      ok: false
      code: 'invalid_id' | 'not_found' | 'stale_state' | 'write_failed'
      detail: string
    }

/** What a redacted `raw_intake` is: the column's shape, holding nothing. */
const REDACTED_INTAKE = {
  phoneNumber: null,
  transcript: null,
  durationSeconds: null,
  informationGathered: null,
  answers: [],
} as const

/**
 * Which of the sensitive fields a stored intake was actually holding.
 *
 * A row whose stored JSON no longer parses is treated as holding all of them.
 * Reads fail closed on such a row (see `toStoredConsultation`), but redaction
 * must not: refusing to clean up data because it is malformed would leave the
 * one row nobody can inspect as the one row nobody can clear.
 */
function heldSensitiveFields(rawIntake: unknown): string[] {
  const parsed = storedIntakeSchema.safeParse(rawIntake)
  if (!parsed.success) {
    return ['transcript', 'informationGathered', 'phoneNumber', 'durationSeconds', 'answers']
  }
  const held: string[] = []
  if (parsed.data.transcript !== null) held.push('transcript')
  if (parsed.data.informationGathered !== null) held.push('informationGathered')
  if (parsed.data.phoneNumber !== null) held.push('phoneNumber')
  if (parsed.data.durationSeconds !== null) held.push('durationSeconds')
  if (parsed.data.answers.length > 0) held.push('answers')
  return held
}

/**
 * Irreversibly clears what a call held about the person who made it.
 *
 * This is the retention path SPEC §14.8 and §19.6 require, and it is the only
 * one: `voice_consultations` grants `app_user` no DELETE (see
 * migrations/0011_voice_consultations.sql), because a record of consent that can
 * be silently deleted is not a record of consent. So retention is expressed as
 * a one-way move out of `retained`, and what remains afterwards is exactly what
 * accountability needs — the four consent decisions with their versions and
 * timestamps, the provenance of the record, and the recommendation session it
 * produced. All three are frozen by trigger and are not touched here.
 *
 * The trigger permits this and nothing wider: `raw_intake` may change only when
 * `retention_status` is leaving `retained`, so the same statement that empties
 * the intake is the statement that ends its retention. There is no ordering in
 * which this function empties a record it did not also mark as emptied.
 *
 * Three guards, in order:
 *
 *   1. The id is validated before a transaction is opened, so a malformed
 *      request costs no connection.
 *   2. The row is read `FOR UPDATE`, so two operators clicking at once
 *      serialise rather than race.
 *   3. The write is still guarded on `retention_status = 'retained'`, and a
 *      write that matches nothing is reported as `stale_state` rather than as a
 *      redaction — the same optimistic pattern `approveVoiceKnowledgeRelease`
 *      uses. Reporting a redaction that did not happen is the one outcome that
 *      would make this function worse than not having it.
 *
 * Idempotent by state, not by luck: a row that has already left `retained` is
 * answered `already_redacted` without a write, so a retried click, a double
 * submit, and a later purge job all converge on the same row.
 *
 * It contacts nothing. No provider, no mail, no model — and it cannot reach a
 * claim, a source, or any publication table, which is what keeps a privacy
 * action from ever becoming an evidence action.
 */
export async function redactConsultation(args: {
  consultationId: string
  actorId: string
}): Promise<RedactConsultationOutcome> {
  if (!z.uuid().safeParse(args.consultationId).success) {
    return { ok: false, code: 'invalid_id', detail: 'That is not a consultation id.' }
  }

  try {
    return await transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT id, retention_status, raw_intake
           FROM voice_consultations
          WHERE id = $1
          FOR UPDATE`,
        [args.consultationId],
      )
      const row = (rows as { id: string; retention_status: string; raw_intake: unknown }[])[0]
      if (!row) {
        return {
          ok: false as const,
          code: 'not_found' as const,
          detail: 'No consultation with that id exists.',
        }
      }

      if (row.retention_status !== 'retained') {
        return {
          ok: true as const,
          code: 'already_redacted' as const,
          consultationId: row.id,
          clearedFields: [],
        }
      }

      const clearedFields = heldSensitiveFields(row.raw_intake)

      const { rows: updated } = await client.query(
        `UPDATE voice_consultations
            SET raw_intake = $2::jsonb,
                retention_status = 'redacted',
                email = NULL,
                updated_at = now()
          WHERE id = $1 AND retention_status = 'retained'
        RETURNING id`,
        [args.consultationId, JSON.stringify(REDACTED_INTAKE)],
      )
      if ((updated as { id: string }[]).length === 0) {
        return {
          ok: false as const,
          code: 'stale_state' as const,
          detail:
            'This consultation stopped being retained while the redaction was running, so ' +
            'nothing was written. Reload it and check its retention state.',
        }
      }

      await client.query(
        `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
         VALUES ('user', $1, 'voice_consultation.redacted', 'voice_consultation', $2, $3::jsonb)`,
        [
          args.actorId,
          args.consultationId,
          // Field names, never field contents: an audit entry that quoted what
          // it destroyed would be a second copy of the thing being destroyed.
          JSON.stringify({ clearedFields, previousRetentionStatus: 'retained' }),
        ],
      )

      return {
        ok: true as const,
        code: 'redacted' as const,
        consultationId: args.consultationId,
        clearedFields,
      }
    })
  } catch (error) {
    console.error('[voice-consultation] redaction failed', error)
    return {
      ok: false,
      code: 'write_failed',
      detail: 'The redaction could not be written, so nothing was changed.',
    }
  }
}

// ---------------------------------------------------------------------------
// Reads — for the authenticated admin surface only
// ---------------------------------------------------------------------------

export type VoiceConsultationConsentView = {
  granted: boolean
  version: string | null
  at: Date | null
}

export type StoredVoiceConsultation = {
  id: string
  provider: string
  providerReference: string
  ingestSource: string
  releaseId: string
  releaseContentSha256: string
  rubricVersion: string
  capturedAt: Date
  consent: Record<'recording' | 'summary' | 'contact' | 'marketing', VoiceConsultationConsentView>
  intake: VoiceConsultationIntake
  normalizedAnswers: Record<string, string>
  warnings: string[]
  status: string
  retentionStatus: string
  retentionExpiresAt: Date
  recommendationSessionId: string | null
  email: string | null
  emailState: EmailState
  createdAt: Date
}

const storedIntakeSchema = intakeSchema
const storedAnswersSchema = z.record(z.string(), z.string())
const storedWarningsSchema = z.array(z.string())

type ConsultationRow = Record<string, unknown>

/**
 * Turns a stored row into a record, or refuses.
 *
 * Fails closed for the same reason `toStored` does in ./knowledge.ts: a row
 * whose stored JSON no longer satisfies the shape this code expects is a data
 * problem, and rendering half of it in an admin view would present a guess as a
 * record of what someone said.
 */
function toStoredConsultation(row: ConsultationRow): StoredVoiceConsultation {
  const intake = storedIntakeSchema.safeParse(row.raw_intake)
  if (!intake.success) throw new Error('raw_intake failed validation on read')
  const answers = storedAnswersSchema.safeParse(row.normalized_answers)
  if (!answers.success) throw new Error('normalized_answers failed validation on read')
  const warnings = storedWarningsSchema.safeParse(row.warnings ?? [])
  if (!warnings.success) throw new Error('warnings failed validation on read')

  const consentView = (prefix: string): VoiceConsultationConsentView => ({
    granted: Boolean(row[`${prefix}_consent`]),
    version: (row[`${prefix}_consent_version`] as string | null) ?? null,
    at: (row[`${prefix}_consent_at`] as Date | null) ?? null,
  })

  return {
    id: String(row.id),
    provider: String(row.provider),
    providerReference: String(row.provider_reference),
    ingestSource: String(row.ingest_source),
    releaseId: String(row.release_id),
    releaseContentSha256: String(row.release_content_sha256),
    rubricVersion: String(row.rubric_version),
    capturedAt: row.captured_at as Date,
    consent: {
      recording: consentView('recording'),
      summary: consentView('summary'),
      contact: consentView('contact'),
      marketing: consentView('marketing'),
    },
    intake: intake.data,
    normalizedAnswers: answers.data,
    warnings: warnings.data,
    status: String(row.status),
    retentionStatus: String(row.retention_status),
    retentionExpiresAt: row.retention_expires_at as Date,
    recommendationSessionId: (row.recommendation_session_id as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    emailState: row.email_state as EmailState,
    createdAt: row.created_at as Date,
  }
}

const DETAIL_COLUMNS = `id, provider, provider_reference, ingest_source, release_id,
          release_content_sha256, rubric_version, captured_at,
          recording_consent, recording_consent_version, recording_consent_at,
          summary_consent, summary_consent_version, summary_consent_at,
          contact_consent, contact_consent_version, contact_consent_at,
          marketing_consent, marketing_consent_version, marketing_consent_at,
          raw_intake, normalized_answers, warnings, status,
          retention_status, retention_expires_at, recommendation_session_id,
          email, email_state, created_at`

/** One consultation, or null when it does not exist or no longer parses. */
export async function readVoiceConsultation(id: string): Promise<StoredVoiceConsultation | null> {
  if (!z.uuid().safeParse(id).success) return null
  let row: ConsultationRow | null
  try {
    row = await sqlOne<ConsultationRow>(
      `SELECT ${DETAIL_COLUMNS} FROM voice_consultations WHERE id = $1`,
      [id],
    )
  } catch (error) {
    console.error('[voice-consultation] detail read failed', error)
    return null
  }
  if (!row) return null
  try {
    return toStoredConsultation(row)
  } catch (error) {
    console.error('[voice-consultation] stored row failed validation on read', error)
    return null
  }
}

export type VoiceConsultationSummaryRow = {
  id: string
  provider: string
  capturedAt: Date
  status: string
  emailState: EmailState
  recommendationSessionId: string | null
  summaryConsent: boolean
}

/**
 * The admin list. Selects no transcript, no phone number, and no address — a
 * list view has no need of any of them, and a column that is not selected
 * cannot be leaked by a rendering mistake.
 */
export async function listVoiceConsultations(limit = 50): Promise<VoiceConsultationSummaryRow[]> {
  try {
    const rows = await sql<{
      id: string
      provider: string
      captured_at: Date
      status: string
      email_state: EmailState
      recommendation_session_id: string | null
      summary_consent: boolean
    }>(
      `SELECT id, provider, captured_at, status, email_state, recommendation_session_id,
              summary_consent
         FROM voice_consultations
        ORDER BY captured_at DESC
        LIMIT $1`,
      [limit],
    )
    return rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      capturedAt: row.captured_at,
      status: row.status,
      emailState: row.email_state,
      recommendationSessionId: row.recommendation_session_id,
      summaryConsent: row.summary_consent,
    }))
  } catch (error) {
    console.error('[voice-consultation] list read failed', error)
    return []
  }
}
