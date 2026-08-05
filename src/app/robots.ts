import type { MetadataRoute } from 'next'
import { absoluteUrl, isProductionSite } from '@/lib/site'

/**
 * robots.txt.
 *
 * The previous static site returned 404 here — recorded as a defect in
 * contracts/url-contract.json that the rebuild must fix.
 *
 * Non-production hosts (preview and branch deploys) disallow everything, so a
 * preview URL can never be indexed alongside production.
 */
export default function robots(): MetadataRoute.Robots {
  if (!isProductionSite()) {
    return { rules: [{ userAgent: '*', disallow: '/' }] }
  }

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/admin/', '/api/'],
      },
    ],
    sitemap: absoluteUrl('/sitemap.xml'),
    host: absoluteUrl('/'),
  }
}
