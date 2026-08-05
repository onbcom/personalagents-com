/**
 * Browser verification of the public site.
 *
 * A passing build is not evidence that a page works. These tests drive a real
 * browser over every URL in the frozen contract and fail on the things a build
 * cannot see: a page that 404s, a runtime error thrown during hydration, a
 * console error, or a serious accessibility violation.
 *
 * Screenshots land in .verification/screenshots/ because the Definition of Done
 * requires evidence rather than a claim that this was checked.
 */
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test, type ConsoleMessage, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const SHOTS = path.join(REPO_ROOT, '.verification/screenshots')

type Contract = { paths: { path: string; prior_status: number }[] }

const contract = JSON.parse(
  readFileSync(path.join(REPO_ROOT, 'contracts/url-contract.json'), 'utf8'),
) as Contract

const PATHS = contract.paths.map((p) => p.path)

mkdirSync(SHOTS, { recursive: true })

/** A filesystem-safe name for a URL path, so screenshots are traceable to it. */
function shotName(urlPath: string): string {
  const slug = urlPath.replace(/^\/|\/$/g, '').replace(/\//g, '_')
  return slug === '' ? 'home' : slug
}

/**
 * Console noise we do not treat as a failure.
 *
 * Nothing product-related is listed here — only browser-level warnings that are
 * emitted regardless of what the page does. If this list grows to cover an
 * application error, the test has stopped being useful.
 */
function isIgnorableConsoleError(message: ConsoleMessage): boolean {
  const text = message.text()
  return (
    text.includes('Download the React DevTools') ||
    text.includes('favicon.ico')
  )
}

/** Collects console errors and uncaught exceptions for the life of a page. */
function watchForErrors(page: Page): { errors: string[] } {
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    if (isIgnorableConsoleError(message)) return
    errors.push(`console: ${message.text()}`)
  })
  page.on('pageerror', (error) => {
    errors.push(`pageerror: ${error.message}`)
  })
  return { errors }
}

test.describe('frozen URL contract, in a browser', () => {
  for (const urlPath of PATHS) {
    test(`serves ${urlPath} cleanly`, async ({ page }) => {
      const watcher = watchForErrors(page)

      const response = await page.goto(urlPath, { waitUntil: 'networkidle' })

      expect(response, `no response for ${urlPath}`).not.toBeNull()
      expect(response!.status(), `${urlPath} status`).toBe(200)

      // The contract is written in trailing-slash form; a redirect away from it
      // would mean the canonical URL moved, which is the regression we froze the
      // contract to catch.
      expect(new URL(page.url()).pathname).toBe(urlPath)

      // Every page must render a single, non-empty first-level heading. A page
      // that renders its shell but not its content passes a status check and
      // fails this one.
      const h1 = page.locator('h1')
      await expect(h1).toHaveCount(1)
      await expect(h1).not.toBeEmpty()

      await page.screenshot({
        path: path.join(SHOTS, `${shotName(urlPath)}.png`),
        fullPage: true,
      })

      expect(watcher.errors, `${urlPath} produced browser errors`).toEqual([])
    })
  }
})

test.describe('accessibility', () => {
  // Every contract path, not a sample. The first run of this suite sampled four
  // pages and found a contrast failure in the header wordmark — which meant the
  // real blast radius was all 22 pages, and a sample was the reason that wasn't
  // obvious. Checking all of them costs seconds and removes the guesswork.
  for (const urlPath of PATHS) {
    test(`has no serious accessibility violations on ${urlPath}`, async ({
      page,
    }) => {
      await page.goto(urlPath, { waitUntil: 'networkidle' })

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze()

      const blocking = results.violations.filter(
        (violation) =>
          violation.impact === 'serious' || violation.impact === 'critical',
      )

      expect(
        blocking.map((v) => `${v.id}: ${v.help} (${v.nodes.length} node(s))`),
      ).toEqual([])
    })
  }
})

test.describe('the admin area is not reachable without signing in', () => {
  // The publication review screen is included deliberately. It is the one admin
  // route that can put a page on the public web, and it is reached by a
  // parameterised path — a guard covering the static routes but not the dynamic
  // one would leave the highest-consequence screen unverified. The uuid need not
  // exist: an anonymous request must be turned away before anything is read, so
  // a redirect is the only correct answer either way.
  //
  // The conflict screens are here for the same reason. They show the source
  // excerpt behind every claim — reviewer-only material that never reaches a
  // public page — and the detail route is parameterised, so both the list and a
  // parameterised id are checked rather than one standing in for the other.
  for (const urlPath of [
    '/admin/',
    '/admin/claims/',
    // Intake is where unverified research enters the system; an unauthenticated
    // POST to it would be the cheapest way to put unsourced material in the queue.
    '/admin/research/new/',
    // The report status screen carries the packet and the result submission for
    // manual processing, and the download beside it is a route handler —
    // reachable by URL whether or not the page that links to it ever renders.
    // Both are checked, because guarding the page and not the handler would
    // leave private research material behind a link rather than a session.
    '/admin/research/33333333-3333-4333-8333-333333333333/',
    '/admin/research/33333333-3333-4333-8333-333333333333/packet/',
    '/admin/platforms/11111111-1111-4111-8111-111111111111/publish/',
    '/admin/conflicts/',
    '/admin/conflicts/22222222-2222-4222-8222-222222222222/',
    // The Persia knowledge release surface: generation and approval are what
    // let an AI voice agent speak from approved evidence, and the export
    // route is a route handler reachable by URL whether or not the page that
    // links to it ever renders — same reasoning as the packet download above.
    '/admin/voice/',
    '/admin/voice/22222222-2222-4222-8222-222222222222/',
    '/admin/voice/22222222-2222-4222-8222-222222222222/export/',
  ]) {
    test(`redirects ${urlPath} to sign-in`, async ({ page }) => {
      await page.goto(urlPath, { waitUntil: 'networkidle' })
      expect(new URL(page.url()).pathname).toBe('/admin/sign-in/')
    })
  }

  test('keeps the admin area out of the sitemap and robots', async ({
    request,
  }) => {
    const sitemap = await (await request.get('/sitemap.xml')).text()
    expect(sitemap).not.toContain('/admin')

    // On a non-production host robots.txt disallows everything, which covers
    // /admin without naming it. Either form is correct; silently indexing the
    // admin area is not.
    const robots = await (await request.get('/robots.txt')).text()
    const disallowsEverything = /Disallow:\s*\/\s*$/m.test(robots)
    expect(disallowsEverything || robots.includes('/admin/')).toBe(true)
  })
})
