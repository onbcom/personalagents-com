/**
 * URL preservation tests.
 *
 * contracts/url-contract.json freezes the 22 URLs the live site had indexed before
 * the rebuild. Losing one is an SEO regression that is invisible until traffic
 * drops, so it is asserted here rather than trusted to review.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { servedPaths } from './routes'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

type Contract = {
  paths: { path: string; prior_status: number }[]
  rules: { canonical_form: string }
  known_defects_not_to_reproduce: string[]
}

const contract = JSON.parse(
  readFileSync(path.join(REPO_ROOT, 'contracts/url-contract.json'), 'utf8'),
) as Contract

describe('frozen URL contract', () => {
  const served = servedPaths()

  it.each(contract.paths.map((p) => p.path))(
    'still serves %s',
    (contractPath) => {
      expect(served.has(contractPath)).toBe(true)
    },
  )

  it('serves every contract path without exception', () => {
    const missing = contract.paths
      .map((p) => p.path)
      .filter((p) => !served.has(p))
    expect(missing).toEqual([])
  })
})

describe('defects the rebuild must fix', () => {
  it('serves robots.txt', () => {
    const files = readdirSync(path.join(REPO_ROOT, 'src/app'))
    expect(files).toContain('robots.ts')
  })

  it('serves sitemap.xml', () => {
    const files = readdirSync(path.join(REPO_ROOT, 'src/app'))
    expect(files).toContain('sitemap.ts')
  })

  it('does not resurrect the 404ing architects persona', () => {
    expect(servedPaths().has('/for/architects-ai-agents/')).toBe(false)
  })
})

describe('dynamic segments are expanded per route, not per segment name', () => {
  const served = [...servedPaths()]

  it('does not expand /agents/[slug] with the article slugs', () => {
    // Both routes use the segment name [slug]. Before the expansion became
    // prefix-aware, adding /agents/[slug]/ silently asserted that
    // /agents/ai-agents-vs-chatbots/ was a served path.
    expect(served.filter((p) => p.startsWith('/agents/'))).toEqual([])
  })

  it('still expands /articles/[slug] and /for/[persona]', () => {
    expect(served).toContain('/articles/ai-agents-vs-chatbots/')
    expect(served).toContain('/for/students-ai-agents/')
  })

  it('has a public profile route to serve at all', () => {
    // The route is unenumerable, so no other assertion in this file would
    // notice it being deleted.
    expect(
      existsSync(path.join(REPO_ROOT, 'src/app/agents/[slug]/page.tsx')),
    ).toBe(true)
  })
})

describe('internal links', () => {
  const served = servedPaths()

  /** Source files that may contain internal links. */
  function sourceFiles(): string[] {
    const roots = ['src/app', 'src/components', 'src/content', 'src/lib']
    const found: string[] = []

    function walk(dir: string): void {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (/\.(tsx?|md)$/.test(entry.name)) {
          found.push(full)
        }
      }
    }

    for (const root of roots) walk(path.join(REPO_ROOT, root))
    return found
  }

  /** Internal hrefs from JSX (href="/x/" or href={`/x/${y}/`}) and markdown links. */
  function internalLinks(content: string): string[] {
    const links = new Set<string>()

    for (const m of content.matchAll(/href=["'](\/[^"'#?]*)["']/g)) {
      if (m[1]) links.add(m[1])
    }
    for (const m of content.matchAll(/\]\((\/[^)\s#?]*)\)/g)) {
      if (m[1]) links.add(m[1])
    }

    return [...links]
  }

  const offenders: { file: string; href: string }[] = []

  for (const file of sourceFiles()) {
    for (const href of internalLinks(readFileSync(file, 'utf8'))) {
      if (!served.has(href)) {
        offenders.push({ file: path.relative(REPO_ROOT, file), href })
      }
    }
  }

  it('never links to a path the site does not serve', () => {
    expect(offenders).toEqual([])
  })

  it('always links in the trailing-slash canonical form', () => {
    const nonCanonical: { file: string; href: string }[] = []
    for (const file of sourceFiles()) {
      for (const href of internalLinks(readFileSync(file, 'utf8'))) {
        if (!href.endsWith('/')) {
          nonCanonical.push({ file: path.relative(REPO_ROOT, file), href })
        }
      }
    }
    expect(nonCanonical).toEqual([])
  })
})
