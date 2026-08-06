/**
 * Canonical URL generation and deploy-environment indexing (noindex) are two
 * different, deliberately decoupled concerns (Phase 5 correction, 2026-08-06):
 *
 *   - `isProductionSite()` / `robots()` continue to read `NEXT_PUBLIC_SITE_URL`
 *     and MUST vary per deploy environment — a staging deploy noindexes itself.
 *   - `canonicalSiteUrl()` MUST NEVER vary by deploy environment — every
 *     environment, including staging and local dev, declares the real
 *     production URL as canonical, because it is a fixed constant never read
 *     from `NEXT_PUBLIC_SITE_URL` or any other deploy-environment variable.
 *
 * These tests assert both properties against the SAME stubbed env in the same
 * run, proving the two mechanisms are decoupled, not just individually correct.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalSiteUrl, isProductionSite } from '../../src/lib/site'
import robots from '../../src/app/robots'

const originalEnv = { ...process.env }

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('canonicalSiteUrl() is independent of NEXT_PUBLIC_SITE_URL', () => {
  it('with NEXT_PUBLIC_SITE_URL set to the staging host: isProductionSite() is false, robots() disallows all, but canonicalSiteUrl() is still production', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://personalagents-v2-staging.netlify.app'

    expect(isProductionSite()).toBe(false)
    expect(robots()).toEqual({ rules: [{ userAgent: '*', disallow: '/' }] })
    expect(canonicalSiteUrl()).toBe('https://personalagents.com')
  })

  it('with NEXT_PUBLIC_SITE_URL unset (falls back to localhost): canonicalSiteUrl() never varies', () => {
    delete process.env.NEXT_PUBLIC_SITE_URL

    expect(canonicalSiteUrl()).toBe('https://personalagents.com')
  })

  it('with NEXT_PUBLIC_SITE_URL set to the real production host: isProductionSite() is true and robots() allows with a sitemap (regression check)', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://personalagents.com'

    expect(isProductionSite()).toBe(true)
    expect(robots()).toEqual({
      rules: [
        {
          userAgent: '*',
          allow: '/',
          disallow: ['/admin/', '/api/'],
        },
      ],
      sitemap: 'https://personalagents.com/sitemap.xml',
      host: 'https://personalagents.com/',
    })
    expect(canonicalSiteUrl()).toBe('https://personalagents.com')
  })
})
