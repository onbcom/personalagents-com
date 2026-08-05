/**
 * The server actions behind the report status screen.
 *
 * The evidence rules themselves — packet digests, snapshot-backed findings,
 * one-transaction ingestion — live in src/lib/research/processing.ts and are
 * asserted in research-processing.test.ts. They are not restated here.
 *
 * What this file asserts is the boundary those functions sit behind, given that
 * a server action is a POST endpoint and the page rendering the form protects
 * nothing:
 *
 *   1. authorisation happens before anything else, and a refusal is inert —
 *      ingestResearchResult and prepareNextReportPacket are never entered
 *   2. input is parsed, not trusted: bad JSON, an oversized file, and a bare
 *      result are all refused before the core is called
 *   3. a bare result is refused rather than wrapped server-side, because
 *      wrapping it would attribute an extraction to whichever packet happens to
 *      be outstanding now
 *   4. success stores a result and nothing more — no claim is created, nothing
 *      is accepted, and no public path is revalidated
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireOperator: vi.fn(),
  ingestResearchResult: vi.fn(),
  prepareNextReportPacket: vi.fn(),
  intakeResearchReport: vi.fn(),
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

vi.mock('@/lib/research/processing', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/lib/research/processing')
  >('../../src/lib/research/processing')
  return {
    ...actual,
    ingestResearchResult: mocks.ingestResearchResult,
    prepareNextReportPacket: mocks.prepareNextReportPacket,
  }
})

import { ProcessingError } from '../../src/lib/research/processing'
import {
  prepareReportPacketAction,
  submitResearchResultAction,
} from '../../src/app/admin/research/actions'

const IDLE = { ok: false, message: '' }
const REPORT_ID = '22222222-2222-4222-8222-222222222222'
const OPERATOR = { id: 'u1', email: 'mike@example.com', role: 'operator' as const }

const ENVELOPE = {
  submissionVersion: 'research-submission/1',
  packetVersion: 'research-packet/1',
  packetSha256: 'a'.repeat(64),
  jobId: '11111111-1111-4111-8111-111111111111',
  reportId: REPORT_ID,
  result: { schemaVersion: 'research-result/1', platformSlug: 'acme', findings: [] },
}

function form(entries: Record<string, string | File>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(entries)) data.append(key, value)
  return data
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireOperator.mockResolvedValue(OPERATOR)
})

describe('submitResearchResultAction', () => {
  it('refuses before reading anything when there is no operator', async () => {
    mocks.requireOperator.mockRejectedValue(new Error('Not authorised.'))

    const state = await submitResearchResultAction(
      IDLE,
      form({ submission: JSON.stringify(ENVELOPE) }),
    )

    expect(state.ok).toBe(false)
    // Inert: nothing was ingested, and the operator is not told what exists.
    expect(mocks.ingestResearchResult).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses an empty submission', async () => {
    const state = await submitResearchResultAction(IDLE, form({}))
    expect(state.ok).toBe(false)
    expect(mocks.ingestResearchResult).not.toHaveBeenCalled()
  })

  it('refuses malformed JSON without calling the core', async () => {
    const state = await submitResearchResultAction(IDLE, form({ submission: '{not json' }))
    expect(state.ok).toBe(false)
    expect(state.message).toContain('not valid JSON')
    expect(mocks.ingestResearchResult).not.toHaveBeenCalled()
  })

  it('refuses a bare result rather than wrapping it in the current packet', async () => {
    // Wrapping server-side would attribute an extraction produced against an
    // older packet to whichever one is outstanding now — the exact confusion the
    // envelope exists to make impossible.
    const state = await submitResearchResultAction(
      IDLE,
      form({ submission: JSON.stringify(ENVELOPE.result) }),
    )

    expect(state.ok).toBe(false)
    expect(state.message).toContain('bare result')
    expect(mocks.ingestResearchResult).not.toHaveBeenCalled()
  })

  it('refuses an oversized file before reading its bytes', async () => {
    const huge = new File(['x'.repeat(10)], 'submission.json', { type: 'application/json' })
    Object.defineProperty(huge, 'size', { value: 5 * 1024 * 1024 })

    const state = await submitResearchResultAction(IDLE, form({ submissionFile: huge }))

    expect(state.ok).toBe(false)
    expect(state.message).toContain('over the')
    expect(mocks.ingestResearchResult).not.toHaveBeenCalled()
  })

  it('prefers an attached file over pasted text', async () => {
    mocks.ingestResearchResult.mockResolvedValue({
      reportId: REPORT_ID,
      jobId: ENVELOPE.jobId,
      resultId: 'res-1',
      version: 1,
      payloadSha256: 'b'.repeat(64),
      outcome: 'accepted',
      duplicate: false,
      warnings: [],
      exceptions: [],
    })

    const file = new File([JSON.stringify(ENVELOPE)], 'submission.json', {
      type: 'application/json',
    })
    await submitResearchResultAction(
      IDLE,
      form({ submission: JSON.stringify({ ...ENVELOPE, jobId: 'pasted' }), submissionFile: file }),
    )

    expect(mocks.ingestResearchResult).toHaveBeenCalledTimes(1)
    const call = mocks.ingestResearchResult.mock.calls[0]?.[0]
    expect((call.submission as typeof ENVELOPE).jobId).toBe(ENVELOPE.jobId)
  })

  it('submits as manual, attributed to the signed-in operator', async () => {
    mocks.ingestResearchResult.mockResolvedValue({
      reportId: REPORT_ID,
      jobId: ENVELOPE.jobId,
      resultId: 'res-1',
      version: 1,
      payloadSha256: 'b'.repeat(64),
      outcome: 'accepted',
      duplicate: false,
      warnings: ['a citation had no snapshot'],
      exceptions: [],
    })

    const state = await submitResearchResultAction(
      IDLE,
      form({ submission: JSON.stringify(ENVELOPE) }),
    )

    expect(state.ok).toBe(true)
    expect(mocks.ingestResearchResult).toHaveBeenCalledWith({
      submission: ENVELOPE,
      submittedVia: 'manual',
      submittedBy: OPERATOR.email,
    })
    // Storing is not agreeing: the message must not suggest anything is live.
    expect(state.message).toContain('Nothing is approved')
    expect(state.message).toContain('a citation had no snapshot')

    // Only the admin surface is revalidated. A public path here would mean a
    // stored, unapproved result could change what a visitor sees.
    expect(mocks.revalidatePath).toHaveBeenCalledTimes(1)
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/')
  })

  it('reports a repair as a failure, with the exceptions', async () => {
    mocks.ingestResearchResult.mockResolvedValue({
      reportId: REPORT_ID,
      jobId: ENVELOPE.jobId,
      resultId: 'res-2',
      version: 2,
      payloadSha256: 'b'.repeat(64),
      outcome: 'repair_required',
      duplicate: false,
      warnings: [],
      exceptions: ['Finding 1 is sourced to a URL with no captured snapshot.'],
    })

    const state = await submitResearchResultAction(
      IDLE,
      form({ submission: JSON.stringify(ENVELOPE) }),
    )

    expect(state.ok).toBe(false)
    expect(state.message).toContain('held')
    expect(state.message).toContain('no captured snapshot')
  })

  it('passes a refusal from the core through with its detail', async () => {
    mocks.ingestResearchResult.mockRejectedValue(
      new ProcessingError('stale_packet', 'The packet is no longer outstanding.', {
        detail: ['prepare it again'],
      }),
    )

    const state = await submitResearchResultAction(
      IDLE,
      form({ submission: JSON.stringify(ENVELOPE) }),
    )

    expect(state.ok).toBe(false)
    expect(state.message).toContain('no longer outstanding')
    expect(state.message).toContain('prepare it again')
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('does not leak an unexpected failure', async () => {
    mocks.ingestResearchResult.mockRejectedValue(
      new Error('connect ECONNREFUSED 10.0.0.4:5432 password=hunter2'),
    )

    const state = await submitResearchResultAction(
      IDLE,
      form({ submission: JSON.stringify(ENVELOPE) }),
    )

    expect(state.ok).toBe(false)
    expect(state.message).toBe('The result was not stored.')
  })
})

describe('prepareReportPacketAction', () => {
  it('refuses before leasing when there is no operator', async () => {
    mocks.requireOperator.mockRejectedValue(new Error('Not authorised.'))

    const state = await prepareReportPacketAction(IDLE, form({ reportId: REPORT_ID }))

    expect(state.ok).toBe(false)
    expect(mocks.prepareNextReportPacket).not.toHaveBeenCalled()
  })

  it('refuses an id that is not a uuid', async () => {
    const state = await prepareReportPacketAction(IDLE, form({ reportId: 'nope' }))
    expect(state.ok).toBe(false)
    expect(mocks.prepareNextReportPacket).not.toHaveBeenCalled()
  })

  it('says plainly when the lease found nothing to claim', async () => {
    mocks.prepareNextReportPacket.mockResolvedValue(null)

    const state = await prepareReportPacketAction(IDLE, form({ reportId: REPORT_ID }))

    expect(state.ok).toBe(false)
    expect(state.message).toContain('not currently claimable')
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('reports what was prepared without claiming anything was extracted', async () => {
    mocks.prepareNextReportPacket.mockResolvedValue({
      reportId: REPORT_ID,
      jobId: ENVELOPE.jobId,
      packetSha256: 'c'.repeat(64),
      submissionTemplate: '{}',
      packet: {
        lease: { attempt: 1, maxAttempts: 3, expiresAt: null },
        citations: [
          { status: 'captured' },
          { status: 'not_captured' },
        ],
        warnings: ['one citation has no snapshot'],
      },
    })

    const state = await prepareReportPacketAction(IDLE, form({ reportId: REPORT_ID }))

    expect(state.ok).toBe(true)
    expect(state.message).toContain('1 of 2 citation(s) captured')
    expect(state.message).toContain('1 warning(s)')
    expect(state.message).toContain('Nothing has been extracted, approved, or published')
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/')
    expect(mocks.prepareNextReportPacket).toHaveBeenCalledWith({ reportId: REPORT_ID })
  })
})
