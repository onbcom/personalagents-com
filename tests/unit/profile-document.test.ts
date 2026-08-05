/**
 * Profile document tests.
 *
 * The document is what a public profile page is allowed to say. Everything the
 * page shows must be traceable through it to a claim, a source URL, and a date
 * — SPEC.md rev 2.3 §6.1 and §12.4. These tests hold the two properties that
 * make that true: nothing enters the document that did not arrive as a
 * publishable claim, and nothing leaves the document at request time except by
 * being withheld.
 *
 * No database is involved. `buildProfileDocument` is pure by design, so the
 * rules it encodes can be checked exhaustively without Postgres.
 */
import { describe, expect, it } from 'vitest'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import {
  NOT_PUBLICLY_CONFIRMED,
  PROFILE_SCHEMA_VERSION,
  PROFILE_SECTIONS,
  buildProfileDocument,
  claimSetSha256,
  parseProfileDocument,
  renderProfile,
  sectionForAttribute,
  type ProfileDocument,
} from '../../src/lib/profile/document'

const NOW = new Date('2026-08-05T00:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

const PLATFORM = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'example-agent',
  name: 'Example Agent',
  vendor: 'Example Inc.',
  homepageUrl: 'https://example.com/',
}

function claim(overrides: Partial<PublishableClaim> = {}): PublishableClaim {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    platformId: PLATFORM.id,
    attribute: 'monthly_price_usd',
    valueText: null,
    valueNumber: '20',
    valueBoolean: null,
    unit: 'USD/month',
    statement: 'The Pro plan costs 20 US dollars per month.',
    sourceExcerpt: 'Pro — $20/month, billed monthly.',
    verifiedAt: new Date('2026-08-01T00:00:00.000Z'),
    expiresAt: new Date(NOW.getTime() + 60 * DAY),
    sourceUrl: 'https://example.com/pricing',
    sourceTitle: 'Pricing',
    sourcePublisher: 'Example Inc.',
    sourceCapturedAt: new Date('2026-08-01T00:00:00.000Z'),
    sourceStorageKey: 'sources/example/pricing.html',
    sourceContentSha256: 'a'.repeat(64),
    ...overrides,
  }
}

function build(
  claims: PublishableClaim[],
  withheld = { conflicted: 0, expired: 0 },
): ProfileDocument {
  return buildProfileDocument({
    platform: PLATFORM,
    claims,
    withheld,
    now: NOW,
  })
}

describe('sectionForAttribute', () => {
  it.each([
    ['monthly_price_usd', 'pricing'],
    ['pricing.free_plan', 'pricing'],
    ['trial_days', 'pricing'],
    ['local_data_storage', 'privacy'],
    ['data_retention_days', 'privacy'],
    ['security.soc2', 'privacy'],
    ['integration_count', 'integrations'],
    ['channels.email', 'integrations'],
    ['memory_persistence', 'memory'],
    ['autonomy_level', 'autonomy'],
    ['approval_required', 'autonomy'],
    ['deployment_self_hosted', 'deployment'],
    ['setup_effort_hours', 'setup'],
    ['support_level', 'setup'],
    ['availability_regions', 'availability'],
    ['capability.web_browsing', 'capabilities'],
    ['use_case.inbox_triage', 'capabilities'],
    ['vendor_country', 'identity'],
  ])('files %s under %s', (attribute, section) => {
    expect(sectionForAttribute(attribute)).toBe(section)
  })

  it('files an attribute it does not recognise under "other" rather than dropping it', () => {
    expect(sectionForAttribute('something_nobody_anticipated')).toBe('other')
  })
})

describe('buildProfileDocument', () => {
  it('carries every fact with the provenance a reader needs to check it', () => {
    const document = build([claim()])
    const pricing = document.sections.find((s) => s.key === 'pricing')

    expect(pricing?.facts).toHaveLength(1)
    expect(pricing?.facts[0]).toMatchObject({
      claimId: '22222222-2222-4222-8222-222222222222',
      attribute: 'monthly_price_usd',
      statement: 'The Pro plan costs 20 US dollars per month.',
      value: '20 USD/month',
      sourceUrl: 'https://example.com/pricing',
      verifiedAt: '2026-08-01T00:00:00.000Z',
    })
  })

  it('never carries the research excerpt or the evidence storage key into the document', () => {
    // The excerpt is a reviewer's working material and the storage key names a
    // private R2 object. Neither belongs on a public page, so neither is put
    // somewhere a renderer could reach for it.
    const serialised = JSON.stringify(build([claim()]))
    expect(serialised).not.toContain('Pro — $20/month')
    expect(serialised).not.toContain('sources/example/pricing.html')
  })

  it('formats a boolean claim as a word rather than a raw value', () => {
    const document = build([
      claim({ attribute: 'local_data_storage', valueNumber: null, unit: null, valueBoolean: true }),
    ])
    const privacy = document.sections.find((s) => s.key === 'privacy')
    expect(privacy?.facts[0]?.value).toBe('Yes')
  })

  it('lists every declared section, so an empty one reads as unknown rather than absent', () => {
    const document = build([claim()])
    expect(document.sections.map((s) => s.key)).toEqual(
      PROFILE_SECTIONS.map((s) => s.key),
    )

    const memory = document.sections.find((s) => s.key === 'memory')
    expect(memory?.facts).toEqual([])
    expect(memory?.unknownText).toBe(NOT_PUBLICLY_CONFIRMED)
  })

  it('records the complete claim set and deduplicates sources', () => {
    const document = build([
      claim({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      claim({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attribute: 'trial_days',
        valueNumber: '14',
        unit: 'days',
      }),
    ])

    expect(document.claimIds).toEqual([
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ])
    expect(document.sources).toHaveLength(1)
    expect(document.sources[0]).toMatchObject({
      url: 'https://example.com/pricing',
      claimCount: 2,
    })
  })

  it('summarises evidence with the oldest verification and the earliest expiry', () => {
    const document = build([
      claim({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        verifiedAt: new Date('2026-07-01T00:00:00.000Z'),
        expiresAt: new Date(NOW.getTime() + 90 * DAY),
      }),
      claim({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        attribute: 'trial_days',
        verifiedAt: new Date('2026-08-02T00:00:00.000Z'),
        expiresAt: new Date(NOW.getTime() + 10 * DAY),
      }),
    ])

    expect(document.evidence).toMatchObject({
      claimCount: 2,
      sourceCount: 1,
      oldestVerifiedAt: '2026-07-01T00:00:00.000Z',
      newestVerifiedAt: '2026-08-02T00:00:00.000Z',
      earliestExpiresAt: new Date(NOW.getTime() + 10 * DAY).toISOString(),
    })
  })

  it('discloses what the publication gate withheld instead of publishing silence', () => {
    const document = build([claim()], { conflicted: 2, expired: 1 })
    expect(document.withheld).toEqual({ conflicted: 2, expired: 1 })
  })

  it('is deterministic, so an unchanged claim set produces an identical document', () => {
    const claims = [
      claim({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', attribute: 'trial_days' }),
      claim({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    ]
    const first = JSON.stringify(build(claims))
    const second = JSON.stringify(build([...claims].reverse()))
    expect(first).toBe(second)
  })

  it('produces a document that satisfies its own schema after a JSON round trip', () => {
    const document = build([claim()])
    const parsed = parseProfileDocument(JSON.parse(JSON.stringify(document)))
    expect(parsed.ok).toBe(true)
  })

  it('stamps the schema version, so an old stored document stays interpretable', () => {
    expect(build([claim()]).schemaVersion).toBe(PROFILE_SCHEMA_VERSION)
  })
})

describe('parseProfileDocument', () => {
  it('rejects a stored document whose fact has lost its source URL', () => {
    const document = JSON.parse(JSON.stringify(build([claim()]))) as {
      sections: { facts: { sourceUrl?: string }[] }[]
    }
    const fact = document.sections.flatMap((s) => s.facts)[0]
    expect(fact).toBeDefined()
    delete fact?.sourceUrl

    const parsed = parseProfileDocument(document)
    expect(parsed.ok).toBe(false)
  })

  it('rejects a document from a schema version this code does not understand', () => {
    const document = JSON.parse(JSON.stringify(build([claim()]))) as Record<string, unknown>
    document.schemaVersion = 'profile-document/999'
    expect(parseProfileDocument(document).ok).toBe(false)
  })

  it('rejects a fact whose source URL is not http(s)', () => {
    const document = JSON.parse(JSON.stringify(build([claim()]))) as {
      sections: { facts: { sourceUrl: string }[] }[]
    }
    const fact = document.sections.flatMap((s) => s.facts)[0]
    if (fact) fact.sourceUrl = 'javascript:alert(1)'
    expect(parseProfileDocument(document).ok).toBe(false)
  })
})

describe('renderProfile — the request-time safety layer', () => {
  it('withholds a fact that expired after publication, and says so', () => {
    // The revision is immutable, so an expired fact is still in it. SPEC §10.5
    // requires the request-time layer to hide it anyway.
    const document = build([claim({ expiresAt: new Date(NOW.getTime() + 1 * DAY) })])
    const rendered = renderProfile(document, new Date(NOW.getTime() + 2 * DAY))

    const pricing = rendered.sections.find((s) => s.key === 'pricing')
    expect(pricing?.facts).toEqual([])
    expect(pricing?.withheldCount).toBe(1)
    expect(rendered.warnings.expiredFacts).toBe(1)
    expect(rendered.isFullyCurrent).toBe(false)
  })

  it('shows a fact that is still current, marked fresh', () => {
    const rendered = renderProfile(build([claim()]), NOW)
    const pricing = rendered.sections.find((s) => s.key === 'pricing')
    expect(pricing?.facts[0]?.staleness).toBe('fresh')
    expect(rendered.warnings.expiredFacts).toBe(0)
    expect(rendered.isFullyCurrent).toBe(true)
  })

  it('flags a fact inside the re-verification window without hiding it', () => {
    const document = build([claim({ expiresAt: new Date(NOW.getTime() + 3 * DAY) })])
    const rendered = renderProfile(document, NOW)
    const pricing = rendered.sections.find((s) => s.key === 'pricing')

    expect(pricing?.facts[0]?.staleness).toBe('expiring')
    expect(rendered.warnings.expiringFacts).toBe(1)
  })

  it('carries the conflict disclosure through to the rendered page', () => {
    const rendered = renderProfile(build([claim()], { conflicted: 3, expired: 0 }), NOW)
    expect(rendered.warnings.conflictedClaims).toBe(3)
    expect(rendered.isFullyCurrent).toBe(false)
  })

  it('renders no facts at all from a document with no claims', () => {
    const rendered = renderProfile(build([]), NOW)
    expect(rendered.sections.every((s) => s.facts.length === 0)).toBe(true)
    expect(rendered.factCount).toBe(0)
  })
})

describe('claimSetSha256', () => {
  it('is independent of the order the claim ids arrive in', () => {
    expect(claimSetSha256(['b', 'a'])).toBe(claimSetSha256(['a', 'b']))
  })

  it('changes when a claim joins or leaves the set', () => {
    expect(claimSetSha256(['a', 'b'])).not.toBe(claimSetSha256(['a']))
  })

  it('is a hex sha-256 digest', () => {
    expect(claimSetSha256(['a'])).toMatch(/^[0-9a-f]{64}$/)
  })
})
