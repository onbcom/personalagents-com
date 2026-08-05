import { defineConfig, devices } from '@playwright/test'

const PORT = Number(process.env.E2E_PORT ?? 3100)
const baseURL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${PORT}`

/**
 * Test-only auth configuration for the server Playwright starts.
 *
 * `authConfig()` in src/lib/env.ts requires AUTH_SECRET, AUTH_GOOGLE_ID, and
 * AUTH_GOOGLE_SECRET, and throws `MissingConfigError` when any is absent. That
 * throw happens while building the Auth.js options, which is *before* the
 * session is read — so on a machine without those variables the /admin route
 * rendered the error boundary instead of redirecting to sign-in, and the two
 * admin guard specs failed for an environmental reason that had nothing to do
 * with the guard itself.
 *
 * These placeholders exist to get the app past that configuration check so the
 * guard can be exercised at all. They are deliberately NOT credentials:
 *
 *   - They are obvious non-secrets, safe to read in a public repository, and
 *     `scripts/secret-scan.ts` runs over this file like any other.
 *   - They authenticate nobody. The Google client id and secret are invalid, so
 *     no sign-in can complete with them; the specs assert the unauthenticated
 *     redirect, which is exactly the path they enable.
 *   - They weaken no production behaviour. `webServer.env` applies only to the
 *     `next start` process Playwright spawns for the local suite, and it is not
 *     used at all when E2E_BASE_URL points at a real deployment.
 *
 * Each falls back to the real environment variable when one is present, so a
 * session that does have auth configured keeps using it rather than being
 * silently downgraded to a placeholder.
 */
const E2E_AUTH_ENV = {
  AUTH_SECRET: process.env.AUTH_SECRET ?? 'e2e-placeholder-not-a-real-secret',
  AUTH_GOOGLE_ID: process.env.AUTH_GOOGLE_ID ?? 'e2e-placeholder-not-a-real-client-id',
  AUTH_GOOGLE_SECRET:
    process.env.AUTH_GOOGLE_SECRET ?? 'e2e-placeholder-not-a-real-client-secret',
  // Silences the [next-auth][warn][NEXTAUTH_URL] the suite emitted on every
  // run. NextAuth falls back to guessing its own origin when this is unset,
  // and a warning that is always present is a warning nobody reads — it would
  // hide a real one later. This is the loopback address Playwright is already
  // driving, so it is a non-secret restatement of where the test server lives,
  // not new configuration. Production sets its own; a deploy run supplies
  // E2E_BASE_URL, in which case webServer (and this whole object) is unused.
  NEXTAUTH_URL: process.env.NEXTAUTH_URL ?? baseURL,
}

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
    // Machine-readable results, which scripts/browser-report.ts turns into the
    // committed evidence artifact. The HTML report is not committed; the
    // markdown summary and the screenshots are.
    ['json', { outputFile: '.verification/tmp/results.json' }],
  ],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Reuse an already-running server when E2E_BASE_URL is supplied (e.g. when
  // verifying a deploy preview rather than a local build).
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: `pnpm start --port ${PORT}`,
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
        env: E2E_AUTH_ENV,
      },
})
