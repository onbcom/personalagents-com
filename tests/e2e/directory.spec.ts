/**
 * Browser verification of /directory/ and /sitemap.xml under an unreachable
 * database.
 *
 * The same gap as the profile suite applies, for the same reason: this machine
 * has no Postgres and no container runtime, so the populated directory has no
 * browser evidence here. It is covered by tests/unit/profile-page.test.ts,
 * which exercises the listing rule the page renders, and by
 * tests/unit/sitemap.test.ts.
 *
 * What only a browser can prove is the half these tests do cover — that when
 * Neon cannot be reached, the directory and the sitemap degrade rather than
 * fail. Both now read from the database on every request, which is a new way
 * for two previously static pages to break. A directory that 500s during an
 * outage takes the whole site's front door with it, and a sitemap that throws
 * hands a crawler an error where a URL list should be.
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { expect, test, type ConsoleMessage, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const SHOTS = path.join(REPO_ROOT, '.verification/screenshots')

mkdirSync(SHOTS, { recursive: true })

function watchForErrors(page: Page): { errors: string[] } {
  const errors: string[] = []
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (
      text.includes('Download the React DevTools') ||
      text.includes('favicon.ico')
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

test.describe('the directory degrades instead of failing', () => {
  test('serves 200 with its own content when no profile can be listed', async ({
    page,
  }) => {
    const watcher = watchForErrors(page)

    const response = await page.goto('/directory/', { waitUntil: 'networkidle' })

    expect(response, 'no response for /directory/').not.toBeNull()
    expect(response!.status(), '/directory/ status').toBe(200)

    // The empty branch is also the degradation branch: with the listing
    // unavailable the page explains itself rather than rendering an empty grid
    // or an error boundary.
    await expect(page.locator('h1')).toHaveText('Platform directory')
    await expect(
      page.getByRole('heading', {
        name: 'The directory is empty, and that is deliberate',
      }),
    ).toBeVisible()

    expect(watcher.errors, '/directory/ produced browser errors').toEqual([])
  })

  test('links to no profile it cannot confirm exists', async ({ page }) => {
    // The listing and the profile route share one predicate, so an empty list
    // must mean no /agents/ link anywhere on the page — not a link that 404s.
    await page.goto('/directory/', { waitUntil: 'networkidle' })

    const hrefs = await page
      .locator('a[href]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href') ?? ''))

    expect(hrefs.filter((href) => href.includes('/agents/'))).toEqual([])
  })

  test('leaks nothing about the database it could not reach', async ({ page }) => {
    const response = await page.goto('/directory/', { waitUntil: 'networkidle' })
    const body = (await response!.text()).toLowerCase()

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

  test('is reachable and readable', async ({ page }) => {
    await page.goto('/directory/', { waitUntil: 'networkidle' })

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
      path: path.join(SHOTS, 'directory_no-profiles-listed.png'),
      fullPage: true,
    })
  })
})

test.describe('the sitemap degrades instead of failing', () => {
  test('still serves every static page when the profile listing is unavailable', async ({
    request,
  }) => {
    const response = await request.get('/sitemap.xml')

    expect(response.status(), '/sitemap.xml status').toBe(200)

    const body = await response.text()
    for (const urlPath of ['/directory/', '/methodology/', '/quiz/', '/setup/']) {
      expect(body, `sitemap omitted ${urlPath}`).toContain(urlPath)
    }
  })

  test('names nothing about the database in what a crawler receives', async ({
    request,
  }) => {
    const body = (await (await request.get('/sitemap.xml')).text()).toLowerCase()

    for (const leak of ['database_url', 'postgres', 'econnrefused', 'error']) {
      expect(body, `sitemap mentioned ${leak}`).not.toContain(leak)
    }
  })
})
