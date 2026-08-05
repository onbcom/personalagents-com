/**
 * The public corrections trail.
 *
 * SPEC.md rev 2.3 makes the corrections record part of the product rather than
 * a courtesy: the site's one promise is that no public statement is unsupported,
 * and a promise like that is only checkable if the site also says what it used
 * to state and stopped stating. migrations/0006_profiles.sql keeps every
 * revision precisely so this page can be built — "a page that was wrong must
 * remain readable in the record".
 *
 * Three properties are asserted here, in order of how badly they would hurt:
 *
 *   1. it cannot state a falsehood — an unreadable database must never render
 *      as "nothing has been corrected", which is the one bug on this page that
 *      would itself be the kind of unsupported claim the page exists to admit
 *   2. it exposes nothing internal — no revision or claim ids, no actor ids, no
 *      emails, no approval notes, no drafts, no rejected revisions
 *   3. it says what actually changed, or admits that it cannot tell
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock, listPublicProfilesMock } = vi.hoisted(() => ({
  sqlMock: vi.fn(),
  listPublicProfilesMock: vi.fn(),
}))

vi.mock('../../src/lib/db', () => ({ sql: sqlMock, sqlOne: vi.fn() }))

vi.mock('../../src/lib/profile/public-page', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/lib/profile/public-page')
  >('../../src/lib/profile/public-page')
  return { ...actual, listPublicProfiles: listPublicProfilesMock }
})

import { buildProfileDocument } from '../../src/lib/profile/document'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import {
  correctionsSummary,
  diffProfileDocuments,
  loadCorrections,
  toCorrectionEntry,
  type CorrectionRow,
} from '../../src/lib/profile/corrections'

const PLATFORM_ID = '11111111-1111-4111-8111-111111111111'
const NOW = new Date('2026-08-05T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

const PLATFORM = {
  id: PLATFORM_ID,
  slug: 'example-agent',
  name: 'Example Agent',
  vendor: 'Example Inc.',
  homepageUrl: 'https://example.com/',
}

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

function documentFor(claims: PublishableClaim[]) {
  return buildProfileDocument({
    platform: PLATFORM,
    claims,
    withheld: { conflicted: 0, expired: 0 },
    now: new Date('2026-08-01T00:00:00.000Z'),
  })
}

function row(overrides: Partial<CorrectionRow> = {}): CorrectionRow {
  return {
    state: 'superseded',
    slug: 'example-agent',
    name: 'Example Agent',
    published_at: new Date('2026-07-10T00:00:00.000Z'),
    superseded_at: new Date('2026-08-01T00:00:00.000Z'),
    before_document: documentFor([claim()]),
    after_document: documentFor([
      claim({ statement: 'The Pro plan costs 25 USD per month.', valueNumber: '25' }),
    ]),
    reason: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  listPublicProfilesMock.mockResolvedValue([])
})

// ---------------------------------------------------------------------------

describe('an unreadable record never reads as an empty one', () => {
  it('reports the trail as unavailable when the database cannot be read', async () => {
    sqlMock.mockRejectedValue(new Error('DATABASE_URL is not set.'))

    const trail = await loadCorrections()

    expect(trail.status).toBe('unavailable')
  })

  /**
   * The whole point of the page. "No corrections" is a claim about this site's
   * record; an outage is not evidence for it.
   */
  it('does not claim zero corrections when the trail is unavailable', () => {
    const summary = correctionsSummary({ status: 'unavailable' })

    expect(summary.tone).toBe('unavailable')
    expect(summary.headline).not.toMatch(/\bno corrections\b/i)
    expect(summary.headline).not.toMatch(/\bnothing\b/i)
    expect(`${summary.headline} ${summary.detail}`).toMatch(
      /temporar|could not be read|unavailable/i,
    )
    // It must not silently imply the record is complete either.
    expect(summary.detail).toMatch(/not|nor/i)
  })

  it('states zero plainly when the record really is empty', () => {
    const summary = correctionsSummary({ status: 'ok', entries: [], truncated: false })

    expect(summary.tone).toBe('none')
    expect(summary.headline).toMatch(/no (published )?profile|no corrections/i)
  })

  it('counts the corrections when there are some', () => {
    const entry = toCorrectionEntry(row(), new Set())
    const summary = correctionsSummary({
      status: 'ok',
      entries: [entry, entry],
      truncated: false,
    })

    expect(summary.tone).toBe('some')
    expect(summary.headline).toMatch(/2/)
  })

  it('never throws, whatever the database does', async () => {
    sqlMock.mockRejectedValue(new Error('connection terminated unexpectedly'))
    await expect(loadCorrections()).resolves.toBeDefined()

    sqlMock.mockResolvedValue([row()])
    listPublicProfilesMock.mockRejectedValue(new Error('also down'))
    await expect(loadCorrections()).resolves.toBeDefined()
  })
})

describe('what the trail may not expose', () => {
  it('carries no internal identifier of any kind', () => {
    const entry = toCorrectionEntry(row(), new Set(['example-agent']))
    const serialised = JSON.stringify(entry)

    // Revision ids, claim ids, platform ids, user ids: all uuids, none public.
    expect(serialised).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    )
  })

  it('carries no reviewer material, operator identity, or approval note', () => {
    const entry = toCorrectionEntry(
      row({ reason: 'operator@example.com asked for this' }),
      new Set(),
    )
    const serialised = JSON.stringify(entry)

    expect(serialised).not.toContain('REVIEWER_ONLY_EXCERPT')
    expect(serialised).not.toContain('PRIVATE_R2_KEY')
    expect(serialised).not.toContain('claimId')
    expect(serialised).not.toContain('sourceExcerpt')
  })

  /**
   * A rollback reason is written for the public record. An approval note is
   * written for the operator who follows. Only the first is surfaced, and only
   * where a rollback actually happened.
   */
  it('surfaces a reason only for a reversal, never for a routine replacement', () => {
    const reversed = toCorrectionEntry(
      row({ state: 'rolled_back', reason: 'The price was misread from the source.' }),
      new Set(),
    )
    expect(reversed.reason).toBe('The price was misread from the source.')

    const replaced = toCorrectionEntry(
      row({ state: 'superseded', reason: 'internal approval note leaked in' }),
      new Set(),
    )
    expect(replaced.reason).toBeNull()
  })

  it('reads only revisions that were published and have since been removed', async () => {
    sqlMock.mockResolvedValue([])
    await loadCorrections()

    const [query] = sqlMock.mock.calls[0] as [string]
    expect(query).toMatch(/state IN \('superseded', 'rolled_back'\)/)
    expect(query).toMatch(/published_at IS NOT NULL/)
    // A draft or a rejected revision was never public and must stay that way.
    expect(query).not.toMatch(/'draft'/)
  })

  it('reads only the rollback reason out of the audit log', async () => {
    sqlMock.mockResolvedValue([])
    await loadCorrections()

    const [query] = sqlMock.mock.calls[0] as [string]
    expect(query).toMatch(/profile\.rolled_back/)
    expect(query).not.toMatch(/actor_id/)
    expect(query).not.toMatch(/'note'/)
  })
})

describe('what changed', () => {
  it('reports a revised statement with its before and after', () => {
    const changes = diffProfileDocuments(
      documentFor([claim()]),
      documentFor([
        claim({ statement: 'The Pro plan costs 25 USD per month.', valueNumber: '25' }),
      ]),
    )

    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      kind: 'revised',
      before: 'The Pro plan costs 20 USD per month.',
      after: 'The Pro plan costs 25 USD per month.',
    })
    expect(changes[0]?.section).toBeTruthy()
  })

  it('reports a statement that was withdrawn entirely', () => {
    const changes = diffProfileDocuments(
      documentFor([
        claim(),
        claim({
          id: '55555555-5555-4555-8555-555555555555',
          attribute: 'independent_test_score',
          valueNumber: '9.4',
          unit: null,
          statement: 'It scored 9.4 out of 10 in our testing.',
        }),
      ]),
      documentFor([claim()]),
    )

    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      kind: 'removed',
      before: 'It scored 9.4 out of 10 in our testing.',
      after: null,
    })
  })

  it('reports a statement that was added', () => {
    const changes = diffProfileDocuments(
      documentFor([claim()]),
      documentFor([
        claim(),
        claim({
          id: '55555555-5555-4555-8555-555555555555',
          attribute: 'free_tier_available',
          valueNumber: null,
          valueBoolean: true,
          unit: null,
          statement: 'There is a free tier.',
        }),
      ]),
    )

    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      kind: 'added',
      before: null,
      after: 'There is a free tier.',
    })
  })

  it('reports no change when a revision was re-verified without restating anything', () => {
    const changes = diffProfileDocuments(documentFor([claim()]), documentFor([claim()]))

    expect(changes).toEqual([])
  })

  it('is ordered so withdrawals are read before additions', () => {
    const changes = diffProfileDocuments(
      documentFor([
        claim(),
        claim({
          id: '55555555-5555-4555-8555-555555555555',
          attribute: 'independent_test_score',
          statement: 'It scored 9.4 out of 10.',
        }),
      ]),
      documentFor([
        claim({ statement: 'The Pro plan costs 25 USD per month.' }),
        claim({
          id: '66666666-6666-4666-8666-666666666666',
          attribute: 'free_tier_available',
          statement: 'There is a free tier.',
        }),
      ]),
    )

    expect(changes.map((change) => change.kind)).toEqual(['removed', 'revised', 'added'])
  })
})

describe('an entry the trail cannot fully explain', () => {
  it('admits it cannot say what changed when the replacement is missing', () => {
    const entry = toCorrectionEntry(row({ after_document: null }), new Set())

    expect(entry.changes).toBeNull()
    expect(entry.changeSummary).toMatch(/cannot|could not|not able/i)
  })

  it('admits it cannot say what changed when a stored document no longer parses', () => {
    const entry = toCorrectionEntry(
      row({ before_document: { schemaVersion: 'from-a-future-version' } }),
      new Set(),
    )

    expect(entry.changes).toBeNull()
    // The entry itself survives: hiding a correction because its document is
    // unreadable would be the record quietly losing an admission.
    expect(entry.platformName).toBe('Example Agent')
    expect(entry.removedLabel).toBe('1 August 2026')
  })
})

describe('dates, status, and links', () => {
  it('states when the revision was published and when it stopped being served', () => {
    const entry = toCorrectionEntry(row(), new Set())

    expect(entry.publishedLabel).toBe('10 July 2026')
    expect(entry.removedLabel).toBe('1 August 2026')
  })

  it('distinguishes a replacement from a reversal in words', () => {
    expect(toCorrectionEntry(row({ state: 'superseded' }), new Set()).kindLabel).toMatch(
      /replaced/i,
    )
    expect(toCorrectionEntry(row({ state: 'rolled_back' }), new Set()).kindLabel).toMatch(
      /reversed|rolled back|withdrawn/i,
    )
  })

  it('links to the current profile only when one is actually being served', () => {
    expect(toCorrectionEntry(row(), new Set(['example-agent'])).profilePath).toBe(
      '/agents/example-agent/',
    )
    // The set comes from listPublicProfiles, which is the same rule the route
    // and the sitemap use — so a link here cannot resolve to a 404.
    expect(toCorrectionEntry(row(), new Set()).profilePath).toBeNull()
  })

  it('says whether a profile stands in its place today', () => {
    expect(toCorrectionEntry(row(), new Set(['example-agent'])).currentStatus).toMatch(
      /live|published|current/i,
    )
    expect(toCorrectionEntry(row(), new Set()).currentStatus).toMatch(/no .*profile/i)
  })

  it('handles a removal date the record never captured', () => {
    const entry = toCorrectionEntry(row({ superseded_at: null }), new Set())

    expect(entry.removedLabel).toMatch(/not recorded|unknown/i)
  })
})

describe('loading the trail', () => {
  it('maps rows to entries and marks them linkable from the publishable set', async () => {
    sqlMock.mockResolvedValue([row()])
    listPublicProfilesMock.mockResolvedValue([{ slug: 'example-agent' }])

    const trail = await loadCorrections()

    expect(trail.status).toBe('ok')
    if (trail.status !== 'ok') return
    expect(trail.entries).toHaveLength(1)
    expect(trail.entries[0]?.profilePath).toBe('/agents/example-agent/')
    expect(trail.truncated).toBe(false)
  })

  it('discloses truncation rather than silently capping the record', async () => {
    sqlMock.mockResolvedValue(Array.from({ length: 4 }, () => row()))

    const trail = await loadCorrections(3)

    expect(trail.status).toBe('ok')
    if (trail.status !== 'ok') return
    expect(trail.entries).toHaveLength(3)
    expect(trail.truncated).toBe(true)
    expect(correctionsSummary(trail).detail).toMatch(/most recent|3/i)
  })
})
