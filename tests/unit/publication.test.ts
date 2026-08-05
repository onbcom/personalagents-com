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
  conflictStateToken,
  detectConflicts,
  isPublishable,
  publishableClaims,
  publicationSummary,
  resolveConflict,
  type ClaimPublicationCheck,
  type ConflictState,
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
    sourceReportWithheld: false,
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

  it('is false when the research report behind the claim is withheld', () => {
    // Quarantined, rejected, or superseded — SPEC.md §8.3. The claim may well be
    // true; the research it rests on is no longer research we can defend.
    expect(isPublishable(baseCheck({ sourceReportWithheld: true }), NOW)).toBe(false)
  })

  it('is true when no report lineage is recorded at all', () => {
    // Claims imported before migration 0012 have no recoverable link. Absence of
    // lineage is not evidence against them, and the SQL's NOT EXISTS agrees:
    // a NULL `research_report_id` matches no report and withholds nothing.
    expect(isPublishable(baseCheck({ sourceReportWithheld: false }), NOW)).toBe(true)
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

describe('conflictStateToken', () => {
  function state(overrides: Partial<ConflictState> = {}): ConflictState {
    return {
      conflictId: 'conflict-1',
      resolvedAt: null,
      claims: [
        {
          id: 'claim-a',
          reviewState: 'approved',
          withdrawnAt: null,
          updatedAt: new Date('2026-08-01T00:00:00Z'),
        },
        {
          id: 'claim-b',
          reviewState: 'approved',
          withdrawnAt: null,
          updatedAt: new Date('2026-08-02T00:00:00Z'),
        },
      ],
      ...overrides,
    }
  }

  it('is a sha256 digest', () => {
    expect(conflictStateToken(state())).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is stable for the same state, and independent of the order the claims arrive in', () => {
    const forward = state()
    const reversed = state({ claims: [...state().claims].reverse() })
    expect(conflictStateToken(forward)).toBe(conflictStateToken(state()))
    expect(conflictStateToken(reversed)).toBe(conflictStateToken(forward))
  })

  /**
   * Each of these is a change an operator would have wanted to see before
   * deciding. The token exists so that a decision taken against the previous
   * state is refused rather than applied to a record that has moved.
   */
  it.each([
    [
      'a claim was withdrawn',
      state({
        claims: [
          { ...state().claims[0]!, withdrawnAt: new Date('2026-08-03T00:00:00Z') },
          state().claims[1]!,
        ],
      }),
    ],
    [
      'a claim was re-reviewed',
      state({
        claims: [{ ...state().claims[0]!, reviewState: 'rejected' }, state().claims[1]!],
      }),
    ],
    [
      'a claim was edited',
      state({
        claims: [
          { ...state().claims[0]!, updatedAt: new Date('2026-08-04T00:00:00Z') },
          state().claims[1]!,
        ],
      }),
    ],
    ['the conflict was resolved', state({ resolvedAt: new Date('2026-08-03T00:00:00Z') })],
  ])('changes when %s', (_label, changed) => {
    expect(conflictStateToken(changed)).not.toBe(conflictStateToken(state()))
  })
})

describe('resolveConflict', () => {
  const CONFLICT = {
    id: 'conflict-1',
    claim_a_id: 'claim-a',
    claim_b_id: 'claim-b',
    resolved_at: null as Date | null,
  }

  const CLAIM_ROWS = [
    {
      id: 'claim-a',
      review_state: 'approved',
      withdrawn_at: null,
      updated_at: new Date('2026-08-01T00:00:00Z'),
    },
    {
      id: 'claim-b',
      review_state: 'approved',
      withdrawn_at: null,
      updated_at: new Date('2026-08-02T00:00:00Z'),
    },
  ]

  const CURRENT_TOKEN = conflictStateToken({
    conflictId: CONFLICT.id,
    resolvedAt: null,
    claims: CLAIM_ROWS.map((row) => ({
      id: row.id,
      reviewState: row.review_state as 'approved',
      withdrawnAt: row.withdrawn_at,
      updatedAt: row.updated_at,
    })),
  })

  /** The two reads the transaction makes before it decides anything. */
  function stubReads(
    conflict: Record<string, unknown> | null = CONFLICT,
    claimRows: Record<string, unknown>[] = CLAIM_ROWS,
  ) {
    clientQuery.mockResolvedValueOnce({ rows: conflict ? [conflict] : [] })
    clientQuery.mockResolvedValueOnce({ rows: claimRows })
    // Everything after the reads is a write that returns nothing useful.
    clientQuery.mockResolvedValue({ rows: [] })
  }

  function input(overrides: Record<string, unknown> = {}) {
    return {
      conflictId: 'conflict-1',
      resolvedBy: '99999999-9999-4999-8999-999999999999',
      resolution: 'claim-b cited a stale pricing page; claim-a matches the vendor docs.',
      choice: 'withdraw_b' as const,
      expectedStateToken: CURRENT_TOKEN,
      ...overrides,
    }
  }

  it('withdraws the side the choice names, rather than one named by the request', async () => {
    stubReads()

    const outcome = await resolveConflict(input({ choice: 'withdraw_b' }))

    expect(outcome).toEqual({ withdrawnClaimId: 'claim-b' })
    const withdrawCall = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('UPDATE claims'),
    )
    expect(String(withdrawCall?.[0])).toContain('withdrawn_at = now()')
    expect(withdrawCall?.[1]).toEqual([
      'claim-b',
      'claim-b cited a stale pricing page; claim-a matches the vendor docs.',
    ])
  })

  it('withdraws the other side when the choice names it', async () => {
    stubReads()

    const outcome = await resolveConflict(input({ choice: 'withdraw_a' }))

    expect(outcome).toEqual({ withdrawnClaimId: 'claim-a' })
    const withdrawCall = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('UPDATE claims'),
    )
    expect(withdrawCall?.[1]?.[0]).toBe('claim-a')
  })

  it('never deletes a claim, and audits the resolution', async () => {
    stubReads()

    await resolveConflict(input())

    for (const call of clientQuery.mock.calls) {
      expect(String(call[0])).not.toContain('DELETE FROM claims')
    }
    const auditCall = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO audit_log'),
    )
    expect(String(auditCall?.[0])).toContain("'claim_conflict.resolved'")
    expect(String(auditCall?.[1]?.[2])).toContain('withdraw_b')
  })

  /**
   * The load-bearing property of this whole unit. Closing a conflict is a
   * statement that the disagreement has been dealt with; it is not a review
   * decision about the surviving claim, and it is not a publication. A claim
   * that was pending before the resolution is still pending after it, and
   * reaches a public surface only by going through review like any other.
   */
  it('does not approve, review, or publish the surviving claim', async () => {
    stubReads()

    await resolveConflict(input({ choice: 'withdraw_b' }))

    const writes = clientQuery.mock.calls
      .map((call) => String(call[0]))
      .filter((text) => /^\s*(UPDATE|INSERT|DELETE)/i.test(text.trim()))

    for (const text of writes) {
      expect(text).not.toMatch(/review_state\s*=/)
      expect(text).not.toMatch(/reviewed_by\s*=/)
      expect(text).not.toMatch(/UPDATE platforms/)
      expect(text).not.toMatch(/profile_revisions/)
      expect(text).not.toMatch(/profile_active_revisions/)
    }
  })

  it('closes a conflict with no claim withdrawn when both sides remain valid', async () => {
    stubReads()

    const outcome = await resolveConflict(
      input({
        choice: 'keep_both',
        resolution: 'Both sourced correctly; a known regional pricing difference.',
      }),
    )

    expect(outcome).toEqual({ withdrawnClaimId: null })
    for (const call of clientQuery.mock.calls) {
      expect(String(call[0])).not.toContain('UPDATE claims')
    }
  })

  it('refuses to resolve a conflict that is already resolved', async () => {
    stubReads({ ...CONFLICT, resolved_at: new Date('2026-08-01T00:00:00Z') })

    await expect(resolveConflict(input())).rejects.toThrow(/already resolved/)
    // `SELECT … FOR UPDATE` is a read; what must not have happened is a write.
    for (const call of clientQuery.mock.calls) {
      expect(String(call[0]).trim()).toMatch(/^SELECT/i)
    }
  })

  it('refuses to resolve a conflict that does not exist', async () => {
    stubReads(null, [])

    await expect(resolveConflict(input({ conflictId: 'missing' }))).rejects.toThrow(
      /not found/,
    )
  })

  /**
   * The operator decided against a version of the record that no longer
   * exists — someone else withdrew a claim, re-reviewed one, or resolved the
   * conflict between the page rendering and the form posting. Applying the
   * decision anyway would attribute a judgement to evidence the operator never
   * saw, so nothing is written at all.
   */
  it('refuses when the conflict changed after the page was rendered, and writes nothing', async () => {
    stubReads(CONFLICT, [
      { ...CLAIM_ROWS[0], withdrawn_at: new Date('2026-08-03T00:00:00Z') },
      CLAIM_ROWS[1]!,
    ])

    await expect(resolveConflict(input())).rejects.toThrow(/changed/i)

    for (const call of clientQuery.mock.calls) {
      expect(String(call[0]).trim()).toMatch(/^SELECT/i)
    }
  })

  it('refuses when a claim behind the conflict can no longer be read', async () => {
    stubReads(CONFLICT, [CLAIM_ROWS[0]!])

    await expect(resolveConflict(input())).rejects.toThrow(/could not be found/i)
    for (const call of clientQuery.mock.calls) {
      expect(String(call[0]).trim()).toMatch(/^SELECT/i)
    }
  })

  /**
   * There is deliberately no test that a claim id from outside the conflict is
   * rejected. `choice` names a *side*, and the side is resolved to a claim id
   * from the conflict row inside the transaction, so a request cannot name a
   * claim at all — the check that used to exist here has been replaced by
   * making the input unrepresentable.
   */
  it('takes the claim ids from the conflict row, never from the request', async () => {
    stubReads()

    await resolveConflict(input({ choice: 'withdraw_a' }))

    const withdrawCall = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('UPDATE claims'),
    )
    expect(withdrawCall?.[1]?.[0]).toBe(CONFLICT.claim_a_id)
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
