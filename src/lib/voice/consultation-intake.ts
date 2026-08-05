/**
 * The pure half of post-call consultation processing: what a completed voice
 * consultation must prove before any of it is allowed to reach the
 * deterministic recommendation service.
 *
 * A call is the least trustworthy input this system has. It arrives from a
 * third-party provider, it is mostly free text, and the person on the other end
 * of it never saw a form. So the rule here is narrower than the one /quiz/
 * follows for a query string: an answer is *mapped* only when it exactly names
 * a canonical qualification key published by the exact approved knowledge
 * release the call was bound to, carrying exactly one of the importance values
 * that release offered for that question. Anything else — an unknown key, a
 * missing set, a duplicate, a contradiction, a near-miss spelling — is
 * REJECTED. Nothing here trims, case-folds, fuzzy-matches, or asks a model what
 * the caller probably meant, because every one of those is a way for a machine
 * to put words in a person's mouth and then recommend from them.
 *
 * Free text is inert. `transcript` and `informationGathered` are accepted only
 * so they can be stored privately with the record; no function in this module
 * reads either one to produce an answer, and none reads either one to produce a
 * consent. Consent is a structured, versioned, timestamped decision or it does
 * not exist.
 *
 * Nothing a caller says is evidence. This module produces answers and consent —
 * never a claim, never a source, never anything the publication pipeline can
 * consume.
 *
 * Pure and dependency-free (Zod aside) so all of the above is provable without
 * Postgres, a provider, or a network; see
 * tests/unit/voice-consultation-intake.test.ts.
 */
import { z } from 'zod'
import type { AnswerMap, ImportanceLevel } from '../recommendation/rubric'
import { IMPORTANCE_LEVELS } from '../recommendation/rubric'
import type { VoiceKnowledgeRelease } from './knowledge-release'

/** Bumped when the stored consultation shape changes incompatibly. */
export const VOICE_CONSULTATION_SCHEMA_VERSION = 'voice-consultation/1'

// ---------------------------------------------------------------------------
// Consent — four separate decisions, each versioned
// ---------------------------------------------------------------------------

/**
 * Four consents, four version strings, deliberately distinct.
 *
 * Being recorded is not agreeing to be emailed; agreeing to one summary is not
 * agreeing to be contacted about a service; and none of the three is agreeing
 * to marketing. Versioning each separately is what makes "what did this person
 * actually agree to, in the words used at the time" answerable from the row
 * years later instead of inferred from whatever the script says today. These
 * mirror the finder's own versions in ../recommendation/followups.ts, with a
 * `voice-` prefix because the wording a caller hears is not the wording a
 * visitor reads.
 */
export const RECORDING_CONSENT_VERSION = 'voice-recording-transcription-2026-08'
export const VOICE_SUMMARY_CONSENT_VERSION = 'voice-summary-delivery-2026-08'
export const VOICE_CONTACT_CONSENT_VERSION = 'voice-implementation-contact-2026-08'
export const VOICE_MARKETING_CONSENT_VERSION = 'voice-newsletter-2026-08'

/** How long a raw intake is held before it is due for redaction. */
export const CONSULTATION_RETENTION_DAYS = 90

export function retentionExpiresAt(capturedAt: Date): Date {
  return new Date(capturedAt.getTime() + CONSULTATION_RETENTION_DAYS * 24 * 60 * 60 * 1000)
}

/**
 * A granted consent carries the moment it was granted; a withheld one carries
 * nothing. `.strict()` so a payload cannot smuggle a transcript, a "probably",
 * or any other field this type does not define into a consent decision.
 */
const consentDecisionSchema = z
  .object({
    granted: z.boolean(),
    at: z.iso.datetime().optional(),
  })
  .strict()

const consentInputSchema = z
  .object({
    recording: consentDecisionSchema,
    summary: consentDecisionSchema,
    contact: consentDecisionSchema,
    marketing: consentDecisionSchema,
  })
  // Not `.strict()`: an extra key is dropped rather than rejected, so a
  // provider payload carrying a transcript alongside the consents cannot fail
  // the parse — but there is no field on the output for it to reach either.
  .transform((value) => value)

export type ConsentInput = z.input<typeof consentInputSchema>

export type ConsentRecord = {
  granted: boolean
  /** Non-null only when granted. */
  version: string | null
  /** Non-null only when granted. */
  at: Date | null
}

export type ConsultationConsent = {
  recording: ConsentRecord
  summary: ConsentRecord
  contact: ConsentRecord
  marketing: ConsentRecord
}

export type ParsedConsent =
  | { ok: true; consent: ConsultationConsent }
  | { ok: false; code: 'consent_malformed' | 'consent_unattributed'; detail: string }

function toConsentRecord(
  name: string,
  decision: { granted: boolean; at?: string },
  version: string,
): ConsentRecord | { error: string } {
  if (decision.granted) {
    // A permission nobody can date is a permission nobody can defend. It is
    // refused rather than stamped with "now", which would be this system
    // asserting a fact about a moment it did not witness.
    if (!decision.at) return { error: `${name} consent was granted without a time` }
    return { granted: true, version, at: new Date(decision.at) }
  }
  if (decision.at) return { error: `${name} consent was withheld but carries a time` }
  return { granted: false, version: null, at: null }
}

/**
 * Turns four stated decisions into four independent, versioned records.
 *
 * All four must be stated. An absent decision is not read as a "no": silence
 * from a provider payload is a payload we do not understand, and defaulting it
 * would mean this system deciding, on its own, what someone was asked.
 */
export function parseConsultationConsent(raw: unknown): ParsedConsent {
  const parsed = consentInputSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'consent_malformed',
      detail: 'All four consent decisions must be stated explicitly.',
    }
  }

  const pairs = [
    ['recording', parsed.data.recording, RECORDING_CONSENT_VERSION],
    ['summary', parsed.data.summary, VOICE_SUMMARY_CONSENT_VERSION],
    ['contact', parsed.data.contact, VOICE_CONTACT_CONSENT_VERSION],
    ['marketing', parsed.data.marketing, VOICE_MARKETING_CONSENT_VERSION],
  ] as const

  const out: Record<string, ConsentRecord> = {}
  for (const [name, decision, version] of pairs) {
    const record = toConsentRecord(name, decision, version)
    if ('error' in record) {
      return { ok: false, code: 'consent_unattributed', detail: record.error }
    }
    out[name] = record
  }

  return { ok: true, consent: out as unknown as ConsultationConsent }
}

// ---------------------------------------------------------------------------
// What may be kept, given what was consented to
// ---------------------------------------------------------------------------

/** The stored shape of a call's raw intake. Mirrors the column, nulls and all. */
export type StorableIntake = {
  phoneNumber: string | null
  transcript: string | null
  durationSeconds: number | null
  informationGathered: string | null
  answers: readonly ConsultationAnswerEntry[]
}

export type IntakeForStorage = {
  intake: StorableIntake
  /** The names of fields dropped because consent did not cover them. */
  suppressed: string[]
}

/**
 * Decides what of a call may be written down, from the recording consent alone.
 *
 * SPEC §14.8: a caller who declines recording and transcription has not agreed
 * to a transcript being kept, so none is kept. The rule is applied here, before
 * the first write, rather than by a later cleanup job — a transcript that is
 * stored and then deleted was still stored, and a retention policy that depends
 * on a job running is a policy that fails silently when it does not.
 *
 * "Only the answers" is the whole rule when consent is withheld. `transcript`
 * and `informationGathered` are the call in the caller's own words; the phone
 * number identifies them; the duration measures the recording. None of the four
 * is a qualification answer, and `preserve only` is read strictly, because the
 * cost of keeping too little is an operator who has to ask the provider, while
 * the cost of keeping too much is holding something nobody agreed to.
 *
 * What accountability actually needs is untouched by this and lives elsewhere:
 * the four consent decisions with their versions and timestamps, the provenance
 * of the record, and the recommendation session — all in their own columns,
 * frozen by the trigger in migrations/0011_voice_consultations.sql.
 *
 * Consent is never inferred. This function reads `consent.recording.granted`
 * and nothing else; a payload that failed to state the decision never reaches
 * here, because `parseConsultationConsent` refuses it outright.
 */
export function intakeForStorage(
  intake: StorableIntake,
  consent: ConsultationConsent,
): IntakeForStorage {
  if (consent.recording.granted) {
    return { intake: { ...intake }, suppressed: [] }
  }

  const suppressed: string[] = []
  if (intake.transcript !== null) suppressed.push('transcript')
  if (intake.informationGathered !== null) suppressed.push('informationGathered')
  if (intake.phoneNumber !== null) suppressed.push('phoneNumber')
  if (intake.durationSeconds !== null) suppressed.push('durationSeconds')

  return {
    intake: {
      phoneNumber: null,
      transcript: null,
      durationSeconds: null,
      informationGathered: null,
      answers: intake.answers,
    },
    suppressed,
  }
}

// ---------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------

/**
 * How a consultation record got here.
 *
 * `manual_import` is an authenticated operator pasting a payload;
 * `authenticated_pull` is a request PersonalAgents.com itself initiates and the
 * provider authenticates. There is deliberately no `webhook` member: VoiceGenie
 * documents no signature for its post-call webhook (see ./voicegenie.ts), so an
 * unsigned public POST is anonymous internet input and may not create or mutate
 * a consultation record. Adding that member would be the single-line diff that
 * opens it, which is why it does not exist.
 */
export const CONSULTATION_INGEST_SOURCES = ['manual_import', 'authenticated_pull'] as const
export type ConsultationIngestSource = (typeof CONSULTATION_INGEST_SOURCES)[number]

/** A little slack for clock skew between us and a provider; not a licence to post-date. */
const FUTURE_CAPTURE_TOLERANCE_MS = 5 * 60 * 1000

export const consultationProvenanceSchema = z
  .object({
    /** Provider-neutral: this record is not shaped by which vendor produced it. */
    provider: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[a-z][a-z0-9_]*$/, 'must be a lower-case provider slug'),
    /**
     * The provider's own correlation handle for the call. Its content is opaque
     * here; its only job is to make a re-import of the same call collide rather
     * than duplicate.
     */
    providerReference: z.string().trim().min(1).max(200),
    ingestSource: z.enum(CONSULTATION_INGEST_SOURCES),
    /** The exact approved release the call was answered under. */
    releaseId: z.uuid(),
    releaseContentSha256: z.string().regex(/^[0-9a-f]{64}$/, 'not a sha256 digest'),
    capturedAt: z.iso.datetime(),
  })
  .strict()
  .refine(
    (value) => new Date(value.capturedAt).getTime() <= Date.now() + FUTURE_CAPTURE_TOLERANCE_MS,
    { message: 'capturedAt is in the future', path: ['capturedAt'] },
  )

export type ConsultationProvenance = z.infer<typeof consultationProvenanceSchema>

// ---------------------------------------------------------------------------
// Release binding
// ---------------------------------------------------------------------------

export type ApprovedReleaseBinding = {
  id: string
  contentSha256: string
  rubricVersion: string
}

export type ReleaseBindingResult =
  | { ok: true }
  | { ok: false; code: 'no_approved_release' | 'stale_release' | 'digest_mismatch' }

/**
 * Proves the call was answered under the release that is approved *now*.
 *
 * Two distinct failures, kept distinct because they mean different things to an
 * operator reading the record: `stale_release` is a call answered under a
 * release that has since been superseded — its questions may no longer be the
 * ones being scored — and `digest_mismatch` is a payload naming the right
 * release with the wrong content, which is either a corrupted import or a
 * tampered one. Neither is recoverable by guessing, so both fail closed.
 */
export function checkReleaseBinding(params: {
  approved: ApprovedReleaseBinding | null
  provenance: { releaseId: string; releaseContentSha256: string }
}): ReleaseBindingResult {
  if (!params.approved) return { ok: false, code: 'no_approved_release' }
  if (params.approved.id !== params.provenance.releaseId) {
    return { ok: false, code: 'stale_release' }
  }
  if (params.approved.contentSha256 !== params.provenance.releaseContentSha256) {
    return { ok: false, code: 'digest_mismatch' }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

export type ConsultationAnswerEntry = { question: string; answer: string }

export type NormalizedAnswersResult =
  | { ok: true; answers: AnswerMap }
  | {
      ok: false
      code: 'no_answers' | 'unknown_key' | 'unknown_value' | 'duplicate_key' | 'ambiguous_answer'
      detail: string
    }

/**
 * Maps a call's structured answers onto the rubric answer vocabulary, or
 * refuses.
 *
 * `freeText` is accepted and ignored. It exists as a parameter so a caller
 * cannot claim this function "did not have access" to the transcript — it has
 * it, and still does not read it. That is the property being asserted.
 *
 * Matching is exact: no trim, no lower-casing, no aliasing. A provider that
 * sends `" required"` has sent something this system cannot honestly say the
 * caller chose, and repairing it would be the first step toward interpreting
 * the call rather than recording it.
 */
export function normalizeConsultationAnswers(
  release: VoiceKnowledgeRelease,
  entries: readonly ConsultationAnswerEntry[],
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- see doc comment
  freeText?: { transcript?: string | null; informationGathered?: string | null },
): NormalizedAnswersResult {
  if (entries.length === 0) {
    return {
      ok: false,
      code: 'no_answers',
      detail:
        'The call produced no structured answers. A recommendation is not made from a transcript.',
    }
  }

  /** Allowed values per canonical key, exactly as this release published them. */
  const allowedByKey = new Map<string, ReadonlySet<string>>(
    release.questions.map((question) => [question.key, new Set(question.importanceLevels)]),
  )

  // Null-prototype: `seen['constructor']` on an object literal would find an
  // inherited function and read as an already-answered key.
  const seen = Object.create(null) as Record<string, string>

  for (const entry of entries) {
    const allowed = allowedByKey.get(entry.question)
    if (!allowed) {
      return {
        ok: false,
        code: 'unknown_key',
        detail: `"${entry.question}" is not a qualification question in the approved release.`,
      }
    }
    if (!allowed.has(entry.answer)) {
      return {
        ok: false,
        code: 'unknown_value',
        detail: `"${entry.question}" carries an answer this release does not offer for it.`,
      }
    }
    if (Object.hasOwn(seen, entry.question)) {
      return seen[entry.question] === entry.answer
        ? {
            ok: false,
            code: 'duplicate_key',
            detail: `"${entry.question}" was answered more than once.`,
          }
        : {
            ok: false,
            code: 'ambiguous_answer',
            detail: `"${entry.question}" was answered with two different values.`,
          }
    }
    seen[entry.question] = entry.answer
  }

  const answers: AnswerMap = {}
  for (const [key, value] of Object.entries(seen)) {
    // Narrowing, not validating: `allowed` above is built from the release's
    // own `importanceLevels`, which the release schema already constrains to
    // IMPORTANCE_LEVELS. The runtime check keeps that a fact rather than an
    // assumption about a document read back out of the database.
    if (!(IMPORTANCE_LEVELS as readonly string[]).includes(value)) {
      return {
        ok: false,
        code: 'unknown_value',
        detail: `"${key}" resolved to a value outside the importance vocabulary.`,
      }
    }
    answers[key] = value as ImportanceLevel
  }

  return { ok: true, answers }
}
