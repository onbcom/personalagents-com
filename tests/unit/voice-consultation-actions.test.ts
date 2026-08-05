/**
 * The manual consultation import action (src/app/admin/consultations/actions.ts).
 *
 * Same rationale as tests/unit/voice-knowledge-actions.test.ts: a server action
 * is a POST endpoint the rendering page does not protect. This one is the ONLY
 * write path into `voice_consultations`, deliberately — there is no public
 * route, signed or unsigned, that creates one — so what matters here is that it
 * authorises before anything else, bounds and parses its input rather than
 * trusting it, and never reaches the recording service on a refusal.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireOperator: vi.fn(),
  recordVoiceConsultation: vi.fn(),
  redactConsultation: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))

vi.mock('@/lib/session', async () => {
  const actual =
    await vi.importActual<typeof import('../../src/lib/session')>('../../src/lib/session')
  return { ...actual, requireOperator: mocks.requireOperator }
})

vi.mock('@/lib/voice/consultations', () => ({
  recordVoiceConsultation: mocks.recordVoiceConsultation,
  redactConsultation: mocks.redactConsultation,
}))

import { NotAuthorisedError } from '../../src/lib/session'
import {
  importVoiceConsultationAction,
  redactConsultationAction,
} from '../../src/app/admin/consultations/actions'
import { MAX_IMPORT_BYTES } from '../../src/app/admin/consultations/limits'

const OPERATOR = {
  id: '99999999-9999-4999-8999-999999999999',
  email: 'operator@example.com',
  role: 'operator' as const,
}

const IDLE = { ok: false, message: '' }

const CONSULTATION_ID = '77777777-7777-4777-8777-777777777777'

const PAYLOAD = {
  provenance: {
    provider: 'voicegenie',
    providerReference: 'campaign-1:+15551234567',
    ingestSource: 'manual_import',
    releaseId: '33333333-3333-4333-8333-333333333333',
    releaseContentSha256: 'a'.repeat(64),
    capturedAt: '2026-08-05T10:00:00.000Z',
  },
  consent: {
    recording: { granted: true, at: '2026-08-05T10:00:00.000Z' },
    summary: { granted: false },
    contact: { granted: false },
    marketing: { granted: false },
  },
  intake: {
    phoneNumber: '+15551234567',
    transcript: null,
    durationSeconds: 120,
    informationGathered: null,
    answers: [{ question: 'local_data_storage', answer: 'required' }],
  },
}

function form(payload: string): FormData {
  const data = new FormData()
  data.set('payload', payload)
  return data
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireOperator.mockResolvedValue(OPERATOR)
  mocks.redactConsultation.mockResolvedValue({
    ok: true,
    code: 'redacted',
    consultationId: CONSULTATION_ID,
    clearedFields: ['transcript', 'phoneNumber'],
  })
  mocks.recordVoiceConsultation.mockResolvedValue({
    ok: true,
    code: 'recorded',
    consultationId: '77777777-7777-4777-8777-777777777777',
    recommendationSessionId: '88888888-8888-4888-8888-888888888888',
    emailState: 'not_requested',
    warnings: [],
  })
})

describe('importVoiceConsultationAction', () => {
  it('refuses an unauthenticated caller before touching the recording service', async () => {
    mocks.requireOperator.mockRejectedValue(new NotAuthorisedError())

    const state = await importVoiceConsultationAction(IDLE, form(JSON.stringify(PAYLOAD)))

    expect(state.ok).toBe(false)
    expect(mocks.recordVoiceConsultation).not.toHaveBeenCalled()
  })

  it('records an authorised import through the shared service, attributing the operator', async () => {
    const state = await importVoiceConsultationAction(IDLE, form(JSON.stringify(PAYLOAD)))

    expect(state.ok).toBe(true)
    expect(mocks.recordVoiceConsultation).toHaveBeenCalledTimes(1)
    expect(mocks.recordVoiceConsultation.mock.calls[0]?.[0]).toMatchObject({
      actorId: OPERATOR.id,
      provenance: expect.objectContaining({ ingestSource: 'manual_import' }),
    })
  })

  it('forces the ingest source to manual import rather than letting the payload name one', async () => {
    const state = await importVoiceConsultationAction(
      IDLE,
      form(
        JSON.stringify({
          ...PAYLOAD,
          provenance: { ...PAYLOAD.provenance, ingestSource: 'authenticated_pull' },
        }),
      ),
    )

    expect(state.ok).toBe(true)
    expect(mocks.recordVoiceConsultation.mock.calls[0]?.[0].provenance.ingestSource).toBe(
      'manual_import',
    )
  })

  it('rejects a payload larger than the import bound without parsing it', async () => {
    const oversized = 'x'.repeat(MAX_IMPORT_BYTES + 1)

    const state = await importVoiceConsultationAction(IDLE, form(oversized))

    expect(state.ok).toBe(false)
    expect(state.message).toMatch(/too large/i)
    expect(mocks.recordVoiceConsultation).not.toHaveBeenCalled()
  })

  it('reports unreadable JSON instead of guessing at it', async () => {
    const state = await importVoiceConsultationAction(IDLE, form('{not json'))

    expect(state.ok).toBe(false)
    expect(mocks.recordVoiceConsultation).not.toHaveBeenCalled()
  })

  it('reports a service refusal to the operator with its code, and claims nothing was stored', async () => {
    mocks.recordVoiceConsultation.mockResolvedValue({
      ok: false,
      code: 'stale_release',
      detail: 'not the approved release',
    })

    const state = await importVoiceConsultationAction(IDLE, form(JSON.stringify(PAYLOAD)))

    expect(state.ok).toBe(false)
    expect(state.message).toContain('stale_release')
  })

  it('does not report a delivery the provider did not confirm', async () => {
    mocks.recordVoiceConsultation.mockResolvedValue({
      ok: true,
      code: 'recorded',
      consultationId: '77777777-7777-4777-8777-777777777777',
      recommendationSessionId: '88888888-8888-4888-8888-888888888888',
      emailState: 'not_configured',
      warnings: [],
    })

    const state = await importVoiceConsultationAction(IDLE, form(JSON.stringify(PAYLOAD)))

    expect(state.ok).toBe(true)
    expect(state.message).toMatch(/not_configured/)
    expect(state.message).not.toMatch(/\bsent\b/i)
  })
})

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/**
 * A FormData whose reads are observable, so "authenticated before the form is
 * parsed" can be asserted as an ordering rather than read off the source.
 */
function watchedForm(fields: Record<string, string>) {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  const get = vi.spyOn(data, 'get')
  return { data, get }
}

describe('redactConsultationAction', () => {
  it('refuses an unauthenticated caller without reading the form at all', async () => {
    mocks.requireOperator.mockRejectedValue(new NotAuthorisedError())
    const { data, get } = watchedForm({ consultationId: CONSULTATION_ID, confirm: 'on' })

    const state = await redactConsultationAction(IDLE, data)

    expect(state.ok).toBe(false)
    expect(get).not.toHaveBeenCalled()
    expect(mocks.redactConsultation).not.toHaveBeenCalled()
  })

  it('authenticates before it reads the form', async () => {
    const { data, get } = watchedForm({ consultationId: CONSULTATION_ID, confirm: 'on' })

    await redactConsultationAction(IDLE, data)

    expect(mocks.requireOperator.mock.invocationCallOrder[0]).toBeLessThan(
      get.mock.invocationCallOrder[0] as number,
    )
  })

  it('redacts an authorised, confirmed request and attributes it to the operator', async () => {
    const { data } = watchedForm({ consultationId: CONSULTATION_ID, confirm: 'on' })

    const state = await redactConsultationAction(IDLE, data)

    expect(state.ok).toBe(true)
    expect(mocks.redactConsultation).toHaveBeenCalledWith({
      consultationId: CONSULTATION_ID,
      actorId: OPERATOR.id,
    })
  })

  it('names what it cleared without repeating any of it', async () => {
    const { data } = watchedForm({ consultationId: CONSULTATION_ID, confirm: 'on' })

    const state = await redactConsultationAction(IDLE, data)

    expect(state.message).toContain('transcript')
  })

  it('does nothing when the confirmation was not given', async () => {
    const { data } = watchedForm({ consultationId: CONSULTATION_ID })

    const state = await redactConsultationAction(IDLE, data)

    expect(state.ok).toBe(false)
    expect(state.message).toMatch(/confirm/i)
    expect(mocks.redactConsultation).not.toHaveBeenCalled()
  })

  it('does nothing when no consultation was named', async () => {
    const { data } = watchedForm({ confirm: 'on' })

    const state = await redactConsultationAction(IDLE, data)

    expect(state.ok).toBe(false)
    expect(mocks.redactConsultation).not.toHaveBeenCalled()
  })

  it('reports an already-redacted consultation as what it is, not as a fresh redaction', async () => {
    mocks.redactConsultation.mockResolvedValue({
      ok: true,
      code: 'already_redacted',
      consultationId: CONSULTATION_ID,
      clearedFields: [],
    })
    const { data } = watchedForm({ consultationId: CONSULTATION_ID, confirm: 'on' })

    const state = await redactConsultationAction(IDLE, data)

    expect(state.ok).toBe(true)
    expect(state.message).toMatch(/already/i)
  })

  it('reports a refusal with its code and claims nothing was cleared', async () => {
    mocks.redactConsultation.mockResolvedValue({
      ok: false,
      code: 'stale_state',
      detail: 'it moved',
    })
    const { data } = watchedForm({ consultationId: CONSULTATION_ID, confirm: 'on' })

    const state = await redactConsultationAction(IDLE, data)

    expect(state.ok).toBe(false)
    expect(state.message).toContain('stale_state')
  })

  it('refreshes the surfaces that display retention state', async () => {
    const { data } = watchedForm({ consultationId: CONSULTATION_ID, confirm: 'on' })

    await redactConsultationAction(IDLE, data)

    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/admin/consultations/${CONSULTATION_ID}/`)
  })
})
