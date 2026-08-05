/**
 * Publication gate tests.
 *
 * These assert the rule from IMPLEMENTATION-AMENDMENT-2026-08-05.md rule 9:
 * unapproved, unsupported, rejected, stale-critical, or conflicting claims
 * cannot enter any public surface. The database is mocked — nothing here
 * needs Postgres to be true. What matters is that `isPublishable` fails
 * closed on every individual reason, that the SQL text carries every clause
 * a caller could otherwise forget, and that conflict detection/resolution
 * behave exactly as documented.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock, sqlOneMock, transactionMock, clientQuery } = vi.hoisted(() => {
  const clientQuery = vi.fn()
  return {
    sqlMock: vi.fn(),
    sqlOneMock: vi.fn(),
    clientQuery,
    transactionMock: vi.fn(async (fn: (c: unknown) => Promise<unknown>) =>
      fn({ query: clientQuery }),
    ),
  }
})

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: sqlOneMock,
  transaction: transactionMock,
}))

import {
  claimStaleness,
  detectConflicts,
  isPublishable,
  publishableClaims,
  publicationSummary,
  resolveConflict,
  type ClaimPublicationCheck,
} from '../../src/lib/evidence/publication'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

beforeEach(() => {
  sqlMock.mockReset()
  sqlOneMock.mockReset()
  clientQuery.mockReset()
  transactionMock.mockReset()
  transactionMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: clientQuery }),
  )
  sqlMock.mockResolvedValue([])
})

const NOW = new Date('2026-08-05T00:00:00.000Z')

function baseCheck(overrides: Partial<ClaimPublicationCheck> = {}): ClaimPublicationCheck {
  return {
    reviewState: 'approved',
    claimWithdrawnAt: null,
    expiresAt: new Date('2026-09-01T00:00:00.000Z'),
    platformStatus: 'published',
    platformWithdrawnAt: null,
    hasOpenConflict: false,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// isPublishable — the tested statement of the rule
// ---------------------------------------------------------------------------

describe('isPublishable', () => {
  it('is true when every condition holds', () => {
    expect(isPublishable(baseCheck(), NOW)).toBe(true)
  })

  it('is false for a pending claim', () => {
    expect(isPublishable(baseCheck({ reviewState: 'pending' }), NOW)).toBe(false)
  })

  it('is false for a rejected claim', () => {
    expect(isPublishable(baseCheck({ reviewState: 'rejected' }), NOW)).toBe(false)
  })

  it('is false for a claim that needs more information', () => {
    expect(isPublishable(baseCheck({ reviewState: 'needs_info' }), NOW)).toBe(false)
  })

  it('is false for a withdrawn claim', () => {
    expect(
      isPublishable(baseCheck({ claimWithdrawnAt: new Date('2026-08-01T00:00:00Z') }), NOW),
    ).toBe(false)
  })

  it('is false for an expired claim', () => {
    expect(
      isPublishable(baseCheck({ expiresAt: new Date('2026-08-04T00:00:00Z') }), NOW),
    ).toBe(false)
  })

  it('is false when the platform is not published', () => {
    for (const platformStatus of ['draft', 'in_review', 'withdrawn'] as const) {
      expect(isPublishable(baseCheck({ platformStatus }), NOW)).toBe(false)
    }
  })

  it('is false when the platform has been withdrawn', () => {
    expect(
      isPublishable(
        baseCheck({ platformWithdrawnAt: new Date('2026-08-01T00:00:00Z') }),
        NOW,
      ),
    ).toBe(false)
  })

  it('is false while the claim is on either side of an open conflict', () => {
    expect(isPublishable(baseCheck({ hasOpenConflict: true }), NOW)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// publishableClaims — the enforcing SQL
// ---------------------------------------------------------------------------

describe('publishableClaims', () => {
  it('emits SQL carrying every required condition', async () => {
    await publishableClaims()

    const [text] = sqlMock.mock.calls[0] ?? []
    const sqlText = String(text)

    expect(sqlText).toContain("c.review_state = 'approved'")
    expect(sqlText).toContain('c.withdrawn_at IS NULL')
    expect(sqlText).toContain('c.expires_at > now()')
    expect(sqlText).toContain("p.status = 'published'")
    expect(sqlText).toContain('p.withdrawn_at IS NULL')
    expect(sqlText).toContain('NOT EXISTS')
    expect(sqlText).toContain('FROM claim_conflicts cc')
    expect(sqlText).toContain('cc.resolved_at IS NULL')
    expect(sqlText).toContain('cc.claim_a_id = c.id OR cc.claim_b_id = c.id')
  })

  it('filters by platform when a platform id is given, and does not otherwise', async () => {
    await publishableClaims('platform-1')
    expect(sqlMock.mock.calls[0]?.[1]).toEqual(['platform-1'])

    sqlMock.mockClear()
    await publishableClaims()
    expect(sqlMock.mock.calls[0]?.[1]).toEqual([null])
  })

  it('joins source provenance so a public page can cite what it shows', async () => {
    sqlMock.mockResolvedValueOnce([
      {
        id: 'claim-1',
        platform_id: 'platform-1',
        attribute: 'pricing.monthly_usd',
        value_text: null,
        value_number: '20',
        value_boolean: null,
        unit: 'USD/month',
        statement: 'The Pro plan costs 20 USD per month.',
        source_excerpt: 'Pro — $20 per month, billed monthly.',
        verified_at: new Date('2026-07-01T00:00:00Z'),
        expires_at: new Date('2026-10-01T00:00:00Z'),
        source_url: 'https://example.com/pricing',
        source_title: 'Pricing',
        source_publisher: 'Example Inc.',
        source_captured_at: new Date('2026-07-01T00:00:00Z'),
        source_storage_key: 'sources/example-agent/pricing.html',
        source_content_sha256: 'a'.repeat(64),
      },
    ])

    const [claim] = await publishableClaims()
    expect(claim).toMatchObject({
      id: 'claim-1',
      sourceUrl: 'https://example.com/pricing',
      sourceStorageKey: 'sources/example-agent/pricing.html',
      sourceContentSha256: 'a'.repeat(64),
    })
  })

  it('does not filter on source_type, because the schema makes model_output unrepresentable', async () => {
    await publishableClaims()
    const [text] = sqlMock.mock.calls[0] ?? []
    expect(String(text)).not.toContain('model_output')
  })
})

describe('the schema makes a model_output source impossible, not just filtered', () => {
  it('excludes model_output from the sources.source_type CHECK constraint', () => {
    const migration = readFileSync(
      path.join(REPO_ROOT, 'migrations/0002_evidence.sql'),
      'utf8',
    )
    const match = migration.match(/source_type\s+TEXT NOT NULL\s+CHECK \(source_type IN \(([^)]+)\)\)/)
    expect(match).not.toBeNull()

    const allowedTypes = (match?.[1] ?? '')
      .split(',')
      .map((s) => s.trim().replace(/^'|'$/g, ''))

    expect(allowedTypes).toEqual([
      'vendor_doc',
      'vendor_pricing',
      'vendor_terms',
      'third_party',
      'regulatory',
      'manual_note',
    ])
    expect(allowedTypes).not.toContain('model_output')
  })
})

// ---------------------------------------------------------------------------
// claimStaleness — boundaries
// ---------------------------------------------------------------------------

describe('claimStaleness', () => {
  const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000

  it('is fresh with more than 14 days remaining', () => {
    const expiresAt = new Date(NOW.getTime() + FOURTEEN_DAYS_MS + 1)
    expect(claimStaleness({ expiresAt }, NOW)).toBe('fresh')
  })

  it('is expiring at exactly 14 days remaining', () => {
    const expiresAt = new Date(NOW.getTime() + FOURTEEN_DAYS_MS)
    expect(claimStaleness({ expiresAt }, NOW)).toBe('expiring')
  })

  it('is expiring with less than 14 days remaining', () => {
    const expiresAt = new Date(NOW.getTime() + 1)
    expect(claimStaleness({ expiresAt }, NOW)).toBe('expiring')
  })

  it('is expired at exactly the expiry instant', () => {
    expect(claimStaleness({ expiresAt: NOW }, NOW)).toBe('expired')
  })

  it('is expired after the expiry instant', () => {
    const expiresAt = new Date(NOW.getTime() - 1)
    expect(claimStaleness({ expiresAt }, NOW)).toBe('expired')
  })
})

// ---------------------------------------------------------------------------
// detectConflicts
// ---------------------------------------------------------------------------

describe('detectConflicts', () => {
  function candidate(overrides: Record<string, unknown>) {
    return {
      id: 'claim-a',
      attribute: 'has_free_tier',
      value_text: null,
      value_number: null,
      value_boolean: null,
      unit: null,
      ...overrides,
    }
  }

  it('flags two claims that disagree on a boolean value', async () => {
    sqlMock.mockResolvedValueOnce([
      candidate({ id: 'claim-a', value_boolean: true }),
      candidate({ id: 'claim-b', value_boolean: false }),
    ])
    sqlOneMock.mockResolvedValueOnce({ id: 'conflict-1' })

    const result = await detectConflicts('platform-1')

    expect(result).toEqual({ created: 1 })
    expect(sqlOneMock).toHaveBeenCalledTimes(1)
    const [text, params] = sqlOneMock.mock.calls[0] ?? []
    expect(String(text)).toContain('ON CONFLICT DO NOTHING')
    expect(params).toEqual(['claim-a', 'claim-b'])
    // The detection itself is audited.
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO audit_log'),
      expect.arrayContaining(['conflict-1']),
    )
  })

  it('flags two claims that disagree on a numeric value', async () => {
    sqlMock.mockResolvedValueOnce([
      candidate({
        id: 'claim-a',
        attribute: 'pricing.monthly_usd',
        value_number: '20',
        unit: 'USD/month',
      }),
      candidate({
        id: 'claim-b',
        attribute: 'pricing.monthly_usd',
        value_number: '25',
        unit: 'USD/month',
      }),
    ])
    sqlOneMock.mockResolvedValueOnce({ id: 'conflict-1' })

    const result = await detectConflicts('platform-1')
    expect(result).toEqual({ created: 1 })
  })

  it('flags the same number expressed in different units as a conflict', async () => {
    sqlMock.mockResolvedValueOnce([
      candidate({
        id: 'claim-a',
        attribute: 'pricing.plan_usd',
        value_number: '20',
        unit: 'USD/month',
      }),
      candidate({
        id: 'claim-b',
        attribute: 'pricing.plan_usd',
        value_number: '20',
        unit: 'USD/year',
      }),
    ])
    sqlOneMock.mockResolvedValueOnce({ id: 'conflict-1' })

    const result = await detectConflicts('platform-1')
    expect(result).toEqual({ created: 1 })
  })

  it('does not flag text differing only by case or surrounding whitespace', async () => {
    sqlMock.mockResolvedValueOnce([
      candidate({ id: 'claim-a', attribute: 'sso_supported', value_text: 'Yes' }),
      candidate({ id: 'claim-b', attribute: 'sso_supported', value_text: ' yes ' }),
    ])

    const result = await detectConflicts('platform-1')

    expect(result).toEqual({ created: 0 })
    expect(sqlOneMock).not.toHaveBeenCalled()
  })

  it('does not flag two claims that agree', async () => {
    sqlMock.mockResolvedValueOnce([
      candidate({ id: 'claim-a', value_boolean: true }),
      candidate({ id: 'claim-b', value_boolean: true }),
    ])

    const result = await detectConflicts('platform-1')
    expect(result).toEqual({ created: 0 })
    expect(sqlOneMock).not.toHaveBeenCalled()
  })

  it('is idempotent: a second run against an already-open pair inserts nothing', async () => {
    sqlMock.mockResolvedValueOnce([
      candidate({ id: 'claim-a', value_boolean: true }),
      candidate({ id: 'claim-b', value_boolean: false }),
    ])
    // ON CONFLICT DO NOTHING with no RETURNING row: the pair is already open.
    sqlOneMock.mockResolvedValueOnce(null)

    const result = await detectConflicts('platform-1')

    expect(result).toEqual({ created: 0 })
    // No audit row is written for a conflict that was not newly created.
    expect(sqlMock).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO audit_log'),
      expect.anything(),
    )
  })
})

// ---------------------------------------------------------------------------
// resolveConflict
// ---------------------------------------------------------------------------

describe('resolveConflict', () => {
  function stubConflict(row: Record<string, unknown> | null) {
    clientQuery.mockResolvedValueOnce({ rows: row ? [row] : [] })
  }

  it('withdraws the losing claim rather than deleting it, and audits the resolution', async () => {
    stubConflict({
      id: 'conflict-1',
      claim_a_id: 'claim-a',
      claim_b_id: 'claim-b',
      resolved_at: null,
    })
    clientQuery.mockResolvedValueOnce({ rows: [] }) // UPDATE claims
    clientQuery.mockResolvedValueOnce({ rows: [] }) // UPDATE claim_conflicts
    clientQuery.mockResolvedValueOnce({ rows: [] }) // INSERT audit_log

    await resolveConflict({
      conflictId: 'conflict-1',
      resolvedBy: 'operator@example.com',
      resolution: 'claim-b cited a stale pricing page; claim-a confirmed against vendor docs.',
      withdrawClaimId: 'claim-b',
    })

    const withdrawCall = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('UPDATE claims'),
    )
    expect(String(withdrawCall?.[0])).toContain('withdrawn_at = now()')
    expect(withdrawCall?.[1]).toEqual([
      'claim-b',
      'claim-b cited a stale pricing page; claim-a confirmed against vendor docs.',
    ])

    for (const call of clientQuery.mock.calls) {
      expect(String(call[0])).not.toContain('DELETE FROM claims')
    }

    const auditCall = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO audit_log'),
    )
    expect(auditCall).toBeDefined()
    expect(String(auditCall?.[0])).toContain("'claim_conflict.resolved'")
  })

  it('closes a conflict with no claim withdrawn when both sides remain valid', async () => {
    stubConflict({
      id: 'conflict-1',
      claim_a_id: 'claim-a',
      claim_b_id: 'claim-b',
      resolved_at: null,
    })
    clientQuery.mockResolvedValueOnce({ rows: [] }) // UPDATE claim_conflicts
    clientQuery.mockResolvedValueOnce({ rows: [] }) // INSERT audit_log

    await resolveConflict({
      conflictId: 'conflict-1',
      resolvedBy: 'operator@example.com',
      resolution: 'Both sourced correctly; retained as a known regional pricing difference.',
    })

    for (const call of clientQuery.mock.calls) {
      expect(String(call[0])).not.toContain('UPDATE claims')
    }
  })

  it('refuses to resolve a conflict that is already resolved', async () => {
    stubConflict({
      id: 'conflict-1',
      claim_a_id: 'claim-a',
      claim_b_id: 'claim-b',
      resolved_at: new Date('2026-08-01T00:00:00Z'),
    })

    await expect(
      resolveConflict({
        conflictId: 'conflict-1',
        resolvedBy: 'operator@example.com',
        resolution: 'x',
      }),
    ).rejects.toThrow(/already resolved/)
  })

  it('refuses to resolve a conflict that does not exist', async () => {
    stubConflict(null)

    await expect(
      resolveConflict({
        conflictId: 'missing',
        resolvedBy: 'operator@example.com',
        resolution: 'x',
      }),
    ).rejects.toThrow(/not found/)
  })

  it('refuses to withdraw a claim that is not part of the conflict', async () => {
    stubConflict({
      id: 'conflict-1',
      claim_a_id: 'claim-a',
      claim_b_id: 'claim-b',
      resolved_at: null,
    })

    await expect(
      resolveConflict({
        conflictId: 'conflict-1',
        resolvedBy: 'operator@example.com',
        resolution: 'x',
        withdrawClaimId: 'claim-unrelated',
      }),
    ).rejects.toThrow(/not part of conflict/)
  })
})

// ---------------------------------------------------------------------------
// publicationSummary
// ---------------------------------------------------------------------------

describe('publicationSummary', () => {
  it('reports counts by state, reusing the publishable condition verbatim', async () => {
    sqlOneMock.mockResolvedValueOnce({
      publishable: '12',
      pending_review: '3',
      expired: '4',
      withdrawn: '2',
      open_conflicts: '1',
    })

    const summary = await publicationSummary()

    expect(summary).toEqual({
      publishable: 12,
      pendingReview: 3,
      expired: 4,
      withdrawn: 2,
      openConflicts: 1,
    })

    const [text] = sqlOneMock.mock.calls[0] ?? []
    expect(String(text)).toContain("c.review_state = 'approved'")
    expect(String(text)).toContain('FROM claim_conflicts cc')
  })

  it('defaults every count to zero if the query returns no row', async () => {
    sqlOneMock.mockResolvedValueOnce(null)
    expect(await publicationSummary()).toEqual({
      publishable: 0,
      pendingReview: 0,
      expired: 0,
      withdrawn: 0,
      openConflicts: 0,
    })
  })
})
