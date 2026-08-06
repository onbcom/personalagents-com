/**
 * Site-level constants shared by metadata, sitemap, and robots generation.
 *
 * `siteUrl` intentionally reads NEXT_PUBLIC_SITE_URL rather than hard-coding
 * production, so preview deployments never emit production canonicals.
 */
export const SITE_NAME = 'PersonalAgents.com'

export const SITE_TAGLINE =
  'Evidence-backed research on personal AI agent platforms'

export function siteUrl(): string {
  const raw = process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3000'
  return raw.replace(/\/+$/, '')
}

/**
 * True only for the real production hostname. Preview and branch deploys must
 * not be indexed, and must not claim production canonicals.
 */
export function isProductionSite(): boolean {
  try {
    return new URL(siteUrl()).hostname === 'personalagents.com'
  } catch {
    return false
  }
}

export function absoluteUrl(path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${siteUrl()}${suffix}`
}

/**
 * Canonical URLs and deploy-environment indexing are two different,
 * deliberately decoupled concerns (Phase 5 correction, 2026-08-06):
 *  - siteUrl()/NEXT_PUBLIC_SITE_URL continues to drive isProductionSite(), and
 *    therefore robots/noindex — that SHOULD vary per deploy environment.
 *  - Canonical <link rel="canonical"> metadata must NEVER vary by deploy
 *    environment: every environment, including staging, declares the real
 *    production URL as canonical. PRODUCTION_CANONICAL_BASE is therefore a
 *    fixed constant, never read from NEXT_PUBLIC_SITE_URL or any other
 *    deploy-environment variable — a staging-served page cannot accidentally
 *    declare itself canonical.
 */
export const PRODUCTION_CANONICAL_BASE = 'https://personalagents.com'

export function canonicalSiteUrl(): string {
  return PRODUCTION_CANONICAL_BASE
}
