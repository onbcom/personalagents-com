/**
 * Browser verification that the voice-consultation admin surface reads nothing
 * before it authenticates.
 *
 * This is the only surface in the application that displays a caller's
 * transcript, phone number, consent record and email address, and the only one
 * that can create such a record. It has no public counterpart by design: the
 * provider's post-call webhook is unsigned, so there is no route an anonymous
 * POST can reach.
 *
 * What only a browser can prove — and what this file proves — is that an
 * unauthenticated visit is redirected to sign-in rather than rendering, that no
 * consultation content, session token, or import form reaches an anonymous
 * response, and that nothing on the path calls a provider.
 *
 * NAMED ACCEPTANCE BLOCKER (live Neon + an authorised session): the authorised
 * half — an operator importing a payload, seeing the recommendation session it
 * produced, and seeing an honest email state — cannot be verified in a browser
 * until a live Neon database and a signed-in session are reachable from a
 * verification run. It is covered deterministically by
 * tests/unit/voice-consultations.test.ts and
 * tests/unit/voice-consultation-actions.test.ts. The same blocker already
 * stands for every other admin suite.
 */
import { expect, test, type ConsoleMessage } from '@playwright/test'

const ADMIN_PATHS = [
  '/admin/consultations/',
  '/admin/consultations/77777777-7777-4777-8777-777777777777/',
]

test.describe('voice consultation admin surface', () => {
  for (const path of ADMIN_PATHS) {
    test(`${path} redirects an anonymous visitor to sign-in and shows no record`, async ({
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
      expect(body).not.toContain('transcript')
      expect(body).not.toContain('consultation payload')
      expect(body).not.toContain('recommendation session')

      // No import form may exist on an anonymous response.
      await expect(page.locator('textarea[name="payload"]')).toHaveCount(0)

      // Nothing that looks like a bearer capability leaked into the HTML.
      const html = await page.content()
      expect(html).not.toMatch(/[0-9a-f]{64}/)

      expect(providerRequests).toEqual([])
      expect(errors).toEqual([])
    })
  }
})
