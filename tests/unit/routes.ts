/**
 * Route enumeration helper (test support, not shipped).
 *
 * Walks the App Router directory and expands dynamic segments using the same
 * data the pages themselves use, producing the concrete set of paths the built
 * site will serve. The URL-contract test asserts this set covers every frozen
 * path; the internal-link test asserts no page links outside it.
 */
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { PERSONA_SLUGS } from '../../src/data/personas'
import { getArticleSlugs } from '../../src/lib/content'

const APP_DIR = path.resolve(import.meta.dirname, '../../src/app')

/**
 * Paths that serve no public page and are therefore not enumerated.
 *
 * `/api` holds route handlers, and `/admin` is behind authentication and keyed
 * by database identifiers that do not exist at build time. Neither can appear in
 * the frozen URL contract, and neither is a link target the contract test can
 * check, so walking into them would only produce noise.
 */
function isNonPublic(prefix: string): boolean {
  return ['/api', '/admin'].some(
    (root) => prefix === root || prefix.startsWith(`${root}/`),
  )
}

/**
 * Public routes whose dynamic segment cannot be enumerated from the source
 * tree, with the reason each one cannot.
 *
 * Keyed by the parent prefix rather than the segment name, because `[slug]`
 * now means two different things: an article file on disk under /articles, and
 * a platform slug under /agents that exists only as a database row. Matching on
 * the segment name alone would have quietly expanded /agents/[slug] into the
 * list of article slugs and asserted that /agents/ai-agents-vs-chatbots/ is a
 * served path.
 *
 * An entry here removes a path from `servedPaths()`, which means the
 * internal-link test will reject any hard-coded link into that space. That is
 * the intended trade: a route whose URLs this file cannot list is a route whose
 * URLs no page may hard-code.
 */
const UNENUMERABLE_PUBLIC_PREFIXES: Readonly<Record<string, string>> = {
  // Platform profiles are served from profile_active_revisions at request
  // time (src/app/agents/[slug]/page.tsx sets dynamic = 'force-dynamic'), so
  // the set of live slugs is not knowable from the repository. Nothing links
  // to one by hand; the directory and the sitemap link to them from the same
  // call that decides they exist (listPublicProfiles).
  '/agents':
    'platform profile slugs live in the database and are resolved per request',
}

/** Values for each dynamic segment name used in the app. */
function expansionsFor(segment: string, prefix: string): readonly string[] {
  if (prefix in UNENUMERABLE_PUBLIC_PREFIXES) return []

  switch (segment) {
    case '[slug]':
      return getArticleSlugs()
    case '[persona]':
      return PERSONA_SLUGS
    default:
      // A dynamic segment on a public route must be enumerable, or the contract
      // test would silently stop checking whatever lives beneath it.
      if (isNonPublic(prefix)) return []
      throw new Error(
        `Unknown dynamic route segment "${segment}" under "${prefix}". ` +
          'Add its expansion to tests/unit/routes.ts, or record it in ' +
          'UNENUMERABLE_PUBLIC_PREFIXES with the reason it cannot be listed.',
      )
  }
}

function isRouteGroup(name: string): boolean {
  return name.startsWith('(') && name.endsWith(')')
}

function isPrivate(name: string): boolean {
  return name.startsWith('_') || name.startsWith('.')
}

function walk(dir: string, prefix: string, out: Set<string>): void {
  const entries = readdirSync(dir, { withFileTypes: true })

  if (entries.some((e) => e.isFile() && /^page\.(tsx|ts|jsx|js|mdx)$/.test(e.name))) {
    out.add(prefix === '' ? '/' : `${prefix}/`)
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (isPrivate(entry.name)) continue

    const child = path.join(dir, entry.name)

    if (isRouteGroup(entry.name)) {
      walk(child, prefix, out)
      continue
    }

    if (entry.name.startsWith('[')) {
      for (const value of expansionsFor(entry.name, prefix)) {
        walk(child, `${prefix}/${value}`, out)
      }
      continue
    }

    walk(child, `${prefix}/${entry.name}`, out)
  }
}

let cache: Set<string> | null = null

/** Every concrete path the built site serves, in trailing-slash form. */
export function servedPaths(): Set<string> {
  if (cache) return cache
  const out = new Set<string>()
  walk(APP_DIR, '', out)
  cache = out
  return out
}
