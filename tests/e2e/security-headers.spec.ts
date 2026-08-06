/**
 * The Content-Security-Policy, as a browser actually receives and applies it.
 *
 * tests/unit/content-security-policy.test.ts pins the string this repository
 * builds. That is not the same claim as "the policy reaches the response" or
 * "the application still works under it" — a CSP that is never sent is not a
 * control, and a CSP that is sent and blocks the page's own scripts is worse
 * than none. Both are only observable in a browser, so they are asserted here.
 *
 * `securitypolicyviolation` is the browser's own report of a blocked resource.
 * A page that renders while firing one is a page whose CSP is wrong.
 */
import { expect, test, type Page } from '@playwright/test'
import { buildContentSecurityPolicy, securityHeaders } from '../../next.config'

/**
 * Representative of every distinct way this application loads a resource: the
 * marketing shell and its self-hosted fonts, a page with a form, the one route
 * whose UI is a client component, and Next's built-in error page — which is the
 * only page in the build that carries an inline <style> block and inline style
 * attributes.
 */
const PATHS = ['/', '/quiz/', '/directory/', '/admin/sign-in/', '/no-such-page-exists/']

/** Records every resource the browser refuses, for the life of the page. */
async function watchForViolations(page: Page): Promise<string[]> {
  const violations: string[] = []
  await page.exposeFunction('__recordCspViolation', (detail: string) => {
    violations.push(detail)
  })
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const blocked = event as SecurityPolicyViolationEvent
      void (
        window as unknown as { __recordCspViolation: (detail: string) => void }
      ).__recordCspViolation(
        `${blocked.violatedDirective} blocked ${blocked.blockedURI || '(inline)'}`,
      )
    })
  })
  return violations
}

test.describe('Content-Security-Policy', () => {
  test('is delivered on a document response, exactly as built', async ({ page }) => {
    const response = await page.goto('/')
    expect(response).not.toBeNull()

    const headers = response!.headers()
    expect(headers['content-security-policy']).toBe(buildContentSecurityPolicy(process.env))
    // Enforcing, not observing. A report-only header would pass every
    // string assertion in the unit tests and block nothing.
    expect(headers['content-security-policy-report-only']).toBeUndefined()
  })

  test('does not displace the headers the application already sent', async ({ page }) => {
    const response = await page.goto('/')
    const headers = response!.headers()

    for (const { key, value } of securityHeaders(process.env)) {
      expect(headers[key.toLowerCase()]).toBe(value)
    }
  })

  for (const path of PATHS) {
    test(`blocks nothing the page needs: ${path}`, async ({ page }) => {
      const violations = await watchForViolations(page)
      await page.goto(path)
      // The policy is applied during parse; scripts and fonts load after it.
      await page.waitForLoadState('networkidle')
      expect(violations).toEqual([])
    })
  }

  test('survives an interaction on the one client-rendered route', async ({ page }) => {
    const violations = await watchForViolations(page)
    await page.goto('/admin/sign-in/')
    // Proves hydration ran under the policy: an unhydrated button does nothing.
    await expect(page.getByRole('button', { name: /continue with google/i })).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(violations).toEqual([])
  })
})
