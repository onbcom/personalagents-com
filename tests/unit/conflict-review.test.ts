/**
 * The conflict resolution screen's view model.
 *
 * A conflict is two captured sources saying incompatible things about the same
 * attribute. Deciding one is a judgement about evidence, so the screen's whole
 * job is to put both sides of that evidence in front of a person and then hand
 * their decision to `resolveConflict` unchanged.
 *
 * Grouped by the four promises the screen makes:
 *
 *   1. it shows both sides — statement, value, excerpt, source, dates, state
 *   2. it keeps the sides straight — side A is the conflict row's claim_a_id,
 *      because the whole decision is "withdraw A" or "withdraw B"
 *   3. it hands back the exact token `resolveConflict` will re-derive, so a
 *      decision taken against evidence that has since moved is refused
 *   4. it decides nothing — a resolved conflict is shown as decided, not as a
 *      form, and nothing here approves or publishes anything
 */
import { describe, expect, it } from 'vitest'

import { conflictStateToken } from '../../src/lib/evidence/publication'
import {
  toConflictReview,
  type ConflictClaimRecord,
  type ConflictReviewRecord,
} from '../../src/lib/evidence/conflict-review'

const CONFLICT_ID = '55555555-5555-4555-8555-555555555555'
const CLAIM_A_ID = '11111111-1111-4111-8111-111111111111'
const CLAIM_B_ID = '22222222-2222-4222-8222-222222222222'
const PLATFORM_ID = '33333333-3333-4333-8333-333333333333'

const NOW = new Date('2026-08-05T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

function claim(overrides: Partial<ConflictClaimRecord> = {}): ConflictClaimRecord {
  return {
    id: CLAIM_A_ID,
    attribute: 'monthly_price_usd',
    statement: 'The Pro plan costs 20 USD per month.',
    valueText: null,
    valueNumber: '20',
    valueBoolean: null,
    unit: 'USD/month',
    sourceExcerpt: 'Pro — $20/month, billed monthly.',
    reviewState: 'approved',
    withdrawnAt: null,
    withdrawnReason: null,
    updatedAt: new Date('2026-07-02T00:00:00.000Z'),
    verifiedAt: new Date('2026-07-01T00:00:00.000Z'),
    expiresAt: new Date(NOW.getTime() + 90 * DAY),
    sourceUrl: 'https://example.com/pricing',
    sourceTitle: 'Pricing',
    sourcePublisher: 'Example Inc.',
    sourceCapturedAt: new Date('2026-07-01T00:00:00.000Z'),
    sourceContentSha256: 'a'.repeat(64),
    ...overrides,
  }
}

function record(overrides: Partial<ConflictReviewRecord> = {}): ConflictReviewRecord {
  return {
    conflictId: CONFLICT_ID,
    detectedAt: new Date('2026-07-03T00:00:00.000Z'),
    resolvedAt: null,
    resolvedByEmail: null,
    resolution: null,
    platform: {
      id: PLATFORM_ID,
      slug: 'example-agent',
      name: 'Example Agent',
      status: 'published',
    },
    claimA: claim(),
    claimB: claim({
      id: CLAIM_B_ID,
      statement: 'The Pro plan costs 29 USD per month.',
      valueNumber: '29',
      sourceExcerpt: 'Pro — $29/month.',
      updatedAt: new Date('2026-07-02T06:00:00.000Z'),
      sourceUrl: 'https://reviews.example.org/example-agent',
      sourceTitle: 'Example Agent reviewed',
      sourcePublisher: 'Example Reviews',
      sourceContentSha256: 'b'.repeat(64),
    }),
    ...overrides,
  }
}

describe('it shows both sides', () => {
  it('carries each side’s statement, value, excerpt and source', () => {
    const view = toConflictReview(record(), NOW)

    expect(view.claimA.statement).toBe('The Pro plan costs 20 USD per month.')
    expect(view.claimA.value).toBe('20 USD/month')
    expect(view.claimA.sourceExcerpt).toBe('Pro — $20/month, billed monthly.')
    expect(view.claimA.source.url).toBe('https://example.com/pricing')
    expect(view.claimA.source.host).toBe('example.com')
    expect(view.claimA.source.contentSha256).toBe('a'.repeat(64))

    expect(view.claimB.value).toBe('29 USD/month')
    expect(view.claimB.source.host).toBe('reviews.example.org')
  })

  it('labels the freshness of each side independently', () => {
    const view = toConflictReview(
      record({
        claimA: claim({ expiresAt: new Date(NOW.getTime() + 90 * DAY) }),
        claimB: claim({
          id: CLAIM_B_ID,
          expiresAt: new Date(NOW.getTime() - DAY),
        }),
      }),
      NOW,
    )

    expect(view.claimA.freshness).toBe('fresh')
    // An expired claim is already withheld from readers. Saying so is the
    // difference between "which source is right" and "which source still counts".
    expect(view.claimB.freshness).toBe('expired')
  })

  it('states the review state and any withdrawal on each side', () => {
    const view = toConflictReview(
      record({
        claimB: claim({
          id: CLAIM_B_ID,
          reviewState: 'pending',
          withdrawnAt: new Date('2026-07-04T00:00:00.000Z'),
          withdrawnReason: 'Superseded by the vendor pricing page.',
        }),
      }),
      NOW,
    )

    expect(view.claimA.reviewState).toBe('approved')
    expect(view.claimB.reviewState).toBe('pending')
    expect(view.claimB.withdrawnLabel).not.toBeNull()
    expect(view.claimB.withdrawnReason).toBe('Superseded by the vendor pricing page.')
  })

  it('never carries the private storage key of a source', () => {
    const view = toConflictReview(record(), NOW)
    expect(JSON.stringify(view)).not.toMatch(/storageKey|storage_key/)
  })

  it('drops a source link it cannot render but still shows the claim', () => {
    // parseProfileDocument rejects non-http sources upstream; reaching this
    // branch means something bypassed it, and a reviewer must still see the
    // claim rather than the screen failing.
    const view = toConflictReview(
      record({ claimA: claim({ sourceUrl: 'javascript:alert(1)' }) }),
      NOW,
    )

    expect(view.claimA.source.host).toBeNull()
    expect(view.claimA.statement).toBe('The Pro plan costs 20 USD per month.')
  })
})

describe('it keeps the sides straight', () => {
  it('maps side A to the conflict row’s claim_a_id', () => {
    const view = toConflictReview(record(), NOW)

    expect(view.claimA.id).toBe(CLAIM_A_ID)
    expect(view.claimA.side).toBe('a')
    expect(view.claimB.id).toBe(CLAIM_B_ID)
    expect(view.claimB.side).toBe('b')
  })

  it('names the attribute the two sides disagree about', () => {
    const view = toConflictReview(record(), NOW)
    expect(view.attribute).toBe('monthly_price_usd')
  })
})

describe('it hands back the token resolveConflict re-derives', () => {
  it('is exactly conflictStateToken over the same claim state', () => {
    const source = record()
    const view = toConflictReview(source, NOW)

    expect(view.stateToken).toBe(
      conflictStateToken({
        conflictId: CONFLICT_ID,
        resolvedAt: null,
        claims: [
          {
            id: source.claimA.id,
            reviewState: source.claimA.reviewState,
            withdrawnAt: source.claimA.withdrawnAt,
            updatedAt: source.claimA.updatedAt,
          },
          {
            id: source.claimB.id,
            reviewState: source.claimB.reviewState,
            withdrawnAt: source.claimB.withdrawnAt,
            updatedAt: source.claimB.updatedAt,
          },
        ],
      }),
    )
  })

  it('changes when a claim behind it changes', () => {
    const before = toConflictReview(record(), NOW).stateToken
    const after = toConflictReview(
      record({ claimB: claim({ id: CLAIM_B_ID, reviewState: 'rejected' }) }),
      NOW,
    ).stateToken

    expect(after).not.toBe(before)
  })

  it('does not change when only the rendering clock moves', () => {
    const early = toConflictReview(record(), NOW).stateToken
    const late = toConflictReview(record(), new Date(NOW.getTime() + 30 * DAY)).stateToken

    expect(late).toBe(early)
  })
})

describe('it decides nothing', () => {
  it('offers a decision only while the conflict is open', () => {
    expect(toConflictReview(record(), NOW).decidable).toBe(true)
  })

  it('shows a resolved conflict as decided rather than as a form', () => {
    const view = toConflictReview(
      record({
        resolvedAt: new Date('2026-07-10T00:00:00.000Z'),
        resolvedByEmail: 'operator@example.com',
        resolution: 'The vendor pricing page is authoritative.',
      }),
      NOW,
    )

    expect(view.decidable).toBe(false)
    expect(view.resolved).not.toBeNull()
    expect(view.resolved?.byEmail).toBe('operator@example.com')
    expect(view.resolved?.resolution).toBe('The vendor pricing page is authoritative.')
  })

  it('states no recommendation about which side should win', () => {
    const view = toConflictReview(record(), NOW)
    // The screen must not carry a machine opinion. A reviewer reading a
    // suggested winner is reviewing the suggestion, not the evidence.
    expect(Object.keys(view)).not.toContain('recommendation')
    expect(Object.keys(view)).not.toContain('suggestedChoice')
  })
})
