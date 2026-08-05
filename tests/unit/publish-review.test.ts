/**
 * The publication review screen's view model.
 *
 * This is the last surface a person sees before a profile becomes public, so it
 * is judged by a different standard than the public page. The public page shows
 * what may be said; this one has to show what is *about* to be said including
 * the parts that will not survive — an expired fact is withheld from readers and
 * must be visible to the reviewer, because "why is this page shorter than I
 * expected" is exactly the question the review exists to answer.
 *
 * Grouped by the four promises the screen makes:
 *
 *   1. it shows the whole draft — every section, including expired facts
 *   2. it cites — sources carry their capture date and content digest
 *   3. it discloses — freshness counts and withheld-conflict counts are stated
 *   4. it fails closed — a document that no longer parses is reported, not shown
 */
import { describe, expect, it } from 'vitest'

import { buildProfileDocument } from '../../src/lib/profile/document'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import {
  matchesPublishConfirmation,
  toPublishReviewDraft,
} from '../../src/lib/profile/publish-review'

const PLATFORM_ID = '11111111-1111-4111-8111-111111111111'
const REVISION_ID = '33333333-3333-4333-8333-333333333333'

const NOW = new Date('2026-08-05T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

const PLATFORM = {
  id: PLATFORM_ID,
  slug: 'example-agent',
  name: 'Example Agent',
  vendor: 'Example Inc.',
  homepageUrl: 'https://example.com/',
}

/**
 * A claim as the publication gate hands it over, carrying the two fields that
 * must never reach a public page. They are distinctive strings so the leakage
 * test can search for them rather than trusting the type to have excluded them.
 */
function claim(overrides: Partial<PublishableClaim> = {}): PublishableClaim {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    platformId: PLATFORM_ID,
    attribute: 'monthly_price_usd',
    valueText: null,
    valueNumber: '20',
    valueBoolean: null,
    unit: 'USD/month',
    statement: 'The Pro plan costs 20 USD per month.',
    sourceExcerpt: 'REVIEWER_ONLY_EXCERPT',
    verifiedAt: new Date('2026-07-01T00:00:00.000Z'),
    expiresAt: new Date(NOW.getTime() + 90 * DAY),
    sourceUrl: 'https://example.com/pricing',
    sourceTitle: 'Pricing',
    sourcePublisher: 'Example Inc.',
    sourceCapturedAt: new Date('2026-07-01T00:00:00.000Z'),
    sourceStorageKey: 'PRIVATE_R2_KEY/abc123',
    sourceContentSha256: 'a'.repeat(64),
    ...overrides,
  }
}

function draftFor(
  claims: PublishableClaim[],
  withheld = { conflicted: 0, expired: 0 },
  now: Date = NOW,
) {
  return toPublishReviewDraft(
    {
      revisionId: REVISION_ID,
      claimSetSha256: 'b'.repeat(64),
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      document: buildProfileDocument({
        platform: PLATFORM,
        claims,
        withheld,
        now: new Date('2026-08-01T00:00:00.000Z'),
      }),
    },
    now,
  )
}

describe('the draft is shown in full', () => {
  it('renders every section, including the ones no claim populates', () => {
    const draft = draftFor([claim()])

    // A missing section would let a reviewer assume the question was never
    // asked. Each empty one states that it was, and was not answered.
    expect(draft.sections.length).toBeGreaterThan(1)
    expect(draft.sections.every((section) => section.title.length > 0)).toBe(true)

    const empty = draft.sections.filter((section) => !section.hasFacts)
    expect(empty.length).toBeGreaterThan(0)
    expect(empty.every((s) => s.unknownText === 'Not publicly confirmed.')).toBe(true)
  })

  it('files each fact under its section with the statement and source it carries', () => {
    const draft = draftFor([claim()])
    const pricing = draft.sections.find((section) => section.key === 'pricing')

    expect(pricing?.facts).toHaveLength(1)
    expect(pricing?.facts[0]).toMatchObject({
      statement: 'The Pro plan costs 20 USD per month.',
      value: '20 USD/month',
      sourceUrl: 'https://example.com/pricing',
      sourceHost: 'example.com',
      freshness: 'fresh',
    })
  })

  /**
   * The difference between this screen and the public page. `renderProfile`
   * withholds an expired fact at request time, which is right for a reader and
   * wrong for the person deciding whether to publish: they would approve a
   * document while being shown less than it contains.
   */
  it('shows expired facts rather than withholding them, and marks them expired', () => {
    const draft = draftFor([
      claim({ id: '44444444-4444-4444-8444-444444444444' }),
      claim({
        id: '55555555-5555-4555-8555-555555555555',
        attribute: 'free_tier_available',
        valueNumber: null,
        valueBoolean: true,
        unit: null,
        statement: 'There is a free tier.',
        expiresAt: new Date(NOW.getTime() - DAY),
      }),
    ])

    const expired = draft.sections
      .flatMap((section) => section.facts)
      .filter((fact) => fact.freshness === 'expired')

    expect(expired).toHaveLength(1)
    expect(expired[0]?.statement).toBe('There is a free tier.')
    expect(draft.factCount).toBe(2)
  })

  it('never carries reviewer-only material into the view', () => {
    const draft = draftFor([claim()])
    const serialised = JSON.stringify(draft)

    expect(serialised).not.toContain('REVIEWER_ONLY_EXCERPT')
    expect(serialised).not.toContain('PRIVATE_R2_KEY')
  })
})

describe('sources are reviewable', () => {
  it('lists each source once with its capture date, digest, and claim count', () => {
    const draft = draftFor([
      claim({ id: '44444444-4444-4444-8444-444444444444' }),
      claim({
        id: '55555555-5555-4555-8555-555555555555',
        attribute: 'plan_count',
        valueNumber: '3',
        unit: null,
        statement: 'There are three plans.',
      }),
    ])

    expect(draft.sources).toHaveLength(1)
    expect(draft.sources[0]).toMatchObject({
      url: 'https://example.com/pricing',
      host: 'example.com',
      contentSha256: 'a'.repeat(64),
      claimCount: 2,
    })
    expect(draft.sources[0]?.capturedLabel).toBe('1 July 2026')
  })

  it('drops a source it could not link to rather than rendering a dead reference', () => {
    const document = buildProfileDocument({
      platform: PLATFORM,
      claims: [claim()],
      withheld: { conflicted: 0, expired: 0 },
      now: new Date('2026-08-01T00:00:00.000Z'),
    })
    // Past the schema, which is the only way this state is reachable.
    document.sources[0]!.url = 'javascript:alert(1)'

    const draft = toPublishReviewDraft(
      {
        revisionId: REVISION_ID,
        claimSetSha256: 'b'.repeat(64),
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        document,
      },
      NOW,
    )

    expect(draft.sources).toHaveLength(0)
  })
})

describe('what the draft is holding back is stated', () => {
  it('counts freshness across the whole draft', () => {
    const draft = draftFor([
      claim({ id: '44444444-4444-4444-8444-444444444444' }),
      claim({
        id: '55555555-5555-4555-8555-555555555555',
        attribute: 'plan_count',
        expiresAt: new Date(NOW.getTime() + 3 * DAY),
      }),
      claim({
        id: '66666666-6666-4666-8666-666666666666',
        attribute: 'seat_limit',
        expiresAt: new Date(NOW.getTime() - DAY),
      }),
    ])

    expect(draft.freshness).toEqual({ fresh: 1, expiring: 1, expired: 1 })
  })

  it('reports the withheld-conflict count the gate recorded', () => {
    const draft = draftFor([claim()], { conflicted: 2, expired: 1 })

    expect(draft.withheld).toEqual({ conflicted: 2, expired: 1 })
  })

  it('warns when a source disagreement is holding approved facts back', () => {
    const draft = draftFor([claim()], { conflicted: 2, expired: 0 })

    expect(draft.warnings.join(' ')).toMatch(/disagree/i)
  })

  /**
   * `publishableProfileView` refuses to serve a profile with no current fact,
   * so publishing this draft would point the public route at a 404. The
   * reviewer is told that before approving, not after.
   */
  it('warns when publishing the draft would leave nothing publishable', () => {
    const draft = draftFor([
      claim({ expiresAt: new Date(NOW.getTime() - DAY) }),
    ])

    expect(draft.publishableFactCount).toBe(0)
    expect(draft.warnings.join(' ')).toMatch(/no page|nothing/i)
  })

  it('raises no warnings for a wholly current draft', () => {
    const draft = draftFor([claim()])

    expect(draft.warnings).toEqual([])
    expect(draft.publishableFactCount).toBe(1)
  })
})

describe('the publication confirmation', () => {
  it('accepts the platform slug typed exactly', () => {
    expect(matchesPublishConfirmation('example-agent', 'example-agent')).toBe(true)
  })

  it('forgives surrounding space and casing, which are not the point', () => {
    expect(matchesPublishConfirmation('  Example-Agent  ', 'example-agent')).toBe(true)
  })

  it('rejects anything else, including an empty or near-miss entry', () => {
    for (const input of ['', '   ', 'yes', 'publish', 'example agent', 'example-agents']) {
      expect(matchesPublishConfirmation(input, 'example-agent')).toBe(false)
    }
  })

  /** A blank expectation must never make every input match. */
  it('rejects everything when there is no slug to confirm against', () => {
    expect(matchesPublishConfirmation('', '')).toBe(false)
    expect(matchesPublishConfirmation('anything', '')).toBe(false)
  })
})
