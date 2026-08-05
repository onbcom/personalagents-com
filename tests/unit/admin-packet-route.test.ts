/**
 * The guard on the packet download.
 *
 * The packet is the private research material itself — the report text, the
 * captured snapshots, the cited URLs — and this route hands it over as a file.
 * It is a GET reachable by URL whether or not the page that links to it ever
 * rendered, so every condition the page applies has to be applied here too,
 * independently.
 *
 * What is asserted is the ordering, not just the outcome: a 404 that happens
 * after the packet was read out of the database is a different program from one
 * that happens before, and only the second is a refusal. So each case checks
 * that `readOutstandingPacket` was never entered.
 *
 * `describeReportProgress` is deliberately NOT mocked. The whole point of the
 * guard is that it restates the core's own predicate, and a test that stubbed
 * the predicate would assert the route calls a function rather than that a
 * quarantined report is refused.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  currentOperator: vi.fn(),
  readResearchReportStatus: vi.fn(),
  readOutstandingPacket: vi.fn(),
}))

vi.mock('@/lib/session', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/session')>(
    '../../src/lib/session',
  )
  return { ...actual, currentOperator: mocks.currentOperator }
})

vi.mock('@/lib/research/status', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/research/status')>(
    '../../src/lib/research/status',
  )
  return {
    ...actual,
    readResearchReportStatus: mocks.readResearchReportStatus,
    readOutstandingPacket: mocks.readOutstandingPacket,
  }
})

import { NextRequest } from 'next/server'
import { GET } from '../../src/app/admin/research/[id]/packet/route'

const REPORT_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_REPORT = '99999999-9999-4999-8999-999999999999'
const PACKET_SHA = 'f'.repeat(64)
const NOW = Date.now()

const PACKET = {
  packetVersion: 'v1',
  returnTemplate: { result: {} },
}

/**
 * A report that would be handed over: manual mode, a live packet, a job that
 * still accepts a result, and an identity nothing is wrong with. Each case
 * below changes exactly one thing about it, so what caused the 404 is not in
 * question.
 */
function report(overrides: Record<string, unknown> = {}) {
  return {
    id: REPORT_ID,
    jobId: '11111111-1111-4111-8111-111111111111',
    platformSlug: 'voicegenie',
    processingMode: 'manual',
    intakeState: 'pending',
    jobStatus: 'leased',
    attempts: 1,
    maxAttempts: 3,
    leaseExpiresAt: new Date(NOW + 600_000),
    packetSha256: PACKET_SHA,
    packetPreparedAt: new Date(NOW - 60_000),
    supersededAt: null,
    ...overrides,
  }
}

async function get(): Promise<Response> {
  return GET(
    new NextRequest(`http://localhost/admin/research/${REPORT_ID}/packet/`),
    { params: Promise.resolve({ id: REPORT_ID }) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.currentOperator.mockResolvedValue({ id: 'op-1', email: 'operator@example.com' })
  mocks.readOutstandingPacket.mockResolvedValue(PACKET)
})

describe('the packet download and a report’s identity', () => {
  it('hands over the packet when nothing is wrong with the report', () => {
    // The control. Without it, every assertion below could pass on a route that
    // refuses everything.
    mocks.readResearchReportStatus.mockResolvedValue(report())

    return get().then(async (response) => {
      expect(response.status).toBe(200)
      expect(mocks.readOutstandingPacket).toHaveBeenCalledTimes(1)
      expect(await response.json()).toEqual(PACKET)
    })
  })

  it.each([
    ['quarantined', { intakeState: 'quarantined' }],
    ['rejected', { intakeState: 'rejected' }],
    ['superseded', { supersededAt: new Date(NOW - 3_600_000), supersededByReportId: OTHER_REPORT }],
  ])('refuses a %s report before reading the packet', async (_name, overrides) => {
    mocks.readResearchReportStatus.mockResolvedValue(report(overrides))

    const response = await get()

    expect(response.status).toBe(404)
    expect(mocks.readOutstandingPacket).not.toHaveBeenCalled()

    // A refusal says nothing about what it refused. An id that exists and one
    // that does not have to be indistinguishable from out here.
    const body = await response.text()
    expect(body).toBe('Not found')
    expect(body).not.toContain(REPORT_ID)
    expect(body).not.toContain(PACKET_SHA)
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  })

  it('reads nothing at all for an anonymous caller', async () => {
    mocks.currentOperator.mockResolvedValue(null)
    mocks.readResearchReportStatus.mockResolvedValue(report())

    const response = await get()

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toContain('/admin/sign-in/')
    expect(mocks.readResearchReportStatus).not.toHaveBeenCalled()
    expect(mocks.readOutstandingPacket).not.toHaveBeenCalled()
  })
})
