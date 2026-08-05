/**
 * Browser verification of /agents/[slug]/.
 *
 * What this suite can and cannot cover is worth stating, because the gap is not
 * an oversight.
 *
 * The route reads from `profile_active_revisions` at request time, and this
 * machine has no Postgres — no local server, and no container runtime to start
 * one. So the rendered-profile path has no browser evidence here; it is covered
 * by tests/unit/profile-page.test.ts, which exercises the same view model the
 * route renders, and the route itself adds no logic on top of it.
 *
 * What is covered is the half that matters most and that a unit test cannot
 * prove: that with no database reachable, every request to a profile URL comes
 * back 404 with a real page, rather than a 500, a stack trace, an error
 * boundary, or a connection string in the markup. That is the fail-closed
 * requirement of §10.5 exercised under the exact condition — an unreachable
 * database — that a mocked test cannot create honestly.
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { expect, test, type ConsoleMessage, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const SHOTS = path.join(REPO_ROOT, '.verification/screenshots')

mkdirSync(SHOTS, { recursive: true })

/**
 * Slugs that must all produce the same answer.
 *
 * The first is well-formed and simply unpublished; the rest are rejected before
 * the database is consulted. A visitor cannot tell which is which from the
 * response, which is the point — the difference is editorial information.
 */
const UNSERVED = [
  '/agents/example-agent/',
  '/agents/Example-Agent/',
  '/agents/not_a_slug/',
  '/agents/-leading-dash/',
]

function watchForErrors(page: Page): { errors: string[] } {
  const errors: string[] = []
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (
      text.includes('Download the React DevTools') ||
      text.includes('favicon.ico') ||
      // The 404 itself: the browser logs every non-2xx navigation as a console
      // error. Asserting the status separately is the meaningful check.
      /Failed to load resource.*404/.test(text)
    ) {
      return
    }
    errors.push(`console: ${text}`)
  })
  page.on('pageerror', (error) => {
    errors.push(`pageerror: ${error.message}`)
  })
  return { errors }
}

test.describe('a profile with nothing published fails closed', () => {
  for (const urlPath of UNSERVED) {
    test(`answers ${urlPath} with 404 and a real page`, async ({ page }) => {
      const watcher = watchForErrors(page)

      const response = await page.goto(urlPath, { waitUntil: 'networkidle' })

      expect(response, `no response for ${urlPath}`).not.toBeNull()
      expect(response!.status(), `${urlPath} status`).toBe(404)

      // A 404 that renders the framework's error boundary is a crash wearing a
      // status code. This is the branded page, so the route reached
      // notFound() deliberately.
      const h1 = page.locator('h1')
      await expect(h1).toHaveCount(1)
      await expect(h1).toHaveText('No published profile at this address')

      expect(watcher.errors, `${urlPath} produced browser errors`).toEqual([])
    })
  }

  test('leaks nothing about the database or the platform record', async ({
    page,
  }) => {
    const response = await page.goto('/agents/example-agent/', {
      waitUntil: 'networkidle',
    })
    const body = (await response!.text()).toLowerCase()

    // The failure this suite runs under is a missing DATABASE_URL. None of the
    // machinery involved may surface in what the visitor receives.
    for (const leak of [
      'database_url',
      'postgres',
      'neon.tech',
      'sslmode',
      'profile_active_revisions',
      'econnrefused',
      'call stack',
    ]) {
      expect(body, `response mentioned ${leak}`).not.toContain(leak)
    }
  })

  test('tells search engines not to index it', async ({ page }) => {
    await page.goto('/agents/example-agent/', { waitUntil: 'networkidle' })

    // There is more than one robots tag: Next injects a bare `noindex` on any
    // not-found render, and not-found.tsx declares `noindex, nofollow` so the
    // directive still holds in production, where the root layout's metadata
    // would otherwise say `index, follow`. Two tags that agree are fine; the
    // requirement is that none of them invites indexing, so every one is
    // checked rather than the first.
    const directives = await page
      .locator('meta[name="robots"]')
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute('content') ?? ''),
      )

    expect(directives.length).toBeGreaterThan(0)
    for (const directive of directives) {
      expect(directive).toContain('noindex')
    }
  })

  test('is reachable and readable', async ({ page }) => {
    await page.goto('/agents/example-agent/', { waitUntil: 'networkidle' })

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze()

    const blocking = results.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    )
    expect(
      blocking.map((v) => `${v.id}: ${v.help} (${v.nodes.length} node(s))`),
    ).toEqual([])

    await page.screenshot({
      path: path.join(SHOTS, 'agents_unpublished-404.png'),
      fullPage: true,
    })
  })

  test('keeps unpublished profiles out of the sitemap', async ({ request }) => {
    const sitemap = await (await request.get('/sitemap.xml')).text()
    expect(sitemap).not.toContain('/agents/')
  })
})
