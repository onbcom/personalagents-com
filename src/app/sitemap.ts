import type { MetadataRoute } from 'next'
import { PERSONA_SLUGS } from '@/data/personas'
import { getAllArticles } from '@/lib/content'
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
 */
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

export default function sitemap(): MetadataRoute.Sitemap {
  const articles = getAllArticles()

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
  ]
}
