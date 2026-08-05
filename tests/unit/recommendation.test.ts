/**
 * Recommendation finder tests.
 *
 * Covers the three properties the finder must have to keep the promises made
 * on /methodology/: deterministic output, structural inability to see
 * commercial/referral/sponsorship/pricing-relationship data, and honest
 * handling of missing evidence (excluded, not zeroed) and of "nothing to
 * cite" (omitted, not shown at 0%).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RUBRIC,
  IMPORTANCE_LEVELS,
  RubricDefinitionSchema,
  type RubricDefinition,
} from '../../src/lib/recommendation/rubric'
import {
  computeRecommendation,
  type ScoreableClaim,
} from '../../src/lib/recommendation/score'
import { parseAnswers } from '../../src/lib/recommendation/index'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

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
    {
      key: 'cheap',
      label: 'Lower monthly cost',
      attribute: 'monthly_price_usd',
      mode: 'numeric_lower_better',
      min: 0,
      max: 100,
      weight: 2,
    },
    {
      key: 'integrations',
      label: 'More integrations',
      attribute: 'integration_count',
      mode: 'numeric_higher_better',
      min: 0,
      max: 20,
      weight: 1,
    },
    {
      key: 'support',
      label: 'Support tier',
      attribute: 'support_level',
      mode: 'text_enum',
      scores: { community: 0.2, dedicated: 1 },
      weight: 1,
    },
  ],
}

function claim(overrides: Partial<ScoreableClaim> & Pick<ScoreableClaim, 'platformId' | 'attribute'>): ScoreableClaim {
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

const CLAIMS: ScoreableClaim[] = [
  claim({ platformId: 'alpha', attribute: 'local_data_storage', valueBoolean: true, claimId: 'a1' }),
  claim({ platformId: 'alpha', attribute: 'monthly_price_usd', valueNumber: 20, claimId: 'a2' }),
  claim({ platformId: 'alpha', attribute: 'integration_count', valueNumber: 10, claimId: 'a3' }),
  claim({ platformId: 'alpha', attribute: 'support_level', valueText: 'Dedicated', claimId: 'a4' }),

  claim({ platformId: 'beta', attribute: 'local_data_storage', valueBoolean: false, claimId: 'b1' }),
  claim({ platformId: 'beta', attribute: 'monthly_price_usd', valueNumber: 5, claimId: 'b2' }),
  // beta has no integration_count claim: that criterion must be excluded, not zeroed.
  claim({ platformId: 'beta', attribute: 'support_level', valueText: 'community', claimId: 'b4' }),

  // gamma has claims for an attribute no active criterion reads, so it has
  // zero matched criteria and must be omitted from results entirely.
  claim({ platformId: 'gamma', attribute: 'unrelated_attribute', valueText: 'x', claimId: 'g1' }),
]

const ANSWERS = {
  local_only: 'required',
  cheap: 'important',
  integrations: 'nice_to_have',
  support: 'nice_to_have',
} as const

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe('determinism', () => {
  it('produces byte-identical output across 50 runs', () => {
    const runs = Array.from({ length: 50 }, () =>
      JSON.stringify(computeRecommendation(CLAIMS, RUBRIC, ANSWERS)),
    )
    const [first, ...rest] = runs
    for (const run of rest) expect(run).toBe(first)
  })

  it('is unaffected by shuffling the input claim order', () => {
    const baseline = JSON.stringify(computeRecommendation(CLAIMS, RUBRIC, ANSWERS))

    // A handful of fixed permutations rather than a random shuffle: the test
    // itself must be deterministic, and Math.random has no place validating a
    // "no randomness in scoring" property.
    const permutations = [
      [...CLAIMS].reverse(),
      [...CLAIMS].sort((a, b) => a.claimId.localeCompare(b.claimId)),
      [3, 0, 6, 1, 7, 2, 4, 5].map((i) => CLAIMS[i]!),
    ]

    for (const permuted of permutations) {
      expect(JSON.stringify(computeRecommendation(permuted, RUBRIC, ANSWERS))).toBe(baseline)
    }
  })

  it('has no source of randomness or wall-clock reads in the scoring modules', () => {
    for (const file of ['score.ts', 'rubric.ts']) {
      const text = readFileSync(
        path.join(REPO_ROOT, 'src/lib/recommendation', file),
        'utf8',
      )
      expect(text).not.toMatch(/Math\.random/)
      expect(text).not.toMatch(/new Date\(\)/)
      expect(text).not.toMatch(/Date\.now\(\)/)
    }
  })

  it('breaks ties by platform slug ascending', () => {
    const tiedRubric: RubricDefinition = {
      criteria: [
        {
          key: 'flag',
          label: 'Flag',
          attribute: 'flag',
          mode: 'boolean_match',
          target: true,
          weight: 1,
        },
      ],
    }
    const tied: ScoreableClaim[] = [
      claim({ platformId: 'zeta', attribute: 'flag', valueBoolean: true, claimId: 'z1' }),
      claim({ platformId: 'alpha', attribute: 'flag', valueBoolean: true, claimId: 'a1' }),
      claim({ platformId: 'mu', attribute: 'flag', valueBoolean: true, claimId: 'm1' }),
    ]
    const result = computeRecommendation(tied, tiedRubric, { flag: 'important' })
    expect(result.options.map((o) => o.platformSlug)).toEqual(['alpha', 'mu', 'zeta'])
  })
})

// ---------------------------------------------------------------------------
// Missing evidence vs. a bad score
// ---------------------------------------------------------------------------

describe('missing evidence is excluded, not scored as zero', () => {
  it('excludes a criterion with no matching claim, rather than counting it against the platform', () => {
    const result = computeRecommendation(CLAIMS, RUBRIC, ANSWERS)
    const beta = result.options.find((o) => o.platformSlug === 'beta')
    expect(beta).toBeDefined()

    const integrationsEntry = beta!.criteria.find((c) => c.key === 'integrations')
    expect(integrationsEntry).toEqual({
      key: 'integrations',
      label: 'More integrations',
      matched: false,
      reason: 'We have no verified answer for "More integrations" yet.',
    })

    // beta's score must be the weighted average of ONLY its matched
    // criteria (local_only, cheap, support) — proof that the missing
    // "integrations" claim was excluded rather than folded in as a 0.
    const local = 0 // valueBoolean false vs target true
    const cheap = (100 - 5) / 100
    const support = 0.2 // community
    const localWeight = 3 * 4 // required
    const cheapWeight = 2 * 2 // important
    const supportWeight = 1 * 1 // nice_to_have
    const expected =
      (local * localWeight + cheap * cheapWeight + support * supportWeight) /
      (localWeight + cheapWeight + supportWeight)
    expect(beta!.score).toBeCloseTo(expected, 10)
  })

  it('omits a platform entirely when it has zero matched criteria', () => {
    const result = computeRecommendation(CLAIMS, RUBRIC, ANSWERS)
    expect(result.options.some((o) => o.platformSlug === 'gamma')).toBe(false)
  })

  it('every matched criterion carries a citable claim id, statement, and source URL', () => {
    const result = computeRecommendation(CLAIMS, RUBRIC, ANSWERS)
    for (const option of result.options) {
      for (const entry of option.criteria) {
        if (entry.matched) {
          expect(entry.claimId).toBeTruthy()
          expect(entry.statement).toBeTruthy()
          expect(entry.sourceUrl).toBeTruthy()
        }
      }
    }
  })

  it('skipped criteria are removed from scoring, not answered at face value', () => {
    const skipSome = { ...ANSWERS, integrations: 'skip', support: 'skip' } as const
    const result = computeRecommendation(CLAIMS, RUBRIC, skipSome)
    const alpha = result.options.find((o) => o.platformSlug === 'alpha')
    expect(alpha!.criteria.map((c) => c.key)).toEqual(['local_only', 'cheap'])
  })

  it('returns zero options, honestly, when every criterion is skipped', () => {
    const allSkipped = {
      local_only: 'skip',
      cheap: 'skip',
      integrations: 'skip',
      support: 'skip',
    } as const
    expect(computeRecommendation(CLAIMS, RUBRIC, allSkipped)).toEqual({ options: [] })
  })

  it('caps results at 3 options even with more qualifying platforms', () => {
    const manyClaims: ScoreableClaim[] = ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) =>
      claim({ platformId: id, attribute: 'local_data_storage', valueBoolean: true, claimId: `${id}-1` }),
    )
    const oneCriterion: RubricDefinition = {
      criteria: [
        {
          key: 'local_only',
          label: 'Local',
          attribute: 'local_data_storage',
          mode: 'boolean_match',
          target: true,
          weight: 1,
        },
      ],
    }
    const result = computeRecommendation(manyClaims, oneCriterion, { local_only: 'important' })
    expect(result.options.length).toBe(3)
  })
})

// ---------------------------------------------------------------------------
// Structural uninfluenceability
// ---------------------------------------------------------------------------

describe('structural uninfluenceability', () => {
  const BANNED_COLUMN_PATTERNS = [
    /referral/i,
    /commission/i,
    /affiliate/i,
    /sponsor/i,
    /partner_tier/i,
    /kickback/i,
    /revenue_share/i,
    /payout/i,
  ]

  it('the platform-identity loader query selects no commercial/referral/sponsorship/pricing-relationship column', () => {
    // This is the enforcement of the /methodology/ promise "the scoring code
    // cannot read those fields": read the exact SQL string the loader runs,
    // rather than trusting a comment elsewhere to describe it accurately.
    const indexSource = readFileSync(
      path.join(REPO_ROOT, 'src/lib/recommendation/index.ts'),
      'utf8',
    )
    const sqlMatch = indexSource.match(/PLATFORM_IDENTITY_SQL = `([^`]*)`/)
    expect(sqlMatch).not.toBeNull()
    const sqlText = sqlMatch![1]!

    for (const pattern of BANNED_COLUMN_PATTERNS) {
      expect(sqlText).not.toMatch(pattern)
    }
    // And it selects only identity columns — nothing that would let a
    // pricing or commercial field slip in under a different name.
    expect(sqlText.replace(/\s+/g, ' ').trim()).toBe(
      'SELECT id, slug, name FROM platforms WHERE id = ANY($1::uuid[])',
    )
  })

  it('ScoreableClaim has no commercial, referral, sponsorship, or pricing-relationship field on its type', () => {
    const scoreSource = readFileSync(
      path.join(REPO_ROOT, 'src/lib/recommendation/score.ts'),
      'utf8',
    )
    const typeMatch = scoreSource.match(/export type ScoreableClaim = \{([\s\S]*?)\n\}/)
    expect(typeMatch).not.toBeNull()
    const typeBody = typeMatch![1]

    for (const pattern of BANNED_COLUMN_PATTERNS) {
      expect(typeBody).not.toMatch(pattern)
    }
  })

  it('the loader only ever queries publishableClaims() and the platform-identity SQL — no other table read', () => {
    const indexSource = readFileSync(
      path.join(REPO_ROOT, 'src/lib/recommendation/index.ts'),
      'utf8',
    )
    // Every direct `sql(` / `sqlOne(` call in this file must be the
    // platform-identity lookup or the session-persistence insert; nothing
    // else reads from the database in this module.
    // The optional `<...>` matches a generic type argument (`sqlOne<{ id: string }>(`).
    // Without it this pattern stopped matching the moment a call was typed, and
    // a guard that matches nothing guards nothing — which is what the length
    // assertion below exists to catch.
    const calls = [
      ...indexSource.matchAll(/\bsql(?:One)?(?:<[^>]*>)?\(\s*\n?\s*`([^`]*)`/g),
    ].map((m) => m[1]!)
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      const normalized = call.replace(/\s+/g, ' ').trim()
      const isIdentityLookup = normalized.startsWith('SELECT id, slug, name FROM platforms')
      const isSessionInsert = normalized.startsWith('INSERT INTO recommendation_sessions')
      expect(isIdentityLookup || isSessionInsert).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// Rubric validation
// ---------------------------------------------------------------------------

describe('rubric', () => {
  it('rejects a criterion key in the underscore-prefixed reserved namespace', () => {
    // /quiz/ carries its own state back through the query string (`_summary`,
    // `_assist`) and strips those keys before scoring. A criterion key that
    // collided with that namespace would be stripped too — the visitor's answer
    // would vanish and they would be scored on a question they thought they had
    // answered, silently. Rejecting the key at load time makes that
    // unrepresentable rather than something a reviewer has to notice.
    expect(() =>
      RubricDefinitionSchema.parse({
        criteria: [
          {
            key: '_summary',
            label: 'Reserved',
            attribute: 'x',
            mode: 'boolean_match',
            target: true,
            weight: 1,
          },
        ],
      }),
    ).toThrow()
  })

  it('DEFAULT_RUBRIC validates against its own schema', () => {
    expect(() => RubricDefinitionSchema.parse(DEFAULT_RUBRIC)).not.toThrow()
  })

  it('rejects a numeric criterion whose max does not exceed its min', () => {
    const bad = {
      criteria: [
        {
          key: 'x',
          label: 'X',
          attribute: 'x',
          mode: 'numeric_higher_better',
          min: 10,
          max: 5,
          weight: 1,
        },
      ],
    }
    expect(() => RubricDefinitionSchema.parse(bad)).toThrow()
  })

  it('rejects duplicate criterion keys', () => {
    const bad = {
      criteria: [
        { key: 'x', label: 'X', attribute: 'x', mode: 'boolean_match', target: true, weight: 1 },
        { key: 'x', label: 'X2', attribute: 'x2', mode: 'boolean_match', target: true, weight: 1 },
      ],
    }
    expect(() => RubricDefinitionSchema.parse(bad)).toThrow()
  })

  it('IMPORTANCE_LEVELS covers exactly the vocabulary answers may use', () => {
    expect(IMPORTANCE_LEVELS).toEqual(['skip', 'nice_to_have', 'important', 'required'])
  })
})

// ---------------------------------------------------------------------------
// Answer parsing — rejects, does not coerce
// ---------------------------------------------------------------------------

describe('parseAnswers', () => {
  it('accepts a valid, complete answer set', () => {
    const result = parseAnswers(RUBRIC, Object.entries(ANSWERS))
    expect(result).toEqual({ ok: true, answers: ANSWERS })
  })

  it('accepts a partial answer set (unanswered criteria are simply absent)', () => {
    const result = parseAnswers(RUBRIC, [['local_only', 'required']])
    expect(result).toEqual({ ok: true, answers: { local_only: 'required' } })
  })

  it('rejects an answer key that names no criterion in the rubric', () => {
    const result = parseAnswers(RUBRIC, [['not_a_real_criterion', 'important']])
    expect(result.ok).toBe(false)
  })

  it('rejects an answer value outside the importance vocabulary', () => {
    const result = parseAnswers(RUBRIC, [['local_only', 'extremely important']])
    expect(result.ok).toBe(false)
  })

  it('rejects a duplicate key rather than silently taking the last value', () => {
    const result = parseAnswers(RUBRIC, [
      ['local_only', 'important'],
      ['local_only', 'required'],
    ])
    expect(result.ok).toBe(false)
  })

  it('treats no entries as valid empty answers, not an error', () => {
    const result = parseAnswers(RUBRIC, [])
    expect(result).toEqual({ ok: true, answers: {} })
  })
})

// ---------------------------------------------------------------------------
// Hostile claim values
//
// A rubric's `text_enum.scores` map and a claim's text value both arrive as
// JSON. A claim whose text normalises to a member of Object.prototype used to
// read that member off the prototype chain, survive the `?? 0` fallback, and
// turn the platform's score into NaN — which then compared arbitrarily against
// real scores in the ranking sort. These are the specific values that reached
// it, kept as a regression test rather than described in a comment.
// ---------------------------------------------------------------------------

describe('claim values that collide with Object.prototype', () => {
  const enumRubric: RubricDefinition = {
    criteria: [
      {
        key: 'support',
        label: 'Support tier',
        attribute: 'support_level',
        mode: 'text_enum',
        scores: { standard: 0.5 },
        weight: 1,
      },
    ],
  }

  const base: ScoreableClaim = {
    platformId: 'p1',
    platformSlug: 'alpha',
    platformName: 'Alpha',
    claimId: 'c1',
    statement: 'Support is described as follows.',
    sourceUrl: 'https://example.com/pricing',
    attribute: 'support_level',
    valueText: null,
    valueNumber: null,
    valueBoolean: null,
    unit: null,
  }

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'scores a claim whose text is "%s" as an unlisted value, not NaN',
    (hostile) => {
      const result = computeRecommendation(
        [{ ...base, valueText: hostile }],
        enumRubric,
        { support: 'important' },
      )

      expect(result.options).toHaveLength(1)
      expect(result.options[0]!.score).toBe(0)
      const criterion = result.options[0]!.criteria[0]!
      expect(criterion.matched).toBe(true)
    },
  )

  it('excludes a numeric criterion whose value is not finite rather than ranking NaN', () => {
    const numericRubric: RubricDefinition = {
      criteria: [
        {
          key: 'cost',
          label: 'Monthly cost',
          attribute: 'monthly_price_usd',
          mode: 'numeric_lower_better',
          min: 0,
          max: 100,
          weight: 1,
        },
      ],
    }

    const result = computeRecommendation(
      [
        {
          ...base,
          attribute: 'monthly_price_usd',
          valueNumber: Number('not-a-number'),
        },
      ],
      numericRubric,
      { cost: 'important' },
    )

    // Nothing citable, so the platform is omitted entirely — the same
    // treatment as a claim that carried no number at all.
    expect(result.options).toEqual([])
  })

  it('rejects an answer key that collides with Object.prototype', () => {
    const parsed = parseAnswers(enumRubric, [['__proto__', 'important']])
    expect(parsed.ok).toBe(false)
  })
})
