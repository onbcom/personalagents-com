/**
 * Browser verification that an anonymous visitor is never handed the means to
 * write to the evidence bucket.
 *
 * The direct-upload path (SPEC.md §8.3) exists because a large Deep Research
 * export cannot travel through a Netlify request body. What it necessarily
 * introduces is a signed URL that can PUT an object into the private bucket —
 * a real credential, held briefly by a browser. `reserveReportUploadAction`
 * calls `requireOperator()` before anything else, and the unit tests assert
 * that. What a unit test cannot assert is what the *rendered page* contains,
 * and that is the question here: a page that shipped an R2 endpoint, bucket
 * name, access key id, or a pre-signed URL into its HTML or its client bundle
 * would leak the credential without any action ever being called.
 *
 * So this file asserts absence, not redirection. tests/e2e/site.spec.ts already
 * covers the redirect for /admin/ paths; a page that redirected *after*
 * rendering the uploader would pass that test and fail these.
 *
 * NAMED ACCEPTANCE BLOCKER (live Neon + live R2 + an authorised session): the
 * authorised half — an operator reserving an upload, PUTting a file, and
 * watching finalize verify the digest — cannot be exercised in a browser until
 * a live database, a live bucket, and a signed-in session are reachable from a
 * verification run. There is deliberately no fixture backdoor: a test-only
 * route that handed out a presigned URL without a session would be the exact
 * hole this spec exists to prove is absent. The path is covered
 * deterministically by tests/unit/research-upload.test.ts. The same blocker
 * already stands for every other admin suite.
 */
import { expect, test, type ConsoleMessage } from '@playwright/test'

const PATHS = ['/admin/research/new/', '/admin/research/new/?platform=example-agent']

/**
 * Strings that only exist once storage configuration has actually been read, or
 * once an upload has actually been authorised. None of them may appear in a
 * response to an anonymous request.
 */
const STORAGE_SECRETS = [
  'r2.cloudflarestorage.com',
  'X-Amz-Signature',
  'X-Amz-Credential',
  'AWS4-HMAC-SHA256',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_ACCOUNT_ID',
  'R2_ENDPOINT',
  'reservationId',
  'uploads/',
]

test.describe('direct-to-storage upload surface', () => {
  for (const path of PATHS) {
    test(`${path} hands an anonymous visitor no upload credential`, async ({ page }) => {
      const errors: string[] = []
      page.on('console', (message: ConsoleMessage) => {
        if (message.type() === 'error') errors.push(message.text())
      })

      // An anonymous visit must not cause the server to reach for storage on
      // this visitor's behalf, whatever the page decides to render.
      const outbound: string[] = []
      await page.route('**/*', (route) => {
        const url = route.request().url()
        if (!url.includes('localhost') && !url.includes('127.0.0.1')) outbound.push(url)
        return route.continue()
      })

      const response = await page.goto(path)
      expect(response).not.toBeNull()

      // The redirect is site.spec.ts's assertion; what matters here is where we
      // landed and what came with us.
      expect(page.url()).toContain('/admin/sign-in')

      const html = await page.content()
      for (const secret of STORAGE_SECRETS) {
        expect(html).not.toContain(secret)
      }

      // The uploader's own controls must not have rendered at all.
      await expect(page.locator('input[type="file"]')).toHaveCount(0)
      await expect(page.getByText('Upload the report')).toHaveCount(0)
      await expect(page.getByText('private storage')).toHaveCount(0)

      expect(outbound).toEqual([])
      expect(errors).toEqual([])
    })
  }
})
