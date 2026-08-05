import type { MetadataRoute } from 'next'
import { PERSONA_SLUGS } from '@/data/personas'
import { getAllArticles } from '@/lib/content'
import { listPublicProfiles } from '@/lib/profile/public-page'
import { absoluteUrl } from '@/lib/site'

/**
 * sitemap.xml.
 *
 * The previous static site served only /sitemap-index.xml and returned 404 for
 * /sitemap.xml — recorded as a defect in contracts/url-contract.json.
 *
 * Every URL is emitted in the trailing-slash canonical form required by the URL
 * contract. Keep this in sync with the routes that actually exist; a route-coverage
 * test asserts the two agree.
 *
 * Platform profiles are the one part of the URL space that is not knowable from
 * this repository — they exist as active revisions in Neon. They are read
 * through `listPublicProfiles`, the same call the directory makes and the same
 * predicate /agents/[slug]/ enforces, so the sitemap cannot submit a URL the
 * route would answer with 404. Rendered per request for the same reason the
 * profile route is: a fact inside an active revision can pass its
 * re-verification date, and a sitemap built once at deploy time would keep
 * advertising a page that has since gone quiet.
 */
export const dynamic = 'force-dynamic'
const STATIC_PATHS = [
  { path: '/', priority: 1 },
  { path: '/directory/', priority: 0.9 },
  { path: '/quiz/', priority: 0.9 },
  { path: '/use-cases/', priority: 0.8 },
  { path: '/what-is-an-agent/', priority: 0.8 },
  { path: '/articles/', priority: 0.8 },
  { path: '/methodology/', priority: 0.7 },
  { path: '/setup/', priority: 0.6 },
  { path: '/newsletter/', priority: 0.5 },
  { path: '/disclosure/', priority: 0.4 },
  { path: '/corrections/', priority: 0.4 },
  { path: '/privacy/', priority: 0.3 },
  { path: '/terms/', priority: 0.3 },
] as const

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const articles = getAllArticles()
  const profiles = await listPublicProfiles()

  const lastModified = new Date()

  return [
    ...STATIC_PATHS.map((entry) => ({
      url: absoluteUrl(entry.path),
      lastModified,
      changeFrequency: 'monthly' as const,
      priority: entry.priority,
    })),
    ...PERSONA_SLUGS.map((slug) => ({
      url: absoluteUrl(`/for/${slug}/`),
      lastModified,
      changeFrequency: 'monthly' as const,
      priority: 0.7,
    })),
    ...articles.map((article) => ({
      url: absoluteUrl(`/articles/${article.slug}/`),
      lastModified: article.pubDate,
      changeFrequency: 'yearly' as const,
      priority: 0.6,
    })),
    // Dated by publication of the active revision rather than by now(). A
    // crawler reading "changed this second" on every profile learns nothing
    // about which one actually changed.
    ...profiles.map((profile) => ({
      url: absoluteUrl(profile.path),
      lastModified: new Date(profile.publishedAt),
      changeFrequency: 'weekly' as const,
      priority: 0.8,
    })),
  ]
}
