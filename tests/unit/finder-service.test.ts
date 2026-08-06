/**
 * Finder service tests.
 *
 * Covers the one typed, server-only entry point (parseFinderInput,
 * runFinderService) that composes parse -> eligibility -> scoring ->
 * outcome (INTPREV-06). This is the module the redesigned web finder
 * (05-05) will call, and that the eventual Aileen voice path can reuse
 * without modification.
 */
import { describe, expect, it } from 'vitest'
import type { RubricDefinition } from '../../src/lib/recommendation/rubric'
import type { ScoreableClaim } from '../../src/lib/recommendation/score'
import {
  parseFinderInput,
  runFinderService,
  type FinderInputRaw,
} from '../../src/lib/recommendation/finder-service'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const RUBRIC: RubricDefinition = {
  criteria: [
    {
      key: 'local_only',
      label: 'Stores data locally',
      attribute: 'local_data_storage',
      mode: 'boolean_match',
      target: true,
      weight: 3,
    },
  ],
}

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

// ---------------------------------------------------------------------------
// parseFinderInput
// ---------------------------------------------------------------------------

describe('parseFinderInput', () => {
  it('reports all three required fields missing when raw input is empty', () => {
    const result = parseFinderInput({}, RUBRIC)
    expect(result).toEqual({ ok: false, missing: ['task', 'context', 'controlLevel'] })
  })

  it('treats a whitespace-only task as absent', () => {
    const result = parseFinderInput(
      { task: '  ', context: 'personal', controlLevel: 'advise' },
      RUBRIC,
    )
    expect(result).toEqual({ ok: false, missing: ['task'] })
  })

  it('rejects a task over 500 characters', () => {
    const result = parseFinderInput(
      { task: 'x'.repeat(501), context: 'personal', controlLevel: 'advise' },
      RUBRIC,
    )
    expect(result).toEqual({ ok: false, missing: ['task'] })
  })

  it('parses a full valid input', () => {
    const raw: FinderInputRaw = {
      task: 'Follow up with leads',
      context: 'business',
      controlLevel: 'approve',
      apps: ['email', 'calendar'],
    }
    const result = parseFinderInput(raw, RUBRIC)
    expect(result).toEqual({
      ok: true,
      input: {
        task: 'Follow up with leads',
        context: 'business',
        controlLevel: 'approve',
        requiredApps: ['email', 'calendar'],
        rubricAnswers: {},
      },
    })
  })

  it('drops an invalid rubric-answer entry rather than failing the whole parse', () => {
    const raw: FinderInputRaw = {
      task: 'Follow up with leads',
      context: 'personal',
      controlLevel: 'advise',
      not_a_real_criterion: 'important',
    }
    const result = parseFinderInput(raw, RUBRIC)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.input.rubricAnswers).toEqual({})
    }
  })

  it('defaults requiredApps to [] when apps is absent', () => {
    const result = parseFinderInput(
      { task: 'Follow up with leads', context: 'personal', controlLevel: 'advise' },
      RUBRIC,
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.input.requiredApps).toEqual([])
    }
  })

  it('defaults requiredApps to [] when apps is "not_sure"', () => {
    const result = parseFinderInput(
      { task: 'Follow up with leads', context: 'personal', controlLevel: 'advise', apps: 'not_sure' },
      RUBRIC,
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.input.requiredApps).toEqual([])
    }
  })
})

// ---------------------------------------------------------------------------
// runFinderService — end to end
// ---------------------------------------------------------------------------

describe('runFinderService', () => {
  it('(a) matched: an eligible platform with a citable scoring match and non-advise control', () => {
    const claims = [
      claim({ platformId: 'alpha', attribute: 'fits_context', valueText: 'personal' }),
      claim({ platformId: 'alpha', attribute: 'control_boundary_max', valueText: 'approve' }),
      claim({ platformId: 'alpha', attribute: 'local_data_storage', valueBoolean: true }),
    ]
    const result = runFinderService({
      raw: {
        task: 'Organize my inbox',
        context: 'personal',
        controlLevel: 'approve',
        local_only: 'important',
      },
      claims,
      rubric: RUBRIC,
    })
    expect(result.kind).toBe('matched')
  })

  it('(b) no_match: no platform passes the eligibility gates', () => {
    const claims = [
      claim({ platformId: 'alpha', attribute: 'fits_context', valueText: 'business' }),
      claim({ platformId: 'alpha', attribute: 'control_boundary_max', valueText: 'approve' }),
      claim({ platformId: 'alpha', attribute: 'local_data_storage', valueBoolean: true }),
    ]
    const result = runFinderService({
      raw: {
        task: 'Organize my inbox',
        context: 'personal',
        controlLevel: 'approve',
        local_only: 'important',
      },
      claims,
      rubric: RUBRIC,
    })
    expect(result.kind).toBe('no_match')
  })

  it('(c) needs_clarification: missing required input fields', () => {
    const result = runFinderService({
      raw: { context: 'personal', controlLevel: 'advise' },
      claims: [],
      rubric: RUBRIC,
    })
    expect(result).toEqual({ kind: 'needs_clarification', missing: ['task'] })
  })

  it('(d) needs_clarification: eligible platform exists but zero scored options (no rubric answers)', () => {
    const claims = [
      claim({ platformId: 'alpha', attribute: 'fits_context', valueText: 'personal' }),
      claim({ platformId: 'alpha', attribute: 'control_boundary_max', valueText: 'approve' }),
    ]
    const result = runFinderService({
      raw: {
        task: 'Organize my inbox',
        context: 'personal',
        controlLevel: 'approve',
      },
      claims,
      rubric: RUBRIC,
    })
    expect(result).toEqual({ kind: 'needs_clarification', missing: ['preferences'] })
  })

  it('(e) simpler_tool: advise control level with zero required apps and an eligible, scored platform', () => {
    const claims = [
      claim({ platformId: 'alpha', attribute: 'fits_context', valueText: 'personal' }),
      claim({ platformId: 'alpha', attribute: 'control_boundary_max', valueText: 'advise' }),
      claim({ platformId: 'alpha', attribute: 'local_data_storage', valueBoolean: true }),
    ]
    const result = runFinderService({
      raw: {
        task: 'Organize my inbox',
        context: 'personal',
        controlLevel: 'advise',
        local_only: 'important',
      },
      claims,
      rubric: RUBRIC,
    })
    expect(result.kind).toBe('simpler_tool')
  })
})
