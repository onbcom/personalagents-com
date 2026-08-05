/**
 * The public profile page's view model.
 *
 * SPEC.md rev 2.3 §10.5 and §12.4 make the public page the narrowest surface in
 * the system: it may show approved facts, their sources, and how current they
 * are — and nothing else. The route itself is a few lines of JSX, so everything
 * worth asserting lives here, in plain TypeScript that can be tested without a
 * browser or a database.
 *
 * The tests are grouped by the four promises the page makes:
 *
 *   1. it fails closed — unpublished, invalid, or unreachable data yields no page
 *   2. it cites — every fact carries the source it came from
 *   3. it discloses — conflicts, expiry, and withheld facts are stated, not hidden
 *   4. it leaks nothing — reviewer material inside a claim never reaches the view
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { activeProfileDocumentMock, activeProfileDocumentsMock } = vi.hoisted(() => ({
  activeProfileDocumentMock: vi.fn(),
  activeProfileDocumentsMock: vi.fn(),
}))

vi.mock('../../src/lib/profile/revisions', () => ({
  activeProfileDocument: activeProfileDocumentMock,
  activeProfileDocuments: activeProfileDocumentsMock,
}))

import { buildProfileDocument } from '../../src/lib/profile/document'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import {
  MAX_PROFILE_SLUG_LENGTH,
  isValidProfileSlug,
  listPublicProfiles,
  loadPublicProfile,
  toPublicProfileView,
} from '../../src/lib/profile/public-page'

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
 * A claim as the publication gate hands it over — including `sourceExcerpt` and
 * `sourceStorageKey`, the two fields that must never reach a public page. They
 * are populated with distinctive strings so the leakage test can search for
 * them rather than trusting the type to have excluded them.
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
    sourceExcerpt: 'REVIEWER_ONLY_EXCERPT_do_not_publish',
    verifiedAt: new Date('2026-07-01T00:00:00.000Z'),
    expiresAt: new Date(NOW.getTime() + 90 * DAY),
    sourceUrl: 'https://example.com/pricing',
    sourceTitle: 'Pricing',
    sourcePublisher: 'Example Inc.',
    sourceCapturedAt: new Date('2026-07-01T00:00:00.000Z'),
    sourceStorageKey: 'PRIVATE_R2_KEY_do_not_publish/abc123',
    sourceContentSha256: 'a'.repeat(64),
    ...overrides,
  }
}

function documentFor(
  claims: PublishableClaim[],
  withheld = { conflicted: 0, expired: 0 },
) {
  return buildProfileDocument({
    platform: PLATFORM,
    claims,
    withheld,
    now: new Date('2026-08-01T00:00:00.000Z'),
  })
}

function activeFor(
  claims: PublishableClaim[],
  withheld = { conflicted: 0, expired: 0 },
) {
  return {
    revisionId: REVISION_ID,
    document: documentFor(claims, withheld),
    publishedAt: new Date('2026-08-01T00:00:00.000Z'),
  }
}

/**
 * The same fixture for a named platform, so a listing test can hold more than
 * one profile and still tell them apart.
 */
function activeForPlatform(
  platform: { slug: string; name: string },
  claims: PublishableClaim[],
  withheld = { conflicted: 0, expired: 0 },
) {
  return {
    revisionId: REVISION_ID,
    document: buildProfileDocument({
      platform: { ...PLATFORM, slug: platform.slug, name: platform.name },
      claims,
      withheld,
      now: new Date('2026-08-01T00:00:00.000Z'),
    }),
    publishedAt: new Date('2026-08-01T00:00:00.000Z'),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// 1. Failing closed
// ---------------------------------------------------------------------------

describe('slug validation happens before the database is touched', () => {
  it.each([
    ['example-agent', true],
    ['a', true],
    ['agent-9', true],
    ['Example-Agent', false],
    ['example_agent', false],
    ['-leading', false],
    ['trailing-', false],
    ['double--dash', false],
    ['', false],
    ['../../etc/passwd', false],
    ["example'; DROP TABLE claims;--", false],
    ['a'.repeat(MAX_PROFILE_SLUG_LENGTH + 1), false],
  ])('isValidProfileSlug(%j) === %s', (slug, expected) => {
    expect(isValidProfileSlug(slug)).toBe(expected)
  })

  it('never queries for a slug the URL space does not contain', async () => {
    expect(await loadPublicProfile('Example Agent', NOW)).toBeNull()
    expect(activeProfileDocumentMock).not.toHaveBeenCalled()
  })
})

describe('loadPublicProfile fails closed', () => {
  it('returns null when no revision is active for the slug', async () => {
    activeProfileDocumentMock.mockResolvedValue(null)
    expect(await loadPublicProfile('example-agent', NOW)).toBeNull()
  })

  it('returns null when the database is unreachable, rather than throwing', async () => {
    // A page that 500s on a database outage tells a visitor the site is broken;
    // a page that 404s tells them there is nothing published here. Only one of
    // those is true of a profile that has not been published.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    activeProfileDocumentMock.mockRejectedValue(
      new Error('DATABASE_URL is not set. The application cannot reach Neon.'),
    )

    await expect(loadPublicProfile('example-agent', NOW)).resolves.toBeNull()
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('does not put the database error text where a page could render it', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    activeProfileDocumentMock.mockRejectedValue(
      new Error('connection to server at "10.0.0.4", port 5432 failed'),
    )

    const view = await loadPublicProfile('example-agent', NOW)
    expect(view).toBeNull()
    consoleError.mockRestore()
  })

  it('returns null when every fact in the revision has expired', async () => {
    // The revision is still the approved, active one — but there is nothing
    // left in it that may be stated today. Rendering a profile whose every
    // section reads "Not publicly confirmed." would present an absence of
    // current evidence as a finding about the product.
    activeProfileDocumentMock.mockResolvedValue(
      activeFor([claim({ expiresAt: new Date(NOW.getTime() - DAY) })]),
    )

    expect(await loadPublicProfile('example-agent', NOW)).toBeNull()
  })

  it('serves the page when at least one fact is still current', async () => {
    activeProfileDocumentMock.mockResolvedValue(
      activeFor([
        claim({ id: '22222222-2222-4222-8222-222222222222' }),
        claim({
          id: '99999999-9999-4999-8999-999999999999',
          expiresAt: new Date(NOW.getTime() - DAY),
        }),
      ]),
    )

    const view = await loadPublicProfile('example-agent', NOW)
    expect(view?.evidence.factCount).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// 2. Citation
// ---------------------------------------------------------------------------

describe('every fact is presented with the source behind it', () => {
  it('carries the source URL, title, publisher, and host on each fact', () => {
    const view = toPublicProfileView(activeFor([claim()]), NOW)
    const facts = view.sections.flatMap((section) => section.facts)

    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({
      statement: 'The Pro plan costs 20 USD per month.',
      value: '20 USD/month',
      sourceUrl: 'https://example.com/pricing',
      sourceTitle: 'Pricing',
      sourcePublisher: 'Example Inc.',
      sourceHost: 'example.com',
    })
  })

  it('states when each fact was verified, in a readable form', () => {
    const view = toPublicProfileView(activeFor([claim()]), NOW)
    const fact = view.sections.flatMap((s) => s.facts)[0]

    expect(fact?.verifiedAt).toBe('2026-07-01T00:00:00.000Z')
    expect(fact?.verifiedLabel).toBe('1 July 2026')
  })

  it('lists each distinct source once, with its capture date and checksum', () => {
    const view = toPublicProfileView(
      activeFor([
        claim({ id: '22222222-2222-4222-8222-222222222222' }),
        claim({
          id: '66666666-6666-4666-8666-666666666666',
          attribute: 'free_tier',
          valueNumber: null,
          valueBoolean: true,
          unit: null,
          statement: 'A free tier is available.',
        }),
        claim({
          id: '77777777-7777-4777-8777-777777777777',
          attribute: 'data_retention_days',
          valueNumber: '30',
          unit: 'days',
          statement: 'Data is retained for 30 days.',
          sourceUrl: 'https://example.com/privacy',
          sourceTitle: 'Privacy policy',
          sourceContentSha256: 'b'.repeat(64),
        }),
      ]),
      NOW,
    )

    expect(view.sources).toHaveLength(2)
    expect(view.sources.map((s) => s.url)).toEqual([
      'https://example.com/pricing',
      'https://example.com/privacy',
    ])
    expect(view.sources[0]).toMatchObject({
      claimCount: 2,
      capturedLabel: '1 July 2026',
      contentSha256: 'a'.repeat(64),
    })
    expect(view.evidence.sourceCount).toBe(2)
  })

  it('renders only sections that hold a current fact, and says so for the rest', () => {
    const view = toPublicProfileView(activeFor([claim()]), NOW)

    const pricing = view.sections.find((s) => s.key === 'pricing')
    expect(pricing?.hasFacts).toBe(true)

    // Absent sections are still listed. A section quietly dropped would let a
    // reader assume the question was never asked.
    const privacy = view.sections.find((s) => s.key === 'privacy')
    expect(privacy).toBeDefined()
    expect(privacy?.hasFacts).toBe(false)
    expect(privacy?.unknownText).toBe('Not publicly confirmed.')
  })

  it('publishes the platform identity and canonical path for the profile', () => {
    const view = toPublicProfileView(activeFor([claim()]), NOW)

    expect(view).toMatchObject({
      slug: 'example-agent',
      name: 'Example Agent',
      vendor: 'Example Inc.',
      homepageUrl: 'https://example.com/',
      canonicalPath: '/agents/example-agent/',
      revisionId: REVISION_ID,
    })
  })
})

// ---------------------------------------------------------------------------
// 3. Disclosure
// ---------------------------------------------------------------------------

describe('what the page is not saying is said out loud', () => {
  it('warns that facts are withheld pending a source disagreement', () => {
    const view = toPublicProfileView(
      activeFor([claim()], { conflicted: 2, expired: 0 }),
      NOW,
    )

    const conflict = view.notices.find((n) => n.kind === 'conflict')
    expect(conflict).toBeDefined()
    expect(conflict?.detail).toContain('2')
    expect(view.isFullyCurrent).toBe(false)
  })

  it('warns that an expired fact was withheld at request time', () => {
    const view = toPublicProfileView(
      activeFor([
        claim({ id: '22222222-2222-4222-8222-222222222222' }),
        claim({
          id: '99999999-9999-4999-8999-999999999999',
          attribute: 'data_retention_days',
          statement: 'Data is retained for 30 days.',
          expiresAt: new Date(NOW.getTime() - DAY),
        }),
      ]),
      NOW,
    )

    const notice = view.notices.find((n) => n.kind === 'reverification')
    expect(notice).toBeDefined()

    // The withheld fact is gone from the page, not merely flagged on it.
    const statements = view.sections.flatMap((s) => s.facts.map((f) => f.statement))
    expect(statements).not.toContain('Data is retained for 30 days.')
    expect(statements).toContain('The Pro plan costs 20 USD per month.')

    const privacy = view.sections.find((s) => s.key === 'privacy')
    expect(privacy?.withheldCount).toBe(1)
  })

  it('marks a fact that is close to its re-verification date', () => {
    const view = toPublicProfileView(
      activeFor([claim({ expiresAt: new Date(NOW.getTime() + 3 * DAY) })]),
      NOW,
    )

    const fact = view.sections.flatMap((s) => s.facts)[0]
    expect(fact?.freshness).toBe('expiring')

    expect(view.notices.some((n) => n.kind === 'expiring')).toBe(true)
  })

  it('raises no warnings when every fact is current and nothing was held back', () => {
    const view = toPublicProfileView(activeFor([claim()]), NOW)

    expect(view.notices).toEqual([])
    expect(view.isFullyCurrent).toBe(true)
  })

  it('states when the profile was published and from how much evidence', () => {
    const view = toPublicProfileView(activeFor([claim()]), NOW)

    expect(view.publishedLabel).toBe('1 August 2026')
    expect(view.evidence.factCount).toBe(1)
    expect(view.evidence.sourceCount).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// 4. No leakage
// ---------------------------------------------------------------------------

describe('nothing but approved public facts reaches the view', () => {
  it('carries no reviewer excerpt and no private storage key', () => {
    const view = toPublicProfileView(
      activeFor([claim()], { conflicted: 1, expired: 1 }),
      NOW,
    )

    const serialised = JSON.stringify(view)
    expect(serialised).not.toContain('REVIEWER_ONLY_EXCERPT_do_not_publish')
    expect(serialised).not.toContain('PRIVATE_R2_KEY_do_not_publish')
    expect(serialised).not.toContain('sourceExcerpt')
    expect(serialised).not.toContain('storageKey')
  })

  it('exposes no database identifier other than the ones already public', () => {
    const view = toPublicProfileView(activeFor([claim()]), NOW)
    const serialised = JSON.stringify(view)

    // The platform's internal id is not a public fact and buys a reader
    // nothing; the revision id is, because a correction has to be able to name
    // the exact document that was live.
    expect(serialised).not.toContain(PLATFORM_ID)
    expect(serialised).toContain(REVISION_ID)
  })

  it('drops a source URL that is not http(s) rather than linking to it', () => {
    // parseProfileDocument already rejects such a document outright; this
    // asserts the view layer does not reintroduce the hole by trusting input
    // that reached it some other way.
    const active = activeFor([claim()])
    const tampered = structuredClone(active) as typeof active
    const section = tampered.document.sections.find((s) => s.facts.length > 0)
    if (section?.facts[0]) {
      section.facts[0].sourceUrl = 'javascript:alert(1)'
    }

    const view = toPublicProfileView(tampered, NOW)
    const facts = view.sections.flatMap((s) => s.facts)
    expect(facts).toHaveLength(0)
    expect(JSON.stringify(view)).not.toContain('javascript:')
  })
})

// ---------------------------------------------------------------------------
// 5. One publishability rule
// ---------------------------------------------------------------------------

/**
 * The directory, the sitemap, and the route answer the same question.
 *
 * Listing a profile is a promise that the URL resolves. The pointer state alone
 * cannot make that promise: `loadPublicProfile` also refuses a revision whose
 * stored document no longer validates and one whose every fact has expired, so
 * a listing built on "has an active published revision" would link and index
 * pages that 404. These tests hold the two surfaces to a single predicate.
 */
describe('listPublicProfiles lists only what the route would serve', () => {
  it('lists a profile whose active revision still has a current fact', async () => {
    activeProfileDocumentsMock.mockResolvedValue([activeFor([claim()])])

    const listed = await listPublicProfiles(NOW)
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      slug: 'example-agent',
      name: 'Example Agent',
      vendor: 'Example Inc.',
      path: '/agents/example-agent/',
      factCount: 1,
      sourceCount: 1,
      withheldConflictCount: 0,
    })
    expect(listed[0]?.publishedLabel).toBe('1 August 2026')
  })

  it('omits a profile whose every fact has expired, because the route 404s it', async () => {
    const expired = activeFor([claim({ expiresAt: new Date(NOW.getTime() - DAY) })])
    activeProfileDocumentsMock.mockResolvedValue([expired])
    activeProfileDocumentMock.mockResolvedValue(expired)

    expect(await listPublicProfiles(NOW)).toEqual([])
    expect(await loadPublicProfile('example-agent', NOW)).toBeNull()
  })

  it('agrees with the route on every profile it is given', async () => {
    // The property the whole unit exists for: listed if and only if served.
    const fixtures = [
      activeForPlatform({ slug: 'current-agent', name: 'Current Agent' }, [claim()]),
      activeForPlatform({ slug: 'expired-agent', name: 'Expired Agent' }, [
        claim({ expiresAt: new Date(NOW.getTime() - DAY) }),
      ]),
      activeForPlatform(
        { slug: 'conflicted-agent', name: 'Conflicted Agent' },
        [claim()],
        { conflicted: 2, expired: 0 },
      ),
    ]

    activeProfileDocumentsMock.mockResolvedValue(fixtures)
    const listedSlugs = (await listPublicProfiles(NOW)).map((p) => p.slug)

    for (const fixture of fixtures) {
      activeProfileDocumentMock.mockResolvedValue(fixture)
      const served = (await loadPublicProfile(fixture.document.platform.slug, NOW)) !== null
      expect(listedSlugs.includes(fixture.document.platform.slug)).toBe(served)
    }
  })

  it('keeps a conflicted profile listed, and says how many facts are withheld', async () => {
    // A source disagreement is not a reason to hide the platform. It is a
    // reason to say, on the card itself, that the page is not showing
    // everything the revision contains.
    activeProfileDocumentsMock.mockResolvedValue([
      activeFor([claim()], { conflicted: 2, expired: 0 }),
    ])

    const listed = await listPublicProfiles(NOW)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.withheldConflictCount).toBe(2)
    expect(listed[0]?.isFullyCurrent).toBe(false)
  })

  it('degrades to an empty list when Neon is unreachable, rather than throwing', async () => {
    // The directory and the sitemap both render from this. An outage must cost
    // the profile links, not the page.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    activeProfileDocumentsMock.mockRejectedValue(
      new Error('connection to server at "10.0.0.4", port 5432 failed'),
    )

    await expect(listPublicProfiles(NOW)).resolves.toEqual([])
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('carries nothing reviewer-only onto a directory card', async () => {
    activeProfileDocumentsMock.mockResolvedValue([
      activeFor([claim()], { conflicted: 1, expired: 1 }),
    ])

    const serialised = JSON.stringify(await listPublicProfiles(NOW))
    expect(serialised).not.toContain('REVIEWER_ONLY_EXCERPT_do_not_publish')
    expect(serialised).not.toContain('PRIVATE_R2_KEY_do_not_publish')
    expect(serialised).not.toContain(PLATFORM_ID)
  })
})
