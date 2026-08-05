/**
 * Browser verification of the /quiz/ follow-up surface under an unreachable
 * database.
 *
 * The two follow-ups a finder result offers — "email me this shortlist" and
 * "I'd like help implementing it" — are both gated on a recommendation session
 * that only exists once Postgres has recorded one. This machine has no
 * Postgres, so the *authorised* half of that surface has no browser evidence
 * here; it is covered deterministically by tests/unit/finder-followups.test.ts
 * (ownership, consent, honeypot, rate limit, what may be claimed about
 * delivery) and tests/unit/finder-summary-content.test.ts (what the email may
 * quote). Producing a browser happy path would have meant shipping a
 * production-reachable fixture mode, faking a delivery the provider never
 * confirmed, or relaxing the token requirement — each of which would make the
 * evidence say something untrue about the thing being evidenced.
 *
 * NAMED ACCEPTANCE BLOCKER (live Neon): an authorised, valid-session run of
 * both follow-ups in a browser — the summary actually rendering, the token
 * actually proving ownership, the assistance request actually recording —
 * cannot be verified until a live Neon database is reachable from a
 * verification run. The same blocker already stands for the profile,
 * directory, and research-processing suites; a live Emailit send stays
 * separately blocked on provider credentials.
 *
 * What only a browser can prove is the half these tests do cover — that with no
 * session to act on, /quiz/ fails closed rather than degrading into something
 * that looks operable:
 *
 *   - it renders its unavailable state instead of an error boundary;
 *   - it offers no email or assistance form it could not honour;
 *   - it puts no session bearer token in the response;
 *   - it repeats no forged `_summary`/`_assist` status back to the visitor, so
 *     a crafted link cannot manufacture a "sent" that never happened;
 *   - it explains nothing about the store it could not reach;
 *   - and it makes no request to the email provider from the browser.
 *
 * The server-side send path is not reachable in this configuration at all:
 * there is no session, so neither form renders, and `sendEmail` returns
 * `not_configured` before its `fetch` when EMAILIT_API_KEY is unset (see
 * src/lib/email/emailit.ts, covered by tests/unit/email.test.ts).
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { expect, test, type ConsoleMessage, type Page } from '@playwright/test'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const SHOTS = path.join(REPO_ROOT, '.verification/screenshots')

mkdirSync(SHOTS, { recursive: true })

/**
 * A query string that is wrong in every way the page has to survive: a forged
 * success status, the same reserved key twice, an answer outside the importance
 * vocabulary, a key that names no criterion, prototype-pollution bait, and a
 * script tag where a value belongs.
 */
const MALFORMED_QUERY =
  '?_summary=sent&_summary=already_sent&_assist=received' +
  '&monthly_cost=not-an-importance-level&not_a_criterion=required' +
  '&__proto__=polluted&constructor=polluted' +
  '&_summary_note=%3Cscript%3Ealert(1)%3C%2Fscript%3E'

function watchForErrors(page: Page): { errors: string[] } {
  const errors: string[] = []
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (text.includes('Download the React DevTools') || text.includes('favicon.ico')) {
      return
    }
    errors.push(`console: ${text}`)
  })
  page.on('pageerror', (error) => {
    errors.push(`pageerror: ${error.message}`)
  })
  return { errors }
}

test.describe('the finder fails closed when it has no session to act on', () => {
  test('serves its unavailable state rather than an error boundary', async ({ page }) => {
    const watcher = watchForErrors(page)

    const response = await page.goto('/quiz/', { waitUntil: 'networkidle' })

    expect(response, 'no response for /quiz/').not.toBeNull()
    expect(response!.status(), '/quiz/ status').toBe(200)

    await expect(page.locator('h1')).toHaveText('Find the right agent for how you work')
    await expect(
      page.getByRole('heading', { name: 'Not available right now' }),
    ).toBeVisible()

    // The unavailable branch must not also render the questionnaire: a form
    // that cannot be scored is an invitation to answer questions for nothing.
    await expect(page.locator('form[action="/quiz/"]')).toHaveCount(0)

    await page.screenshot({
      path: path.join(SHOTS, 'quiz_store-unavailable.png'),
      fullPage: true,
    })

    expect(watcher.errors, '/quiz/ produced browser errors').toEqual([])
  })

  test('offers no email or assistance form it could not honour', async ({ page }) => {
    await page.goto('/quiz/', { waitUntil: 'networkidle' })

    // Named by field rather than by heading: the guarantee is that nothing
    // submittable exists, which survives a copy change that a heading assertion
    // would not.
    for (const selector of [
      'input[name="email"]',
      'input[name="summary_consent"]',
      'input[name="marketing_opt_in"]',
      'input[name="contact_consent"]',
      'input[name="company_website"]',
      'input[name="session_id"]',
      'input[name="session_token"]',
      'input[name="_answers"]',
      'textarea[name="notes"]',
    ]) {
      await expect(page.locator(selector), `${selector} was rendered`).toHaveCount(0)
    }

    for (const label of ['Email me the summary', 'Register interest']) {
      await expect(
        page.getByRole('button', { name: label }),
        `"${label}" was offered`,
      ).toHaveCount(0)
    }
  })

  test('puts no session bearer token in what it sends the browser', async ({ page }) => {
    const response = await page.goto('/quiz/', { waitUntil: 'networkidle' })
    const body = await response!.text()

    // The access token is 32 random bytes rendered as lower-case hex (see
    // `persistRecommendationSession`), and it is the only thing that proves
    // ownership of a result. Nothing of that shape may appear in a document
    // served to a visitor who has no session.
    expect(body, 'a 64-hex-character token appeared in the response').not.toMatch(
      /\b[0-9a-f]{64}\b/,
    )
    for (const marker of ['session_token', 'access_token', 'accessToken']) {
      expect(body, `response mentioned ${marker}`).not.toContain(marker)
    }
  })

  test('claims nothing about delivery when the status is forged in the URL', async ({
    page,
  }) => {
    const watcher = watchForErrors(page)

    const response = await page.goto(`/quiz/${MALFORMED_QUERY}`, {
      waitUntil: 'networkidle',
    })

    expect(response!.status(), 'forged-status /quiz/ status').toBe(200)

    // Both status notes carry a testid precisely so their absence is checkable.
    await expect(page.locator('[data-testid="followup-ok"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="followup-error"]')).toHaveCount(0)

    const body = await response!.text()
    for (const claim of [
      'Check your inbox',
      'already been sent',
      'Noted against this result',
      'Your request was recorded',
    ]) {
      expect(body, `response asserted "${claim}" for a forged status`).not.toContain(claim)
    }

    // The script tag was supplied as a query value; it must come back escaped
    // or not at all, never as markup.
    expect(body, 'a query value was reflected as markup').not.toContain(
      '<script>alert(1)</script>',
    )

    expect(watcher.errors, 'forged-status /quiz/ produced browser errors').toEqual([])
  })

  test('explains nothing about the store or the answers it could not read', async ({
    page,
  }) => {
    const response = await page.goto(`/quiz/${MALFORMED_QUERY}`, {
      waitUntil: 'networkidle',
    })
    const body = (await response!.text()).toLowerCase()

    for (const leak of [
      'database_url',
      'postgres',
      'neon.tech',
      'sslmode',
      'econnrefused',
      'call stack',
      'recommendation_sessions',
      'rubric_versions',
      'access_token_sha256',
      // `parseAnswers` phrasing. It is shown deliberately in the *answerable*
      // state, where it tells a visitor their own answers were reset; it must
      // not surface here, where there is no rubric to have judged them against.
      'does not name a criterion',
    ]) {
      expect(body, `response mentioned ${leak}`).not.toContain(leak)
    }

    // The query string itself is echoed into the App Router's own flight
    // payload — every Next.js page carries its URL there, and that is the
    // framework recording where the browser is, not this page repeating what it
    // was sent. What matters is that none of it reaches the visitor: the
    // rendered document must show no trace of the forged status, the invalid
    // answer, or the injected script.
    const visible = (await page.locator('body').innerText()).toLowerCase()
    // The forged `_summary=sent` is covered by the preceding test, which checks
    // the wording each status is allowed to produce rather than the bare word —
    // "sent" is a substring of "consent", and an assertion that fails on the
    // consent checkbox copy would be noise, not evidence.
    for (const value of ['polluted', 'not-an-importance-level', 'alert(1)']) {
      expect(visible, `the page displayed the submitted value ${value}`).not.toContain(value)
    }
  })

  test('makes no request to the email provider, or to anywhere off-origin', async ({
    page,
    baseURL,
  }) => {
    const offOrigin: string[] = []
    const origin = new URL(baseURL!).origin

    page.on('request', (request) => {
      const url = request.url()
      // data: and blob: URLs never leave the browser, so they are not egress.
      if (url.startsWith('data:') || url.startsWith('blob:')) return
      if (!url.startsWith(origin)) offOrigin.push(`${request.method()} ${url}`)
    })

    await page.goto('/quiz/', { waitUntil: 'networkidle' })
    await page.goto(`/quiz/${MALFORMED_QUERY}`, { waitUntil: 'networkidle' })

    expect(
      offOrigin.filter((entry) => entry.includes('emailit')),
      'the browser contacted the email provider',
    ).toEqual([])
    expect(offOrigin, 'the browser made an off-origin request').toEqual([])
  })
})
