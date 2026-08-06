/**
 * Browser verification that the implementation-request admin surface reads
 * nothing before it authenticates.
 *
 * These pages show a visitor's email address, the consent under which they gave
 * it, and unedited free text they wrote. What only a browser can prove — and
 * what this file proves — is that an anonymous visit is redirected to sign-in
 * rather than rendering, that no request content, address, note or retry control
 * reaches an anonymous response, and that nothing on the path contacts a
 * provider.
 *
 * NAMED ACCEPTANCE BLOCKER (live Neon + an authorised session): the authorised
 * half — an operator seeing a queued request, its honest alert state, and
 * retrying an alert — cannot be verified in a browser until a live Neon database
 * and a signed-in session are reachable from a verification run. It is covered
 * deterministically by tests/unit/consultation-requests.test.ts and
 * tests/unit/admin-request-actions.test.ts. The same blocker already stands for
 * every other admin suite.
 */
import { expect, test, type ConsoleMessage } from '@playwright/test'

const ADMIN_PATHS = [
  '/admin/requests/',
  '/admin/requests/22222222-2222-4222-8222-222222222222/',
]

test.describe('implementation request admin surface', () => {
  for (const path of ADMIN_PATHS) {
    test(`${path} redirects an anonymous visitor to sign-in and shows no request`, async ({
      page,
    }) => {
      const errors: string[] = []
      page.on('console', (message: ConsoleMessage) => {
        if (message.type() === 'error') errors.push(message.text())
      })

      // A provider request from this path would be a defect regardless of the
      // response, so the assertion is on the attempt, not the result.
      const providerRequests: string[] = []
      page.on('request', (request) => {
        const url = request.url()
        if (/voicegenie\.ai|api\.emailit\.com|api\.anthropic\.com|openai\.com/.test(url)) {
          providerRequests.push(url)
        }
      })

      await page.goto(path, { waitUntil: 'domcontentloaded' })

      // Redirected to sign-in — not rendered, not a stack trace.
      await expect(page).toHaveURL(/\/admin\/sign-in\//)

      const body = (await page.locator('body').innerText()).toLowerCase()
      expect(body).not.toContain('implementation request')
      expect(body).not.toContain('reply to')
      expect(body).not.toContain('contact consent')
      expect(body).not.toContain('what they wrote')
      expect(body).not.toContain('@example.com')

      // The retry control is a write path; an anonymous response must not carry it.
      await expect(page.getByRole('button', { name: /retry the owner alert/i })).toHaveCount(0)
      await expect(page.locator('input[name="requestId"]')).toHaveCount(0)

      expect(providerRequests).toEqual([])
      expect(errors).toEqual([])
    })
  }
})
