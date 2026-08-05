/**
 * Browser verification that a report's identity is never read before the
 * request is authenticated.
 *
 * The identity panel added to the research screens says, in prose, why a report
 * is held: which run the same bytes were first seen under, which report
 * replaced this one, which platform the duplicate was recorded against. That is
 * a description of the research pipeline's internal state, and it is assembled
 * from a database read — so what has to be proved in a browser is that the read
 * does not happen at all for an anonymous visitor, rather than that its output
 * is merely not displayed.
 *
 * tests/e2e/site.spec.ts already asserts the redirect for these paths. This
 * file asserts what the redirected response may not contain, which the redirect
 * assertion alone does not cover: a page that redirected *after* rendering
 * would pass that test and fail these.
 *
 * NAMED ACCEPTANCE BLOCKER (live Neon + an authorised session): the authorised
 * half — an operator opening a quarantined report and seeing the hold, its
 * reason, and both eligibility lines — cannot be exercised in a browser until a
 * live database and a signed-in session are reachable from a verification run.
 * There is no fixture backdoor for it, deliberately: a test-only route that
 * rendered admin screens without a session would be the exact hole these specs
 * exist to prove is absent. It is covered deterministically by
 * tests/unit/research-identity-view.test.ts, which asserts the view model the
 * panel renders, field by field. The same blocker already stands for every
 * other admin suite.
 */
import { expect, test, type ConsoleMessage } from '@playwright/test'

const REPORT_ID = '44444444-4444-4444-8444-444444444444'

const PATHS = [
  '/admin/',
  `/admin/research/${REPORT_ID}/`,
  `/admin/research/${REPORT_ID}/packet/`,
]

/** Words that only appear once identity state has actually been read. */
const IDENTITY_VOCABULARY = [
  'identity resolution',
  'held for identity review',
  'quarantine',
  'replaced by a later report',
  'may be reviewed or published',
  'research run',
  'content digest',
]

test.describe('research identity surface', () => {
  for (const path of PATHS) {
    test(`${path} tells an anonymous visitor nothing about a report's identity`, async ({
      page,
    }) => {
      const errors: string[] = []
      page.on('console', (message: ConsoleMessage) => {
        if (message.type() === 'error') errors.push(message.text())
      })

      // An outbound call from this path would be a defect whatever the
      // response, so the assertion is on the attempt.
      const providerRequests: string[] = []
      page.on('request', (request) => {
        const url = request.url()
        if (/voicegenie\.ai|api\.emailit\.com|api\.anthropic\.com|openai\.com/.test(url)) {
          providerRequests.push(url)
        }
      })

      await page.goto(path, { waitUntil: 'domcontentloaded' })

      await expect(page).toHaveURL(/\/admin\/sign-in\//)

      const body = (await page.locator('body').innerText()).toLowerCase()
      for (const term of IDENTITY_VOCABULARY) {
        expect(body, `sign-in response mentioned "${term}"`).not.toContain(term)
      }

      // Nor the report it was asked about, nor anything shaped like a digest or
      // a storage key.
      const html = await page.content()
      expect(html).not.toContain(REPORT_ID)
      expect(html).not.toMatch(/[0-9a-f]{64}/)
      expect(html).not.toMatch(/reports?\/[0-9a-f-]{36}\//)

      expect(providerRequests).toEqual([])
      expect(errors).toEqual([])
    })
  }
})
