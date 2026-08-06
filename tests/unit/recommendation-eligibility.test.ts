/**
 * Eligibility filter tests.
 *
 * Covers the fail-closed rule that is new in Phase 5: a platform lacking
 * verified evidence for a required constraint (context fit, control
 * boundary, a required app) is EXCLUDED from consideration entirely, never
 * scored down and never silently included. See
 * src/lib/recommendation/eligibility.ts for the full rule set this plan
 * fixes (INTPREV-07, INTPREV-08).
 */
import { describe, expect, it } from 'vitest'
import type { ScoreableClaim } from '../../src/lib/recommendation/score'
import {
  APP_KEYS,
  CONTROL_LEVELS,
  applyEligibility,
  controlLevelRank,
  type EligibilityInput,
} from '../../src/lib/recommendation/eligibility'

// ---------------------------------------------------------------------------
// Fixtures — adapted from tests/unit/recommendation.test.ts's claim() helper
// ---------------------------------------------------------------------------

function claim(
  overrides: Partial<ScoreableClaim> & Pick<ScoreableClaim, 'platformId' | 'attribute'>,
): ScoreableClaim {
  return {
    platformSlug: overrides.platformId,
    platformName: overrides.platformId,
    claimId: `${overrides.platformId}-${overrides.attribute}`,
    statement: 'A statement.',
    sourceUrl: 'https://example.com/source',
    valueText: null,
    valueNumber: null,
    valueBoolean: null,
    unit: null,
    ...overrides,
  }
}

function fitsContext(platformId: string, value: 'personal' | 'business' | 'both') {
  return claim({ platformId, attribute: 'fits_context', valueText: value })
}

function controlBoundary(
  platformId: string,
  value: (typeof CONTROL_LEVELS)[number],
) {
  return claim({ platformId, attribute: 'control_boundary_max', valueText: value })
}

function supportsApp(platformId: string, key: (typeof APP_KEYS)[number], value: boolean) {
  return claim({ platformId, attribute: `supports_app_${key}`, valueBoolean: value })
}

const BASE_INPUT: EligibilityInput = {
  context: 'personal',
  controlLevel: 'advise',
  requiredApps: [],
}

describe('controlLevelRank', () => {
  it('ranks CONTROL_LEVELS in ascending autonomy order', () => {
    expect(controlLevelRank('advise')).toBe(0)
    expect(controlLevelRank('prepare')).toBe(1)
    expect(controlLevelRank('approve')).toBe(2)
    expect(controlLevelRank('autonomous')).toBe(3)
  })
})

describe('applyEligibility', () => {
  it('includes a platform with all three gates passing', () => {
    const claims = [
      fitsContext('alpha', 'personal'),
      controlBoundary('alpha', 'approve'),
      supportsApp('alpha', 'email', true),
    ]
    const result = applyEligibility(claims, {
      context: 'personal',
      controlLevel: 'approve',
      requiredApps: ['email'],
    })
    expect(result.eligiblePlatformIds.has('alpha')).toBe(true)
  })

  it('excludes a platform missing the fits_context claim entirely', () => {
    const claims = [
      controlBoundary('alpha', 'approve'),
      supportsApp('alpha', 'email', true),
    ]
    const result = applyEligibility(claims, {
      context: 'personal',
      controlLevel: 'advise',
      requiredApps: [],
    })
    expect(result.eligiblePlatformIds.has('alpha')).toBe(false)
  })

  it('excludes a platform whose control_boundary_max is below the requested level, includes it when the request drops to match', () => {
    const claims = [fitsContext('alpha', 'personal'), controlBoundary('alpha', 'advise')]

    const tooDemanding = applyEligibility(claims, {
      context: 'personal',
      controlLevel: 'approve',
      requiredApps: [],
    })
    expect(tooDemanding.eligiblePlatformIds.has('alpha')).toBe(false)

    const matching = applyEligibility(claims, {
      context: 'personal',
      controlLevel: 'advise',
      requiredApps: [],
    })
    expect(matching.eligiblePlatformIds.has('alpha')).toBe(true)
  })

  it('excludes a platform missing a supports_app_<key> claim for one of two requested apps', () => {
    const claims = [
      fitsContext('alpha', 'personal'),
      controlBoundary('alpha', 'advise'),
      supportsApp('alpha', 'email', true),
      // no calendar claim at all
    ]
    const result = applyEligibility(claims, {
      context: 'personal',
      controlLevel: 'advise',
      requiredApps: ['email', 'calendar'],
    })
    expect(result.eligiblePlatformIds.has('alpha')).toBe(false)
  })

  it('excludes a platform with supports_app_email: false when email is required', () => {
    const claims = [
      fitsContext('alpha', 'personal'),
      controlBoundary('alpha', 'advise'),
      supportsApp('alpha', 'email', false),
    ]
    const result = applyEligibility(claims, {
      context: 'personal',
      controlLevel: 'advise',
      requiredApps: ['email'],
    })
    expect(result.eligiblePlatformIds.has('alpha')).toBe(false)
  })

  it('imposes no app gate when requiredApps is empty, even for a platform with zero supports_app_* claims', () => {
    const claims = [fitsContext('alpha', 'personal'), controlBoundary('alpha', 'advise')]
    const result = applyEligibility(claims, BASE_INPUT)
    expect(result.eligiblePlatformIds.has('alpha')).toBe(true)
  })

  it('counts totalPlatformsConsidered as distinct platformIds present in the input claims, regardless of eligibility', () => {
    const claims = [
      fitsContext('alpha', 'personal'),
      controlBoundary('alpha', 'advise'),
      // beta fails context gate but is still "considered"
      fitsContext('beta', 'business'),
      controlBoundary('beta', 'advise'),
    ]
    const result = applyEligibility(claims, BASE_INPUT)
    expect(result.totalPlatformsConsidered).toBe(2)
    expect(result.eligiblePlatformIds.has('alpha')).toBe(true)
    expect(result.eligiblePlatformIds.has('beta')).toBe(false)
  })

  it('does not count a platform absent from claims entirely', () => {
    const claims = [fitsContext('alpha', 'personal'), controlBoundary('alpha', 'advise')]
    const result = applyEligibility(claims, BASE_INPUT)
    expect(result.totalPlatformsConsidered).toBe(1)
  })

  it('includes ALL of an eligible platform\'s claims in eligibleClaims, not just the gating attributes', () => {
    const claims = [
      fitsContext('alpha', 'personal'),
      controlBoundary('alpha', 'advise'),
      claim({ platformId: 'alpha', attribute: 'monthly_price_usd', valueNumber: 20 }),
    ]
    const result = applyEligibility(claims, BASE_INPUT)
    const priceClaim = result.eligibleClaims.find(
      (c) => c.platformId === 'alpha' && c.attribute === 'monthly_price_usd',
    )
    expect(priceClaim).toBeDefined()
    expect(priceClaim!.valueNumber).toBe(20)
  })

  it('is order-independent: reordering the input claims produces the same eligiblePlatformIds set', () => {
    const claims = [
      fitsContext('alpha', 'personal'),
      controlBoundary('alpha', 'approve'),
      supportsApp('alpha', 'email', true),
      fitsContext('beta', 'business'),
      controlBoundary('beta', 'advise'),
    ]
    const input: EligibilityInput = {
      context: 'personal',
      controlLevel: 'approve',
      requiredApps: ['email'],
    }
    const baseline = applyEligibility(claims, input)
    const reversed = applyEligibility([...claims].reverse(), input)
    const shuffled = applyEligibility(
      [claims[3]!, claims[0]!, claims[4]!, claims[1]!, claims[2]!],
      input,
    )
    expect([...reversed.eligiblePlatformIds].sort()).toEqual(
      [...baseline.eligiblePlatformIds].sort(),
    )
    expect([...shuffled.eligiblePlatformIds].sort()).toEqual(
      [...baseline.eligiblePlatformIds].sort(),
    )
  })
})
