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
