/**
 * The pure half of post-call consultation processing:
 * src/lib/voice/consultation-intake.ts.
 *
 * No database, no network, no model — this file proves the properties that must
 * hold before a caller's words are allowed anywhere near the deterministic
 * recommendation service:
 *
 *   - an answer is mapped ONLY when it exactly names a canonical qualification
 *     key and an allowed importance value from the exact approved release the
 *     call was bound to;
 *   - unknown, missing, duplicate, ambiguous and out-of-vocabulary answers are
 *     REJECTED rather than interpreted, trimmed, coerced, or guessed at;
 *   - free text (`transcript`, `informationGathered`) is never read as an
 *     answer and never read as consent;
 *   - a release that is not the currently-approved one, or whose digest does
 *     not match, fails closed as stale or tampered;
 *   - the four consents are four independent decisions, each carrying its own
 *     version and timestamp.
 */
import { describe, expect, it } from 'vitest'
import type { VoiceKnowledgeRelease } from '../../src/lib/voice/knowledge-release'
import {
  PERSIA_IDENTITY,
  VOICE_KNOWLEDGE_POLICY_RULES,
  VOICE_KNOWLEDGE_SCHEMA_VERSION,
} from '../../src/lib/voice/knowledge-release'
import {
  CONSULTATION_RETENTION_DAYS,
  RECORDING_CONSENT_VERSION,
  VOICE_CONTACT_CONSENT_VERSION,
  VOICE_MARKETING_CONSENT_VERSION,
  VOICE_SUMMARY_CONSENT_VERSION,
  checkReleaseBinding,
  consultationProvenanceSchema,
  intakeForStorage,
  normalizeConsultationAnswers,
  parseConsultationConsent,
  retentionExpiresAt,
} from '../../src/lib/voice/consultation-intake'

const RELEASE_ID = '33333333-3333-4333-8333-333333333333'
const DIGEST = 'a'.repeat(64)

function release(overrides: Partial<VoiceKnowledgeRelease> = {}): VoiceKnowledgeRelease {
  return {
    schemaVersion: VOICE_KNOWLEDGE_SCHEMA_VERSION,
    generatorVersion: 'voice-knowledge-generator/1',
    builtAt: '2026-08-01T00:00:00.000Z',
    identity: PERSIA_IDENTITY,
    policy: [...VOICE_KNOWLEDGE_POLICY_RULES],
    facts: [],
    questions: [
      {
        key: 'local_data_storage',
        label: 'Keeps data stored locally rather than in a vendor cloud',
        importanceLevels: ['skip', 'nice_to_have', 'important', 'required'],
      },
      {
        key: 'monthly_cost',
        label: 'Lower monthly cost',
        importanceLevels: ['skip', 'nice_to_have', 'important', 'required'],
      },
    ],
    rubricVersion: 'rubric-2026-08',
    withheld: { expired: 0 },
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Answer strictness
// ---------------------------------------------------------------------------

describe('normalizeConsultationAnswers', () => {
  it('maps an answer that exactly names a release question key and an allowed importance value', () => {
    const result = normalizeConsultationAnswers(release(), [
      { question: 'local_data_storage', answer: 'required' },
    ])

    expect(result).toEqual({
      ok: true,
      answers: { local_data_storage: 'required' },
    })
  })

  it('rejects a key that is not a question in this release rather than dropping it', () => {
    const result = normalizeConsultationAnswers(release(), [
      { question: 'local_data_storage', answer: 'required' },
      { question: 'budget', answer: 'important' },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('unknown_key')
    expect(result.detail).toContain('budget')
  })

  it('rejects a value outside the importance vocabulary this release published', () => {
    const result = normalizeConsultationAnswers(release(), [
      { question: 'local_data_storage', answer: 'very important' },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('unknown_value')
  })

  it('rejects a value the release did not offer for that question, even when it is a valid importance level elsewhere', () => {
    const narrowed = release({
      questions: [
        {
          key: 'local_data_storage',
          label: 'Keeps data stored locally rather than in a vendor cloud',
          importanceLevels: ['skip', 'required'],
        },
      ],
    })

    const result = normalizeConsultationAnswers(narrowed, [
      { question: 'local_data_storage', answer: 'important' },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('unknown_value')
  })

  it('rejects a repeated key carrying the same value', () => {
    const result = normalizeConsultationAnswers(release(), [
      { question: 'monthly_cost', answer: 'important' },
      { question: 'monthly_cost', answer: 'important' },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('duplicate_key')
  })

  it('rejects a repeated key carrying conflicting values as ambiguous rather than taking either', () => {
    const result = normalizeConsultationAnswers(release(), [
      { question: 'monthly_cost', answer: 'important' },
      { question: 'monthly_cost', answer: 'skip' },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('ambiguous_answer')
  })

  it('rejects a call that produced no answers instead of recommending from nothing', () => {
    expect(normalizeConsultationAnswers(release(), [])).toEqual({
      ok: false,
      code: 'no_answers',
      detail: expect.any(String),
    })
  })

  it('does not trim, case-fold, or otherwise repair a near-miss answer', () => {
    for (const answer of [' required', 'Required', 'required ', 'REQUIRED']) {
      const result = normalizeConsultationAnswers(release(), [
        { question: 'local_data_storage', answer },
      ])
      expect(result.ok, `"${answer}" must not be repaired into a valid answer`).toBe(false)
    }

    for (const question of [' local_data_storage', 'Local_Data_Storage']) {
      const result = normalizeConsultationAnswers(release(), [
        { question, answer: 'required' },
      ])
      expect(result.ok, `"${question}" must not be repaired into a valid key`).toBe(false)
    }
  })

  it('never reads free text as an answer', () => {
    // A transcript naming a criterion and an importance word is still free
    // text: only the structured answer list may map, so this call has none.
    const result = normalizeConsultationAnswers(release(), [], {
      transcript: 'Local data storage is required for me, and monthly cost is important.',
      informationGathered: 'local_data_storage=required',
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('no_answers')
  })

  it('rejects an inherited key rather than treating it as a question', () => {
    const result = normalizeConsultationAnswers(release(), [
      { question: '__proto__', answer: 'required' },
      { question: 'constructor', answer: 'required' },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('unknown_key')
  })
})

// ---------------------------------------------------------------------------
// Release binding — exact linkage, staleness, tampering
// ---------------------------------------------------------------------------

describe('checkReleaseBinding', () => {
  const approved = { id: RELEASE_ID, contentSha256: DIGEST, rubricVersion: 'rubric-2026-08' }

  it('accepts provenance naming the currently approved release and its exact digest', () => {
    expect(
      checkReleaseBinding({
        approved,
        provenance: { releaseId: RELEASE_ID, releaseContentSha256: DIGEST },
      }),
    ).toEqual({ ok: true })
  })

  it('fails closed when there is no approved release at all', () => {
    expect(
      checkReleaseBinding({
        approved: null,
        provenance: { releaseId: RELEASE_ID, releaseContentSha256: DIGEST },
      }),
    ).toEqual({ ok: false, code: 'no_approved_release' })
  })

  it('rejects a call bound to a release that is no longer the approved one', () => {
    expect(
      checkReleaseBinding({
        approved,
        provenance: {
          releaseId: '44444444-4444-4444-8444-444444444444',
          releaseContentSha256: DIGEST,
        },
      }),
    ).toEqual({ ok: false, code: 'stale_release' })
  })

  it('rejects a digest that does not match the approved release as tampered', () => {
    expect(
      checkReleaseBinding({
        approved,
        provenance: { releaseId: RELEASE_ID, releaseContentSha256: 'b'.repeat(64) },
      }),
    ).toEqual({ ok: false, code: 'digest_mismatch' })
  })
})

// ---------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------

describe('consultationProvenanceSchema', () => {
  const valid = {
    provider: 'voicegenie',
    providerReference: 'campaign-1:+15551234567',
    ingestSource: 'manual_import',
    releaseId: RELEASE_ID,
    releaseContentSha256: DIGEST,
    capturedAt: '2026-08-05T10:00:00.000Z',
  }

  it('accepts explicit, complete provenance', () => {
    const parsed = consultationProvenanceSchema.safeParse(valid)
    expect(parsed.success).toBe(true)
  })

  it('requires every provenance field — none may be inferred', () => {
    for (const field of Object.keys(valid)) {
      const partial = { ...valid } as Record<string, unknown>
      delete partial[field]
      expect(
        consultationProvenanceSchema.safeParse(partial).success,
        `${field} must be required`,
      ).toBe(false)
    }
  })

  it('admits only ingest sources this codebase actually authenticates', () => {
    expect(
      consultationProvenanceSchema.safeParse({ ...valid, ingestSource: 'authenticated_pull' })
        .success,
    ).toBe(true)
    // An unsigned public webhook may not mutate anything, so it is not an
    // ingest source this schema will name.
    expect(
      consultationProvenanceSchema.safeParse({ ...valid, ingestSource: 'webhook' }).success,
    ).toBe(false)
  })

  it('rejects a capture time in the future', () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    expect(
      consultationProvenanceSchema.safeParse({ ...valid, capturedAt: future }).success,
    ).toBe(false)
  })
})

describe('retentionExpiresAt', () => {
  it('bounds how long a raw intake is held, measured from capture', () => {
    const capturedAt = new Date('2026-08-05T10:00:00.000Z')
    const expires = retentionExpiresAt(capturedAt)
    expect(expires.getTime() - capturedAt.getTime()).toBe(
      CONSULTATION_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    )
  })
})

// ---------------------------------------------------------------------------
// Consent — four separate decisions
// ---------------------------------------------------------------------------

describe('parseConsultationConsent', () => {
  const at = '2026-08-05T10:00:00.000Z'

  it('keeps the four consents independent, each with its own version', () => {
    const parsed = parseConsultationConsent({
      recording: { granted: true, at },
      summary: { granted: false },
      contact: { granted: true, at },
      marketing: { granted: false },
    })

    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.consent.recording.granted).toBe(true)
    expect(parsed.consent.recording.version).toBe(RECORDING_CONSENT_VERSION)
    expect(parsed.consent.summary.granted).toBe(false)
    expect(parsed.consent.summary.version).toBeNull()
    expect(parsed.consent.contact.version).toBe(VOICE_CONTACT_CONSENT_VERSION)
    expect(parsed.consent.marketing.granted).toBe(false)
    expect(parsed.consent.marketing.version).toBeNull()
  })

  it('gives every consent a distinct version string', () => {
    const versions = [
      RECORDING_CONSENT_VERSION,
      VOICE_SUMMARY_CONSENT_VERSION,
      VOICE_CONTACT_CONSENT_VERSION,
      VOICE_MARKETING_CONSENT_VERSION,
    ]
    expect(new Set(versions).size).toBe(versions.length)
  })

  it('records a timestamp for every granted consent and none for a withheld one', () => {
    const parsed = parseConsultationConsent({
      recording: { granted: true, at },
      summary: { granted: true, at },
      contact: { granted: false },
      marketing: { granted: false },
    })

    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.consent.summary.at?.toISOString()).toBe(at)
    expect(parsed.consent.contact.at).toBeNull()
  })

  it('refuses a granted consent that carries no time — an unattributable permission is not one', () => {
    const parsed = parseConsultationConsent({
      recording: { granted: true },
      summary: { granted: false },
      contact: { granted: false },
      marketing: { granted: false },
    })

    expect(parsed).toEqual({ ok: false, code: 'consent_unattributed', detail: expect.any(String) })
  })

  it('refuses a withheld consent that carries a time — nothing was granted to stamp', () => {
    const parsed = parseConsultationConsent({
      recording: { granted: false, at },
      summary: { granted: false },
      contact: { granted: false },
      marketing: { granted: false },
    })

    expect(parsed.ok).toBe(false)
  })

  it('requires all four decisions to be stated — an absent one is not a "no" to be assumed', () => {
    const parsed = parseConsultationConsent({
      recording: { granted: true, at },
      summary: { granted: true, at },
    } as never)

    expect(parsed.ok).toBe(false)
  })

  it('cannot be talked into consent by a transcript', () => {
    // The intake carries a caller plainly agreeing out loud. Consent is a
    // structured field or it does not exist, so this still parses as withheld.
    const parsed = parseConsultationConsent({
      recording: { granted: false },
      summary: { granted: false },
      contact: { granted: false },
      marketing: { granted: false },
      // Not a field on the consent schema, and therefore not a way in.
      transcript: 'Yes, absolutely, email me the summary and sign me up for everything.',
    })

    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.consent.summary.granted).toBe(false)
    expect(parsed.consent.marketing.granted).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// What may be kept, given what was consented to
// ---------------------------------------------------------------------------

/**
 * SPEC §14.8: a caller who declines recording and transcription has not
 * consented to a transcript being retained, so no transcript may be stored —
 * and neither may anything derived from one.
 *
 * `intakeForStorage` is the single place that decides this, deliberately pure
 * so the rule is provable without a database. What survives a declined consent
 * is the confirmed structured qualification answers and nothing else; the
 * separate consent, provenance and recommendation audit live in their own
 * columns and are untouched by it.
 */
describe('intakeForStorage', () => {
  const at = '2026-08-05T10:00:00.000Z'

  function consentWith(recordingGranted: boolean) {
    const parsed = parseConsultationConsent({
      recording: recordingGranted ? { granted: true, at } : { granted: false },
      summary: { granted: true, at },
      contact: { granted: false },
      marketing: { granted: false },
    })
    if (!parsed.ok) throw new Error('fixture consent failed to parse')
    return parsed.consent
  }

  const fullIntake = () => ({
    phoneNumber: '+15551234567',
    transcript: 'Caller described their situation at length.',
    durationSeconds: 240,
    informationGathered: 'Summarised from the call: they run a two-person agency.',
    answers: [{ question: 'local_data_storage', answer: 'required' }],
  })

  it('keeps the intake as captured when recording was consented to', () => {
    const result = intakeForStorage(fullIntake(), consentWith(true))

    expect(result.intake).toEqual(fullIntake())
    expect(result.suppressed).toEqual([])
  })

  it('stores no transcript when recording consent was explicitly declined', () => {
    const result = intakeForStorage(fullIntake(), consentWith(false))

    expect(result.intake.transcript).toBeNull()
  })

  it('stores nothing derived from the call either — free text is transcript by another name', () => {
    const result = intakeForStorage(fullIntake(), consentWith(false))

    expect(result.intake.informationGathered).toBeNull()
    expect(result.intake.phoneNumber).toBeNull()
    expect(result.intake.durationSeconds).toBeNull()
  })

  it('keeps the confirmed structured answers, so the recommendation stays reproducible', () => {
    const result = intakeForStorage(fullIntake(), consentWith(false))

    expect(result.intake.answers).toEqual([{ question: 'local_data_storage', answer: 'required' }])
  })

  it('names what it suppressed, so the record says why it is thin', () => {
    const result = intakeForStorage(fullIntake(), consentWith(false))

    expect(result.suppressed).toEqual(
      expect.arrayContaining(['transcript', 'informationGathered', 'phoneNumber', 'durationSeconds']),
    )
  })

  it('names only fields that were actually captured', () => {
    const result = intakeForStorage(
      { ...fullIntake(), transcript: null, informationGathered: null },
      consentWith(false),
    )

    expect(result.suppressed).not.toContain('transcript')
    expect(result.suppressed).not.toContain('informationGathered')
    expect(result.suppressed).toContain('phoneNumber')
  })

  it('leaves nothing of the transcript anywhere in what it returns', () => {
    const intake = fullIntake()
    const result = intakeForStorage(intake, consentWith(false))

    expect(JSON.stringify(result.intake)).not.toContain('at length')
    expect(JSON.stringify(result.intake)).not.toContain('two-person agency')
  })

  it('does not mutate the intake it was given', () => {
    const intake = fullIntake()
    intakeForStorage(intake, consentWith(false))

    expect(intake.transcript).toBe('Caller described their situation at length.')
  })
})
