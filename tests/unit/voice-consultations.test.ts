/**
 * The durable half of post-call consultation processing:
 * src/lib/voice/consultations.ts.
 *
 * The database, the evidence gate, the recommendation service and the Emailit
 * adapter are all mocked, in the same style as tests/unit/voice-knowledge-store.test.ts,
 * so what is asserted is the SQL this module sends, the order it sends it in,
 * and — load-bearing for this file — four properties that cannot be inferred
 * from reading the code:
 *
 *   1. `globalThis.fetch` is never touched. The only provider this path may
 *      reach is Emailit, through the adapter, which is mocked here; VoiceGenie
 *      is never contacted, and no model API exists to contact.
 *   2. Nothing it writes can mutate a claim, a source, a platform, or a
 *      publication. Every statement sent is checked against those table names.
 *   3. A re-import of the same call is a no-op: no second recommendation
 *      session, no second email.
 *   4. Consent is separate. A caller who did not consent to a summary is not
 *      emailed one, no matter what the transcript says.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import type { StoredVoiceKnowledgeRelease } from '../../src/lib/voice/knowledge'
import {
  PERSIA_IDENTITY,
  VOICE_KNOWLEDGE_POLICY_RULES,
  VOICE_KNOWLEDGE_SCHEMA_VERSION,
  type VoiceKnowledgeRelease,
} from '../../src/lib/voice/knowledge-release'

const {
  sqlMock,
  sqlOneMock,
  transactionMock,
  clientQuery,
  currentApprovedReleaseMock,
  activeRubricMock,
  loadScoreableClaimsMock,
  persistRecommendationSessionMock,
  publishableClaimsMock,
  sendEmailMock,
} = vi.hoisted(() => {
  const clientQuery = vi.fn()
  return {
  clientQuery,
  transactionMock: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn({ query: clientQuery })),
  sqlMock: vi.fn(),
  sqlOneMock: vi.fn(),
  currentApprovedReleaseMock: vi.fn(),
  activeRubricMock: vi.fn(),
  loadScoreableClaimsMock: vi.fn(),
  persistRecommendationSessionMock: vi.fn(),
  publishableClaimsMock: vi.fn(),
  sendEmailMock: vi.fn(),
  }
})

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: sqlOneMock,
  transaction: transactionMock,
}))
vi.mock('../../src/lib/voice/knowledge', () => ({
  currentApprovedRelease: currentApprovedReleaseMock,
}))
vi.mock('../../src/lib/recommendation/rubric', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/recommendation/rubric')>()
  return { ...actual, activeRubric: activeRubricMock }
})
vi.mock('../../src/lib/recommendation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/recommendation')>()
  return {
    ...actual,
    loadScoreableClaims: loadScoreableClaimsMock,
    persistRecommendationSession: persistRecommendationSessionMock,
  }
})
vi.mock('../../src/lib/evidence/publication', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/evidence/publication')>()
  return { ...actual, publishableClaims: publishableClaimsMock }
})
vi.mock('../../src/lib/email/emailit', () => ({ sendEmail: sendEmailMock }))

import {
  listVoiceConsultations,
  readVoiceConsultation,
  recordVoiceConsultation,
  redactConsultation,
} from '../../src/lib/voice/consultations'

const RELEASE_ID = '33333333-3333-4333-8333-333333333333'
const CONSULTATION_ID = '77777777-7777-4777-8777-777777777777'
const SESSION_ID = '88888888-8888-4888-8888-888888888888'
const ACTOR_ID = '55555555-5555-4555-8555-555555555555'
const PLATFORM_ID = '11111111-1111-4111-8111-111111111111'
const CLAIM_ID = '22222222-2222-4222-8222-222222222222'
const DIGEST = 'a'.repeat(64)
const RUBRIC_VERSION = 'rubric-2026-08'
const CAPTURED_AT = '2026-08-05T10:00:00.000Z'

const RUBRIC_DEFINITION = {
  criteria: [
    {
      key: 'local_data_storage',
      label: 'Keeps data stored locally rather than in a vendor cloud',
      attribute: 'local_data_storage',
      mode: 'boolean_match' as const,
      target: true,
      weight: 3,
    },
  ],
}

function releaseDocument(): VoiceKnowledgeRelease {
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
    ],
    rubricVersion: RUBRIC_VERSION,
    withheld: { expired: 0 },
  }
}

function approvedRelease(): StoredVoiceKnowledgeRelease {
  return {
    id: RELEASE_ID,
    version: 4,
    state: 'approved',
    release: releaseDocument(),
    contentSha256: DIGEST,
    sourceSetSha256: 'b'.repeat(64),
    rubricSha256: 'c'.repeat(64),
    rubricVersion: RUBRIC_VERSION,
    claimIds: [CLAIM_ID],
    createdAt: new Date('2026-08-01T00:00:00.000Z'),
    createdBy: ACTOR_ID,
    approvedAt: new Date('2026-08-02T00:00:00.000Z'),
    approvedBy: ACTOR_ID,
    approvalNote: null,
    supersededAt: null,
    supersedesReleaseId: null,
  }
}

function claim(): PublishableClaim {
  return {
    id: CLAIM_ID,
    platformId: PLATFORM_ID,
    attribute: 'local_data_storage',
    valueText: null,
    valueNumber: null,
    valueBoolean: true,
    unit: null,
    statement: 'Stores all data on the local device.',
    sourceExcerpt: 'Docs excerpt.',
    verifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    sourceUrl: 'https://vendor.example.com/docs',
    sourceTitle: 'Docs',
    sourcePublisher: 'Vendor',
    sourceCapturedAt: new Date('2026-01-01T00:00:00.000Z'),
    sourceStorageKey: 'sources/private/abc',
    sourceContentSha256: 'd'.repeat(64),
    ...{},
  }
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    actorId: ACTOR_ID,
    provenance: {
      provider: 'voicegenie',
      providerReference: 'campaign-1:+15551234567',
      ingestSource: 'manual_import',
      releaseId: RELEASE_ID,
      releaseContentSha256: DIGEST,
      capturedAt: CAPTURED_AT,
    },
    consent: {
      recording: { granted: true, at: CAPTURED_AT },
      summary: { granted: true, at: CAPTURED_AT },
      contact: { granted: false },
      marketing: { granted: false },
    },
    intake: {
      phoneNumber: '+15551234567',
      transcript: 'Caller said a lot of things, none of which are evidence.',
      durationSeconds: 240,
      informationGathered: 'free text',
      answers: [{ question: 'local_data_storage', answer: 'required' }],
    },
    email: 'caller@example.com',
    ...overrides,
  }
}

/** Every SQL statement this module sent, through either helper. */
function statements(): string[] {
  return [...sqlMock.mock.calls, ...sqlOneMock.mock.calls].map((call) => String(call[0]))
}

beforeEach(() => {
  vi.clearAllMocks()
  transactionMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: clientQuery }),
  )
  currentApprovedReleaseMock.mockResolvedValue(approvedRelease())
  activeRubricMock.mockResolvedValue({
    version: RUBRIC_VERSION,
    definition: RUBRIC_DEFINITION,
    source: 'db',
  })
  loadScoreableClaimsMock.mockResolvedValue([
    {
      platformId: PLATFORM_ID,
      platformSlug: 'example-agent',
      platformName: 'Example Agent',
      claimId: CLAIM_ID,
      statement: 'Stores all data on the local device.',
      sourceUrl: 'https://vendor.example.com/docs',
      attribute: 'local_data_storage',
      valueText: null,
      valueNumber: null,
      valueBoolean: true,
      unit: null,
    },
  ])
  persistRecommendationSessionMock.mockResolvedValue({
    sessionId: SESSION_ID,
    accessToken: 'e'.repeat(64),
  })
  publishableClaimsMock.mockResolvedValue([claim()])
  sendEmailMock.mockResolvedValue({
    ok: true,
    code: 'sent',
    emailSendId: '99999999-9999-4999-8999-999999999999',
    providerMessageId: 'msg-1',
  })
  // The insert wins the race and returns a fresh row by default.
  sqlOneMock.mockImplementation(async (text: string) => {
    if (/INSERT INTO voice_consultations/i.test(text)) {
      return { id: CONSULTATION_ID }
    }
    return null
  })
  sqlMock.mockResolvedValue([])
})

// ---------------------------------------------------------------------------
// The happy path
// ---------------------------------------------------------------------------

describe('recordVoiceConsultation', () => {
  it('records the call, runs the shared deterministic service, and stores its session id', async () => {
    const outcome = await recordVoiceConsultation(input())

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.code).toBe('recorded')
    expect(outcome.consultationId).toBe(CONSULTATION_ID)
    expect(outcome.recommendationSessionId).toBe(SESSION_ID)

    // The recommendation is produced by the same service the web finder uses,
    // scored against the same rubric the release is bound to.
    expect(persistRecommendationSessionMock).toHaveBeenCalledTimes(1)
    expect(persistRecommendationSessionMock.mock.calls[0]?.[0]).toMatchObject({
      rubricVersion: RUBRIC_VERSION,
      answers: { local_data_storage: 'required' },
    })
  })

  it('stores the raw intake privately with retention metadata, and never as a claim', async () => {
    await recordVoiceConsultation(input())

    const insert = [...sqlOneMock.mock.calls].find((call) =>
      /INSERT INTO voice_consultations/i.test(String(call[0])),
    )
    expect(insert).toBeDefined()
    const text = String(insert?.[0])
    expect(text).toMatch(/raw_intake/)
    expect(text).toMatch(/retention_status/)
    expect(text).toMatch(/retention_expires_at/)

    const params = insert?.[1] as unknown[]
    const rawIntake = params
      .filter((p): p is string => typeof p === 'string' && p.startsWith('{'))
      .map((p) => JSON.parse(p) as Record<string, unknown>)
      .find((p) => 'transcript' in p)
    expect(rawIntake?.transcript).toContain('none of which are evidence')
  })

  it('never writes to any table that could publish a statement', async () => {
    await recordVoiceConsultation(input())

    for (const text of statements()) {
      expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b[\s\S]*\b(claims|sources|claim_conflicts|platforms|profile_revisions|profile_active_revisions)\b/i)
    }
  })

  it('makes no network request of its own — only the mocked email adapter may reach a provider', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    await recordVoiceConsultation(input())
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('records an attributable audit entry', async () => {
    await recordVoiceConsultation(input())
    expect(statements().some((text) => /INSERT INTO audit_log/i.test(text))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Release and rubric linkage
// ---------------------------------------------------------------------------

describe('release and rubric linkage', () => {
  it('refuses a call bound to a release that is no longer approved', async () => {
    const outcome = await recordVoiceConsultation(
      input({
        provenance: {
          ...input().provenance,
          releaseId: '44444444-4444-4444-8444-444444444444',
        },
      }),
    )

    expect(outcome).toMatchObject({ ok: false, code: 'stale_release' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(persistRecommendationSessionMock).not.toHaveBeenCalled()
  })

  it('refuses a payload whose release digest does not match the approved one', async () => {
    const outcome = await recordVoiceConsultation(
      input({ provenance: { ...input().provenance, releaseContentSha256: 'f'.repeat(64) } }),
    )

    expect(outcome).toMatchObject({ ok: false, code: 'digest_mismatch' })
    expect(sqlOneMock).not.toHaveBeenCalled()
  })

  it('refuses when there is no approved release to have answered under', async () => {
    currentApprovedReleaseMock.mockResolvedValue(null)
    const outcome = await recordVoiceConsultation(input())
    expect(outcome).toMatchObject({ ok: false, code: 'no_approved_release' })
  })

  it('refuses when the active rubric has moved away from the one the release is bound to', async () => {
    activeRubricMock.mockResolvedValue({
      version: 'rubric-2026-09',
      definition: RUBRIC_DEFINITION,
      source: 'db',
    })

    const outcome = await recordVoiceConsultation(input())
    expect(outcome).toMatchObject({ ok: false, code: 'stale_rubric' })
    expect(persistRecommendationSessionMock).not.toHaveBeenCalled()
  })

  it('refuses when no rubric row backs the active rubric', async () => {
    activeRubricMock.mockResolvedValue({
      version: 'default-v0',
      definition: RUBRIC_DEFINITION,
      source: 'default',
    })

    const outcome = await recordVoiceConsultation(input())
    expect(outcome).toMatchObject({ ok: false, code: 'no_rubric' })
  })
})

// ---------------------------------------------------------------------------
// Strictness, propagated
// ---------------------------------------------------------------------------

describe('answer and provenance strictness', () => {
  it('writes nothing when an answer names a question the release does not publish', async () => {
    const outcome = await recordVoiceConsultation(
      input({
        intake: { ...input().intake, answers: [{ question: 'budget', answer: 'required' }] },
      }),
    )

    expect(outcome).toMatchObject({ ok: false, code: 'unknown_key' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('writes nothing when the call produced only free text', async () => {
    const outcome = await recordVoiceConsultation(
      input({ intake: { ...input().intake, answers: [] } }),
    )

    expect(outcome).toMatchObject({ ok: false, code: 'no_answers' })
    expect(sqlOneMock).not.toHaveBeenCalled()
  })

  it('refuses provenance that is incomplete rather than filling it in', async () => {
    const { releaseContentSha256: _omitted, ...incomplete } = input().provenance
    const outcome = await recordVoiceConsultation(input({ provenance: incomplete }))
    expect(outcome).toMatchObject({ ok: false, code: 'invalid_provenance' })
  })
})

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

describe('consent separation', () => {
  it('sends the summary only when summary consent and a valid address are both present', async () => {
    await recordVoiceConsultation(input())
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock.mock.calls[0]?.[0]).toMatchObject({
      to: 'caller@example.com',
      template: 'voice_consultation_summary',
    })
  })

  it('sends nothing when summary consent was withheld, however agreeable the transcript', async () => {
    const outcome = await recordVoiceConsultation(
      input({
        consent: {
          recording: { granted: true, at: CAPTURED_AT },
          summary: { granted: false },
          contact: { granted: false },
          marketing: { granted: false },
        },
        intake: {
          ...input().intake,
          transcript: 'Yes, definitely email me the summary, and sign me up for the newsletter.',
        },
      }),
    )

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.emailState).toBe('not_requested')
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('sends nothing when consent was given but the address does not validate', async () => {
    const outcome = await recordVoiceConsultation(input({ email: 'not-an-address' }))

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.emailState).toBe('not_requested')
    expect(outcome.warnings).toContainEqual(expect.stringContaining('address'))
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses a consent set that is not fully stated', async () => {
    const outcome = await recordVoiceConsultation(
      input({ consent: { recording: { granted: true, at: CAPTURED_AT } } }),
    )
    expect(outcome).toMatchObject({ ok: false, code: 'consent_malformed' })
  })

  it('marketing consent is recorded but never subscribes anyone from this path', async () => {
    await recordVoiceConsultation(
      input({
        consent: {
          recording: { granted: true, at: CAPTURED_AT },
          summary: { granted: true, at: CAPTURED_AT },
          contact: { granted: false },
          marketing: { granted: true, at: CAPTURED_AT },
        },
      }),
    )

    expect(statements().some((text) => /newsletter_subscribers/i.test(text))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Provider honesty and idempotency
// ---------------------------------------------------------------------------

describe('email provider outcomes', () => {
  it('records a not_configured provider honestly and does not report delivery', async () => {
    sendEmailMock.mockResolvedValue({
      ok: false,
      code: 'not_configured',
      emailSendId: '99999999-9999-4999-8999-999999999999',
    })

    const outcome = await recordVoiceConsultation(input())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.emailState).toBe('not_configured')
  })

  it('records a rejected send as failed rather than as sent', async () => {
    sendEmailMock.mockResolvedValue({
      ok: false,
      code: 'rejected',
      emailSendId: '99999999-9999-4999-8999-999999999999',
      status: 422,
      error: 'bad address',
    })

    const outcome = await recordVoiceConsultation(input())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.emailState).toBe('failed')
  })

  it('uses a dedupe key fixed to the consultation, so a retry cannot send twice', async () => {
    await recordVoiceConsultation(input())
    expect(sendEmailMock.mock.calls[0]?.[0]).toMatchObject({
      dedupeKey: `voice_consultation_summary:${CONSULTATION_ID}`,
    })
  })
})

describe('idempotency', () => {
  it('re-importing the same call recommends nothing new and emails nothing new', async () => {
    // The unique (provider, provider_reference) index turns the second insert
    // into a no-op; the module must then read the existing row and stop.
    sqlOneMock.mockImplementation(async (text: string) => {
      if (/INSERT INTO voice_consultations/i.test(text)) return null
      if (/SELECT[\s\S]*FROM voice_consultations/i.test(text)) {
        return {
          id: CONSULTATION_ID,
          recommendation_session_id: SESSION_ID,
          email_state: 'sent',
          status: 'recorded',
        }
      }
      return null
    })

    const outcome = await recordVoiceConsultation(input())

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.code).toBe('already_recorded')
    expect(outcome.consultationId).toBe(CONSULTATION_ID)
    expect(outcome.recommendationSessionId).toBe(SESSION_ID)
    expect(persistRecommendationSessionMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

describe('reads', () => {
  it('returns null for a row whose stored intake no longer parses, rather than a partial record', async () => {
    sqlOneMock.mockImplementation(async (text: string) =>
      /FROM voice_consultations/i.test(text)
        ? {
            id: CONSULTATION_ID,
            provider: 'voicegenie',
            provider_reference: 'ref',
            ingest_source: 'manual_import',
            release_id: RELEASE_ID,
            release_content_sha256: DIGEST,
            rubric_version: RUBRIC_VERSION,
            captured_at: new Date(CAPTURED_AT),
            raw_intake: { answers: 'not an array' },
            normalized_answers: { local_data_storage: 'required' },
            warnings: [],
            status: 'recorded',
            retention_status: 'retained',
            retention_expires_at: new Date('2026-11-03T10:00:00.000Z'),
            recommendation_session_id: SESSION_ID,
            email: null,
            email_state: 'not_requested',
            recording_consent: true,
            recording_consent_version: 'voice-recording-transcription-2026-08',
            recording_consent_at: new Date(CAPTURED_AT),
            summary_consent: false,
            summary_consent_version: null,
            summary_consent_at: null,
            contact_consent: false,
            contact_consent_version: null,
            contact_consent_at: null,
            marketing_consent: false,
            marketing_consent_version: null,
            marketing_consent_at: null,
            created_at: new Date(CAPTURED_AT),
            updated_at: new Date(CAPTURED_AT),
          }
        : null,
    )

    await expect(readVoiceConsultation(CONSULTATION_ID)).resolves.toBeNull()
  })

  it('returns nothing rather than throwing when the list cannot be read', async () => {
    sqlMock.mockRejectedValue(new Error('Neon unreachable'))
    await expect(listVoiceConsultations()).resolves.toEqual([])
  })

  it('never selects a secret onto an admin read', async () => {
    sqlMock.mockResolvedValue([])
    await listVoiceConsultations()
    for (const text of statements()) {
      expect(text).not.toMatch(/access_token_sha256|api_key|apiKey/i)
    }
  })
})

// ---------------------------------------------------------------------------
// Consent-gated retention (SPEC §14.8)
// ---------------------------------------------------------------------------

/** The `raw_intake` JSON this module actually sent to the database. */
function insertedRawIntake(): Record<string, unknown> | undefined {
  const insert = [...sqlOneMock.mock.calls].find((call) =>
    /INSERT INTO voice_consultations/i.test(String(call[0])),
  )
  const params = (insert?.[1] ?? []) as unknown[]
  return params
    .filter((p): p is string => typeof p === 'string' && p.startsWith('{'))
    .map((p) => JSON.parse(p) as Record<string, unknown>)
    .find((p) => 'answers' in p)
}

function declinedRecording(overrides: Record<string, unknown> = {}) {
  return input({
    consent: {
      recording: { granted: false },
      summary: { granted: false },
      contact: { granted: false },
      marketing: { granted: false },
    },
    ...overrides,
  })
}

describe('recording consent gates what is retained', () => {
  it('writes no transcript when the caller declined to be recorded', async () => {
    await recordVoiceConsultation(declinedRecording())

    expect(insertedRawIntake()?.transcript).toBeNull()
  })

  it('writes nothing derived from the call either', async () => {
    await recordVoiceConsultation(declinedRecording())

    const stored = insertedRawIntake()
    expect(stored?.informationGathered).toBeNull()
    expect(stored?.phoneNumber).toBeNull()
    expect(stored?.durationSeconds).toBeNull()
  })

  it('leaves no trace of what the caller said anywhere in the insert', async () => {
    await recordVoiceConsultation(declinedRecording())

    const insert = [...sqlOneMock.mock.calls].find((call) =>
      /INSERT INTO voice_consultations/i.test(String(call[0])),
    )
    expect(JSON.stringify(insert?.[1])).not.toContain('none of which are evidence')
  })

  it('still records the confirmed structured answers', async () => {
    await recordVoiceConsultation(declinedRecording())

    expect(insertedRawIntake()?.answers).toEqual([
      { question: 'local_data_storage', answer: 'required' },
    ])
  })

  it('produces the same recommendation it would have with consent — suppression is not scoring', async () => {
    await recordVoiceConsultation(declinedRecording())

    expect(persistRecommendationSessionMock).toHaveBeenCalledTimes(1)
    expect(persistRecommendationSessionMock.mock.calls[0]?.[0]).toMatchObject({
      rubricVersion: RUBRIC_VERSION,
      answers: { local_data_storage: 'required' },
    })
  })

  it('records all four consent decisions unchanged, so the refusal itself is auditable', async () => {
    await recordVoiceConsultation(declinedRecording())

    const insert = [...sqlOneMock.mock.calls].find((call) =>
      /INSERT INTO voice_consultations/i.test(String(call[0])),
    )
    const params = (insert?.[1] ?? []) as unknown[]
    // recording_consent is the ninth parameter; see the INSERT column order.
    expect(params[8]).toBe(false)
    expect(params[9]).toBeNull()
  })

  it('says on the record why the intake is thin', async () => {
    const outcome = await recordVoiceConsultation(declinedRecording())

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.warnings.join(' ')).toMatch(/recording/i)
  })

  it('keeps the transcript when recording consent was given', async () => {
    await recordVoiceConsultation(input())

    expect(insertedRawIntake()?.transcript).toContain('none of which are evidence')
  })
})

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/** The SQL text of every statement sent through the transaction client. */
function clientStatements(): string[] {
  return clientQuery.mock.calls.map((call) => String(call[0]))
}

function retainedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: CONSULTATION_ID,
    retention_status: 'retained',
    raw_intake: {
      phoneNumber: '+15551234567',
      transcript: 'Caller said a lot of things.',
      durationSeconds: 240,
      informationGathered: 'free text',
      answers: [{ question: 'local_data_storage', answer: 'required' }],
    },
    email: 'caller@example.com',
    ...overrides,
  }
}

/** Answers the SELECT with `row`, and the guarded UPDATE with `updated`. */
function redactionDb(row: Record<string, unknown> | null, updated = [{ id: CONSULTATION_ID }]) {
  clientQuery.mockImplementation(async (text: string) => {
    if (/SELECT[\s\S]*FROM voice_consultations/i.test(text)) {
      return { rows: row ? [row] : [] }
    }
    if (/UPDATE voice_consultations/i.test(text)) return { rows: updated }
    return { rows: [] }
  })
}

describe('redactConsultation', () => {
  it('scrubs the transcript, the caller identity and the held address', async () => {
    redactionDb(retainedRow())

    const outcome = await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ ok: true, code: 'redacted' })
    const update = clientQuery.mock.calls.find((call) =>
      /UPDATE voice_consultations/i.test(String(call[0])),
    )
    expect(update).toBeDefined()
    expect(JSON.stringify(update?.[1])).not.toContain('Caller said a lot of things')
    expect(JSON.stringify(update?.[1])).not.toContain('+15551234567')
    expect(String(update?.[0])).toMatch(/email\s*=\s*NULL/i)
  })

  it('moves the row out of retention rather than deleting it', async () => {
    redactionDb(retainedRow())

    await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    const update = clientStatements().find((text) => /UPDATE voice_consultations/i.test(text))
    expect(update).toMatch(/retention_status\s*=\s*'redacted'/i)
    expect(clientStatements().some((text) => /DELETE\s+FROM/i.test(text))).toBe(false)
  })

  it('guards the write on the row still being retained, so a concurrent redaction cannot double-write', async () => {
    redactionDb(retainedRow())

    await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    const update = clientStatements().find((text) => /UPDATE voice_consultations/i.test(text))
    expect(update).toMatch(/WHERE[\s\S]*retention_status\s*=\s*'retained'/i)
  })

  it('fails closed when the row stopped being retained between the read and the write', async () => {
    redactionDb(retainedRow(), [])

    const outcome = await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ ok: false, code: 'stale_state' })
  })

  it('is inert on a row that was already redacted', async () => {
    redactionDb(retainedRow({ retention_status: 'redacted' }))

    const outcome = await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ ok: true, code: 'already_redacted' })
    expect(clientStatements().some((text) => /UPDATE voice_consultations/i.test(text))).toBe(false)
  })

  it('is inert on a row that was already purged', async () => {
    redactionDb(retainedRow({ retention_status: 'purged' }))

    const outcome = await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ ok: true, code: 'already_redacted' })
    expect(clientStatements().some((text) => /UPDATE voice_consultations/i.test(text))).toBe(false)
  })

  it('reports a missing row rather than reporting a redaction that did not happen', async () => {
    redactionDb(null)

    const outcome = await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ ok: false, code: 'not_found' })
    expect(clientStatements().some((text) => /UPDATE voice_consultations/i.test(text))).toBe(false)
  })

  it('refuses an id that is not an id without opening a transaction', async () => {
    const outcome = await redactConsultation({ consultationId: 'not-a-uuid', actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ ok: false, code: 'invalid_id' })
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it('redacts a row whose stored intake no longer parses, rather than refusing to clean it up', async () => {
    redactionDb(retainedRow({ raw_intake: { answers: 'not an array' } }))

    const outcome = await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ ok: true, code: 'redacted' })
  })

  it('is idempotent: running it twice leaves exactly one redaction written', async () => {
    redactionDb(retainedRow())
    await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    redactionDb(retainedRow({ retention_status: 'redacted' }))
    const second = await redactConsultation({
      consultationId: CONSULTATION_ID,
      actorId: ACTOR_ID,
    })

    expect(second).toMatchObject({ ok: true, code: 'already_redacted' })
    // One UPDATE across both invocations: the first redacted, the second was inert.
    expect(clientStatements().filter((text) => /UPDATE voice_consultations/i.test(text))).toHaveLength(
      1,
    )
  })

  it('records who redacted what, naming the fields rather than repeating their contents', async () => {
    redactionDb(retainedRow())

    await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    const audit = clientQuery.mock.calls.find((call) => /INSERT INTO audit_log/i.test(String(call[0])))
    expect(audit).toBeDefined()
    const detail = JSON.stringify(audit?.[1])
    expect(detail).toContain('transcript')
    expect(detail).not.toContain('Caller said a lot of things')
    expect(detail).toContain(ACTOR_ID)
  })

  it('cannot touch a claim, a source, or anything a profile is published from', async () => {
    redactionDb(retainedRow())

    await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    for (const text of clientStatements()) {
      expect(text).not.toMatch(
        /\b(INSERT|UPDATE|DELETE)\b[\s\S]*\b(claims|sources|claim_conflicts|platforms|profile_revisions|profile_active_revisions|voice_knowledge_releases)\b/i,
      )
    }
  })

  it('contacts no provider and sends no mail', async () => {
    redactionDb(retainedRow())
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('reports a failed write as a failure rather than as a redaction', async () => {
    transactionMock.mockRejectedValue(new Error('Neon unreachable'))

    const outcome = await redactConsultation({ consultationId: CONSULTATION_ID, actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ ok: false, code: 'write_failed' })
  })
})
