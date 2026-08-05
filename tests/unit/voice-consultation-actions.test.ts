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
}))

import { NotAuthorisedError } from '../../src/lib/session'
import { importVoiceConsultationAction } from '../../src/app/admin/consultations/actions'
import { MAX_IMPORT_BYTES } from '../../src/app/admin/consultations/limits'

const OPERATOR = {
  id: '99999999-9999-4999-8999-999999999999',
  email: 'operator@example.com',
  role: 'operator' as const,
}

const IDLE = { ok: false, message: '' }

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
