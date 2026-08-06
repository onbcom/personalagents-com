/**
 * Outcome decision tests.
 *
 * Covers the fixed, top-to-bottom decision order that turns validation
 * results, eligibility, and scoring into exactly one of the five named
 * finder outcomes (INTPREV-09). See src/lib/recommendation/outcome.ts for
 * the rule set this plan fixes.
 */
import { describe, expect, it } from 'vitest'
import type { EligibilityResult } from '../../src/lib/recommendation/eligibility'
import type { RecommendationOption, RecommendationResult } from '../../src/lib/recommendation/score'
import { FINDER_OUTCOMES, determineOutcome } from '../../src/lib/recommendation/outcome'

function option(platformId: string): RecommendationOption {
  return {
    platformId,
    platformSlug: platformId,
    platformName: platformId,
    score: 0.5,
    criteria: [],
  }
}

const EMPTY_ELIGIBILITY: EligibilityResult = {
  eligibleClaims: [],
  eligiblePlatformIds: new Set(),
  totalPlatformsConsidered: 0,
}

function eligibilityWith(...platformIds: string[]): EligibilityResult {
  return {
    eligibleClaims: [],
    eligiblePlatformIds: new Set(platformIds),
    totalPlatformsConsidered: platformIds.length,
  }
}

const EMPTY_SCORING: RecommendationResult = { options: [] }

function scoringWith(...platformIds: string[]): RecommendationResult {
  return { options: platformIds.map(option) }
}

describe('FINDER_OUTCOMES', () => {
  it('has exactly 5 entries', () => {
    expect(FINDER_OUTCOMES).toHaveLength(5)
    expect(FINDER_OUTCOMES).toEqual([
      'matched',
      'simpler_tool',
      'needs_clarification',
      'no_match',
      'unavailable',
    ])
  })
})

describe('determineOutcome', () => {
  it('validation errors short-circuit every later check', () => {
    const result = determineOutcome({
      validationErrors: ['task'],
      eligibility: eligibilityWith('alpha'),
      scoring: scoringWith('alpha'),
      controlLevel: 'approve',
      requiredApps: ['email'],
    })
    expect(result).toEqual({ kind: 'needs_clarification', missing: ['task'] })
  })

  it('yields no_match when eligiblePlatformIds is empty and there are no validation errors', () => {
    const result = determineOutcome({
      validationErrors: [],
      eligibility: EMPTY_ELIGIBILITY,
      scoring: EMPTY_SCORING,
      controlLevel: 'advise',
      requiredApps: [],
    })
    expect(result).toEqual({ kind: 'no_match' })
  })

  it('yields needs_clarification with missing: [preferences] when eligible platforms exist but scoring produced zero options', () => {
    const result = determineOutcome({
      validationErrors: [],
      eligibility: eligibilityWith('alpha'),
      scoring: EMPTY_SCORING,
      controlLevel: 'approve',
      requiredApps: [],
    })
    expect(result).toEqual({ kind: 'needs_clarification', missing: ['preferences'] })
  })

  it('yields simpler_tool when controlLevel is advise and requiredApps is empty', () => {
    const result = determineOutcome({
      validationErrors: [],
      eligibility: eligibilityWith('alpha'),
      scoring: scoringWith('alpha'),
      controlLevel: 'advise',
      requiredApps: [],
    })
    expect(result.kind).toBe('simpler_tool')
    if (result.kind === 'simpler_tool') {
      expect(result.options).toEqual(scoringWith('alpha').options)
      expect(result.note.length).toBeGreaterThan(0)
    }
  })

  it('yields matched (not simpler_tool) when controlLevel is approve, even with zero required apps', () => {
    const result = determineOutcome({
      validationErrors: [],
      eligibility: eligibilityWith('alpha'),
      scoring: scoringWith('alpha'),
      controlLevel: 'approve',
      requiredApps: [],
    })
    expect(result).toEqual({ kind: 'matched', options: scoringWith('alpha').options })
  })

  it('yields matched (not simpler_tool) when controlLevel is advise but a required app is named', () => {
    const result = determineOutcome({
      validationErrors: [],
      eligibility: eligibilityWith('alpha'),
      scoring: scoringWith('alpha'),
      controlLevel: 'advise',
      requiredApps: ['email'],
    })
    expect(result).toEqual({ kind: 'matched', options: scoringWith('alpha').options })
  })

  it('never returns unavailable — that kind is reserved for the I/O caller', () => {
    const cases: Parameters<typeof determineOutcome>[0][] = [
      {
        validationErrors: ['task'],
        eligibility: EMPTY_ELIGIBILITY,
        scoring: EMPTY_SCORING,
        controlLevel: 'advise',
        requiredApps: [],
      },
      {
        validationErrors: [],
        eligibility: EMPTY_ELIGIBILITY,
        scoring: EMPTY_SCORING,
        controlLevel: 'advise',
        requiredApps: [],
      },
      {
        validationErrors: [],
        eligibility: eligibilityWith('alpha'),
        scoring: EMPTY_SCORING,
        controlLevel: 'approve',
        requiredApps: [],
      },
      {
        validationErrors: [],
        eligibility: eligibilityWith('alpha'),
        scoring: scoringWith('alpha'),
        controlLevel: 'advise',
        requiredApps: [],
      },
      {
        validationErrors: [],
        eligibility: eligibilityWith('alpha'),
        scoring: scoringWith('alpha'),
        controlLevel: 'approve',
        requiredApps: [],
      },
    ]
    for (const params of cases) {
      expect(determineOutcome(params).kind).not.toBe('unavailable')
    }
  })
})
