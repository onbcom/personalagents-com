/**
 * The pure release builder: `src/lib/voice/knowledge-release.ts`.
 *
 * This file is database-free by design (see that module's header), so every
 * property that must hold about a VoiceGenie knowledge release — no leaked
 * reviewer material, deterministic hashing, the exact identity string, every
 * policy rule verbatim, stale-fact exclusion, rubric linkage — is provable
 * here without Postgres. tests/unit/voice-knowledge-store.test.ts covers the
 * database-backed generate/approve/export functions with a mocked `pg`.
 */
import { describe, expect, it } from 'vitest'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import type { RubricDefinition } from '../../src/lib/recommendation/rubric'
import { IMPORTANCE_LEVELS } from '../../src/lib/recommendation/rubric'
import {
  PERSIA_IDENTITY,
  VOICE_KNOWLEDGE_GENERATOR_VERSION,
  VOICE_KNOWLEDGE_POLICY_RULES,
  VOICE_KNOWLEDGE_SCHEMA_VERSION,
  buildVoiceKnowledgeRelease,
  diffVoiceKnowledgeReleases,
  parseVoiceKnowledgeRelease,
  voiceKnowledgeContentSha256,
  voiceKnowledgeReleaseSchema,
  voiceKnowledgeRubricSha256,
  voiceKnowledgeSourceSetSha256,
  type VoiceKnowledgeRelease,
} from '../../src/lib/voice/knowledge-release'

function claim(overrides: Partial<PublishableClaim> = {}): PublishableClaim {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    platformId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    attribute: 'pricing.monthly',
    valueText: null,
    valueNumber: '20',
    valueBoolean: null,
    unit: 'USD/month',
    statement: 'Costs $20/month.',
    sourceExcerpt: 'Pricing page excerpt a reviewer read.',
    verifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    sourceUrl: 'https://vendor.example.com/pricing',
    sourceTitle: 'Pricing',
    sourcePublisher: 'Vendor',
    sourceCapturedAt: new Date('2026-01-01T00:00:00.000Z'),
    sourceStorageKey: 'sources/private/abc123',
    sourceContentSha256: 'a'.repeat(64),
    ...overrides,
  }
}

const PLATFORM = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', slug: 'example-agent', name: 'Example Agent' }

const RUBRIC: RubricDefinition = {
  criteria: [
    {
      key: 'local_data_storage',
      label: 'Keeps data stored locally rather than in a vendor cloud',
      attribute: 'local_data_storage',
      mode: 'boolean_match',
      target: true,
      weight: 3,
    },
    {
      key: 'monthly_cost',
      label: 'Lower monthly cost',
      attribute: 'monthly_price_usd',
      mode: 'numeric_lower_better',
      min: 0,
      max: 200,
      weight: 2,
    },
  ],
}

const NOW = new Date('2026-06-01T00:00:00.000Z')

function build(overrides: Partial<Parameters<typeof buildVoiceKnowledgeRelease>[0]> = {}) {
  return buildVoiceKnowledgeRelease({
    claims: [claim()],
    platforms: [PLATFORM],
    rubric: { version: 'v1', definition: RUBRIC },
    now: NOW,
    ...overrides,
  })
}

describe('identity', () => {
  it('is exactly the pinned Persia identity string', () => {
    expect(PERSIA_IDENTITY).toBe('Persia, the AI voice guide for PersonalAgents.com.')
  })

  it('is carried verbatim onto every built release', () => {
    const release = build()
    expect(release.identity).toBe(PERSIA_IDENTITY)
  })
})

describe('policy rules', () => {
  const EXPECTED_KEYS = [
    'identity_disclosure',
    'recording_consent',
    'consent_separation',
    'no_improvisation',
    'no_unconfirmed_persistence_claims',
    'no_guarantees',
    'human_fallback',
    'deterministic_recommendation',
  ]

  it('names every required rule exactly once, each with non-empty text', () => {
    const keys = VOICE_KNOWLEDGE_POLICY_RULES.map((rule) => rule.key)
    expect(keys).toEqual(EXPECTED_KEYS)
    expect(new Set(keys).size).toBe(keys.length)
    for (const rule of VOICE_KNOWLEDGE_POLICY_RULES) {
      expect(rule.text.length).toBeGreaterThan(0)
    }
  })

  it('states identity disclosure happens at the start of the call', () => {
    const rule = VOICE_KNOWLEDGE_POLICY_RULES.find((r) => r.key === 'identity_disclosure')
    expect(rule?.text).toMatch(/start of every call/i)
  })

  it('requires recording/transcription consent before any recording or transcript is stored', () => {
    const rule = VOICE_KNOWLEDGE_POLICY_RULES.find((r) => r.key === 'recording_consent')
    expect(rule?.text).toMatch(/consent/i)
    expect(rule?.text).toMatch(/record/i)
    expect(rule?.text).toMatch(/before/i)
  })

  it('keeps summary consent and marketing consent as two separate decisions, and never withholds service', () => {
    const rule = VOICE_KNOWLEDGE_POLICY_RULES.find((r) => r.key === 'consent_separation')
    expect(rule?.text).toMatch(/separate/i)
    expect(rule?.text).toMatch(/marketing/i)
    expect(rule?.text).toMatch(/never withholds/i)
  })

  it('admits missing, stale, conflicting, or unverified information rather than improvising', () => {
    const rule = VOICE_KNOWLEDGE_POLICY_RULES.find((r) => r.key === 'no_improvisation')
    expect(rule?.text).toMatch(/missing/i)
    expect(rule?.text).toMatch(/stale/i)
    expect(rule?.text).toMatch(/conflicting/i)
    expect(rule?.text).toMatch(/unverified/i)
    expect(rule?.text).toMatch(/not improvise/i)
  })

  it('never claims persistence unless confirmed', () => {
    const rule = VOICE_KNOWLEDGE_POLICY_RULES.find(
      (r) => r.key === 'no_unconfirmed_persistence_claims',
    )
    expect(rule?.text).toMatch(/stored|saved|remembered/i)
    expect(rule?.text).toMatch(/confirmed/i)
  })

  it('never guarantees outcome, privacy, security, reliability, or suitability', () => {
    const rule = VOICE_KNOWLEDGE_POLICY_RULES.find((r) => r.key === 'no_guarantees')
    for (const word of ['outcome', 'privacy', 'security', 'reliability', 'suitability']) {
      expect(rule?.text.toLowerCase()).toContain(word)
    }
  })

  it('offers an appropriate human fallback', () => {
    const rule = VOICE_KNOWLEDGE_POLICY_RULES.find((r) => r.key === 'human_fallback')
    expect(rule?.text).toMatch(/human/i)
  })

  it('uses the deterministic post-call recommendation service rather than inventing a ranking', () => {
    const rule = VOICE_KNOWLEDGE_POLICY_RULES.find((r) => r.key === 'deterministic_recommendation')
    expect(rule?.text).toMatch(/deterministic/i)
    expect(rule?.text).toMatch(/inventing|improvising/i)
  })
})

describe('buildVoiceKnowledgeRelease — no claim leaks', () => {
  it('never carries sourceExcerpt or sourceStorageKey — the schema has no field for either', () => {
    const release = build()
    const fact = release.facts[0] as unknown as Record<string, unknown>
    expect(fact).not.toHaveProperty('sourceExcerpt')
    expect(fact).not.toHaveProperty('sourceStorageKey')
    // Not just absent on this instance — the schema itself is strict, so a
    // caller that tried to smuggle either field in would fail to parse.
    const withExcerpt = { ...release, facts: [{ ...release.facts[0], sourceExcerpt: 'leak' }] }
    expect(voiceKnowledgeReleaseSchema.safeParse(withExcerpt).success).toBe(false)
    const withKey = { ...release, facts: [{ ...release.facts[0], sourceStorageKey: 'leak' }] }
    expect(voiceKnowledgeReleaseSchema.safeParse(withKey).success).toBe(false)
  })

  it('carries only statement, attribute, minimal platform identity, source URL, verifiedAt, expiresAt', () => {
    const release = build()
    expect(release.facts).toEqual([
      {
        claimId: claim().id,
        attribute: 'pricing.monthly',
        statement: 'Costs $20/month.',
        platform: PLATFORM,
        sourceUrl: 'https://vendor.example.com/pricing',
        verifiedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    ])
  })

  it('is a single canonical release, not scoped to one platform', () => {
    const other = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', slug: 'other-agent', name: 'Other Agent' }
    const release = build({
      claims: [
        claim({ id: '11111111-1111-4111-8111-111111111111' }),
        claim({
          id: '22222222-2222-4222-8222-222222222222',
          platformId: other.id,
          statement: 'Costs $40/month.',
        }),
      ],
      platforms: [PLATFORM, other],
    })
    const platformIds = new Set(release.facts.map((f) => f.platform.id))
    expect(platformIds).toEqual(new Set([PLATFORM.id, other.id]))
  })

  it('drops a fact whose claim has no matching platform identity rather than guessing', () => {
    const release = build({ platforms: [] })
    expect(release.facts).toEqual([])
  })
})

describe('buildVoiceKnowledgeRelease — stale exclusion (defense in depth)', () => {
  it('excludes a fact whose expiresAt is at or before now, even though publishableClaims already filtered', () => {
    const stale = claim({
      id: '33333333-3333-4333-8333-333333333333',
      expiresAt: new Date('2026-01-01T00:00:00.000Z'),
    })
    const release = build({ claims: [claim(), stale], now: new Date('2026-06-01T00:00:00.000Z') })

    expect(release.facts.map((f) => f.claimId)).toEqual([claim().id])
    expect(release.withheld.expired).toBe(1)
  })

  it('discloses zero withheld when nothing is stale', () => {
    const release = build()
    expect(release.withheld).toEqual({ expired: 0 })
  })
})

describe('buildVoiceKnowledgeRelease — determinism', () => {
  it('sorts facts by claim id regardless of input order', () => {
    const a = claim({ id: '11111111-1111-4111-8111-111111111111' })
    const b = claim({ id: '00000000-0000-4000-8000-000000000000' })
    const release = build({ claims: [a, b] })
    expect(release.facts.map((f) => f.claimId)).toEqual([b.id, a.id])
  })

  it('produces byte-identical JSON for identical input', () => {
    const releaseA = build()
    const releaseB = build()
    expect(JSON.stringify(releaseA)).toBe(JSON.stringify(releaseB))
  })

  it('produces the same contentSha256 for the same evidence regardless of claim order', () => {
    const a = claim({ id: '11111111-1111-4111-8111-111111111111' })
    const b = claim({ id: '00000000-0000-4000-8000-000000000000', attribute: 'other' })
    const forward = build({ claims: [a, b] })
    const backward = build({ claims: [b, a] })
    expect(voiceKnowledgeContentSha256(forward)).toBe(voiceKnowledgeContentSha256(backward))
  })

  it('does not change contentSha256 when only builtAt differs', () => {
    const releaseA = build({ now: new Date('2026-06-01T00:00:00.000Z') })
    const releaseB = build({ now: new Date('2026-06-02T00:00:00.000Z') })
    expect(releaseA.builtAt).not.toBe(releaseB.builtAt)
    expect(voiceKnowledgeContentSha256(releaseA)).toBe(voiceKnowledgeContentSha256(releaseB))
  })

  it('changes contentSha256 when a fact changes', () => {
    const releaseA = build()
    const releaseB = build({ claims: [claim({ statement: 'Costs $25/month now.' })] })
    expect(voiceKnowledgeContentSha256(releaseA)).not.toBe(voiceKnowledgeContentSha256(releaseB))
  })
})

describe('source-set and rubric digests', () => {
  it('voiceKnowledgeSourceSetSha256 is order-independent over claimId:sourceContentSha256:verifiedAt:expiresAt', () => {
    const a = claim({ id: '11111111-1111-4111-8111-111111111111' })
    const b = claim({ id: '00000000-0000-4000-8000-000000000000', sourceContentSha256: 'b'.repeat(64) })
    expect(voiceKnowledgeSourceSetSha256([a, b])).toBe(voiceKnowledgeSourceSetSha256([b, a]))
  })

  it('voiceKnowledgeSourceSetSha256 changes when a source digest changes (drift)', () => {
    const a = claim()
    const changed = claim({ sourceContentSha256: 'c'.repeat(64) })
    expect(voiceKnowledgeSourceSetSha256([a])).not.toBe(voiceKnowledgeSourceSetSha256([changed]))
  })

  it('voiceKnowledgeRubricSha256 changes when the rubric definition changes', () => {
    const changed: RubricDefinition = {
      criteria: [{ ...RUBRIC.criteria[0]!, weight: 99 }, RUBRIC.criteria[1]!],
    }
    expect(voiceKnowledgeRubricSha256(RUBRIC)).not.toBe(voiceKnowledgeRubricSha256(changed))
  })
})

describe('rubric linkage', () => {
  it('sources questions from the active rubric criteria, in rubric order', () => {
    const release = build()
    expect(release.questions).toEqual([
      { key: 'local_data_storage', label: 'Keeps data stored locally rather than in a vendor cloud', importanceLevels: IMPORTANCE_LEVELS },
      { key: 'monthly_cost', label: 'Lower monthly cost', importanceLevels: IMPORTANCE_LEVELS },
    ])
  })

  it('records the rubric version the release was built from', () => {
    const release = build()
    expect(release.rubricVersion).toBe('v1')
  })
})

describe('schema', () => {
  it('accepts a well-formed release', () => {
    const release = build()
    expect(voiceKnowledgeReleaseSchema.safeParse(release).success).toBe(true)
  })

  it('fails closed on an unparseable stored release rather than rendering it partially', () => {
    const result = parseVoiceKnowledgeRelease({ not: 'a release' })
    expect(result.ok).toBe(false)
  })

  it('rejects an unknown extra field (strict schema)', () => {
    const release = build() as unknown as Record<string, unknown>
    const result = parseVoiceKnowledgeRelease({ ...release, callerName: 'Sam' })
    expect(result.ok).toBe(false)
  })

  it('pins the schema and generator version constants', () => {
    expect(VOICE_KNOWLEDGE_SCHEMA_VERSION).toBe('voice-knowledge-release/1')
    expect(VOICE_KNOWLEDGE_GENERATOR_VERSION).toBe('voice-knowledge-generator/1')
    expect(build().schemaVersion).toBe(VOICE_KNOWLEDGE_SCHEMA_VERSION)
    expect(build().generatorVersion).toBe(VOICE_KNOWLEDGE_GENERATOR_VERSION)
  })
})

describe('diffVoiceKnowledgeReleases', () => {
  function release(facts: VoiceKnowledgeRelease['facts']): VoiceKnowledgeRelease {
    return { ...build(), facts }
  }

  it('reports every fact as added against a null previous release', () => {
    const next = build()
    const diff = diffVoiceKnowledgeReleases(null, next)
    expect(diff.factsAdded).toEqual(next.facts)
    expect(diff.factsRemoved).toEqual([])
    expect(diff.factsChanged).toEqual([])
  })

  it('reports added, removed, and changed facts by claim id', () => {
    const kept = build().facts[0]!
    const removed = { ...kept, claimId: 'zzzzzzzz-zzzz-4zzz-8zzz-zzzzzzzzzzzz', statement: 'gone' }
    const previous = release([kept, removed])

    const changedKept = { ...kept, statement: 'Costs $30/month now.' }
    const added = { ...kept, claimId: 'yyyyyyyy-yyyy-4yyy-8yyy-yyyyyyyyyyyy', statement: 'new' }
    const next = release([changedKept, added])

    const diff = diffVoiceKnowledgeReleases(previous, next)
    expect(diff.factsAdded).toEqual([added])
    expect(diff.factsRemoved).toEqual([removed])
    expect(diff.factsChanged).toEqual([{ previous: kept, next: changedKept }])
  })

  it('reports no changes when nothing differs', () => {
    const a = build()
    const b = build()
    const diff = diffVoiceKnowledgeReleases(a, b)
    expect(diff.factsAdded).toEqual([])
    expect(diff.factsRemoved).toEqual([])
    expect(diff.factsChanged).toEqual([])
    expect(diff.questionsChanged).toBe(false)
    expect(diff.policyChanged).toBe(false)
  })

  it('flags a rubric-driven change to the questions', () => {
    const previous = build()
    const next = build({
      rubric: {
        version: 'v2',
        definition: { criteria: [RUBRIC.criteria[0]!] },
      },
    })
    expect(diffVoiceKnowledgeReleases(previous, next).questionsChanged).toBe(true)
  })
})
