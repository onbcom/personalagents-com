/**
 * What the report-intake actions TELL an operator happened to their bytes.
 *
 * Both intake paths used to branch on `outcome.duplicate`, and intake sets that
 * flag for two different events. So an `in_flight` result — different bytes,
 * discarded because the run still has work outstanding — was reported as "these
 * exact bytes were already on file", and a `quarantine` — a report held for
 * identity review, its job inserted already cancelled — fell through to "queued
 * as job X". Both are false statements about the operator's own submission, in a
 * codebase whose stated core value is that no unsupported statement is made.
 *
 * `intakeResearchReport` is mocked: the identity rules are asserted in
 * research-intake.test.ts and are not restated here. What is asserted here is
 * that each disposition is reported as itself, and that the explanation intake
 * already produced (`identityWarnings`, `quarantineReason`) reaches the screen
 * rather than being dropped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireOperator: vi.fn(),
  intakeResearchReport: vi.fn(),
  finalizeReportUpload: vi.fn(),
  reserveReportUpload: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))

vi.mock('@/lib/session', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/session')>(
    '../../src/lib/session',
  )
  return { ...actual, requireOperator: mocks.requireOperator }
})

vi.mock('@/lib/research/intake', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/research/intake')>(
    '../../src/lib/research/intake',
  )
  return { ...actual, intakeResearchReport: mocks.intakeResearchReport }
})

vi.mock('@/lib/research/upload', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/research/upload')>(
    '../../src/lib/research/upload',
  )
  return {
    ...actual,
    finalizeReportUpload: mocks.finalizeReportUpload,
    reserveReportUpload: mocks.reserveReportUpload,
  }
})

import { UploadError } from '../../src/lib/research/upload'
import {
  finalizeReportUploadAction,
  reserveReportUploadAction,
  submitResearchReportAction,
} from '../../src/app/admin/research/actions'

const OPERATOR = { id: '33333333-3333-4333-8333-333333333333', email: 'mike@onlinebusiness.com' }
const RESERVATION_ID = '44444444-4444-4444-8444-444444444444'
const PLATFORM_ID = '11111111-1111-4111-8111-111111111111'
const RUN_ID = '22222222-2222-4222-8222-222222222222'

function outcome(overrides: Record<string, unknown> = {}) {
  return {
    reportId: 'aaaaaaaa-0000-4000-8000-000000000001',
    jobId: 'bbbbbbbb-0000-4000-8000-000000000002',
    disposition: 'create',
    duplicate: false,
    contentSha256: 'c'.repeat(64),
    originalStorageKey: 'reports/x.md',
    normalizedStorageKey: 'reports/x.normalized.txt',
    citationCount: 2,
    completenessMarkerPresent: true,
    intakeState: 'pending',
    quarantineReason: null,
    supersededReportId: null,
    identityWarnings: [],
    reservationId: RESERVATION_ID,
    stagingKey: 'uploads/2026/08/staged.md',
    ...overrides,
  }
}

function finalizeForm(): FormData {
  const form = new FormData()
  form.set('reservationId', RESERVATION_ID)
  return form
}

function reserveForm(): FormData {
  const form = new FormData()
  form.set('platformId', PLATFORM_ID)
  form.set('researchRunId', RUN_ID)
  form.set('promptVersion', 'v1')
  form.set('reportDate', '2026-08-06')
  form.set('mode', 'hermes_job')
  form.set('contentType', 'text/markdown')
  form.set('byteSize', '1024')
  form.set('sha256', 'd'.repeat(64))
  form.set('complete', 'on')
  return form
}

function pasteForm(): FormData {
  const form = new FormData()
  form.set('platformId', PLATFORM_ID)
  form.set('researchRunId', RUN_ID)
  form.set('promptVersion', 'v1')
  form.set('reportDate', '2026-08-06')
  form.set('mode', 'hermes_job')
  form.set('reportText', 'The Pro plan costs 20 USD per month.')
  form.set('complete', 'on')
  return form
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireOperator.mockResolvedValue(OPERATOR)
})

describe('finalizeReportUploadAction messages', () => {
  it('reports in_flight as work outstanding, NOT as a byte-identical duplicate', async () => {
    mocks.finalizeReportUpload.mockResolvedValue(
      outcome({
        disposition: 'in_flight',
        duplicate: true,
        identityWarnings: [
          `Research run ${RUN_ID} already has work outstanding on job bbbbbbbb. ` +
            'This upload was not queued a second time.',
        ],
      }),
    )

    const state = await finalizeReportUploadAction({ ok: false, message: '' }, finalizeForm())

    expect(state.message).not.toContain('exact bytes')
    expect(state.message).toContain('work outstanding')
    expect(state.message).toContain('discarded')
    // The accurate explanation intake produced reaches the operator.
    expect(state.message).toContain('was not queued a second time')
    // And the colour has to agree with the sentence. `ok` says the request went
    // through; it does not say the operator's report landed, and rendering this
    // green told them the opposite of what it says.
    expect(state.tone).toBe('warning')
  })

  it('reports quarantine as held for review, and never as queued', async () => {
    mocks.finalizeReportUpload.mockResolvedValue(
      outcome({
        disposition: 'quarantine',
        intakeState: 'quarantined',
        quarantineReason: 'These bytes are already on file under a different research run.',
        identityWarnings: ['First seen on report aaaaaaaa.'],
      }),
    )

    const state = await finalizeReportUploadAction({ ok: false, message: '' }, finalizeForm())

    expect(state.message).toContain('Held for identity review')
    expect(state.message).toContain('NOT queued')
    expect(state.message).toContain('already cancelled')
    expect(state.tone).toBe('warning')
    expect(state.message).toContain('different research run')
    expect(state.message).toContain('First seen on report')
    // The old message claimed the opposite.
    expect(state.message).not.toMatch(/queued as job/)
  })

  it('reports a true duplicate as a true duplicate', async () => {
    mocks.finalizeReportUpload.mockResolvedValue(
      outcome({ disposition: 'duplicate', duplicate: true }),
    )

    const state = await finalizeReportUploadAction({ ok: false, message: '' }, finalizeForm())

    expect(state.message).toContain('These exact bytes were already on file')
  })

  it('reports a created report as stored and queued, and claims nothing more', async () => {
    mocks.finalizeReportUpload.mockResolvedValue(outcome())

    const state = await finalizeReportUploadAction({ ok: false, message: '' }, finalizeForm())

    expect(state.ok).toBe(true)
    expect(state.message).toContain('Uploaded and verified')
    expect(state.message).toContain('queued as job')
    // Nothing on this path extracts, approves, or publishes, and the message
    // must not imply otherwise.
    expect(state.message).toContain('no claim exists yet')
    // A real success stays a real success: the warning tone is for the two
    // dispositions where the operator's submission did not land, not a blanket
    // downgrade of every message.
    expect(state.tone ?? 'success').toBe('success')
  })

  it('states the upload window and the finalization deadline as two different promises', async () => {
    const uploadExpiresAt = new Date('2026-08-06T10:00:00.000Z')
    const finalizeExpiresAt = new Date('2026-08-06T10:10:00.000Z')
    mocks.reserveReportUpload.mockResolvedValue({
      reservationId: RESERVATION_ID,
      storageKey: 'uploads/2026/08/staged.md',
      url: 'https://storage.example/signed',
      requiredHeaders: {},
      uploadExpiresAt,
      finalizeExpiresAt,
      contentType: 'text/markdown',
    })

    const state = await reserveReportUploadAction(reserveForm())

    expect(state.ok).toBe(true)
    if (!state.ok) return
    // One value cannot honestly state both, which is exactly the defect that
    // discarded a completed 32 MB upload.
    expect(state.uploadExpiresAt).toBe(uploadExpiresAt.toISOString())
    expect(state.finalizeExpiresAt).toBe(finalizeExpiresAt.toISOString())
    expect(Date.parse(state.finalizeExpiresAt)).toBeGreaterThan(Date.parse(state.uploadExpiresAt))
  })

  it('surfaces a not_owner refusal without recording anything', async () => {
    mocks.finalizeReportUpload.mockRejectedValue(
      new UploadError('not_owner', 'That upload was reserved by a different operator.'),
    )

    const state = await finalizeReportUploadAction({ ok: false, message: '' }, finalizeForm())

    expect(state.ok).toBe(false)
    expect(state.message).toContain('different operator')
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('reserveReportUploadAction', () => {
  it('passes a not_ready refusal through, so the screen cannot promise readiness', async () => {
    mocks.reserveReportUpload.mockRejectedValue(
      new UploadError('not_ready', 'Direct-to-storage upload is switched off.'),
    )

    const form = new FormData()
    form.set('platformId', PLATFORM_ID)
    form.set('researchRunId', RUN_ID)
    form.set('promptVersion', 'v1')
    form.set('reportDate', '2026-08-06')
    form.set('mode', 'hermes_job')
    form.set('contentType', 'text/markdown')
    form.set('byteSize', '1024')
    form.set('sha256', 'd'.repeat(64))
    form.set('complete', 'on')

    const state = await reserveReportUploadAction(form)

    expect(state.ok).toBe(false)
    expect(state).not.toHaveProperty('url')
  })

  it('refuses before parsing anything when the caller is not an operator', async () => {
    mocks.requireOperator.mockRejectedValue(new Error('not an operator'))

    const state = await reserveReportUploadAction(new FormData())

    expect(state.ok).toBe(false)
    expect(mocks.reserveReportUpload).not.toHaveBeenCalled()
  })
})

describe('submitResearchReportAction messages', () => {
  it('reports in_flight honestly on the paste path too', async () => {
    mocks.intakeResearchReport.mockResolvedValue(
      outcome({
        disposition: 'in_flight',
        duplicate: true,
        identityWarnings: ['This upload was not queued a second time.'],
      }),
    )

    const state = await submitResearchReportAction({ ok: false, message: '' }, pasteForm())

    expect(state.message).toContain('work outstanding')
    expect(state.message).not.toContain('exact bytes')
  })

  it('reports quarantine honestly on the paste path too', async () => {
    mocks.intakeResearchReport.mockResolvedValue(
      outcome({ disposition: 'quarantine', quarantineReason: 'Same bytes, different run.' }),
    )

    const state = await submitResearchReportAction({ ok: false, message: '' }, pasteForm())

    expect(state.message).toContain('Held for identity review')
    expect(state.message).not.toMatch(/queued as job/)
  })

  it('carries the truncation warning when the completeness marker is missing', async () => {
    mocks.intakeResearchReport.mockResolvedValue(
      outcome({ completenessMarkerPresent: false }),
    )

    const state = await submitResearchReportAction({ ok: false, message: '' }, pasteForm())

    expect(state.message).toContain('completeness marker')
  })
})
