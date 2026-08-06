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
import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { buildContentSecurityPolicy, securityHeaders } from '../../next.config'
import {
  NETLIFY_PLATFORM_HSTS,
  expectedStrictTransportSecurity,
  isNetlifyPlatformHost,
} from '../support/netlify-platform'

/**
 * The policy this BUILD baked, read out of the build.
 *
 * Not `buildContentSecurityPolicy(process.env)`. That recomputes the string from
 * the test runner's environment, which makes the delivery assertion
 * self-referential: source and build can diverge — an independent review
 * reproduced exactly that, running a build made without the storage grant in a
 * process that had the flag set — and the test still passes whenever the
 * runner's environment happens to match the build's. It can also false-fail when
 * the runner has R2 variables the build did not.
 *
 * `.next/routes-manifest.json` is where Next records the `headers()` output at
 * build time, so it is the closest thing to "what the server will actually
 * send" that a test can read without asking the server. When there is no local
 * build to read — the `E2E_BASE_URL` path, which points at a deployed
 * preview — the fallback is the deterministic empty-environment policy, which
 * is a fixed string rather than one derived from whatever this machine exports.
 */
function builtContentSecurityPolicy(): string {
  try {
    const manifest = JSON.parse(readFileSync('.next/routes-manifest.json', 'utf8')) as {
      headers?: { headers?: { key: string; value: string }[] }[]
    }
    for (const entry of manifest.headers ?? []) {
      for (const header of entry.headers ?? []) {
        if (header.key.toLowerCase() === 'content-security-policy') return header.value
      }
    }
  } catch {
    // No local build (E2E_BASE_URL run). Fall through.
  }
  return buildContentSecurityPolicy({})
}

const BUILT_POLICY = builtContentSecurityPolicy()

/**
 * Representative of every distinct way this application loads a resource: the
 * marketing shell and its self-hosted fonts, a page with a form, the one route
 * whose UI is a client component, and Next's built-in error page — which is the
 * only page in the build that carries an inline <style> block and inline style
 * attributes.
 */
const PATHS = ['/', '/quiz/', '/directory/', '/admin/sign-in/', '/no-such-page-exists/']

/** The application's own transport commitment, as next.config.ts states it. */
const APPLICATION_HSTS =
  securityHeaders({}).find((header) => header.key === 'Strict-Transport-Security')?.value ?? ''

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
    expect(headers['content-security-policy']).toBe(BUILT_POLICY)
    // Enforcing, not observing. A report-only header would pass every
    // string assertion in the unit tests and block nothing.
    expect(headers['content-security-policy-report-only']).toBeUndefined()
  })

  test('does not displace the headers the application already sent', async ({ page }) => {
    const response = await page.goto('/')
    const headers = response!.headers()

    for (const { key, value } of securityHeaders(process.env)) {
      // The other five are fixed literals, so recomputing them is a real
      // assertion. The policy is not, and is asserted against the build above.
      if (key === 'Content-Security-Policy') continue
      // Strict-Transport-Security is the one header the application does not
      // control on every host it can be served from — see the Transport
      // security block below, and tests/support/netlify-platform.ts for why.
      // Everywhere this application owns the hostname it is held to its own
      // value, unchanged.
      if (key === 'Strict-Transport-Security') {
        expect(headers[key.toLowerCase()]).toBe(
          expectedStrictTransportSecurity(response!.url(), value),
        )
        continue
      }
      expect(headers[key.toLowerCase()]).toBe(value)
    }
    expect(headers['content-security-policy']).toBe(BUILT_POLICY)
  })

  test('sends the same built policy on every response class, not just the home page', async ({
    page,
  }) => {
    // A stale build shows up as a header that no longer matches what this
    // repository would produce, which the assertion above catches; this one
    // catches a build that bakes the policy onto only some routes.
    for (const path of PATHS) {
      const response = await page.goto(path)
      expect(response).not.toBeNull()
      expect({ path, csp: response!.headers()['content-security-policy'] }).toEqual({
        path,
        csp: BUILT_POLICY,
      })
      expect(response!.headers()['content-security-policy-report-only']).toBeUndefined()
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

/**
 * Transport security, which is host-sensitive in a way none of the other
 * headers are.
 *
 * `Strict-Transport-Security` is the one header in `securityHeaders()` whose
 * delivered value depends on who owns the hostname. On a `*.netlify.app` host —
 * every deploy preview, and this suite's only remote target — Netlify's edge
 * answers its own one-year value regardless of what next.config.ts sends or
 * netlify.toml declares. Deploy 6a742298d75a5c80dabebe57 established that with
 * the two-year declaration already in place; tests/support/netlify-platform.ts
 * records the finding and the reasoning.
 *
 * The exemption below is therefore narrow on purpose. It is scoped to the host
 * class where the constraint was observed, it accepts one exact string rather
 * than a shape, and it never applies to a local run or a custom domain — the
 * places where receiving that value would mean the application really had
 * shipped a weaker header.
 */
test.describe('Transport security', () => {
  test('carries the value its host allows, on every response class', async ({ page }) => {
    // Per path, because the platform substitution was observed on prerendered
    // routes, dynamic routes and 404s alike — and because a header that reaches
    // only some routes is the failure this suite exists to catch.
    for (const path of PATHS) {
      const response = await page.goto(path)
      expect(response).not.toBeNull()
      expect({ path, hsts: response!.headers()['strict-transport-security'] }).toEqual({
        path,
        hsts: expectedStrictTransportSecurity(response!.url(), APPLICATION_HSTS),
      })
    }
  })

  test("is the application's own value wherever the application owns the host", async ({
    page,
  }) => {
    const response = await page.goto('/')
    test.skip(
      isNetlifyPlatformHost(response!.url()),
      'Netlify owns the certificate for *.netlify.app and states its own HSTS there',
    )
    expect(response!.headers()['strict-transport-security']).toBe(APPLICATION_HSTS)
  })

  test("is exactly Netlify's known platform value on a host Netlify owns", async ({ page }) => {
    const response = await page.goto('/')
    test.skip(!isNetlifyPlatformHost(response!.url()), 'Not a *.netlify.app host')
    // One exact string, not a shape. This is an external constraint the project
    // has accepted, not one it has stopped watching: if Netlify shortens the
    // window, drops includeSubDomains, stops sending the header, or starts
    // honouring the declaration in netlify.toml, this fails and the constraint
    // gets re-established from evidence rather than carried on faith.
    expect(response!.headers()['strict-transport-security']).toBe(NETLIFY_PLATFORM_HSTS)
  })

  test('is the only header the platform substitutes', async ({ page }) => {
    // Bounds the exemption. The reason a single relaxed assertion is tolerable
    // is that everything else in securityHeaders() arrives untouched on the same
    // responses — if that stopped being true, treating one header as
    // platform-owned would be masking a broader failure.
    for (const path of PATHS) {
      const response = await page.goto(path)
      const headers = response!.headers()
      for (const { key, value } of securityHeaders(process.env)) {
        if (key === 'Strict-Transport-Security' || key === 'Content-Security-Policy') continue
        expect({ path, key, value: headers[key.toLowerCase()] }).toEqual({ path, key, value })
      }
    }
  })
})
