/**
 * sitemap.xml.
 *
 * The sitemap is a set of promises to a crawler: every URL in it resolves, and
 * every URL worth indexing is in it. Platform profiles make both halves
 * non-trivial, because their existence is a database fact — so the sitemap asks
 * `listPublicProfiles`, the same function the directory uses and the same
 * predicate the route enforces, rather than a query of its own.
 *
 * The static half of the file is a constant list, so what is asserted here is
 * the dynamic half and the degradation: with no database, a sitemap that still
 * lists every static page is correct, and one that fails the build is not.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { listPublicProfilesMock } = vi.hoisted(() => ({
  listPublicProfilesMock: vi.fn(),
}))

vi.mock('@/lib/profile/public-page', () => ({
  listPublicProfiles: listPublicProfilesMock,
}))

import sitemap from '../../src/app/sitemap'

function summary(slug: string, name: string) {
  return {
    slug,
    name,
    vendor: 'Example Inc.',
    path: `/agents/${slug}/`,
    factCount: 4,
    sourceCount: 2,
    publishedAt: '2026-08-01T00:00:00.000Z',
    publishedLabel: '1 August 2026',
    newestVerifiedLabel: '1 July 2026',
    withheldConflictCount: 0,
    isFullyCurrent: true,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  listPublicProfilesMock.mockResolvedValue([])
})

describe('the sitemap lists the pages the site actually serves', () => {
  it('always lists the static pages', async () => {
    const urls = (await sitemap()).map((entry) => entry.url)

    expect(urls).toContain('http://localhost:3000/')
    expect(urls).toContain('http://localhost:3000/directory/')
    expect(urls).toContain('http://localhost:3000/methodology/')
  })

  it('lists a published profile in trailing-slash canonical form', async () => {
    listPublicProfilesMock.mockResolvedValue([summary('example-agent', 'Example Agent')])

    const entry = (await sitemap()).find((e) => e.url.includes('/agents/'))
    expect(entry?.url).toBe('http://localhost:3000/agents/example-agent/')
  })

  it('dates a profile entry by when its active revision was published', async () => {
    // Not `new Date()`. A sitemap that stamps every profile with the moment the
    // crawler asked tells a crawler nothing about what changed.
    listPublicProfilesMock.mockResolvedValue([summary('example-agent', 'Example Agent')])

    const entry = (await sitemap()).find((e) => e.url.includes('/agents/'))
    expect(entry?.lastModified).toEqual(new Date('2026-08-01T00:00:00.000Z'))
  })

  it('lists no profile URL when none is published', async () => {
    const urls = (await sitemap()).map((entry) => entry.url)
    expect(urls.filter((url) => url.includes('/agents/'))).toEqual([])
  })

  it('degrades to the static pages when the profile listing is unavailable', async () => {
    // `listPublicProfiles` already swallows a database outage into an empty
    // list. This asserts the sitemap does not reintroduce the failure by
    // assuming the list is non-empty.
    listPublicProfilesMock.mockResolvedValue([])

    const entries = await sitemap()
    expect(entries.length).toBeGreaterThan(10)
    expect(entries.every((entry) => typeof entry.url === 'string')).toBe(true)
  })

  it('asks for the profile list exactly once', async () => {
    await sitemap()
    expect(listPublicProfilesMock).toHaveBeenCalledTimes(1)
  })
})
