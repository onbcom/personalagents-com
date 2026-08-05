/**
 * Review tests.
 *
 * The assertions here are about authority, not about SQL plumbing: a result
 * cannot become claims without captured evidence, an approval must be
 * attributed, a withdrawal must not delete, and a platform cannot be published
 * on the strength of nothing. The database is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock, transactionMock, clientQuery } = vi.hoisted(() => {
  const clientQuery = vi.fn()
  return { sqlMock: vi.fn(), clientQuery, transactionMock: vi.fn() }
})

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: vi.fn(),
  transaction: transactionMock,
}))

import {
  ReviewError,
  acceptJobResult,
  rejectJobResult,
  reviewClaim,
  setPlatformStatus,
  withdrawClaim,
} from '../../src/lib/evidence/review'
import { RESULT_SCHEMA_VERSION } from '../../src/lib/model-runtime/schemas'

beforeEach(() => {
  sqlMock.mockReset()
  clientQuery.mockReset()
  transactionMock.mockReset()
  transactionMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: clientQuery }),
  )
})

const FINDING = {
  attribute: 'pricing.monthly_usd',
  statement: 'The Pro plan costs 20 USD per month.',
  sourceUrl: 'https://example.com/pricing',
  sourceType: 'vendor_pricing',
  sourceExcerpt: 'Pro — $20 per month.',
  valueNumber: 20,
  unit: 'USD/month',
  validForDays: 90,
}

const PAYLOAD = {
  schemaVersion: RESULT_SCHEMA_VERSION,
  platformSlug: 'example-agent',
  findings: [FINDING],
  unanswered: [],
}

function queries(): string[] {
  return clientQuery.mock.calls.map((call) => String(call[0]))
}

describe('acceptJobResult', () => {
  it('refuses to create claims when a source has not been captured', async () => {
    clientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'r1',
            job_id: 'j1',
            payload: PAYLOAD,
            accepted: false,
            platform_id: 'p1',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] }) // no research report lineage
      .mockResolvedValueOnce({ rows: [] }) // no matching sources

    await expect(
      acceptJobResult({ resultId: 'r1', reviewerId: 'u1' }),
    ).rejects.toMatchObject({
      code: 'uncaptured_source',
      detail: ['https://example.com/pricing'],
    })

    expect(queries().some((q) => q.includes('INSERT INTO claims'))).toBe(false)
  })

  it('creates claims in the pending state, never approved', async () => {
    clientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'r1',
            job_id: 'j1',
            payload: PAYLOAD,
            accepted: false,
            platform_id: 'p1',
          },
        ],
      })
      // Report lineage: no row, i.e. a result with no research report to check.
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: 's1', url: 'https://example.com/pricing' }],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'c1' }] })
      .mockResolvedValue({ rows: [] })

    const outcome = await acceptJobResult({ resultId: 'r1', reviewerId: 'u1' })

    expect(outcome.claimIds).toEqual(['c1'])
    const insert = queries().find((q) => q.includes('INSERT INTO claims')) ?? ''
    expect(insert).toContain("'pending'")
    expect(insert).not.toContain("'approved'")
  })

  it('attaches claims to the job’s platform, not the one named in the payload', async () => {
    clientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'r1',
            job_id: 'j1',
            payload: { ...PAYLOAD, platformSlug: 'attacker-chosen' },
            accepted: false,
            platform_id: 'p1',
          },
        ],
      })
      // Report lineage: no row, i.e. a result with no research report to check.
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: 's1', url: 'https://example.com/pricing' }],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'c1' }] })
      .mockResolvedValue({ rows: [] })

    await acceptJobResult({ resultId: 'r1', reviewerId: 'u1' })

    const insertCall = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO claims'),
    )
    expect((insertCall?.[1] as unknown[])[0]).toBe('p1')
  })

  it('refuses to accept the same result twice', async () => {
    clientQuery.mockResolvedValueOnce({
      rows: [
        { id: 'r1', job_id: 'j1', payload: PAYLOAD, accepted: true, platform_id: 'p1' },
      ],
    })

    await expect(
      acceptJobResult({ resultId: 'r1', reviewerId: 'u1' }),
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })

  it('refuses a stored payload that no longer satisfies the schema', async () => {
    clientQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'r1',
          job_id: 'j1',
          payload: { schemaVersion: 'legacy', findings: [] },
          accepted: false,
          platform_id: 'p1',
        },
      ],
    })

    await expect(
      acceptJobResult({ resultId: 'r1', reviewerId: 'u1' }),
    ).rejects.toBeInstanceOf(ReviewError)
  })

  it('audits the acceptance with the number of claims created', async () => {
    clientQuery
      .mockResolvedValueOnce({
        rows: [
          { id: 'r1', job_id: 'j1', payload: PAYLOAD, accepted: false, platform_id: 'p1' },
        ],
      })
      // Report lineage: no row, i.e. a result with no research report to check.
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: 's1', url: 'https://example.com/pricing' }],
      })
      .mockResolvedValueOnce({ rows: [{ id: 'c1' }] })
      .mockResolvedValue({ rows: [] })

    await acceptJobResult({ resultId: 'r1', reviewerId: 'u1' })

    const audit = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO audit_log'),
    )
    expect(String(audit?.[1]?.[2])).toContain('"claimsCreated":1')
  })
})

describe('rejectJobResult', () => {
  it('keeps the rejected row and returns the job to the queue', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [{ job_id: 'j1' }] })
      .mockResolvedValue({ rows: [] })

    await rejectJobResult({ resultId: 'r1', reviewerId: 'u1', reason: 'unsourced' })

    const all = queries().join('\n')
    expect(all).not.toContain('DELETE FROM job_results')
    expect(all).toContain('rejection_reason')
    expect(all).toContain('dead_letter')
  })
})

describe('reviewClaim', () => {
  it('sets state and attribution in the same statement', async () => {
    clientQuery
      // Report lineage: no row, so nothing withholds this approval.
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: 'c1', attribute: 'pricing.monthly_usd', review_state: 'approved' }],
      })
      .mockResolvedValue({ rows: [] })

    await reviewClaim({ claimId: 'c1', reviewerId: 'u1', decision: 'approved' })

    const update = queries().find((q) => q.includes('UPDATE claims')) ?? ''
    expect(update).toContain('review_state = $2')
    expect(update).toContain('reviewed_by  = $3')
    expect(update).toContain('reviewed_at  = now()')
  })

  it('will not review a withdrawn claim', async () => {
    // Every statement returns no rows: no lineage to check, and no claim to
    // update because it is withdrawn.
    clientQuery.mockResolvedValue({ rows: [] })

    await expect(
      reviewClaim({ claimId: 'c1', reviewerId: 'u1', decision: 'approved' }),
    ).rejects.toMatchObject({ code: 'not_found' })

    const update = queries().find((q) => q.includes('UPDATE claims')) ?? ''
    expect(update).toContain('withdrawn_at IS NULL')
  })
})

describe('withdrawClaim', () => {
  it('withdraws rather than deletes, so the corrections record survives', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [{ id: 'c1' }] }).mockResolvedValue({ rows: [] })

    await withdrawClaim({ claimId: 'c1', actorId: 'u1', reason: 'vendor changed pricing' })

    const all = queries().join('\n')
    expect(all).not.toContain('DELETE FROM claims')
    expect(all).toContain('withdrawn_at = now()')
  })

  it('is idempotent-safe: withdrawing twice reports not found rather than re-stamping', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [] })
    await expect(
      withdrawClaim({ claimId: 'c1', actorId: 'u1', reason: 'x' }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('setPlatformStatus', () => {
  it('refuses to publish a platform with no approved, current claims', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [{ n: '0' }] })

    await expect(
      setPlatformStatus({ platformId: 'p1', status: 'published', actorId: 'u1' }),
    ).rejects.toMatchObject({ code: 'no_evidence' })

    expect(queries().some((q) => q.includes('UPDATE platforms'))).toBe(false)
  })

  it('counts only approved, unwithdrawn, unexpired claims as evidence', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [{ n: '3' }] }).mockResolvedValue({
      rows: [{ id: 'p1' }],
    })

    await setPlatformStatus({ platformId: 'p1', status: 'published', actorId: 'u1' })

    const guard = queries()[0] ?? ''
    expect(guard).toContain("review_state = 'approved'")
    expect(guard).toContain('withdrawn_at IS NULL')
    expect(guard).toContain('expires_at > now()')
  })

  it('does not run the evidence guard when moving to draft', async () => {
    clientQuery.mockResolvedValue({ rows: [{ id: 'p1' }] })
    await setPlatformStatus({ platformId: 'p1', status: 'draft', actorId: 'u1' })
    expect(queries()[0]).toContain('UPDATE platforms')
  })
})
